import type { UpstreamResult } from "./upstream.ts";

/**
 * How often the recorder asks Anthropic directly, and how it backs off.
 *
 * Paseo 0.20.3+ polls Claude usage every fifteen minutes and keeps its last reading
 * through a 429, so a direct reading is what keeps the history finer than that. At a
 * three-minute pace more than half of the asks came back 429 (scattered, not in long
 * runs), so the base pace is five minutes and each 429 in a row doubles the wait up to
 * Paseo's own fifteen. A 429's Retry-After, when longer, is honoured within that cap.
 */
export const UPSTREAM_BASE_MS = 5 * 60_000;
export const UPSTREAM_MAX_MS = 15 * 60_000;

export function nextUpstreamDelayMs(result: UpstreamResult, previousDelayMs: number): number {
  if (result.kind !== "unavailable" || result.status !== 429) return UPSTREAM_BASE_MS;
  const doubled = Math.max(UPSTREAM_BASE_MS, previousDelayMs) * 2;
  return Math.min(UPSTREAM_MAX_MS, Math.max(doubled, result.retryAfterMs ?? 0));
}

/** A Retry-After header in milliseconds: delta-seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
