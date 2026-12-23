/**
 * Smart Compact's last resort: a session Smart Session manages is never left to hit the context wall.
 *
 * Invariant (`smart-session-owns-compaction`): a managed session's compactions are all Smart Session's, and none is
 * ever lost to a restart. A managed Claude session launches with Claude Code's auto-compact off
 * (`DISABLE_AUTO_COMPACT=1`, `server/session-mcp.ts`), so nothing mechanical compacts it any more. The agent is asked
 * at the two lines and may defer; past the last-resort line (`lastResortLine`) Smart Session queues the compaction
 * itself, with the agent's state file attached and its continuation on, and the tick delivers it when the turn ends,
 * like any request. A turn that runs on hits Claude Code's own block at the window less 3,000 tokens, which ends the
 * turn; the queued row then goes out.
 *
 * Which sessions are managed is a marker per agent, `managed/<agentId>.json`, written at session open when the launch
 * env turned auto-compact off and removed when it didn't. So the last resort covers exactly the processes that lost
 * Claude Code's own, whatever the agent's enrolment says later.
 *
 * Fed by the recorder's minute listing (`queueLastResort(agents)`), so it costs no daemon read of its own.
 */

import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentRow } from "./daemon.ts";
import { LAST_RESORT_COOLDOWN_MS, type CompactionRequest } from "../shared/governor.ts";
import { HELPER_LABEL } from "../shared/publish-as.ts";
import { lastResortLine } from "../shared/thresholds.ts";
import { queue } from "./compaction-queue.ts";
import { heldAgents } from "./idle-compact.ts";
import { readSettings, statePathFor } from "./settings.ts";
import { dataDir } from "./store.ts";

const markerPath = (agentId: string) => join(dataDir(), "managed", `${agentId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

/** Records whether this agent's current process runs without Claude Code's auto-compact. Never throws. */
export function markManaged(agentId: string, managed: boolean): void {
  try {
    if (!managed) {
      rmSync(markerPath(agentId), { force: true });
      return;
    }
    mkdirSync(join(dataDir(), "managed"), { recursive: true });
    writeFileSync(markerPath(agentId), JSON.stringify({ at: new Date().toISOString() }), "utf8");
  } catch (error) {
    console.error("[smart-session] could not record a managed session", String(error));
  }
}

export function isManaged(agentId: string): boolean {
  try {
    return statSync(markerPath(agentId)).isFile();
  } catch {
    return false;
  }
}

/** Why the last resort leaves this agent alone, or null when it compacts it. */
export function lastResortSkip(
  agent: AgentRow,
  input: { managed: boolean; held: boolean; requests: readonly CompactionRequest[]; line: number },
  now = Date.now(),
): string | null {
  if (!input.managed) return "not managed";
  if (agent.provider !== "claude") return "not Claude";
  if (agent.archivedAt) return "archived";
  if (agent.labels?.[HELPER_LABEL.key] !== undefined) return "publish helper";
  if (agent.usedTokens === null || agent.maxTokens === null || agent.maxTokens <= 0) return "no reading";
  if ((agent.usedTokens / agent.maxTokens) * 100 < input.line) return "below the line";
  if (input.held) return "held by Session Guard";
  const mine = input.requests.filter((row) => row.agentId === agent.id);
  if (mine.some((row) => row.state === "pending" || row.state === "sending")) return "already queued";
  // A /compact out recently, landed or not: it is the grader's and the retry rule's, not a second one's.
  if (mine.some((row) => now - Date.parse(row.settledAt ?? row.createdAt) < LAST_RESORT_COOLDOWN_MS)) return "compacted moments ago";
  return null;
}

/** Queues the last resort for each listed agent past its line. Returns the rows it queued. */
export async function queueLastResort(agents: readonly AgentRow[], now = Date.now()): Promise<CompactionRequest[]> {
  const candidates = agents.filter((agent) => isManaged(agent.id));
  if (candidates.length === 0) return [];
  const settings = await readSettings();
  if (!settings.enabled) return [];
  const requests = await queue.list();
  const held = await heldAgents();
  const queued: CompactionRequest[] = [];
  for (const agent of candidates) {
    const line = lastResortLine(settings.thresholds, agent.maxTokens ?? 0, settings.hardLimitPct);
    const skip = lastResortSkip(agent, { managed: true, held: held === "all" || held.has(agent.id), requests, line }, now);
    if (skip !== null) continue;
    const pct = Math.round(((agent.usedTokens as number) / (agent.maxTokens as number)) * 100);
    const { request } = await queue.add({
      agentId: agent.id,
      reason: `Context reached ${pct}% (${(agent.usedTokens as number).toLocaleString("en-US")} tokens), past Smart Compact's last-resort line at ${line}%, with no compaction of the session's own. Smart Session compacts it in place of Claude Code's auto-compact.`,
      statePath: statePathFor(agent.id),
      continueAfterCompaction: true,
      continuationMessage: null,
      origin: "last-resort",
    });
    console.log(`[smart-session] ${agent.id.slice(0, 8)} at ${pct}%, past the last-resort line (${line}%): compaction queued`);
    queued.push(request);
  }
  return queued;
}
