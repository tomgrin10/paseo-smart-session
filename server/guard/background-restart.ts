import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { guardSend, type GuardClient } from "./client.ts";
import { jobName, waitsOnBackground } from "../../shared/guard/hold.ts";
import type { Agent } from "../../shared/guard/policy.ts";
import { markKilledTold } from "../hooklib/killed-jobs.mjs";

/**
 * Invariant (`background-restart`): a session that was idle while its own background agents or jobs
 * ran, when the daemon restarts under it, is told once which ones died, to pick its work back up.
 *
 * Paseo's `agents.resumeOnStartup` resumes only sessions whose turn was running. A session that
 * launched background agents or jobs and ended its turn is idle, so a restart (an out-of-memory
 * kill, an update) stops them and nothing wakes it: it waits for a person. Each pass notes what each
 * idle session has running; on the first pass under a new daemon, each one noted recently, unchanged
 * since (no new message, not archived, not held) gets one continuation. Heartbeats and Paseo's own
 * watches (`PASEO_OWN`) live in the daemon and come back with it, so they never count.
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
/** Ids of background work the daemon runs itself (a heartbeat, a pull request watch), not the session's process. */
const PASEO_OWN = /^(heartbeat|daemon):/;
/** Noted this recently before the restart: a pass runs every few seconds, so older means stale. */
export const BACKGROUND_RECENT_MS = 10 * 60_000;

interface Job { id: string; name: string }
interface Noted { provider: string; lastUserMessageAt: string | null; seenAt: string; agents?: string[]; jobs?: Job[] }
interface Saved { version: 1; daemon: string | null; sessions: Record<string, Noted> }

export class BackgroundRestart {
  private readonly file: string;
  private readonly now: () => number;
  private readonly trace: (line: string) => void;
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
  /**
   * One pass. `daemon` identifies the running daemon (it changes on every restart); `held` says
   * whether Session Guard holds the session, which then continues it itself.
   */
  async pass(client: GuardClient, agents: readonly Agent[], daemon: string | undefined, held: (agentId: string) => boolean): Promise<void> {
    if (!daemon) return;
    const saved = await this.read();
    const byId = new Map(agents.map(a => [a.id, a]));
    let changed = false;
    if (saved.daemon !== null && saved.daemon !== daemon) {
      // Journal first: a crash mid-send must never send twice on the next boot.
      const due = Object.entries(saved.sessions);
      saved.sessions = {}; saved.daemon = daemon;
      await this.write(saved);
      for (const [agentId, noted] of due) {
        const agent = byId.get(agentId);
        const seen = Date.parse(noted.seenAt);
        if (!agent || agent.archivedAt || !["closed", "idle"].includes(agent.status) || agent.provider !== noted.provider ||
          (agent.lastUserMessageAt ?? null) !== noted.lastUserMessageAt || agent.pendingPermissions?.length || held(agentId) ||
          !Number.isFinite(seen) || this.now() - seen > BACKGROUND_RECENT_MS) continue;
        try {
          await guardSend(client, agentId, backgroundRestartText([...noted.agents ?? [], ...(noted.jobs ?? []).map(job => job.name)]), `background-restart-${agentId}-${seen}`);
          // The hooks name a killed job too (`killed-jobs.mjs`); this message already did.
          if (noted.jobs?.length) markKilledTold(agentId, noted.jobs.map(job => ({ taskId: job.id })), this.now());
          this.trace(`background-restart ${agentId} continued (background work stopped by a daemon restart)`);
        } catch {
          this.trace(`background-restart ${agentId} continuation unconfirmed`);
        }
      }
      return;
    }
    if (saved.daemon !== daemon) { saved.daemon = daemon; changed = true; }
    for (const agent of agents) {
      const noted = saved.sessions[agent.id];
      let running: { agents: string[]; jobs: Job[] } = { agents: [], jobs: [] };
      if (agent.status === "idle" && !agent.archivedAt) {
        try { running = await this.running(client, agent); }
        catch { if (noted) continue; } // A failed read keeps what was known.
      }
      if (running.agents.length > 0 || running.jobs.length > 0) {
        saved.sessions[agent.id] = { provider: agent.provider, lastUserMessageAt: agent.lastUserMessageAt ?? null, seenAt: new Date(this.now()).toISOString(), ...running };
        changed = true;
      } else if (noted) {
        // Running (Paseo's own resumeOnStartup covers it), finished, closed or archived.
        delete saved.sessions[agent.id]; changed = true;
      }
    }
    for (const id of Object.keys(saved.sessions)) if (!byId.has(id)) { delete saved.sessions[id]; changed = true; }
    if (changed) await this.write(saved);
  }
  /** What this idle session's own process is running. The jobs are read one by one only while Paseo counts any. */
  private async running(client: GuardClient, agent: Agent): Promise<{ agents: string[]; jobs: Job[] }> {
    const agents = (await client.listProviderSubagents?.(agent.id))?.subagents.filter(s => s.status === "running") ?? [];
    const items = waitsOnBackground(agent, false) ? await client.listAgentBackgroundWork?.(agent.id) ?? [] : [];
    return {
      agents: agents.map(s => `the agent ${jobName({ kind: "agent", description: s.title ?? s.description ?? "without a name", command: null })}`),
      jobs: items.filter(item => !PASEO_OWN.test(item.id)).map(item => ({ id: item.id, name: jobName({ kind: item.kind, description: item.description, command: item.command ?? null }) })),
    };
  }
}
