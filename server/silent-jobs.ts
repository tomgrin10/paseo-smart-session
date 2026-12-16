/**
 * Wakes an agent whose background job ended without its result reaching it, once per drop
 * (`every-background-job-reports-its-outcome`; rules in `shared/silent-jobs.ts`).
 *
 * Fed by the recorder's minute listing (`wakeSilentJobs(agents)`): no subscription and no daemon read while nothing
 * ends. Only a due drop costs one timeline tail read for that agent, and at most one message. This is neither Smart
 * Compact's `sendToAgent` nor a Session Guard message; it is the only send here.
 */

import type { AgentRow } from "./daemon.ts";
import { HELPER_LABEL } from "../shared/publish-as.ts";
import { JobWatch, accountedEnds, silentJobSkip, silentJobsText, type JobRow } from "../shared/silent-jobs.ts";

export interface SilentJobsIo {
  enabled(): Promise<boolean>;
  /** Agents Session Guard holds now; "all" when its state can't be read. */
  held(): Promise<Set<string> | "all">;
  tail(agentId: string): Promise<unknown>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  log(line: string): void;
}

const toJobRow = (agent: AgentRow): JobRow => ({
  id: agent.id, provider: agent.provider, status: agent.status, backgroundCount: agent.backgroundCount ?? null,
  updatedAt: agent.updatedAt ?? null, archivedAt: agent.archivedAt ?? null, labels: agent.labels ?? {},
});

export class SilentJobs {
  private readonly watch = new JobWatch();

  /** One listing, with the connection that read it (`io`). Returns the agents it messaged. Never throws. */
  async observe(agents: readonly AgentRow[], io: SilentJobsIo, now = Date.now()): Promise<string[]> {
    const rows = agents.map(toJobRow);
    const due = this.watch.observe(rows, now);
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
        const unheard = drop.ended - accountedEnds(await io.tail(agentId), drop.since);
        if (unheard <= 0) continue;
        await io.send(agentId, silentJobsText(unheard), `silent-jobs:${agentId}:${drop.at}`);
        io.log(`silent-jobs ${agentId.slice(0, 8)} woke: ${unheard} unheard of ${drop.ended}`);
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
