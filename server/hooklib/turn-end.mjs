/**
 * The `Stop` hook's record of a session's last turn end: `turn-ends/<agentId>.json`.
 *
 * "Compact before the prompt cache expires" (`shared/idle-compact.ts`) measures an idle spell from here. The cache
 * lives for its lifetime after the last request, and the last request of a turn ends with the turn, so the turn end is
 * the moment the cache starts to age. Kept on disk, so a plugin reload re-derives the moment rather than restarting a
 * timer. Written on every turn end whatever the settings say (a few bytes; the setting may be turned on later), never
 * for a subagent or a publish helper, and never fails the turn.
 *
 * The cache lifetime is read from the last assistant message's `usage.cache_creation`: tokens written to a 1-hour
 * cache mean 1 hour. A turn that wrote none keeps what the previous record said.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pluginDir } from "./pointer.mjs";
import { readTail } from "./context.mjs";

const TAIL_BYTES = 256 * 1024;

const safeId = (id) => id.replace(/[^A-Za-z0-9_-]/g, "_");

export function turnEndPath(agentId) {
  return join(pluginDir(), "turn-ends", `${safeId(agentId)}.json`);
}

/** The newest main-thread assistant usage in the transcript: its size and its cache lifetime. */
export function lastUsage(transcriptPath) {
  if (typeof transcriptPath !== "string") return null;
  const text = readTail(transcriptPath, TAIL_BYTES);
  if (text === null) return null;
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined || !line.includes('"usage"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "assistant" || entry.isSidechain === true) continue;
    const usage = entry.message?.usage;
    if (usage === undefined || usage === null) continue;
    const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
    const creation = usage.cache_creation ?? {};
    const cacheTtl = (creation.ephemeral_1h_input_tokens ?? 0) > 0 ? "1h" : (creation.ephemeral_5m_input_tokens ?? 0) > 0 ? "5m" : null;
    return { tokens, cacheTtl };
  }
  return null;
}

export function readTurnEnd(agentId) {
  try {
    const raw = JSON.parse(readFileSync(turnEndPath(agentId), "utf8"));
    if (typeof raw?.at !== "string") return null;
    return {
      at: raw.at,
      cacheTtl: raw.cacheTtl === "1h" || raw.cacheTtl === "5m" ? raw.cacheTtl : null,
      background: raw.background === true,
      tokens: typeof raw.tokens === "number" ? raw.tokens : null,
    };
  } catch {
    return null;
  }
}

/** Records this turn end for the calling Paseo agent. `event` is the `Stop` payload. Never throws. */
export function recordTurnEnd(event, { env = process.env, now = Date.now() } = {}) {
  try {
    const agentId = env.PASEO_AGENT_ID;
    if (typeof agentId !== "string" || agentId === "") return;
    if (event?.agent_id !== undefined && event?.agent_id !== null) return;
    const usage = lastUsage(event?.transcript_path);
    const previous = readTurnEnd(agentId);
    const record = {
      at: new Date(now).toISOString(),
      cacheTtl: usage?.cacheTtl ?? previous?.cacheTtl ?? null,
      background: Array.isArray(event?.background_tasks) && event.background_tasks.length > 0,
      tokens: usage?.tokens ?? null,
    };
    const path = turnEndPath(agentId);
    mkdirSync(join(pluginDir(), "turn-ends"), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record), "utf8");
    renameSync(temp, path);
  } catch {
    // Bookkeeping must never break the turn it is describing.
  }
}
