/**
 * What the one Smart Session pill says, as plain functions: whether a session gets
 * one, and its label and title. Kept apart from `pill.tsx` so tests can run them.
 */
import { formatClock } from "../shared/format.ts";
import { contextOutlook } from "../shared/forecast.ts";
import { pausePill } from "../shared/guard/presentation.ts";
import type { DirectoryAgent } from "./agents.ts";
import { pillPause, sessionProtection, type GuardStatus } from "./guard/status.ts";
import { linesOf, type PillState } from "./pill-store.ts";

type LinesPills = Pick<PillState, "enrolled" | "thresholds" | "hardLimitPct" | "own" | "compactOn">;

/** Everything the ring shows about one agent's context, for the icon, label and title. */
export function pillPresentation(agentId: string, agent: Pick<DirectoryAgent, "usedTokens" | "maxTokens"> | undefined, pills: LinesPills) {
  const { compactOn } = pills, enrolled = pills.enrolled.has(agentId);
  const known = agent !== undefined && agent.usedTokens !== null && agent.maxTokens !== null;
  const compactWords = !compactOn ? "Smart Compact off" : enrolled ? null : "Smart Compact off for this session";
  if (!known) {
    return {
      label: compactOn ? "Smart Compact" : "Context",
      title: `${compactWords ?? "Smart Compact on"} · no context reading yet`,
      fraction: 0, mark: null as number | null, upper: null as number | null, tone: "default" as const, pct: null as number | null,
    };
  }
  const profile = linesOf(pills, agentId, agent.maxTokens!);
  const outlook = contextOutlook({ usedTokens: agent.usedTokens!, maxTokens: agent.maxTokens!, compactAtPct: profile.compact, compactNowAtPct: profile.now });
  const pct = Math.round(outlook.pct);
  // Short on purpose: the phone sheet uses the title as its one-line header.
  return {
    label: `${pct}%`,
    title: `Context ${pct}% full · ${compactWords ?? `asks at ${profile.compact}%, mid-turn at ${profile.now}%`}`,
    fraction: outlook.pct / 100, mark: profile.compact / 100, upper: profile.now / 100 as number | null, tone: outlook.tone, pct,
  };
}

/** Whether protection runs from this process, so the pill has something to say about it. */
function governing(status: GuardStatus | null): boolean {
  return status !== null && status.governor === "active" && status.policy.enabled;
}

/**
 * Whether one session gets a pill. A pause governed here always does; otherwise the
 * pill follows its preference and needs at least one of its features on.
 */
export function pillVisible(agentId: string, pills: Pick<PillState, "compactOn" | "pillOn">, status: GuardStatus | null, displayOn: boolean): boolean {
  if (pillPause(status, agentId) !== undefined) return true;
  return displayOn && pills.pillOn && (pills.compactOn || governing(status));
}

/** The pill's label and title: the pause when there is one, else the context. */
export function describePill(agentId: string, agent: Pick<DirectoryAgent, "usedTokens" | "maxTokens"> | undefined, pills: LinesPills, status: GuardStatus | null, now = Date.now()) {
  const pause = pillPause(status, agentId);
  if (pause !== undefined && status !== null) {
    const view = pausePill(pause, status.policy, now, (iso) => formatClock(iso));
    return { label: view.label, title: view.title };
  }
  const view = pillPresentation(agentId, agent, pills);
  const protection = sessionProtection(status, agentId);
  // Only the exception earns words: a protected session says nothing about it.
  const title = protection.kind === "on" && !protection.protected ? `${view.title} · not paused at the limit` : view.title;
  return { label: view.label, title };
}

