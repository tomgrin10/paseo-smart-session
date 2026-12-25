/** Writes one session's own compact lines, and forgets those of deleted agents. Reading is `hooklib/own-lines.mjs`. */

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";

import type { DaemonClient } from "./daemon.ts";
import { ledgerPath } from "./hooklib/asks.mjs";
import { ownLinesIn, ownLinesPath, readLinesFile, type LinesEntry } from "./hooklib/own-lines.mjs";
import type { Settings } from "./settings.ts";
import { dataDir } from "./store.ts";
import { enrolmentKey } from "../shared/governor.ts";
import { linesFor, ownLinesProblem, type OwnLines, type SessionLines } from "../shared/session-lines.mjs";

/** One session's lines as everything on the server uses them. */
export function sessionLines(agentId: string, maxTokens: number, settings: Pick<Settings, "thresholds" | "hardLimitPct">, file = readLinesFile()): SessionLines {
  return linesFor({ thresholds: settings.thresholds, hardLimitPct: settings.hardLimitPct, maxTokens, own: ownLinesIn(file, agentId) });
}

/** When a person last changed this session's lines, or null when nobody did. */
export function linesChangedAt(agentId: string): string | null {
  const file = readLinesFile();
  return file !== null && Object.hasOwn(file, agentId) ? file[agentId]!.at ?? null : null;
}

/** Every session's own lines, by the pill's key. */
export function listOwnLines(): Record<string, OwnLines> {
  const file = readLinesFile() ?? {};
  return Object.fromEntries(Object.keys(file).flatMap((id) => { const own = ownLinesIn(file, id); return own === null ? [] : [[enrolmentKey(id), own]]; }));
}

let tail: Promise<unknown> = Promise.resolve();
/** One writer at a time over the shared file; `change` returns false when there is nothing to write. */
function edit(change: (file: Record<string, LinesEntry>) => boolean): Promise<void> {
  const next = tail.then(async () => {
    const file: Record<string, LinesEntry> = { ...(readLinesFile() ?? {}) };
    if (!change(file)) return;
    await mkdir(dataDir(), { recursive: true });
    const temp = `${ownLinesPath()}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(file, null, 2), "utf8");
    await rename(temp, ownLinesPath());
  });
  tail = next.catch(() => undefined);
  return next;
}

/**
 * Sets one session's own lines; null goes back to the defaults. Throws what is wrong with them.
 *
 * What was asked at the old lines says nothing about the new ones, so the ask ledger goes: a session past its new line
 * is asked at its next turn end, one below it not until it gets there. A compaction the last resort queued for an old,
 * lower line is dropped by the tick (`LINE_MOVED`); one the agent or a person asked for still goes out.
 */
export async function setOwnLines(agentId: string, own: OwnLines | null, maxTokens: number | null, settings: Pick<Settings, "thresholds" | "hardLimitPct">, now = Date.now()): Promise<void> {
  if (own !== null) {
    // No reading yet: the largest window's limit; a smaller one lowers the lines by itself (`linesFor`).
    const problem = ownLinesProblem(own, linesFor({ ...settings, maxTokens: maxTokens ?? 1_000_000 }).hard);
    if (problem !== null) throw new Error(problem);
  }
  let changed = false;
  await edit((file) => {
    if (JSON.stringify(ownLinesIn(file, agentId)) === JSON.stringify(own)) return false;
    file[agentId] = { ...(own ?? {}), at: new Date(now).toISOString() };
    return changed = true;
  });
  const asks = ledgerPath(null, agentId);
  if (changed && asks !== null) await rm(asks, { force: true });
}

const SWEEP_MS = 24 * 3_600_000;
let sweptAt = 0;

/**
 * An agent's lines go with the agent. Once a day, the few agents with an entry are looked up, archived ones included
 * (they keep theirs); one Paseo hasn't known on two looks a day apart is deleted, not just not back after a restart.
 */
export async function sweepSessionLines(client: Pick<DaemonClient, "fetchAgent">, now = Date.now()): Promise<void> {
  if (now - sweptAt < SWEEP_MS || client.fetchAgent === undefined) return;
  const ids = Object.keys(readLinesFile() ?? {});
  sweptAt = now;
  if (ids.length === 0) return;
  const known = new Map<string, boolean>();
  for (const id of ids) {
    try {
      known.set(id, ((await client.fetchAgent(id)) as { agent?: unknown } | null)?.agent != null);
    } catch {
      // No answer is no evidence.
    }
  }
  await edit((file: Record<string, LinesEntry>) => {
    let changed = false;
    for (const [id, here] of known) {
      const entry = file[id];
      if (entry === undefined) continue;
      const missing = entry.missingSince === undefined ? null : Date.parse(entry.missingSince);
      if (here && missing === null) continue;
      if (here) { const { missingSince: _gone, ...rest } = entry; file[id] = rest; }
      else if (missing === null) file[id] = { ...entry, missingSince: new Date(now).toISOString() };
      else if (now - missing >= SWEEP_MS) delete file[id];
      else continue;
      changed = true;
    }
    return changed;
  });
}
