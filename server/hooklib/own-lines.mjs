/**
 * The lines a person set for one session: `session-lines.json`, `{ <agentId>: { compact, now, at } }`.
 *
 * Kept by agent id, so they outlive a compaction, a plugin update, a Paseo restart, an account move and unarchiving.
 * One small file, read by every tool call's hook and by the server through this same function; what the numbers mean is
 * `linesFor` (`shared/session-lines.mjs`). `at` is when they last changed: a session is asked at its new lines before
 * the last resort may compact it. Back on the defaults, an entry keeps only its `at`.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pluginDir } from "./pointer.mjs";

export const ownLinesPath = () => join(pluginDir(), "session-lines.json");

/** The file as it is, or null when there is none or it can't be read. */
export function readLinesFile() {
  try {
    const raw = JSON.parse(readFileSync(ownLinesPath(), "utf8"));
    return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** One entry's own lines, or null when the session uses the defaults. */
export function ownLinesIn(file, agentId) {
  const entry = file !== null && Object.hasOwn(file, agentId) ? file[agentId] : null;
  if (typeof entry?.compact !== "number") return null;
  return { compact: entry.compact, now: typeof entry.now === "number" ? entry.now : null };
}

export function ownLinesOf(agentId) {
  return typeof agentId === "string" && agentId !== "" ? ownLinesIn(readLinesFile(), agentId) : null;
}
