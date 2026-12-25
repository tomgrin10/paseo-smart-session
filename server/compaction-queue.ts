/**
 * The compaction queue on disk (`compactions.json`): read, written and settled through one serializer.
 *
 * Kept apart from `governor.ts`, which starts its timer on import, so the rules that write here can
 * be tested against real files.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readCompactionEvents, type CompactionEvent } from "./compaction-events.ts";

import { cancelledError, confirmation, LEGACY_GONE, LOST_CAP_MS, retryRequest, retryVerdict, type Cancellation, type CompactionRequest, type RetryVerdict } from "../shared/governor.ts";
import { FULL_PROVIDERS } from "../shared/full.ts";
import { dataDir } from "./store.ts";

const queuePath = () => join(dataDir(), "compactions.json");

/** Read by Follow-up: whether Smart Session frees full conversations here, and whose (`server/full.ts`). */
let handles: { handlesFull: boolean; handlesFullFor: readonly string[] } = { handlesFull: false, handlesFullFor: [] };

let tail: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work);
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Fills in fields added after a row was written.
 *
 * The queue is validated against `CompactionRequestSchema` on its way out over the
 * RPC boundary, so a row from an older version missing a key would fail there
 * rather than here. Defaulting on read is the migration.
 */
function normalize(item: CompactionRequest): CompactionRequest {
  return {
    ...item,
    continueAfterCompaction: item.continueAfterCompaction ?? true,
    continuationMessage: item.continuationMessage ?? null,
    resumedAt: item.resumedAt ?? null,
    resumedVia: item.resumedVia ?? null,
    confirmedAt: item.confirmedAt ?? null,
    attempt: item.attempt ?? 0,
    retryOf: item.retryOf ?? null,
    retriedBy: item.retriedBy ?? null,
    cancelledAt: item.cancelledAt ?? null,
    cancelCause: item.cancelCause ?? null,
  };
}

interface QueueFile { version?: number; items?: CompactionRequest[]; handlesFull?: unknown; handlesFullFor?: unknown }

/**
 * The file as last parsed. It holds every compaction there was, and the ticks read it many times a minute though it
 * changes a few times an hour, so a file that still matches is not parsed again (`queue-parsed-once`).
 */
let last: { path: string; ino: number; size: number; mtimeMs: number; file: QueueFile } | null = null;

async function load(): Promise<QueueFile> {
  const path = queuePath();
  const handle = await open(path, "r");
  try {
    // One open file: its stat and its text describe the same inode, even mid-rename.
    const { ino, size, mtimeMs } = await handle.stat();
    if (last === null || last.path !== path || last.ino !== ino || last.size !== size || last.mtimeMs !== mtimeMs) {
      last = { path, ino, size, mtimeMs, file: JSON.parse(await handle.readFile("utf8")) as QueueFile };
    }
    return last.file;
  } finally {
    await handle.close();
  }
}

/** Callers change the rows they read, so each gets its own copy; only a row holding objects needs a deep one. */
const own = (item: CompactionRequest): CompactionRequest =>
  normalize(Object.values(item).some((value) => typeof value === "object" && value !== null) ? structuredClone(item) : item);

async function readAll(): Promise<CompactionRequest[]> {
  try {
    return ((await load()).items ?? []).map(own);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") console.error("[smart-session] could not read the compaction queue", String(error));
    return [];
  }
}

async function writeAll(items: CompactionRequest[]): Promise<void> {
  await mkdir(dataDir(), { recursive: true });
  const target = queuePath();
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify({ version: 1, ...handles, items }, null, 2), "utf8");
  await rename(temp, target);
}

export const queue = {
  list: (): Promise<CompactionRequest[]> => serialize(readAll),

  /** Says at the top of the file whether full conversations are handled; written only when it says something else. */
  announceFull: (on: boolean): Promise<void> =>
    serialize(async () => {
      handles = { handlesFull: on, handlesFullFor: on ? FULL_PROVIDERS : [] };
      let said: unknown = null;
      try {
        const file = await load();
        said = [file.handlesFull, file.handlesFullFor];
      } catch (error) {
        // A file that can't be read is left as it is: writing it would drop its rows.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
        if (!on) return;
      }
      if (JSON.stringify(said) !== JSON.stringify([handles.handlesFull, handles.handlesFullFor])) await writeAll(await readAll());
    }),

  /**
   * Queues an agent's request, or joins the one it already has waiting.
   *
   * Invariant: an agent has at most one undelivered (`pending`) request. A second ask while one waits (its own earlier
   * ask, or the retry `settleCancelled` queued after a cancel) updates that request with the newest reason, state
   * path and continuation, the agent's latest intent, and keeps its id, attempt and `retryOf`. Root cause it fixes
   * (2026-11-12): `add` always appended, so an agent that re-asked after a cancel had its retry and its new request
   * both delivered under a second apart, and the second `/compact` cancelled the first.
   */
  add: (input: {
    agentId: string;
    reason: string;
    statePath: string | null;
    continueAfterCompaction: boolean;
    continuationMessage: string | null;
    /** `idle-cache` for "Compact before the prompt cache expires"; absent for an agent's own request. */
    origin?: "idle-cache" | "last-resort" | "full";
    resend?: readonly string[];
    /** The last-resort line it was queued for. */
    line?: number;
  }): Promise<{ request: CompactionRequest; joined: boolean }> =>
    serialize(async () => {
      const items = await readAll();
      const waiting = items.find((item) => item.agentId === input.agentId && item.state === "pending");
      if (waiting !== undefined && input.origin === "full" && waiting.origin === undefined) {
        // The agent asked before it was full: its reason, state file and continuation stand.
        // Follow-up matches it to the failed turn by when it was made, so it counts as made now.
        Object.assign(waiting, { origin: "full", createdAt: new Date().toISOString(), resend: [...input.resend ?? []], continueAfterCompaction: waiting.continueAfterCompaction || input.continueAfterCompaction });
        await writeAll(items);
        return { request: waiting, joined: true };
      }
      if (waiting !== undefined) {
        Object.assign(waiting, {
          reason: input.reason,
          statePath: input.statePath,
          continueAfterCompaction: input.continueAfterCompaction,
          continuationMessage: input.continuationMessage,
        });
        // The agent's own ask outranks an idle-cache one: it is no longer the plugin's compaction.
        // A full conversation stays one: what it refused is still owed.
        if (input.origin === undefined && waiting.origin !== "full") delete waiting.origin;
        if (input.origin === "full") Object.assign(waiting, { origin: "full", createdAt: new Date().toISOString(), resend: [...input.resend ?? []] });
        await writeAll(items);
        return { request: waiting, joined: true };
      }
      const request: CompactionRequest = {
        id: randomUUID(),
        agentId: input.agentId,
        reason: input.reason,
        statePath: input.statePath,
        continueAfterCompaction: input.continueAfterCompaction,
        continuationMessage: input.continuationMessage,
        createdAt: new Date().toISOString(),
        state: "pending",
        settledAt: null,
        confirmedAt: null,
        error: null,
        preTokens: null,
        postTokens: null,
        resumedAt: null,
        resumedVia: null,
        attempt: 0,
        retryOf: null,
        retriedBy: null,
        cancelledAt: null,
        cancelCause: null,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.resend === undefined ? {} : { resend: [...input.resend] }),
        ...(input.line === undefined ? {} : { line: input.line }),
      };
      items.push(request);
      await writeAll(items);
      return { request, joined: false };
    }),

  update: (id: string, patch: Partial<CompactionRequest>): Promise<CompactionRequest | null> =>
    serialize(async () => {
      const items = await readAll();
      const found = items.find((item) => item.id === id);
      if (found === undefined) return null;
      Object.assign(found, patch);
      await writeAll(items);
      return found;
    }),

  /**
   * Settles a delivered `/compact` that Claude Code cancelled, and queues its retry when
   * `retryVerdict` says so, in one write.
   *
   * This is not the governor deciding to compact: the retry is the same request the agent made,
   * queued again because the session reported that none ran ("Compaction canceled."). Unlike a
   * send cut off by a restart (below), there is no doubt here about whether it ran.
   */
  settleCancelled: (id: string, cancel: Cancellation, now = Date.now()): Promise<{ verdict: RetryVerdict; retry: CompactionRequest | null } | null> =>
    serialize(async () => {
      const items = await readAll();
      const item = items.find((candidate) => candidate.id === id);
      if (item === undefined || item.state !== "sent" || item.cancelledAt !== null || confirmation(item) !== null) return null;
      const verdict = retryVerdict(items, item, cancel.cause, now);
      const retry = verdict === "retry" ? retryRequest(item, randomUUID(), new Date(now).toISOString()) : null;
      if (retry !== null) items.push(retry);
      Object.assign(item, { cancelledAt: cancel.at, cancelCause: cancel.cause, error: cancelledError(verdict), retriedBy: retry?.id ?? null });
      await writeAll(items);
      return { verdict, retry };
    }),

  /**
   * Re-queues, at startup, what a restart or a VM reset cost (`smart-session-owns-compaction`).
   *
   * - A send the restart cut off (`sending`): if the session recorded a compaction after the row was claimed, the
   *   `/compact` arrived and ran, and the row is settled as delivered and confirmed. Otherwise it goes back to `pending`
   *   with `recoveredAt`; the tick checks again before sending it (`recoveredLanded`), so a `/compact` that is still
   *   running after a plugin reload, or landed meanwhile, is never sent twice. After a VM reset no process survives to
   *   run it, so nothing ran and it must go again.
   * - A row an earlier version failed as gone (`LEGACY_GONE`) because the restart listed its session closed or not at
   *   all: back to `pending`, within `LOST_CAP_MS`, when it is the agent's newest row and no compaction followed it.
   *
   * Returns how many rows it changed.
   */
  recoverLost: (now = Date.now()): Promise<number> =>
    serialize(async () => {
      const items = await readAll();
      const events = await readCompactionEvents();
      let count = 0;
      const at = new Date(now).toISOString();
      for (const item of items) {
        const since = Date.parse(item.createdAt);
        const ran = compactedAfter(events, item.agentId, since);
        if (item.state === "sending") {
          Object.assign(item, ran !== null
            ? { state: "sent", settledAt: ran, confirmedAt: ran }
            : { state: "pending", recoveredAt: at });
          count += 1;
          continue;
        }
        if (item.state !== "failed" || item.error !== LEGACY_GONE || now - since > LOST_CAP_MS || ran !== null) continue;
        if (items.some((other) => other.agentId === item.agentId && other.id !== item.id && Date.parse(other.createdAt) > since)) continue;
        Object.assign(item, { state: "pending", error: null, settledAt: null, recoveredAt: at });
        count += 1;
      }
      if (count > 0) await writeAll(items);
      return count;
    }),
};

/** When the session's hooks recorded a compaction after `since`, or null. */
export function compactedAfter(events: readonly CompactionEvent[], agentId: string, since: number): string | null {
  const record = events.find((event) => event.agentId === agentId
    && (event.event === "PostCompact" || event.event === "SessionStart")
    && typeof event.at === "string" && Date.parse(event.at) >= since);
  return record === undefined ? null : (record.at as string);
}
