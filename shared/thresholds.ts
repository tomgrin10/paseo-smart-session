/**
 * When a context is too full — which depends on how big the window is.
 *
 * A percentage of the window is the wrong unit on its own. What degrades recall and
 * what costs money is the *absolute* size of the prefix re-read every turn, so 30%
 * of a million-token window (300k) is a heavier context than 85% of a 200k one
 * (170k). A single percentage band would either nag a small session or let a large
 * one drift for hours.
 *
 * So there are two profiles. A small window is allowed to fill up, because its
 * ceiling arrives before its context gets unwieldy. A large window is asked to
 * compact long before the ceiling, because the ceiling was never the constraint.
 */

export type Band = "notice" | "closing" | "compact";

export interface ThresholdProfile {
  /** Percentage of the window at which to first mention it. */
  readonly notice: number;
  /** Percentage at which to stop opening new work. */
  readonly closing: number;
  /**
   * The lower line, "when convenient": the `Stop` hook asks at the end of a turn.
   * Kept under its old name so saved settings and older daemons still read it.
   */
  readonly compact: number;
  /**
   * The upper line, "mid-turn": the `PostToolUse` hook asks mid-turn, and the
   * agent is told to finish only the step it is on. Always at or above `compact`.
   */
  readonly now: number;
}

export interface Thresholds {
  /** Windows at least this large use the `large` profile. */
  readonly largeWindowFrom: number;
  readonly large: ThresholdProfile;
  readonly small: ThresholdProfile;
}

/**
 * Defaults.
 *
 * The `large` numbers are deliberately early: 30% of a million tokens is 300k, and
 * a 300k prefix is already past the point where a session is sharp or cheap.
 * The `small` numbers let a 200k session use most of its window, because 85% of it
 * is only 170k.
 *
 * Windows are 200k or 1M in practice, so 400k separates them with room to spare.
 */
export const DEFAULT_THRESHOLDS: Thresholds = {
  largeWindowFrom: 400_000,
  large: { notice: 15, closing: 22, compact: 30, now: 40 },
  small: { notice: 60, closing: 75, compact: 85, now: 90 },
};

/**
 * Where the upper line goes when a saved profile predates it.
 *
 * The saved lower line is kept as it is, and the upper line keeps the default's
 * distance above it, so a person who moved their compact line to 50% does not get
 * an upper line at 40% — below it — the moment they upgrade.
 */
export function defaultNowFor(compact: number, fallback: ThresholdProfile): number {
  return Math.min(99, Math.max(fallback.now, compact + (fallback.now - fallback.compact)));
}

export function profileFor(maxTokens: number, thresholds: Thresholds = DEFAULT_THRESHOLDS): ThresholdProfile {
  return maxTokens >= thresholds.largeWindowFrom ? thresholds.large : thresholds.small;
}

/** The highest band a given occupancy has reached, or null for "nothing to say". */
export function bandFor(pct: number, profile: ThresholdProfile): Band | null {
  if (pct >= profile.compact) return "compact";
  if (pct >= profile.closing) return "closing";
  if (pct >= profile.notice) return "notice";
  return null;
}

/** Every band at or below the current occupancy, so each fires exactly once. */
export function bandsReached(pct: number, profile: ThresholdProfile): Band[] {
  const reached: Band[] = [];
  if (pct >= profile.notice) reached.push("notice");
  if (pct >= profile.closing) reached.push("closing");
  if (pct >= profile.compact) reached.push("compact");
  return reached;
}

/** Clamps a user-supplied profile into something monotonic and in range. */
export function normalizeProfile(raw: Partial<ThresholdProfile> | undefined, fallback: ThresholdProfile): ThresholdProfile {
  const clamp = (value: unknown, dflt: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(99, Math.max(1, value)) : dflt;
  // `compact` is the user-facing setting, so it is authoritative. In particular,
  // asking for 25% must not silently become the old closing threshold because the
  // other two bands happened to be higher. Pull those advisory bands down instead.
  const compact = clamp(raw?.compact, fallback.compact);
  const closing = Math.min(compact, clamp(raw?.closing, fallback.closing));
  const notice = Math.min(closing, clamp(raw?.notice, fallback.notice));
  // The upper line must stay above the lower one; a saved file from before it
  // existed gets the default distance above whatever lower line it kept.
  const now = Math.max(Math.min(99, compact + 1), clamp(raw?.now, defaultNowFor(compact, fallback)));
  return { notice, closing, compact, now: Math.min(99, now) };
}

/** Why a pair of lines cannot be saved, or null when it can. */
export function linesProblem(lower: number | null, upper: number | null): string | null {
  if (lower === null || upper === null) return "Enter a whole number from 1 to 99.";
  if (upper <= lower) return "The mid-turn line has to be above the end-of-turn line.";
  return null;
}

/**
 * Changes the compact point while keeping useful space between its earlier bands.
 *
 * Lowering an 85% profile straight to 25% would otherwise make notice, closing and
 * compact all fire together. Scale the earlier bands with it when necessary;
 * raising it leaves the existing advance notice intact.
 */
export function withCompactThreshold(profile: ThresholdProfile, value: number, nowValue?: number): ThresholdProfile {
  const compact = Number.isFinite(value) ? Math.round(Math.min(99, Math.max(1, value))) : profile.compact;
  // An explicit upper line wins; otherwise it keeps its distance above the lower one.
  const now =
    nowValue !== undefined && Number.isFinite(nowValue)
      ? Math.round(Math.min(99, Math.max(1, nowValue)))
      : Math.min(99, Math.max(profile.now, compact + (profile.now - profile.compact)));
  if (compact >= profile.closing) return normalizeProfile({ ...profile, compact, now }, profile);

  const scale = compact / profile.compact;
  return normalizeProfile(
    {
      notice: Math.max(1, Math.round(profile.notice * scale)),
      closing: Math.max(1, Math.round(profile.closing * scale)),
      compact,
      now,
    },
    profile,
  );
}

export function normalizeThresholds(raw: Partial<Thresholds> | undefined): Thresholds {
  const largeWindowFrom =
    typeof raw?.largeWindowFrom === "number" && raw.largeWindowFrom > 0
      ? raw.largeWindowFrom
      : DEFAULT_THRESHOLDS.largeWindowFrom;
  return {
    largeWindowFrom,
    large: normalizeProfile(raw?.large, DEFAULT_THRESHOLDS.large),
    small: normalizeProfile(raw?.small, DEFAULT_THRESHOLDS.small),
  };
}

/**
 * Smart Compact's last-resort line, in percent of the window: past it, a session Smart Session manages is compacted
 * by Smart Session itself when its turn ends, whatever the agent answered (`server/last-resort.ts`).
 *
 * It replaces Claude Code's auto-compact in those sessions (they launch with `DISABLE_AUTO_COMPACT=1`), so it sits
 * above the mid-turn line, where the agent was already asked, and below Claude Code's own block (`hardLimitFor`). A large window keeps more room: its cost is the prefix, not the ceiling.
 */
export function lastResortLine(thresholds: Thresholds, maxTokens: number, hardLimit = DEFAULT_HARD_LIMIT): number {
  const profile = profileFor(maxTokens, thresholds);
  const gap = maxTokens >= thresholds.largeWindowFrom ? LAST_RESORT_GAP.large : LAST_RESORT_GAP.small;
  return Math.min(hardLimitFor(maxTokens, hardLimit), Math.max(profile.now + 1, Math.min(95, profile.now + gap)));
}

/**
 * The hard limit, in percent of any window: nothing raises the last-resort line above it, and past it an agent still
 * in a turn is told to end it (`hooks/context-threshold.mjs`), so the compaction can go out before it is full.
 */
export const DEFAULT_HARD_LIMIT = 90;
export const HARD_LIMIT_CHOICES = [75, 80, 85, 90, 95] as const;
export function normalizeHardLimit(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(Math.min(95, Math.max(50, value))) : DEFAULT_HARD_LIMIT;
}

/** Points above the mid-turn line: 90% becomes 93% on a small window, 40% becomes 55% on a large one. */
export const LAST_RESORT_GAP = { small: 3, large: 15 } as const;

/**
 * Claude Code itself refuses a request once the context is within 23,000 tokens of the window: 20,000 it keeps for the
 * reply and 3,000 more (`RESEARCH.md` §3.8). On a 200k window that is 88%, before the default hard limit.
 */
export const REFUSED_BELOW_WINDOW = 23_000;
/** The hard limit as it applies to one window: always two points before Claude Code's own block. Mirrored in `server/hooklib/context.mjs`. */
export function hardLimitFor(maxTokens: number, hardLimit = DEFAULT_HARD_LIMIT): number {
  return maxTokens > 2 * REFUSED_BELOW_WINDOW ? Math.min(hardLimit, Math.floor(((maxTokens - REFUSED_BELOW_WINDOW) / maxTokens) * 100) - 2) : hardLimit;
}

/** Why a last-resort compaction runs. The chat card knows one by `LAST_RESORT_REASON`. */
export function lastResortReason(pct: number, usedTokens: number, line: number): string {
  return `Context reached ${pct}% (${usedTokens.toLocaleString("en-US")} tokens), past Smart Compact's last-resort line at ${line}%, with no compaction of the session's own. Smart Session compacts it in place of Claude Code's auto-compact.`;
}
export const LAST_RESORT_REASON = /^Context reached \d+% .*past Smart Compact's last-resort line/;

/** Settings, Hard limit: what it does, and where a 200k window stops earlier than the chosen number. */
export function hardLimitHint(hardLimit: number): string {
  const small = hardLimitFor(200_000, hardLimit);
  return `Past ${hardLimit}% a Claude agent is told to end its turn and is then compacted, even if it put that off.${small < hardLimit ? ` On a 200k window: ${small}% at most.` : ""}`;
}
/** Settings, a mid-turn line: says so when the hard limit is reached first, with a space in front; else nothing. */
export function hardLimitFirst(line: number | null, maxTokens: 200_000 | 1_000_000, hardLimit: number): string {
  const limit = hardLimitFor(maxTokens, hardLimit);
  return line !== null && limit <= line ? ` On a ${maxTokens === 200_000 ? "200k" : "1M"} window the hard limit (${limit}%) comes first.` : "";
}
