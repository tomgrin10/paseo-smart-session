import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guardSend, type GuardClient } from "./client.ts";
import { jobName, waitsOnBackground } from "../../shared/guard/hold.ts";
import type { Agent } from "../../shared/guard/policy.ts";
import { PASEO_OWN } from "../../shared/silent-jobs.ts";
import { markKilledTold } from "../hooklib/killed-jobs.mjs";
import { readTurnEnd, turnEndPath } from "../hooklib/turn-end.mjs";

/**
 * Invariant (`background-restart`): a session that was idle while its own background agents or jobs
 * ran, when the daemon restarts under it, is told once which ones died, to pick its work back up.
 *
 * Paseo's `agents.resumeOnStartup` resumes only sessions whose turn was running. A session that
 * launched background agents or jobs and ended its turn is idle, so a restart (an out-of-memory
 * kill, an update) stops them and nothing wakes it: it waits for a person. Each pass notes what each
 * idle session has running; the first pass under a new daemon moves each one noted recently to `waiting`,
 * and each one still unchanged (no new message, not archived, not held) gets one continuation. Heartbeats
 * and Paseo's own watches (`PASEO_OWN`) live in the daemon and come back with it, so they never count.
 *
 * A host that stalls runs no pass before it goes down, so work started in that time is in no note. The Stop hook's
 * record of the last turn end is on disk by then: one written after the last pass, with work still running, counts
 * like a note, without the names (`endedSince`).
 *
 * Each continuation starts an agent process just as Paseo loads and resumes its own, and about 20 starting at
 * once stalled a host for minutes. So they go out `WAKES_PER_PASS` at a time, `WAKE_GAP_MS` apart, the first
 * after one gap. The rest wait on disk, so a plugin reload or another restart loses none.
 */
export const BACKGROUND_RESTART_LEAD = "Paseo restarted while background agents or jobs you started were still running (most likely the server ran out of memory), so they were stopped";
const BACKGROUND_RESTART_TAIL = "Check how far each one got (worktrees, uncommitted or partial commits, output files), then resume or relaunch the unfinished ones and carry on with the unfinished task. If everything had already finished, do not repeat it.";
const LISTED = 10;
/** What the session is told: which of its work died, by name. */
export function backgroundRestartText(names: readonly string[]): string {
  const more = names.length - LISTED;
  const list = names.length === 0 ? "" : `: ${names.slice(0, LISTED).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
  return `${BACKGROUND_RESTART_LEAD}${list}. ${BACKGROUND_RESTART_TAIL}`;
}
/**
 * How old a note may be and still count. It is as old as the outage: a host that stalls out of memory runs no pass
 * for a while, and then it is down (24 minutes on 2026-12-28), or it is off overnight. Older means passes had
 * stopped long before the restart.
 */
export const BACKGROUND_RECENT_MS = 12 * 60 * 60_000;
/** How long after the restart Paseo may still be loading its sessions. */
const LOADING_MS = 10 * 60_000;
/** How many sessions one pass wakes, and the least time between two passes that wake any. */
export const WAKES_PER_PASS = 3;
export const WAKE_GAP_MS = 30_000;

/**
 * `restart-check-asks-what-moved`: how long a session's answer about its running work is gone by while its row in the
 * listing stays the same, and how long after the row moved every pass still asks (a subagent can register just after).
 */
export const WORK_RECHECK_MS = 60_000;
export const WORK_SETTLE_MS = 20_000;

interface Job { id: string; name: string }
interface Running { agents: string[]; jobs: Job[] }
interface Noted { provider: string; lastUserMessageAt: string | null; seenAt: string; agents?: string[]; jobs?: Job[];
  /** From the Stop hook, not from a pass: when that turn ended. */
  endedAt?: string }
/** Sessions a restart stopped that are not told yet. */
interface Waiting { sessions: Record<string, Noted & { restartAt: number }>; checkedAt: number; nextWakeAt: number }
interface Saved { version: 1; daemon: string | null; sessions: Record<string, Noted>; waiting?: Waiting;
  /** About when the last pass ran: at most `PASS_NOTE_MS` before it. */
  passAt?: string }

const PASS_NOTE_MS = 60_000;

/** Sessions whose last turn ended after `since` with background work still running, by the Stop hook's records. */
async function endedSince(since: number): Promise<{ agentId: string; at: string }[]> {
  const folder = dirname(turnEndPath("any"));
  const ended: { agentId: string; at: string }[] = [];
  for (const name of await readdir(folder).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    // The files of every session there ever was stay here: only the recent ones are read.
    const written = await stat(join(folder, name)).then(s => s.mtimeMs, () => 0);
    if (written < since) continue;
    const agentId = name.slice(0, -".json".length), end = readTurnEnd(agentId);
    if (end?.background && Date.parse(end.at) > since) ended.push({ agentId, at: end.at });
  }
  return ended;
}

export class BackgroundRestart {
  private readonly file: string;
  private readonly now: () => number;
  private readonly trace: (line: string) => void;
  /** What each idle session was last found running, with the row it had then. */
  private readonly known = new Map<string, { row: string; movedAt: number; at: number; running: Running }>();
  private knownOf: string | null = null;
  constructor(directory: string, now: () => number, trace: (line: string) => void) {
    this.file = join(directory, "background-restart.json"); this.now = now; this.trace = trace;
  }
  private async read(): Promise<Saved> {
    try {
      const saved = JSON.parse(await readFile(this.file, "utf8")) as Saved;
      if (saved?.version === 1 && saved.sessions && typeof saved.sessions === "object") return saved;
    } catch { /* Missing or unreadable: start fresh, which never sends. */ }
    return { version: 1, daemon: null, sessions: {} };
  }
  private async write(saved: Saved) {
    await mkdir(join(this.file, ".."), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(saved));
    await rename(temp, this.file);
  }
  /** Whether there is anything to do or to note: a file from before (its `passAt` must stay true), or an idle session with work running now. */
  async matters(client: GuardClient, agents: readonly Agent[], daemon: string): Promise<boolean> {
    this.keepOnly(agents, daemon);
    const saved = await this.read();
    if (saved.daemon !== null) return true;
    for (const agent of agents) {
      if (agent.status !== "idle" || agent.archivedAt) continue;
      const running = await this.look(client, agent).catch(() => null);
      if (running && (running.agents.length > 0 || running.jobs.length > 0)) return true;
    }
    return false;
  }
  /**
   * One pass. `daemon` identifies the running daemon (it changes on every restart); `held` says
   * whether Session Guard holds the session, which then continues it itself.
   */
  async pass(client: GuardClient, agents: readonly Agent[], daemon: string | undefined, held: (agentId: string) => boolean): Promise<void> {
    if (!daemon) return;
    this.keepOnly(agents, daemon);
    const saved = await this.read();
    const byId = new Map(agents.map(a => [a.id, a]));
    let changed = false;
    if (saved.daemon !== null && saved.daemon !== daemon) {
      const now = this.now();
      const recent = Object.entries(saved.sessions).filter(([, noted]) => now - Date.parse(noted.seenAt) <= BACKGROUND_RECENT_MS);
      // Those an earlier restart left waiting stay in line, ahead of the new ones.
      const waiting = this.stillWaiting(saved);
      for (const [agentId, noted] of recent) waiting[agentId] = { ...noted, restartAt: now };
      const passAt = Date.parse(saved.passAt ?? "");
      if (now - passAt <= BACKGROUND_RECENT_MS) for (const { agentId, at } of await endedSince(passAt)) {
        waiting[agentId] ??= { provider: "", lastUserMessageAt: null, seenAt: at, endedAt: at, restartAt: now };
      }
      saved.sessions = {};
      if (Object.keys(waiting).length > 0) saved.waiting = { sessions: waiting, checkedAt: now, nextWakeAt: now + WAKE_GAP_MS };
      else delete saved.waiting;
    }
    if (saved.daemon !== daemon) { saved.daemon = daemon; changed = true; }
    if (saved.waiting) { await this.wake(client, saved, byId, held); changed = true; }
    for (const agent of agents) {
      const noted = saved.sessions[agent.id];
      let running: Running = { agents: [], jobs: [] };
      if (agent.status === "idle" && !agent.archivedAt) {
        try { running = await this.look(client, agent); }
        catch { if (noted) continue; } // A failed read keeps what was known.
      }
      if (running.agents.length > 0 || running.jobs.length > 0) {
        // Running new work, so it had a turn since the restart: the hooks told it what died.
        if (saved.waiting) delete saved.waiting.sessions[agent.id];
        saved.sessions[agent.id] = { provider: agent.provider, lastUserMessageAt: agent.lastUserMessageAt ?? null, seenAt: new Date(this.now()).toISOString(), ...running };
        changed = true;
      } else if (noted) {
        // Running (Paseo's own resumeOnStartup covers it), finished, closed or archived.
        delete saved.sessions[agent.id]; changed = true;
      }
    }
    for (const id of Object.keys(saved.sessions)) if (!byId.has(id)) { delete saved.sessions[id]; changed = true; }
    if (!(this.now() - Date.parse(saved.passAt ?? "") < PASS_NOTE_MS)) { saved.passAt = new Date(this.now()).toISOString(); changed = true; }
    if (changed) await this.write(saved);
  }
  /** What still waits, or nothing once no pass looked for `BACKGROUND_RECENT_MS`: by then it is old news. */
  private stillWaiting(saved: Saved): Waiting["sessions"] {
    return saved.waiting && this.now() - saved.waiting.checkedAt <= BACKGROUND_RECENT_MS ? saved.waiting.sessions : {};
  }
  /** Whether the session had a message or a turn, or changed its provider, since it was noted. */
  private movedOn(agent: Agent, noted: Noted): boolean {
    if (noted.endedAt === undefined) return agent.provider !== noted.provider || (agent.lastUserMessageAt ?? null) !== noted.lastUserMessageAt;
    return Date.parse(agent.lastUserMessageAt ?? "") > Date.parse(noted.endedAt) || readTurnEnd(agent.id)?.at !== noted.endedAt;
  }
  /** Drops the waiting sessions that no longer need telling, and tells the next few when the gap has passed. */
  private async wake(client: GuardClient, saved: Saved, byId: ReadonlyMap<string, Agent>, held: (agentId: string) => boolean) {
    const now = this.now();
    const waiting: Waiting = { ...saved.waiting!, sessions: this.stillWaiting(saved), checkedAt: now };
    saved.waiting = waiting;
    const ready: string[] = [];
    for (const [agentId, noted] of Object.entries(waiting.sessions)) {
      // The guard lists only open agents, and a restart leaves these closed.
      let agent = byId.get(agentId);
      try { agent ??= (await client.fetchAgent(agentId))?.agent; } catch { continue; } // Can't be read now: it keeps waiting.
      // Paseo can list a session late while it loads, and shows one that is only being opened as initializing.
      if (agent ? agent.status === "initializing" : now - noted.restartAt <= LOADING_MS) continue;
      if (!agent || agent.archivedAt || !["closed", "idle"].includes(agent.status) || this.movedOn(agent, noted) || agent.pendingPermissions?.length || held(agentId)) delete waiting.sessions[agentId];
      else ready.push(agentId);
    }
    if (now >= waiting.nextWakeAt && ready.length > 0) {
      waiting.nextWakeAt = now + WAKE_GAP_MS;
      for (const agentId of ready.slice(0, WAKES_PER_PASS)) {
        const noted = waiting.sessions[agentId];
        // Journal first: a crash mid-send must never send twice on the next boot.
        delete waiting.sessions[agentId];
        await this.write(saved);
        try {
          await guardSend(client, agentId, backgroundRestartText([...noted.agents ?? [], ...(noted.jobs ?? []).map(job => job.name)]), `background-restart-${agentId}-${Date.parse(noted.seenAt)}`);
          // The hooks name a killed job too (`killed-jobs.mjs`); this message already did.
          if (noted.jobs?.length) markKilledTold(agentId, noted.jobs.map(job => ({ taskId: job.id })), this.now());
          this.trace(`background-restart ${agentId} continued (background work stopped by a daemon restart)`);
        } catch {
          this.trace(`background-restart ${agentId} continuation unconfirmed`);
        }
      }
    }
    if (Object.keys(waiting.sessions).length === 0) delete saved.waiting;
  }
  /** Nothing found under another daemon counts, nor for a session that is no longer listed. */
  private keepOnly(agents: readonly Agent[], daemon: string) {
    if (this.knownOf !== daemon) { this.known.clear(); this.knownOf = daemon; }
    const listed = new Set(agents.map(a => a.id));
    for (const id of this.known.keys()) if (!listed.has(id)) this.known.delete(id);
  }
  /**
   * What this idle session is running, asked only when it can have changed (`restart-check-asks-what-moved`). Every pass
   * still looks at every row, so work a turn leaves running is noted by the first pass after it: `updatedAt` moves with
   * every turn, and the row carries the count of jobs. Subagents aren't in the row, so a session with any is always asked.
   */
  private async look(client: GuardClient, agent: Agent): Promise<Running> {
    const now = this.now();
    const row = JSON.stringify([agent.updatedAt, agent.lastUserMessageAt, agent.provider, agent.backgroundWork]);
    const last = this.known.get(agent.id);
    // An older Paseo's row that doesn't say when it moved is asked about every time.
    const same = last !== undefined && last.row === row && Boolean(agent.updatedAt) && now >= last.at;
    if (same && last.running.agents.length === 0 && now - last.movedAt >= WORK_SETTLE_MS && now - last.at < WORK_RECHECK_MS) return last.running;
    const running = await this.running(client, agent);
    this.known.set(agent.id, { row, movedAt: same ? last.movedAt : now, at: now, running });
    return running;
  }
  /** What this idle session's own process is running. The jobs are read one by one only while Paseo counts any. */
  private async running(client: GuardClient, agent: Agent): Promise<Running> {
    const agents = (await client.listProviderSubagents?.(agent.id))?.subagents.filter(s => s.status === "running") ?? [];
    const items = waitsOnBackground(agent, false) ? await client.listAgentBackgroundWork?.(agent.id) ?? [] : [];
    return {
      agents: agents.map(s => `the agent ${jobName({ kind: "agent", description: s.title ?? s.description ?? "without a name", command: null })}`),
      jobs: items.filter(item => !PASEO_OWN.test(item.id)).map(item => ({ id: item.id, name: jobName({ kind: item.kind, description: item.description, command: item.command ?? null }) })),
    };
  }
}
