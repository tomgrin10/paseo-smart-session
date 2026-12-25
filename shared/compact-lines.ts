/**
 * What the views say about Smart Compact's two lines, as plain functions.
 *
 * The lower line is the **end-of-turn line**: past it, the `Stop` hook asks the
 * agent at the end of a turn whether to compact. The upper line is the
 * **mid-turn line**: past it, the `PostToolUse` hook asks mid-turn, and the agent
 * is told to finish only the step it is on. The pill, its popover and the overview
 * all read these, so they cannot describe the same session two ways.
 */

import { formatCompactTokens, formatDuration } from "./format.ts";
import type { ContextOutlook, Tone } from "./forecast.ts";

/** "asks at 30%, mid-turn at 40%", or the lower line alone when there is no upper one. */
export function linesSummary(lower: number, upper: number | null | undefined): string {
  return typeof upper === "number" ? `asks at ${lower}%, mid-turn at ${upper}%` : `asks at ${lower}%`;
}

/**
 * The popover's Smart Compact row: when this session is asked, and when it isn't asked any more. A mid-turn line at or
 * past the hard limit is never reached, so it isn't named (the defaults on a 200k window).
 */
export function linesSentence(lines: { compact: number; now: number; lastResort: number; hard: number }, managed: boolean): string {
  const mid = lines.now < lines.hard ? `, mid-turn from ${lines.now}%` : "";
  return `Asked at the end of a turn from ${lines.compact}%${mid}.${managed ? ` Past ${lines.lastResort}% Smart Session compacts it.` : ""}`;
}

/** The popover's one sentence about where this session stands. */
export function outlookSentence(
  outlook: ContextOutlook,
  { enrolled, compactOn, growthPerHour }: { enrolled: boolean; compactOn: boolean; growthPerHour: number | null },
): { line: string; tone: Tone } {
  const pace = growthPerHour !== null && growthPerHour > 0 ? ` at +${formatCompactTokens(growthPerHour)}/h` : "";
  if (outlook.past && !enrolled) {
    return {
      line: compactOn ? "Past its compact line, but not enrolled, so nothing will ask it." : "Past its compact line. Smart Compact is off, so nothing will ask it.",
      tone: outlook.tone,
    };
  }
  if (outlook.pastNow) {
    return { line: "Past its mid-turn line. Smart Compact is asking it to finish the step it is on and compact.", tone: outlook.tone };
  }
  if (outlook.past) {
    const next = outlook.untilNowMs !== null
      ? ` Reaches its mid-turn line in about ${formatDuration(outlook.untilNowMs)}${pace}.`
      : outlook.nowAt !== null ? ` From ${outlook.nowAt}% it is asked mid-turn.` : "";
    return { line: `Past its end-of-turn line, so it is asked at the end of each turn whether to compact.${next}`, tone: outlook.tone };
  }
  if (outlook.untilCompactMs !== null) {
    const upper = outlook.untilNowMs !== null ? ` and its mid-turn line in about ${formatDuration(outlook.untilNowMs)}` : "";
    return { line: `Reaches its end-of-turn line in about ${formatDuration(outlook.untilCompactMs)}${upper}${pace}.`, tone: "default" };
  }
  return { line: outlook.nowAt !== null ? "Below both compact lines and not growing right now." : "Below its compact line and not growing right now.", tone: "default" };
}

/** The overview row's short line, or null when there is nothing to add. */
export function outlookShort(outlook: ContextOutlook, enrolled: boolean): string | null {
  if (outlook.past && !enrolled) return "Past its compact line · not enrolled";
  if (outlook.pastNow) return "Past its mid-turn line · asked now";
  if (outlook.past) {
    return outlook.untilNowMs !== null
      ? `Past its end-of-turn line · mid-turn in ~${formatDuration(outlook.untilNowMs)}`
      : "Past its end-of-turn line · asked at the end of a turn";
  }
  if (outlook.untilCompactMs === null) return null;
  return outlook.untilNowMs !== null && outlook.nowAt !== null
    ? `${outlook.compactAt}% in ~${formatDuration(outlook.untilCompactMs)} · ${outlook.nowAt}% in ~${formatDuration(outlook.untilNowMs)}`
    : `Reaches it in ~${formatDuration(outlook.untilCompactMs)}`;
}
