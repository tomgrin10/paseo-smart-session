import type { Pause } from "./policy.ts";
import { isPending } from "./policy.ts";

/**
 * The guard's items for Follow-up's Needs you: only a hold in `attention` (paused, then something changed, so the guard
 * can't continue it alone). A normal plan-limit pause needs nothing from a person and never goes there.
 */
export function guardAttentionItems(pauses: readonly Pause[]) {
  return pauses.filter(p => isPending(p) && p.settledAt === null && p.phase === "attention").map(p => ({
    key: `pause:${p.id}`,
    ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
    agentId: p.agentId,
    title: "Paused session needs a look",
    detail: "Session Guard paused it at the usage limit, then something changed, so it won't continue on its own.",
    severity: "warning" as const,
  }));
}

/** The held pauses a workspace badge still shows: an `attention` hold Follow-up shows in Needs you is left to it. */
export function badgePauses(pauses: readonly Pause[], taken: ReadonlySet<string>): Pause[] {
  return pauses.filter(p => !(p.phase === "attention" && taken.has(`pause:${p.id}`)));
}
