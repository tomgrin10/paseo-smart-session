/**
 * Session Guard: pausing work at a provider's session limit and continuing it after
 * the window resets.
 *
 * This module, and the rest of `shared/guard/`, `server/guard/` and `client/guard/`,
 * was folded in from the standalone `paseo-session-guard` plugin. The pause record and
 * state file are deliberately unchanged (see `server/guard/store.ts`): during the
 * transition both plugins can be installed on one host, and sharing one state file and
 * one governor lock is what guarantees a session is never paused twice.
 */
import { z } from "zod";
import { NotificationSchema } from "./timeline.ts";

/** What the default continuation asks of the agent, after the line that says why it stopped. */
export const CONTINUATION_TAIL =
  "Continue the unfinished task from where you left off, " +
  "using this conversation and the current workspace state. Check any interrupted operation " +
  "before retrying it. If the task is already complete, do not repeat it.";
/** The continuation after the reset. Its first sentence is how the chat card recognises it. */
export const DEFAULT_CONTINUATION =
  "Your previous turn was paused because the provider's session usage limit was reached. " +
  "The usage window has now reset. " + CONTINUATION_TAIL;

export const PolicySchema = z.object({
  /**
   * Off by default, unlike the standalone plugin. Pausing a running agent is a much
   * bigger thing to do unasked than drawing a chart, and an existing Smart Session
   * install must not start freezing processes on upgrade.
   */
  enabled: z.boolean().default(false),
  protectByDefault: z.boolean().default(true),
  thresholdPct: z.number().min(1).max(100).default(100),
  pollSeconds: z.number().int().min(5).max(300).default(15),
  resetGraceSeconds: z.number().int().min(0).max(600).default(30),
  resumeSpacingSeconds: z.number().int().min(0).max(300).default(5),
  autoResume: z.boolean().default(true),
  /** Independent of quota pausing; only observed failed working turns qualify. */
  retryTransientErrors: z.boolean().default(true),
  includeNativeSubagents: z.boolean().default(true),
  workspaceLabels: z.boolean().default(true),
  /**
   * With ZeroSub: how long a held session's move may wait for its background work (a test run, a
   * CI watch) before the guard stops that work and moves the session anyway, in minutes. 0 never
   * stops it: the session waits for the work to end or for the reset. See `moveWaitPlan`.
   */
  stopBackgroundWorkAfterMinutes: z.number().int().min(0).max(120).default(10),
  /**
   * `a-guard-hold-always-hands-back`: a held session ZeroSub reopens on another account (a move the guard didn't ask
   * for, or one that landed late) keeps its hold until it is idle there and gets the moved continuation; a mid-task
   * hold that ends with nothing sent goes to Follow-up's Needs you. False ends such holds as before (kill switch).
   */
  handBackAfterMove: z.boolean().default(true),
  providerIds: z.array(z.string().min(1)).default([]),
  windowIds: z.array(z.string().min(1)).min(1).default(["five_hour", "session"]),
  continuation: z.string().trim().min(1).max(8000).default(DEFAULT_CONTINUATION),
});
export type Policy = z.infer<typeof PolicySchema>;

/** One piece of background work an agent left running after its turn, as ZeroSub reports it from Paseo. */
export const BackgroundJobSchema = z.object({
  /** Paseo's kind: `shell`, `monitor` (a watcher), or `other`. */
  kind: z.string(),
  description: z.string().nullable(),
  command: z.string().nullable(),
});
export type BackgroundJob = z.infer<typeof BackgroundJobSchema>;

/**
 * A held session whose move to an account with room waits for its background work, and what the
 * guard does about it (`moveWaitPlan`): `move` stops the work and moves it at `at`; `reset` waits
 * for its own account's reset at `at`, which comes before stopping would help; `jobs` waits for the
 * work to end and never stops it, for `why`. Shown on the page, the label and the chat card.
 */
export const MoveWaitSchema = z.object({
  since: z.string(),
  jobs: z.array(BackgroundJobSchema),
  plan: z.enum(["move", "reset", "jobs"]),
  at: z.string().nullable(),
  why: z.enum(["setting", "pinned", "override", "unsupported"]).optional(),
});
export type MoveWait = z.infer<typeof MoveWaitSchema>;

export const PauseSchema = z.object({
  /**
   * The ZeroSub account the session ran on when it was held. Display and wording only: a
   * continuation on another account says it moved (`continuationText`). Optional, like `idle`.
   */
  accountId: z.string().optional(),
  id: z.string(), agentId: z.string(), workspaceId: z.string().optional(), provider: z.string(), title: z.string().nullable(),
  windowId: z.string(), anchorResetsAt: z.string().nullable(),
  pausedAt: z.string(), lastUserMessageAt: z.string().nullable(), turnId: z.string().nullable(),
  phase: z.enum(["pausing", "waiting", "resuming", "resumed", "cancelled", "attention"]),
  note: z.string().nullable(), settledAt: z.string().nullable(),
  wasQuotaFailure: z.boolean().default(false),
  resumedInPlace: z.boolean().optional(),
  manualResume: z.boolean().optional(),
  dismissed: z.boolean().optional(),
  restartRecovery: z.boolean().optional(),
  daemonIdentity: z.string().optional(),
  closedOnRestart: z.boolean().optional(),
  releasedForUnload: z.boolean().optional(),
  demo: z.boolean().optional(),
  stoppedByUser: z.boolean().optional(),
  /**
   * A hold on a session that had nothing running: there is no interrupted work, so the
   * reset releases it without a continuation, and it gets no timeline card until a
   * person's message arrives and waits in it. Unknown to the standalone plugin, which
   * strips it on a write; it can only write while this plugin is not governing.
   */
  idle: z.boolean().optional(),
  /**
   * With ZeroSub, when the session could move to another account: the account it has room on
   * again soonest, as a name for people (`subscriptionName`), never an email; and, when that
   * is another account, when (`nextRoomAt`), which is what the hold shows (`heldUntil`).
   * Display only: `anchorResetsAt` stays its own account's, which `resetReady` reads. Unknown
   * to the standalone plugin, as `idle` is.
   */
  resetAccount: z.string().optional(),
  nextRoomAt: z.string().optional(),
  /**
   * Invariant (`idle-jobs-run`): held in the foreground, never frozen, because the session was waiting on
   * background work when the hold began (`waitsOnBackground`): its jobs keep running and only its next turn
   * is held. Display only past the hold's start. Unknown to the standalone plugin, as `idle` is.
   */
  jobsRun: z.boolean().optional(),
  /**
   * The window that actually put the account at its limit when it isn't the session window the hold
   * anchors on (`windowId`): ZeroSub records a weekly limit on the account and the guard reads the
   * session window as full until then (`withOut`), so `windowId` says five_hour while the reset is the
   * weekly one. Display only (`limitWord`). Unknown to the standalone plugin, as `idle` is.
   */
  limitWindow: z.string().optional(),
  /**
   * Another account has room now and ZeroSub could move the session there (`failsOver`), so the page
   * and `guard_move_now` offer Move now. Display only, refreshed each pass.
   */
  roomElsewhere: z.boolean().optional(),
  /** Its move waits for background work (`MoveWaitSchema`). Unknown to the standalone plugin, as `idle` is. */
  moveWait: MoveWaitSchema.optional(),
  /** The background work the guard stopped to move it; its continuation names each one. */
  stoppedJobs: z.array(BackgroundJobSchema).optional(),
  /** Turns that messages or notifications started during the hold, which the guard stopped; the continue names them. */
  heldMessages: z.number().int().nonnegative().optional(),
  /**
   * `a-guard-hold-always-hands-back`: the hold stopped work and ended with nothing sent for a reason no person chose
   * (`UNATTENDED`), so the session sits stopped mid-task: Needs you shows it until the session runs again. Unknown to
   * the standalone plugin.
   */
  unattended: z.boolean().optional(),
  /**
   * Invariant (`hold-ends-accounted`): what followed the hold's end: `sent` (the continuation or Resume now's
   * message), `continued` (the session went on by itself: a thawed turn, a running one), `unconfirmed` (a send that
   * may or may not have arrived; never retried) or `skipped` with the reason. Unknown to the standalone plugin.
   */
  followUp: z.object({
    outcome: z.enum(["sent", "continued", "unconfirmed", "skipped"]),
    reason: z.string(),
    at: z.string(),
  }).optional(),
  notifications: z.array(NotificationSchema).optional(),
  suspension: z.object({
    rootPid: z.number().int().positive(),
    processes: z.array(z.object({ pid: z.number().int().positive(), startTime: z.string() })),
  }).optional(),
});
export type Pause = z.infer<typeof PauseSchema>;
export const StateSchema = z.object({
  version: z.literal(1),
  overrides: z.record(z.string(), z.boolean()),
  pauses: z.array(PauseSchema),
  labelledWorkspaces: z.array(z.string()).optional(),
  workspaceLabelName: z.string().optional(),
  /** The label name each labelled workspace carries, when it isn't `workspaceLabelName` (`heldLabel`). */
  workspaceLabelNames: z.record(z.string(), z.string()).optional(),
});
export type State = z.infer<typeof StateSchema>;
/**
 * The pauses the app draws: the pending ones, without the engine's own bookkeeping. Finished holds are kept for 200, with
 * their notification logs; the app never lists them, and a chat card reads its own (`settledRpc`).
 */
export function appPauses(pauses: readonly Pause[]): Pause[] {
  return pauses.filter(isPending).map(({ notifications: _n, daemonIdentity: _d, followUp: _f, ...pause }) => ({
    ...pause, turnId: null, ...(pause.suspension ? { suspension: { rootPid: pause.suspension.rootPid, processes: [] } } : {}),
  }));
}
export const isPending = (pause: Pause) => ["pausing", "waiting", "resuming", "attention"].includes(pause.phase);
export const protects = (policy: Policy, overrides: State["overrides"], id: string) => overrides[id] ?? policy.protectByDefault;

export interface Agent {
  id: string; provider: string; status: string; title?: string | null;
  workspaceId?: string; lastUserMessageAt?: string | null; archivedAt?: string | null;
  activeTurn?: { turnId: string } | null;
  pendingPermissions?: readonly unknown[];
  labels?: Record<string, string>;
  lastError?: string;
  /** The daemon's last activity time: unchanged when its idle collector closes the session. */
  updatedAt?: string | null;
  /**
   * Paseo's count of the background work the session left running (shells, monitors), heartbeats
   * apart. Absent from a daemon that predates it. Read by `waitsOnBackground` (`shared/guard/hold.ts`).
   */
  backgroundWork?: { count: number; runningCount?: number; heartbeatCount?: number };
}
export interface UsageWindow {
  id: string; usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null;
}
export interface ProviderUsage {
  providerId: string; status: string; fetchedAt?: string | null; windows: readonly UsageWindow[];
}
export interface Usage {
  fetchedAt: string; providers: readonly ProviderUsage[];
}

export function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
export function usedPct(window: UsageWindow): number | null {
  if (typeof window.usedPct === "number" && Number.isFinite(window.usedPct)) return window.usedPct;
  if (typeof window.remainingPct === "number" && Number.isFinite(window.remainingPct)) return 100 - window.remainingPct;
  return null;
}
/**
 * The window a session is held on. Ordinarily the first of the policy's `windowIds` the
 * provider reports (the 5-hour session). Given `refusedAt` (the provider already refused a
 * turn at the limit) and no listed window full, it is the full window that resets first,
 * such as the weekly or a per-model cap: that is what stopped the session, and only its
 * reset lets it continue. Resetting first, a wrong pick costs one more refused turn, which
 * is held again on the window still full, never a week's wait on a cap that didn't apply.
 */
export function sessionWindow(provider: ProviderUsage | undefined, policy: Policy, refusedAt?: number): UsageWindow | undefined {
  if (provider?.status !== "available") return undefined;
  const listed = policy.windowIds.map(id => provider.windows.find(window => window.id === id)).find(Boolean);
  const full = (window: UsageWindow) => (usedPct(window) ?? -1) >= policy.thresholdPct;
  if (refusedAt === undefined || (listed && full(listed))) return listed;
  const resets = (window: UsageWindow) => timestamp(window.resetsAt) ?? Infinity;
  const capped = provider.windows.filter(window => full(window) && resets(window) > refusedAt).sort((a, b) => resets(a) - resets(b));
  return capped[0] ?? listed;
}

// Reused from paseo-defer's scheduler: upstream re-reads of one window differ
// by milliseconds. Only a materially later reset is a rollover.
export const SAME_WINDOW_MS = 60_000;
export function resetReady(pause: Pause, usage: Usage, policy: Policy, now: number): boolean {
  const provider = usage.providers.find(p => p.providerId === pause.provider);
  if (provider?.status !== "available") return false;
  const window = provider.windows.find(w => w.id === pause.windowId);
  if (!window) return false;
  const pct = usedPct(window);
  if (pct === null || pct >= policy.thresholdPct) return false;
  // A later reset with an old cached percentage must never release a pause.
  const fetched = timestamp(provider.fetchedAt ?? usage.fetchedAt);
  const paused = timestamp(pause.pausedAt)!;
  if (fetched === null || fetched <= paused || fetched > now + SAME_WINDOW_MS) return false;
  const anchor = timestamp(pause.anchorResetsAt);
  const current = timestamp(window.resetsAt);
  const grace = policy.resetGraceSeconds * 1000;
  if (anchor === null) return fetched >= paused + grace;
  // Millisecond jitter is the same window; a real rollover moves it hours.
  if (current !== null && current - anchor > SAME_WINDOW_MS) return fetched >= paused + grace;
  return now >= anchor + grace && fetched >= anchor + grace;
}
