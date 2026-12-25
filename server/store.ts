/**
 * Append-only logs under `$PASEO_HOME/plugin-data/smart-session/`.
 *
 * Plan-usage history exists nowhere else — not in Claude Code, not in Paseo — so
 * these files are the only copy. That shapes every choice here: append rather than
 * rewrite, one line per observation, never rewrite a line once written, and read
 * back defensively so one corrupt line cannot cost a month of history.
 */

import { existsSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { appendFile, mkdir, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { effectiveAt, type UsageSample } from "../shared/usage.ts";

const DATA_DIRECTORY = "smart-session";
const LEGACY_DATA_DIRECTORY = "super-session";
const migratedHomes = new Set<string>();

/**
 * Move the pre-v0.2 data directory before any new file is opened.
 *
 * The two directories are siblings on the same filesystem, so rename is atomic.
 * An empty destination can be left behind by an eager hook and is safe to remove;
 * a non-empty destination is never merged because guessing between two histories
 * would risk duplicating or overwriting the only plan-usage record.
 */
export function migrateLegacyData(home: string): void {
  const parent = join(home, "plugin-data");
  const legacy = join(parent, LEGACY_DATA_DIRECTORY);
  const current = join(parent, DATA_DIRECTORY);
  if (!existsSync(legacy)) return;

  try {
    if (existsSync(current)) {
      if (readdirSync(current).length > 0) {
        console.error(
          `[smart-session] both ${legacy} and ${current} contain data; leaving both untouched`,
        );
        return;
      }
      rmdirSync(current);
    }
    renameSync(legacy, current);
    console.log(`[smart-session] migrated plugin data from ${legacy} to ${current}`);
  } catch (error) {
    console.error(`[smart-session] could not migrate ${legacy} to ${current}`, String(error));
  }
}

export function dataDir(): string {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  if (!migratedHomes.has(home)) {
    migrateLegacyData(home);
    migratedHomes.add(home);
  }
  // A fixed folder name, deliberately decoupled from the install id: a second
  // install under `--id something-else` must not start a second history.
  return join(home, "plugin-data", DATA_DIRECTORY);
}

/** A per-agent context-window reading. */
export interface ContextSample {
  readonly at: string;
  readonly agentId: string;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly costUsd: number | null;
  readonly provider: string;
  readonly model: string | null;
  readonly status: string;
  readonly title: string | null;
}

/**
 * One ZeroSub account's reading, as ZeroSub took it (`usage.json`), kept so each
 * account gets a pace and a forecast. Shaped like a usage sample, so the same block
 * logic reads it, plus the account it belongs to: ZeroSub's id, never an email.
 */
export interface AccountSample extends Omit<UsageSample, "src"> {
  readonly src: "zerosub";
  readonly accountId: string;
  readonly family: "claude" | "codex";
}

/**
 * The account-use logs (`shared/account-log.ts`): where agents run, Session Guard holds,
 * ZeroSub moves, and each account's credits. Same rules as the others.
 */
export type AccountLogKind = "placement" | "holds" | "moves" | "credits";

type LogKind = "usage" | "context" | "accounts" | AccountLogKind;

/** Monthly files: small enough to read whole, coarse enough to stay few. */
function logPath(kind: LogKind, at: string): string {
  return join(dataDir(), `${kind}-${at.slice(0, 7)}.jsonl`);
}

/**
 * One writer at a time.
 *
 * The poll tick, the file watcher and any RPC handler share one process, and two
 * concurrent appends can interleave a partial line.
 */
let tail: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work);
  // Keep the chain alive even when a caller rejects.
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function append(kind: LogKind, at: string, row: unknown): Promise<void> {
  await serialize(async () => {
    await mkdir(dataDir(), { recursive: true });
    await appendFile(logPath(kind, at), `${JSON.stringify(row)}\n`, "utf8");
  });
}

export async function appendUsage(sample: UsageSample): Promise<void> {
  await append("usage", sample.at, sample);
}

export async function appendContext(sample: ContextSample): Promise<void> {
  await append("context", sample.at, sample);
}

export async function appendAccount(sample: AccountSample): Promise<void> {
  await append("accounts", sample.at, sample);
}

/** One row onto an account-use log, in the month of its `at`. */
export async function appendAccountLog(kind: AccountLogKind, row: { readonly at: string }): Promise<void> {
  await append(kind, row.at, row);
}

/**
 * An account-use log read back: rows without a string `at`, or not objects, are skipped
 * (a future shape, a hand edit), never thrown on.
 */
export async function readAccountLog<T extends { at: string }>(kind: AccountLogKind, options: { sinceMs?: number } = {}): Promise<T[]> {
  const since = options.sinceMs ?? null;
  const { rows, times } = await readLogTimed<T>(kind, since);
  return rows.filter((row, i) => typeof row === "object" && row !== null && typeof row.at === "string" && Number.isFinite(times[i])
    && (since === null || times[i]! >= since));
}

/**
 * A month file as last parsed, so a read costs only the lines appended since.
 *
 * Every view reads two weeks or more of history, and several clients poll them: parsing
 * the whole month on each read was most of the plugin's idle CPU (2026-12: ~20 MB of
 * JSON every ten seconds). The files are append-only, so a file whose inode is the same
 * and that has only grown is read from where the last read stopped. Anything else (a new
 * inode, a shrink, the same size with a new mtime) is read whole again.
 */
interface ParsedFile {
  readonly ino: number;
  /** Bytes up to and including the last newline already parsed. */
  offset: number;
  /** mtime when `offset` was the file's size; a change at the same size means a rewrite. */
  mtimeMs: number;
  /** When a read last used it; idle files are dropped (`forgetIdleFiles`). */
  usedAt: number;
  readonly rows: unknown[];
  /** `Date.parse(row.at)` for each row, parsed once. */
  readonly times: number[];
  skipped: number;
}

const parsedFiles = new Map<string, ParsedFile>();
/** Torn lines already said, per file: every view reads these files, and a torn line stays (2026-12-25: 700 lines an hour). */
const toldSkipped = new Map<string, number>();
/** One refresh per file at a time, so two readers never append the same tail twice. */
const refreshing = new Map<string, Promise<ParsedFile>>();

function rowTime(row: unknown): number {
  return typeof row === "object" && row !== null ? Date.parse((row as { at?: unknown }).at as string) : Number.NaN;
}

function parseLines(text: string, into: ParsedFile): void {
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const row = JSON.parse(line) as unknown;
      into.rows.push(row);
      into.times.push(rowTime(row));
    } catch {
      into.skipped += 1;
    }
  }
}

/**
 * The file's complete lines, parsed, and its unterminated last line, if any. That line is
 * a write in progress or a crash mid-append: it is parsed on every read (as before) but never
 * kept, so the rest of it is picked up once it lands.
 */
async function refreshFile(path: string): Promise<{ file: ParsedFile; tail: string }> {
  let tail = "";
  const update = async (): Promise<ParsedFile> => {
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      let file = parsedFiles.get(path);
      const appendedOnly = file !== undefined && file.ino === info.ino && info.size >= file.offset
        && (info.size > file.offset || info.mtimeMs === file.mtimeMs);
      if (file === undefined || !appendedOnly) {
        file = { ino: info.ino, offset: 0, mtimeMs: info.mtimeMs, usedAt: 0, rows: [], times: [], skipped: 0 };
        parsedFiles.set(path, file);
      }
      const length = info.size - file.offset;
      if (length > 0) {
        const buffer = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await handle.read(buffer, read, length - read, file.offset + read);
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        const chunk = buffer.subarray(0, read);
        // A newline byte never sits inside a multi-byte character, so this cut is safe.
        const cut = chunk.lastIndexOf(0x0a) + 1;
        if (cut > 0) {
          parseLines(chunk.toString("utf8", 0, cut), file);
          file.offset += cut;
        }
        tail = chunk.toString("utf8", cut);
      }
      file.mtimeMs = info.mtimeMs;
      file.usedAt = Date.now();
      return file;
    } catch (error) {
      parsedFiles.delete(path);
      throw error;
    } finally {
      await handle.close();
    }
  };
  const previous = refreshing.get(path);
  const work = previous === undefined ? update() : previous.then(update, update);
  refreshing.set(path, work);
  try {
    return { file: await work, tail };
  } finally {
    if (refreshing.get(path) === work) refreshing.delete(path);
  }
}

/** Month files no read has asked for in a while (last month's, once the views have moved past it). */
const PARSED_IDLE_MS = 15 * 60_000;

function forgetIdleFiles(now: number): void {
  for (const [path, file] of parsedFiles) if (now - file.usedAt > PARSED_IDLE_MS && !refreshing.has(path)) parsedFiles.delete(path);
}

/**
 * Reads a log back.
 *
 * A truncated last line (a crash mid-append) or a line from a future schema is
 * skipped rather than thrown on: partial history beats no history, and this is the
 * only copy. Rows are shared with the parse cache: read them, never change them.
 */
async function readLogTimed<T>(kind: LogKind, sinceMs: number | null): Promise<{ rows: T[]; times: number[] }> {
  let names: string[];
  try {
    names = (await readdir(dataDir())).filter((name) => name.startsWith(`${kind}-`) && name.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[smart-session] could not list the data directory", String(error));
    }
    return { rows: [], times: [] };
  }
  names.sort();

  if (sinceMs !== null) {
    // Month files are named by their month, so anything older than the month
    // containing `since` cannot hold a row we want.
    const floor = `${kind}-${new Date(sinceMs).toISOString().slice(0, 7)}.jsonl`;
    // eslint-disable-next-line no-param-reassign
    names = names.filter((name) => name >= floor);
  }

  const rows: T[] = [];
  const times: number[] = [];
  for (const name of names) {
    let read: Awaited<ReturnType<typeof refreshFile>>;
    try {
      read = await refreshFile(join(dataDir(), name));
    } catch (error) {
      console.error(`[smart-session] could not read ${name}`, String(error));
      continue;
    }
    const { file, tail } = read;
    for (let i = 0; i < file.rows.length; i += 1) {
      rows.push(file.rows[i] as T);
      times.push(file.times[i]!);
    }
    if (file.skipped !== (toldSkipped.get(name) ?? 0)) {
      toldSkipped.set(name, file.skipped);
      if (file.skipped > 0) console.error(`[smart-session] skipped ${file.skipped} unparseable line(s) in ${name}`);
    }
    if (tail !== "") {
      try {
        const row = JSON.parse(tail) as T;
        rows.push(row);
        times.push(rowTime(row));
      } catch { /* A write in progress. */ }
    }
  }
  forgetIdleFiles(Date.now());
  return { rows, times };
}

async function readLog<T>(kind: LogKind, sinceMs: number | null): Promise<T[]> {
  return (await readLogTimed<T>(kind, sinceMs)).rows;
}

/** A log's rows at or after `sinceMs` (all of them when null), compared by their parsed `at`. */
async function readSince<T>(kind: LogKind, sinceMs: number | null): Promise<T[]> {
  if (sinceMs === null) return readLog<T>(kind, null);
  const { rows, times } = await readLogTimed<T>(kind, sinceMs);
  return rows.filter((_, i) => times[i]! >= sinceMs);
}

export async function readUsage(options: { sinceMs?: number } = {}): Promise<UsageSample[]> {
  return readSince<UsageSample>("usage", options.sinceMs ?? null);
}

export async function readAccounts(options: { sinceMs?: number } = {}): Promise<AccountSample[]> {
  // Defensive: a row from a future shape, or a hand-edited one, is skipped, not thrown on.
  return (await readSince<AccountSample>("accounts", options.sinceMs ?? null))
    .filter((row) => typeof row?.accountId === "string" && typeof row.at === "string" && typeof row.windows === "object" && row.windows !== null);
}

export async function readContext(options: { sinceMs?: number } = {}): Promise<ContextSample[]> {
  return readSince<ContextSample>("context", options.sinceMs ?? null);
}

/**
 * The newest usage reading on record, for the freshness gate.
 *
 * Held in memory after the first read: the gate runs on every tick, and re-reading
 * a month of history sixty times an hour to answer it would be absurd.
 */
let newestCache: { value: UsageSample | null } | null = null;

export async function newestUsage(): Promise<UsageSample | null> {
  if (newestCache !== null) return newestCache.value;
  const rows = await readUsage({ sinceMs: Date.now() - 45 * 24 * 60 * 60 * 1000 });
  const newest = rows.length === 0 ? null : rows[rows.length - 1]!;
  newestCache = { value: newest };
  return newest;
}

export function noteNewestUsage(sample: UsageSample): void {
  newestCache = { value: sample };
}

/**
 * The newest reading that passed the acceptance gate, whether or not it was written.
 *
 * Most readings are refused by `isWorthRecording` only because nothing moved, so the
 * newest *line* can be minutes older than the newest *fact*. Session Guard wants the
 * fact — a fresh report below its threshold is what confirms a reset.
 */
let latestAccepted: UsageSample | null = null;

export function noteAcceptedReading(sample: UsageSample): void {
  if (latestAccepted === null || Date.parse(effectiveAt(sample)) >= Date.parse(effectiveAt(latestAccepted))) {
    latestAccepted = sample;
  }
}

/** The freshest Claude plan-usage reading this process knows of, recorded or not. */
export async function freshestUsage(): Promise<UsageSample | null> {
  const newest = await newestUsage();
  if (latestAccepted === null) return newest;
  if (newest === null) return latestAccepted;
  return Date.parse(effectiveAt(latestAccepted)) >= Date.parse(effectiveAt(newest)) ? latestAccepted : newest;
}

/** Drops in-memory state so a reload starts clean. */
export function clearCaches(): void {
  newestCache = null;
  parsedFiles.clear();
  toldSkipped.clear();
  latestAccepted = null;
}
