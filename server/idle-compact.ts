/**
 * "Compact before the prompt cache expires": what the governor tick reads to apply `shared/idle-compact.ts`.
 *
 * Everything comes from disk or the daemon's agent listing each tick: the `Stop` hook's turn-end record, the queue,
 * Session Guard's holds, enrolment and the state file's age. Nothing is remembered in memory, so a plugin reload
 * re-arms it exactly where it was. A due agent gets an ordinary queue row (`origin: "idle-cache"`, no continuation),
 * which the tick then delivers through the same path as an agent's own request.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type { AgentRow } from "./daemon.ts";
import type { CompactionRequest } from "../shared/governor.ts";
import { idleReason, idleVerdict, IDLE_LAST_CHANCE_MS, IDLE_MARGIN_MS, LIFETIME_MS, lifetimeMs, type IdleCompactSettings, type TurnEnd } from "../shared/idle-compact.ts";
import { readTurnEnd } from "./hooklib/turn-end.mjs";
import { queue } from "./compaction-queue.ts";
import { dataDir } from "./store.ts";
import { listEnrolment, statePathFor, stateWrittenAt } from "./settings.ts";
import { guardDataDir, Store } from "./guard/store.ts";
import { isPending } from "../shared/guard/policy.ts";

/** Agent ids (file names) whose last turn end falls inside some lifetime's firing window, before any daemon call. */
export async function dueTurnEnds(settings: IdleCompactSettings, now = Date.now()): Promise<Map<string, TurnEnd>> {
  const due = new Map<string, TurnEnd>();
  if (!settings.enabled) return due;
  let names: string[];
  try {
    names = await readdir(join(dataDir(), "turn-ends"));
  } catch {
    return due;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const agentId = name.slice(0, -".json".length);
    const turnEnd = readTurnEnd(agentId);
    if (turnEnd === null || turnEnd.background) continue;
    const idle = now - Date.parse(turnEnd.at);
    const lifetime = lifetimeMs(settings.cacheLifetime, turnEnd);
    if (idle >= lifetime - IDLE_MARGIN_MS && idle <= lifetime - IDLE_LAST_CHANCE_MS) due.set(agentId, turnEnd);
  }
  return due;
}

/** Agents Session Guard holds now. Unreadable state holds everyone: never compact a session that may be held. */
export async function heldAgents(): Promise<Set<string> | "all"> {
  try {
    const state = await new Store(guardDataDir()).read();
    return new Set(state.pauses.filter((pause) => pause.settledAt === null && isPending(pause)).map((pause) => pause.agentId));
  } catch {
    return "all";
  }
}

/**
 * Queues an idle-cache compaction for each due agent the rule allows. Returns the rows it queued, for the tick to
 * deliver in the same pass. `grading` is the tick's in-memory set of delivered, unsettled `/compact`s.
 */
export async function queueIdleCompactions(input: {
  settings: IdleCompactSettings;
  freshStateMinutes: number;
  agents: ReadonlyMap<string, AgentRow>;
  requests: readonly CompactionRequest[];
  grading: ReadonlySet<string>;
  due: ReadonlyMap<string, TurnEnd>;
  now?: number;
}): Promise<CompactionRequest[]> {
  const now = input.now ?? Date.now();
  if (input.due.size === 0) return [];
  const held = await heldAgents();
  const enrolled = new Set((await listEnrolment()).filter((row) => row.enrolled).map((row) => row.agentId));
  const queued: CompactionRequest[] = [];
  for (const [agentId, turnEnd] of input.due) {
    const agent = input.agents.get(agentId);
    if (agent === undefined) continue;
    const verdict = idleVerdict(input.settings, {
      agent,
      turnEnd,
      requests: input.requests.filter((row) => row.agentId === agentId),
      grading: input.grading.has(agentId),
      held: held === "all" || held.has(agentId),
      enrolled: enrolled.has(agentId),
      stateWrittenAt: stateWrittenAt(agentId),
      freshStateMinutes: input.freshStateMinutes,
    }, now);
    if (!verdict.fire) continue;
    const { request } = await queue.add({
      agentId,
      reason: idleReason(verdict),
      statePath: statePathFor(agentId),
      continueAfterCompaction: false,
      continuationMessage: null,
      origin: "idle-cache",
    });
    console.log(`[smart-session] ${agentId.slice(0, 8)} idle ${Math.round(verdict.idleMs / 1000)} s at ${verdict.tokens} tokens: compacting before its ${verdict.lifetimeMs >= LIFETIME_MS["1h"] ? "1 h" : "5 min"} prompt cache expires`);
    queued.push(request);
  }
  return queued;
}
