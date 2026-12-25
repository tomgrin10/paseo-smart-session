import type { ThresholdProfile, Thresholds } from "./thresholds.ts";

/** What a person set for one session; `now` null keeps the default's distance above `compact`. */
export interface OwnLines {
  readonly compact: number;
  readonly now: number | null;
}
export interface SessionLines extends ThresholdProfile {
  /** Past it, Smart Session compacts a managed session itself. */
  readonly lastResort: number;
  readonly hard: number;
}
export const DEFAULT_HARD_LIMIT: number;
export const LAST_RESORT_GAP: { readonly small: number; readonly large: number };
export const REFUSED_BELOW_WINDOW: number;
export function hardLimitFor(maxTokens: number, hardLimit?: number): number;
export function linesFor(input: { thresholds: Thresholds; hardLimitPct?: number; maxTokens: number; own?: OwnLines | null }): SessionLines;
export function ownLinesProblem(own: { compact: number; now?: number | null }, hard: number): string | null;
