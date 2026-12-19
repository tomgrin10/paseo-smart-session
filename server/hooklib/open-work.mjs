/**
 * `open-tasks-survive-compaction`: Follow-up's record of an agent's open work, around a compaction.
 *
 * The summary a compaction writes is a cache; Follow-up's task list is the record. So the post-compaction pointer
 * adds the open tasks the agent owns or is linked to (one read, `follow.agent-open-work`), and `request_compaction`
 * names the developer turns that have no task yet, as advice. Without Follow-up, on a failed read, or with
 * `compactionTasks` off, nothing changes. Dependency-free, like the hooks: the daemon client loads only when a
 * compaction actually needs it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pluginDir } from "./pointer.mjs";

export const FOLLOW_UP = "follow-up";
export const OPEN_WORK_METHOD = "follow.agent-open-work";
/** The pointer's task block, at most (the read itself caps tasks at 12 and titles at 80 characters). */
export const OPEN_WORK_MAX_BYTES = 1536;
/** A compaction must not wait on another plugin: past this the pointer goes out without the block. */
export const OPEN_WORK_TIMEOUT_MS = 3000;

/** `compactionTasks` in settings.json; absent means on. */
export function compactionTasksOn() {
  try {
    return JSON.parse(readFileSync(join(pluginDir(), "settings.json"), "utf8")).compactionTasks !== false;
  } catch {
    return true;
  }
}

const str = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const bytes = (text) => Buffer.byteLength(text, "utf8");

/** Another plugin's answer, checked field by field; null when it carries nothing usable. */
export function readOpenWork(value) {
  if (value === null || typeof value !== "object") return null;
  const tasks = Array.isArray(value.tasks)
    ? value.tasks.filter((t) => t && typeof t === "object" && str(t.id, 12) !== "").map((t) => ({ id: str(t.id, 12), title: str(t.title, 120), status: str(t.status, 12) }))
    : null;
  const undisposed = Array.isArray(value.undisposed)
    ? value.undisposed.filter((u) => u && typeof u === "object" && str(u.turn, 8) !== "").map((u) => ({ turn: str(u.turn, 8), at: str(u.at, 40), words: str(u.words, 160) }))
    : [];
  if (tasks === null) return null;
  const more = Number.isInteger(value.more) && value.more > 0 ? value.more : 0;
  return { tasks, more, undisposed };
}

/**
 * The pointer's block: the agent's open Follow-up tasks, within `OPEN_WORK_MAX_BYTES`. Lines that would pass the cap
 * fold into the count. Null when there is nothing to list.
 */
export function openTasksBlock(value) {
  const work = readOpenWork(value);
  if (work === null || work.tasks.length === 0) return null;
  const lead = "Open Follow-up tasks you own or are linked to. Follow-up's task list is the record; the summary above is not, so carry these on:";
  const tail = (n) => (n > 0 ? `- and ${n} more (workspace_status lists them all)` : null);
  const lines = [];
  let hidden = work.more;
  for (const [index, task] of work.tasks.entries()) {
    const line = `- ${task.id} ${task.status}: ${task.title}`;
    const rest = work.tasks.length - index - 1 + work.more;
    const candidate = [lead, ...lines, line, tail(rest)].filter(Boolean).join("\n");
    if (bytes(candidate) > OPEN_WORK_MAX_BYTES) {
      hidden = work.tasks.length - index + work.more;
      break;
    }
    lines.push(line);
  }
  if (lines.length === 0) return null;
  return [lead, ...lines, tail(hidden)].filter(Boolean).join("\n");
}

/** The reply lines for developer turns with no task: advice, never a refusal. Empty for none. */
export function undisposedLines(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  const one = turns.length === 1;
  return [
    "",
    `${one ? "A developer request" : `${turns.length} developer requests`} from before this compaction ${one ? "has" : "have"} no Follow-up task yet. Before this turn ends, record each as a task (update_obligation with fromTurn), or mark it answered (sync_workspace answered: "<turn>") if it was done in its turn. The compaction still goes out when the turn ends; these are not named again.`,
    ...turns.map((t) => `- ${t.turn}${t.at ? ` (${t.at.slice(0, 16).replace("T", " ")})` : ""}: ${t.words || "(no words kept)"}`),
  ];
}

/**
 * The hook side's one read: Follow-up's answer, or null without it (not installed, an older version, no daemon, a
 * timeout, an error). Never throws.
 */
export async function fetchOpenWork(agentId) {
  if (typeof agentId !== "string" || agentId === "") return null;
  let timer;
  try {
    const { callPlugin } = await import("./daemon.mjs");
    const call = callPlugin(OPEN_WORK_METHOD, { agentId }, FOLLOW_UP);
    call.catch(() => undefined);
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), OPEN_WORK_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([call, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
