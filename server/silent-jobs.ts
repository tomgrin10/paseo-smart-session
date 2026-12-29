/**
 * Wakes an agent whose background job ended without its result reaching it, once per drop
 * (`every-background-job-reports-its-outcome`; rules in `shared/silent-jobs.ts`).
 *
 * Fed by the recorder's minute listing: no subscription, and no daemon read for an agent without background work or one
 * that only waits for it. A changed row costs one read of that agent's job list, a due drop one read of its timeline and
 * at most one message. This is neither Smart Compact's `sendToAgent` nor a Session Guard message; it is the only send here.
 */

import type { AgentRow } from "./daemon.ts";
import { HELPER_LABEL } from "../shared/publish-as.ts";
import { JobWatch, SILENT_IDLE_MS, SILENT_LOOK_BACK_MS, SILENT_PAGES, PASEO_OWN, movedLoss, movedText, silentJobSkip, silentJobsText, unheardJobs, type JobRow, type LiveJob, type MovedWork } from "../shared/silent-jobs.ts";
import type { MoveRow } from "../shared/account-log.ts";
import { jobName } from "../shared/guard/hold.ts";

/** How long after a move with work a job drop counts as the move's own (the reopen can list it a tick late). */
export const MOVE_COVERS_MS = 10 * 60_000;

/** `listAgentBackgroundWork`'s rows. */
export interface PaseoJob { readonly id: string; readonly kind: string; readonly description: string | null; readonly command?: string; readonly startedAt?: string | null }
export interface TimelinePage { readonly entries: readonly { timestamp?: unknown; item?: Record<string, unknown> }[]; readonly hasOlder?: boolean; readonly startCursor?: unknown }

/** The timeline back to `since`. Throws when it can't be read that far: then nobody can say what the agent heard. */
export async function timelineSince(io: Pick<SilentJobsIo, "page">, agentId: string, since: number): Promise<{ entries: TimelinePage["entries"] }> {
  let entries: TimelinePage["entries"] = [];
  let cursor: unknown;
  for (let read = 0; read < SILENT_PAGES; read++) {
    const page = await io.page(agentId, cursor);
    entries = [...page.entries, ...entries];
    if (!page.hasOlder || Date.parse(String(page.entries[0]?.timestamp)) < since) return { entries };
    if (!page.startCursor) break;
    cursor = page.startCursor;
  }
  throw new Error("its timeline couldn't be read back far enough");
}

/** The session's own jobs, named. Paseo's own items end without a notification and are never news. */
const liveJobs = (items: readonly PaseoJob[]): LiveJob[] => items.filter((item) => !PASEO_OWN.test(item.id))
  .map((item) => ({ id: item.id, name: jobName({ kind: item.kind, description: item.description, command: item.command ?? null }), startedAt: item.startedAt ?? null }));

export interface SilentJobsIo {
  enabled(): Promise<boolean>;
  /** `wakeAfterMoves`: a move that cut work off gets the moved continuation. */
  movesEnabled?(): Promise<boolean>;
  /** Agents Session Guard holds now; "all" when its state can't be read. */
  held(): Promise<Set<string> | "all">;
  /** The agent's live background work as Paseo lists it, or null from a Paseo that has no such list. */
  jobs(agentId: string): Promise<readonly PaseoJob[] | null>;
  /** One page of the agent's timeline: the newest, or the one before `cursor`. */
  page(agentId: string, cursor?: unknown): Promise<TimelinePage>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  log(line: string): void;
}

const toJobRow = (agent: AgentRow): JobRow => ({
  id: agent.id, provider: agent.provider, status: agent.status, backgroundCount: agent.backgroundCount ?? null,
  updatedAt: agent.updatedAt ?? null, archivedAt: agent.archivedAt ?? null, labels: agent.labels ?? {},
});

export class SilentJobs {
  private readonly watch = new JobWatch();
  /** Each agent's row from the previous listing, and when it was taken: what a move found it doing. */
  private previous = new Map<string, { row: AgentRow; at: number }>();
  /** Moves that caught work, waiting for the agent to be idle (`a-move-never-drops-work`). */
  private readonly moved = new Map<string, MovedWork>();
  /** When each agent was last moved with work: a job drop seen within `MOVE_COVERS_MS` is that move's, not news. */
  private readonly movedAt = new Map<string, number>();

  /** One listing, with the connection that read it (`io`). Returns the agents it messaged. Never throws. */
  async observe(agents: readonly AgentRow[], io: SilentJobsIo, now = Date.now(), moves: readonly MoveRow[] = []): Promise<string[]> {
    const rows = agents.map(toJobRow);
    // What each moved agent had before this listing: the reopen may have ended it already.
    const had = new Map(moves.map((move) => [move.agentId, this.watch.jobs(move.agentId)]));
    const due = this.watch.observe(rows, now, await this.lists(this.watch.stale(rows), io));
    const sent = await this.handBackMoves(agents, io, now, moves, had);
    // A move's message names the jobs it ended: the drop it caused is never a second message.
    for (const [id, at] of [...this.movedAt]) {
      if (now - at > MOVE_COVERS_MS || !agents.some((agent) => agent.id === id)) this.movedAt.delete(id);
      else this.watch.take(id);
    }
    this.previous = new Map(agents.map((row) => [row.id, { row, at: now }]));
    return [...sent, ...await this.silent(due.filter((id) => !sent.includes(id) && !this.moved.has(id)), rows, io)];
  }

  /** The job lists of these agents; one that can't be read is left out and read again at the next listing. */
  private async lists(ids: readonly string[], io: SilentJobsIo): Promise<Map<string, LiveJob[]>> {
    const lists = new Map<string, LiveJob[]>();
    if (ids.length === 0) return lists;
    // Off: nothing is read, so nothing is known.
    const on = await Promise.all([io.enabled(), io.movesEnabled?.() ?? false]).then((flags) => flags.some(Boolean), () => false);
    if (on) await Promise.all(ids.map(async (id) => {
      const items = await io.jobs(id).catch(() => null);
      if (items) lists.set(id, liveJobs(items));
    }));
    return lists;
  }

  /** `a-move-never-drops-work`: one moved continuation for a move that cut work off, once the agent is idle. */
  private async handBackMoves(agents: readonly AgentRow[], io: SilentJobsIo, now: number, moves: readonly MoveRow[], had: ReadonlyMap<string, readonly LiveJob[]>): Promise<string[]> {
    for (const move of moves) {
      const before = this.previous.get(move.agentId);
      if (move.from === null || !before) continue;
      const jobs = had.get(move.agentId) ?? [];
      const wasRunning = before.row.status === "running";
      if (!wasRunning && jobs.length === 0) continue;
      const opened = Date.parse(move.openedAt ?? "");
      this.movedAt.set(move.agentId, now);
      this.moved.set(move.agentId, { at: now, openedAt: Number.isFinite(opened) ? opened : now, since: before.at, wasRunning, jobs, lastUserMessageAt: before.row.lastUserMessageAt ?? null });
    }
    if (this.moved.size === 0) return [];
    let enabled = false;
    try { enabled = io.movesEnabled ? await io.movesEnabled() : false; } catch { /* Unreadable settings: send nothing. */ }
    const held = enabled ? await io.held().catch(() => "all" as const) : "all";
    const sent: string[] = [];
    for (const [agentId, move] of [...this.moved]) {
      const row = agents.find((agent) => agent.id === agentId);
      // Someone carried on (ZeroSub's continue, a person, another agent), or it is gone, archived or past the look-back.
      if (!enabled || !row || row.archivedAt || now - move.at > SILENT_LOOK_BACK_MS || (row.lastUserMessageAt ?? null) !== move.lastUserMessageAt) {
        this.moved.delete(agentId); continue;
      }
      // Session Guard owns a held session's hand-back (`a-guard-hold-always-hands-back`).
      if (held === "all" || held.has(agentId)) { this.moved.delete(agentId); continue; }
      const quietSince = Math.max(move.at, Date.parse(row.updatedAt ?? "") || 0);
      if (row.status !== "idle" || now - quietSince < SILENT_IDLE_MS) continue;
      this.moved.delete(agentId);
      if (silentJobSkip(toJobRow(row), { held: false, helper: row.labels?.[HELPER_LABEL.key] !== undefined })) continue;
      try {
        const loss = movedLoss(await timelineSince(io, agentId, move.since), move);
        if (!loss.turn && loss.jobs.length === 0) continue;
        await io.send(agentId, movedText(loss), `moved:${agentId}:${move.at}`);
        io.log(`moved-work ${agentId.slice(0, 8)} handed back: turn ${loss.turn}, jobs ${loss.jobs.length}`);
        sent.push(agentId);
      } catch (error) {
        io.log(`moved-work ${agentId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return sent;
  }

  private async silent(due: readonly string[], rows: readonly JobRow[], io: SilentJobsIo): Promise<string[]> {
    if (due.length === 0) return [];
    let enabled = false;
    try { enabled = await io.enabled(); } catch { /* Unreadable settings: send nothing. */ }
    const held = enabled ? await io.held().catch(() => "all" as const) : "all";
    const sent: string[] = [];
    for (const agentId of due) {
      const row = rows.find((r) => r.id === agentId);
      if (!row) continue;
      // A held agent keeps its drop: it is checked once the hold is over (or dropped after `SILENT_LOOK_BACK_MS`).
      if (enabled && (held === "all" || held.has(agentId))) continue;
      const drop = this.watch.take(agentId);
      if (!drop || !enabled) continue;
      const skip = silentJobSkip(row, { held: false, helper: row.labels?.[HELPER_LABEL.key] !== undefined });
      if (skip) { io.log(`silent-jobs ${agentId.slice(0, 8)} skipped: ${skip}`); continue; }
      try {
        const unheard = unheardJobs(await timelineSince(io, agentId, drop.since), drop.jobs);
        if (unheard.length === 0) continue;
        await io.send(agentId, silentJobsText(unheard), `silent-jobs:${agentId}:${drop.at}`);
        io.log(`silent-jobs ${agentId.slice(0, 8)} woke: ${unheard.length} unheard of ${drop.jobs.length} (${unheard.map((job) => job.id).join(", ")})`);
        sent.push(agentId);
      } catch (error) {
        // Never retried: a send that may have arrived must not arrive twice.
        io.log(`silent-jobs ${agentId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return sent;
  }
}

/** The recorder's one watcher: per-agent counts live in memory for the life of the worker. */
export const silentJobs = new SilentJobs();
