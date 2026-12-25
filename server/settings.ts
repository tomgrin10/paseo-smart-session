/**
 * Plugin settings, on disk next to the data.
 *
 * Paseo has no plugin-settings API, so preferences are our own file — the same
 * approach paseo-defer takes.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { join } from "node:path";

import { dataDir } from "./store.ts";
import { DEFAULT_HARD_LIMIT, DEFAULT_THRESHOLDS, normalizeHardLimit, normalizeThresholds, type Thresholds } from "../shared/thresholds.ts";
import { DEFAULT_SHED_THRESHOLDS, normalizeShedThresholds, type ShedThresholds } from "../shared/history-shed.ts";
import { DEFAULT_REPORT_SETTINGS, normalizeReportSettings, type ReportSettings } from "../shared/accounts-report.ts";
import { DEFAULT_IDLE_COMPACT, normalizeIdleCompact, type IdleCompactSettings } from "../shared/idle-compact.ts";
import { enrolmentKey } from "../shared/governor.ts";
import type { OwnLines } from "../shared/session-lines.mjs";

export interface Settings {
  /**
   * The master switch: whether Smart Compact runs at all.
   *
   * Off means the `Stop` hook never asks, the pill is not drawn, and a queued
   * compaction is not delivered. It is the one control that has to be
   * unambiguous, because everything else here only qualifies it.
   *
   * On by default. It was safe to make it so once the plugin lost the ability to
   * compact a session that had not asked: the worst it can now do is put a
   * question to an agent that ignores it.
   */
  readonly enabled: boolean;
  /**
   * When a context counts as too full, per window size.
   *
   * The `Stop` hook asks at the `compact` band of whichever profile applies, so a
   * 1M session is asked at 300k rather than being left to drift to 850k.
   */
  readonly thresholds: Thresholds;
  /** The hard limit, in percent of the window: past it a session is compacted when its turn ends, asked or not. */
  readonly hardLimitPct: number;
  /** A state file older than this is treated as not describing the current work. */
  readonly freshStateMinutes: number;
  /**
   * Whether every agent's composer carries the smart-compact pill.
   *
   * On by default. Enrolment is otherwise invisible — it is a file on disk — and a
   * governor you cannot see the state of is one you stop trusting.
   */
  readonly showPill: boolean;
  /**
   * Whether a session that checkpoints is enrolled without being asked.
   *
   * This is the on-by-default-or-opt-in choice. On, an agent that has used the
   * checkpoint tool has shown it knows this system exists, and that is taken as
   * consent. Off, nothing is inferred and a session is governed only when someone
   * presses its pill. An explicit answer outranks either way round.
   */
  readonly autoEnrol: boolean;
  /**
   * Whether the plugin keeps its hooks registered in Claude Code for us.
   *
   * On by default, because the `Stop` hook is the only thing that ever asks a
   * session to compact itself: without it this plugin records and shows charts and
   * otherwise does nothing, which is a worse failure than an unexpected write —
   * it looks like it is working. Off removes every entry it added.
   *
   * See `server/install.ts` for what it will and will not touch.
   */
  readonly installHooks: boolean;
  /**
   * Whether an artifact published from a session on another Claude account (under ZeroSub) is
   * published as `publishAsAccount` instead, so the person owns it. On by default: without ZeroSub,
   * or with one Claude account, it changes nothing. See `server/publish-as.ts`.
   */
  readonly publishAsMain: boolean;
  /** The account to publish as: a ZeroSub account id, or null for the main Claude account. */
  readonly publishAsAccount: string | null;
  /**
   * "Use the main account's Extra usage when it's out": while the account to publish as is limited,
   * its helper runs on that account's Extra usage, if it is on and has credits left. Off by default,
   * since it spends paid credits; off, such a publish is refused with the reason.
   */
  readonly publishAsExtraUsage: boolean;
  /**
   * "Move old history aside": when an agent next loads, its Claude transcript's history from before
   * the last compaction moves into a full backup copy beside it (`server/history-shed.ts`). Off unless
   * the person turns it on: nothing (install, upgrade, a transcript's size) ever turns it on.
   */
  readonly shedHistory: boolean;
  /** When a transcript is worth it: at least `minMb`, or at least `minCompactions` compactions. */
  readonly shedThresholds: ShedThresholds;
  /**
   * The Accounts report's thresholds and plan sizes (`shared/accounts-report.ts`): when to suggest
   * adding or dropping an account or placing work better, and each account's relative plan size.
   */
  readonly accountsReport: ReportSettings;
  /**
   * "Compact before the prompt cache expires": an idle session above `minTokens` is compacted a minute before its
   * prompt cache would expire (`shared/idle-compact.ts`). Off unless the person turns it on: it is the one compaction
   * the agent did not ask for.
   */
  readonly idleCompact: IdleCompactSettings;
  /**
   * `every-background-job-reports-its-outcome`: an agent whose background job ended without its result reaching it gets
   * one short message (`server/silent-jobs.ts`). On by default; false turns it off (kill switch).
   */
  readonly wakeOnSilentJobs: boolean;
  /**
   * `a-move-never-drops-work`: a ZeroSub move that cut off a running turn or ended background jobs is followed by one
   * moved continuation once the agent is idle (`server/silent-jobs.ts`). On by default; false turns it off.
   */
  readonly wakeAfterMoves: boolean;
  /**
   * `open-tasks-survive-compaction`: the post-compaction pointer lists the agent's open Follow-up tasks, and
   * `request_compaction` names developer turns with no task yet (`server/hooklib/open-work.mjs`). On by default; false
   * turns both off. Nothing changes without Follow-up either way.
   */
  readonly compactionTasks: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  thresholds: DEFAULT_THRESHOLDS,
  hardLimitPct: DEFAULT_HARD_LIMIT,
  freshStateMinutes: 30,
  showPill: true,
  autoEnrol: true,
  installHooks: true,
  publishAsMain: true,
  publishAsAccount: null,
  publishAsExtraUsage: false,
  shedHistory: false,
  shedThresholds: DEFAULT_SHED_THRESHOLDS,
  accountsReport: DEFAULT_REPORT_SETTINGS,
  idleCompact: DEFAULT_IDLE_COMPACT,
  wakeOnSilentJobs: true,
  wakeAfterMoves: true,
  compactionTasks: true,
};

const filePath = () => join(dataDir(), "settings.json");

let cached: Settings | null = null;

export async function readSettings(): Promise<Settings> {
  if (cached !== null) return cached;
  try {
    const raw = JSON.parse(await readFile(filePath(), "utf8")) as Partial<Settings>;
    cached = {
      // Absent in every file written before v0.3. Those installs had `autopilot`,
      // which meant "compact without being asked" and no longer exists; the
      // feature they are upgrading into can only ask, so it starts on.
      enabled: raw.enabled !== false,
      thresholds: normalizeThresholds(raw.thresholds),
      hardLimitPct: normalizeHardLimit(raw.hardLimitPct),
      freshStateMinutes: clamp(raw.freshStateMinutes ?? DEFAULT_SETTINGS.freshStateMinutes, 1, 24 * 60),
      showPill: raw.showPill !== false,
      autoEnrol: raw.autoEnrol !== false,
      installHooks: raw.installHooks !== false,
      publishAsMain: raw.publishAsMain !== false,
      publishAsAccount: accountId(raw.publishAsAccount),
      publishAsExtraUsage: raw.publishAsExtraUsage === true,
      shedHistory: raw.shedHistory === true,
      shedThresholds: normalizeShedThresholds(raw.shedThresholds),
      accountsReport: normalizeReportSettings(raw.accountsReport),
      idleCompact: normalizeIdleCompact(raw.idleCompact),
      wakeOnSilentJobs: raw.wakeOnSilentJobs !== false,
      wakeAfterMoves: raw.wakeAfterMoves !== false,
      compactionTasks: raw.compactionTasks !== false,
    };
  } catch {
    cached = DEFAULT_SETTINGS;
  }
  return cached;
}

export async function writeSettings(patch: Partial<Settings>): Promise<Settings> {
  const next: Settings = { ...(await readSettings()), ...patch };
  const settings: Settings = {
    enabled: next.enabled !== false,
    thresholds: normalizeThresholds(next.thresholds),
    hardLimitPct: normalizeHardLimit(next.hardLimitPct),
    freshStateMinutes: clamp(next.freshStateMinutes, 1, 24 * 60),
    showPill: next.showPill !== false,
    autoEnrol: next.autoEnrol !== false,
    installHooks: next.installHooks !== false,
    publishAsMain: next.publishAsMain !== false,
    publishAsAccount: accountId(next.publishAsAccount),
    publishAsExtraUsage: next.publishAsExtraUsage === true,
    shedHistory: next.shedHistory === true,
    shedThresholds: normalizeShedThresholds(next.shedThresholds),
    accountsReport: normalizeReportSettings(next.accountsReport),
    idleCompact: normalizeIdleCompact(next.idleCompact),
    wakeOnSilentJobs: next.wakeOnSilentJobs !== false,
    wakeAfterMoves: next.wakeAfterMoves !== false,
    compactionTasks: next.compactionTasks !== false,
  };
  await mkdir(dataDir(), { recursive: true });
  const target = filePath();
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(settings, null, 2), "utf8");
  await rename(temp, target);
  cached = settings;
  return settings;
}

export function clearSettingsCache(): void {
  cached = null;
}

const accountId = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/** Where an agent's durable task state lives; mirrors the agent-facing tool. */
export function statePathFor(agentId: string): string {
  return join(dataDir(), "state", `${agentId}.md`);
}

/** When an agent last wrote its task state, or null when it never has. */
export function stateWrittenAt(agentId: string): string | null {
  try {
    return new Date(statSync(statePathFor(agentId)).mtimeMs).toISOString();
  } catch {
    return null;
  }
}


/**
 * Whether the governor may speak to one agent, and who decided.
 *
 * Implicit by default: an agent that has written a state file has used the
 * checkpoint tool, and so knows this system exists. One that has not is never
 * spoken to, however full it gets. `autoEnrol` turns that inference off entirely,
 * which is the difference between on-by-default and opt-in. A person can override
 * either way — that is what the pill on the composer writes — and an explicit
 * answer always outranks the inferred one.
 */
export interface AgentEnrolment {
  readonly agentId: string;
  readonly enrolled: boolean;
  /** True when a person said so, false when it was inferred from a state file. */
  readonly explicit: boolean;
}

const overridesPath = () => join(dataDir(), "enrolment.json");

/** One writer at a time: a toggle is read-modify-write over a shared file. */
let tail: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work);
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function readOverrides(): Promise<Record<string, boolean>> {
  try {
    const raw = JSON.parse(await readFile(overridesPath(), "utf8")) as Record<string, unknown>;
    const overrides: Record<string, boolean> = {};
    for (const [agentId, value] of Object.entries(raw)) {
      if (typeof value === "boolean") overrides[agentId] = value;
    }
    return overrides;
  } catch {
    // No file, or one we cannot read: nobody has overridden anything.
    return {};
  }
}

async function agentsWithState(): Promise<string[]> {
  try {
    const names = await readdir(join(dataDir(), "state"));
    return names.filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -".md".length));
  } catch {
    return [];
  }
}

/** Sets, or reverses, one agent's enrolment by hand. */
export function setEnrolled(agentId: string, enrolled: boolean): Promise<AgentEnrolment> {
  return serialize(async () => {
    const overrides = await readOverrides();
    overrides[agentId] = enrolled;
    await mkdir(dataDir(), { recursive: true });
    const target = overridesPath();
    const temp = `${target}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(overrides, null, 2), "utf8");
    await rename(temp, target);
    return { agentId, enrolled, explicit: true };
  });
}

/**
 * Every agent this plugin has an opinion about.
 *
 * An agent absent from this list is simply not enrolled: it has never checkpointed
 * and nobody has asked for it.
 */
export async function listEnrolment(): Promise<AgentEnrolment[]> {
  const { autoEnrol } = await readSettings();
  const resolved = new Map<string, AgentEnrolment>();
  if (autoEnrol) {
    for (const agentId of await agentsWithState()) {
      resolved.set(agentId, { agentId, enrolled: true, explicit: false });
    }
  }
  for (const [agentId, enrolled] of Object.entries(await readOverrides())) {
    resolved.set(agentId, { agentId, enrolled, explicit: true });
  }
  return [...resolved.values()];
}

/** The enrolled agents for a caller that has version `since`: the list only when it changed (`small-replies`). */
export function enrolledSince(agents: readonly AgentEnrolment[], since: string, lines: Record<string, OwnLines> = {}): { version: string; enrolled?: string[]; lines?: Record<string, OwnLines> } {
  const enrolled = agents.filter((agent) => agent.enrolled).map((agent) => enrolmentKey(agent.agentId)).sort();
  const some = Object.keys(lines).length > 0;
  const version = createHash("sha256").update(enrolled.join(" ") + (some ? JSON.stringify(lines) : "")).digest("hex").slice(0, 16);
  return version === since ? { version } : { version, enrolled, ...(some ? { lines } : {}) };
}

/** How many agents the governor would speak to. */
export async function countEnrolled(): Promise<number> {
  return (await listEnrolment()).filter((agent) => agent.enrolled).length;
}
