// `no-pending-item-lives-only-in-a-summary`, the server half: when an agent asks for a compaction, the pending items of
// its last summary (recorded by the PostCompact hook, `server/hooklib/summary-items.mjs`) that map to no state-file
// line and no Follow-up task are listed once in `request_compaction`'s reply, so the agent records or drops each
// before the summary that carries them is replaced.

import { readFileSync } from "node:fs";

import { PluginUnreachableError, pluginCaller, type CallPlugin } from "./call-plugin/index.ts";
import { withDaemon } from "./daemon.ts";
import { markSurfaced, readSummaryItems, unmappedItems } from "./hooklib/summary-items.mjs";
import { compactionTasksOn, FOLLOW_UP, OPEN_WORK_METHOD, readOpenWork } from "./hooklib/open-work.mjs";

export interface UnmappedItem {
  text: string;
  group: string | null;
}

/** Follow-up's tasks are read through its RPC only, never its files; without it the state file alone counts. */
export const followUpCaller: CallPlugin = pluginCaller((plugin, method, input) =>
  withDaemon(async (client) => {
    if (!client.invokePluginRpc) throw new PluginUnreachableError("Plugin runtime API is unavailable.");
    return client.invokePluginRpc(plugin, method, input);
  }),
);

function linesOf(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

/** The state file's archive, as `archivePath` in `server/hooklib/state.mjs` names it. */
const archivePathOf = (path: string): string => (/\.md$/.test(path) ? path.replace(/\.md$/, ".archive.md") : `${path}.archive.md`);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Each Follow-up task (id, title, ask, evidence) and question (id, title) as one line, any status. */
export function followUpPlaces(value: unknown): string[] {
  const record = (value ?? {}) as { obligations?: unknown; questions?: unknown };
  const rows = [
    ...(Array.isArray(record.obligations) ? record.obligations : []),
    ...(Array.isArray(record.questions) ? record.questions : []),
  ] as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    if (row === null || typeof row !== "object") return [];
    return [`${str(row.id)} ${str(row.title)}`, str(row.ask), str(row.evidence)].filter((line) => line.trim() !== "");
  });
}

/**
 * The items to show this agent now, at most `MAX_LISTED`, each marked as shown so it is never listed again. Never
 * throws: a failure here must not cost the compaction the agent asked for.
 */
export async function unmappedForRequest(agentId: string, statePath: string | null, callPlugin: CallPlugin | undefined = followUpCaller): Promise<UnmappedItem[]> {
  try {
    const places: string[] = [];
    if (statePath !== null) places.push(...linesOf(statePath), ...linesOf(archivePathOf(statePath)));
    if (callPlugin !== undefined) {
      const answer = await callPlugin("follow-up", "follow.agent-status", { agentId });
      if (answer.status === "ok") places.push(...followUpPlaces(answer.value));
    }
    const items = unmappedItems(agentId, places);
    markSurfaced(agentId, items.map((item) => item.key));
    return items.map(({ text, group }) => ({ text, group }));
  } catch {
    return [];
  }
}

export interface UndisposedTurn {
  turn: string;
  at: string;
  words: string;
}

/**
 * `open-tasks-survive-compaction`, the request half: the developer turns Follow-up has no task or answer for, each
 * named once (marked surfaced under `turn:<id>@<at>` beside the summary items), so the agent records them before the
 * compaction. Advice only: nothing here holds the request. Only an `ok` answer counts; `absent`/`unknown` (no
 * Follow-up, an older one, no connection) or `compactionTasks` off is none. Never throws.
 */
export async function undisposedForRequest(agentId: string, callPlugin: CallPlugin | undefined = followUpCaller): Promise<UndisposedTurn[]> {
  try {
    if (callPlugin === undefined || !compactionTasksOn()) return [];
    const answer = await callPlugin(FOLLOW_UP, OPEN_WORK_METHOD, { agentId });
    if (answer.status !== "ok") return [];
    const turns = readOpenWork(answer.value)?.undisposed ?? [];
    const shown = new Set(readSummaryItems(agentId).surfaced);
    const fresh = turns.filter((turn) => !shown.has(`turn:${turn.turn}@${turn.at}`));
    markSurfaced(agentId, fresh.map((turn) => `turn:${turn.turn}@${turn.at}`));
    return fresh;
  } catch {
    return [];
  }
}
