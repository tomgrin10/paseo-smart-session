/**
 * Where one session is asked to compact: the only place that decides it.
 *
 * Invariant (`one-place-resolves-the-lines`): a session's end-of-turn line, mid-turn line, last-resort line and hard
 * limit all come from `linesFor`, for the hooks, the last resort, `context_status`, the forecast, the pill and the
 * overview. A person can give one session its own lines (`server/hooklib/own-lines.mjs`); a reader that skipped this
 * would still ask, or compact, at the defaults.
 *
 * Plain JavaScript with no imports: the hooks run it as it is, and the server and client bundles import it too.
 */

export const DEFAULT_HARD_LIMIT = 90;

/** Points above the mid-turn line: 90% becomes 93% on a small window, 40% becomes 55% on a large one. */
export const LAST_RESORT_GAP = { small: 3, large: 15 };

/**
 * Claude Code itself refuses a request once the context is within 23,000 tokens of the window: 20,000 it keeps for the
 * reply and 3,000 more (`RESEARCH.md` §3.8). On a 200k window that is 88%, before the default hard limit.
 */
export const REFUSED_BELOW_WINDOW = 23_000;

/** The hard limit as it applies to one window: always two points before Claude Code's own block. */
export function hardLimitFor(maxTokens, hardLimit = DEFAULT_HARD_LIMIT) {
  return maxTokens > 2 * REFUSED_BELOW_WINDOW ? Math.min(hardLimit, Math.floor(((maxTokens - REFUSED_BELOW_WINDOW) / maxTokens) * 100) - 2) : hardLimit;
}

/**
 * One session's lines, in percent of its window.
 *
 * `own` is what a person set for this session: `{ compact, now }`, `now` null when only the first was set; the mid-turn
 * line then keeps the default's distance above it. Both stay below the hard limit, also when that was lowered or the
 * session moved to a smaller window since. The earlier bands (`notice`, `closing`) move up by as many points as the first
 * line: 60% on a large window says "start closing out" 8 points before it, like the default, not at 44%. Below the
 * default they scale down instead, so they never reach zero. Without `own` the defaults come back exactly as they are.
 */
export function linesFor({ thresholds, hardLimitPct = DEFAULT_HARD_LIMIT, maxTokens, own = null }) {
  const large = maxTokens >= thresholds.largeWindowFrom;
  const base = large ? thresholds.large : thresholds.small;
  const hard = hardLimitFor(maxTokens, hardLimitPct);
  let lines = { notice: base.notice, closing: base.closing, compact: base.compact, now: base.now };
  if (own !== null && own !== undefined) {
    const compact = Math.max(1, Math.min(own.compact, hard - 1));
    const now = Math.max(compact + 1, Math.min(own.now ?? compact + (base.now - base.compact), hard - 1));
    const earlier = (value) =>
      compact > base.compact ? value + (compact - base.compact) : Math.max(1, Math.min(compact, Math.round((value * compact) / base.compact)));
    lines = { notice: earlier(base.notice), closing: earlier(base.closing), compact, now };
  }
  const gap = large ? LAST_RESORT_GAP.large : LAST_RESORT_GAP.small;
  return { ...lines, lastResort: Math.min(hard, Math.max(lines.now + 1, Math.min(95, lines.now + gap))), hard };
}

/** Why these can't be a session's own lines, or null when they can. `hard` is its hard limit (`linesFor`). */
export function ownLinesProblem({ compact, now = null }, hard) {
  const whole = (value) => Number.isInteger(value) && value >= 1 && value <= 99;
  if (!whole(compact) || (now !== null && !whole(now))) return "Enter a whole number from 1 to 99.";
  if (now !== null && now <= compact) return "The mid-turn line has to be above the end-of-turn line.";
  if (compact >= hard || (now !== null && now >= hard)) return `Has to be below this session's hard limit, ${hard}%.`;
  return null;
}
