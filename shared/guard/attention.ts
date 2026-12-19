import type { Pause } from "./policy.ts";
import { isPending } from "./policy.ts";

/**
 * The guard's items for Follow-up's Needs you: a hold in `attention` (paused, then something changed, so the guard
 * can't continue it alone), and a hold that stopped work and ended with nothing sent (`unattended`,
 * `a-guard-hold-always-hands-back`) until its session runs again. A normal plan-limit pause needs nothing from a
 * person and never goes there.
 */
export function guardAttentionItems(pauses: readonly Pause[]) {
  const held = pauses.filter(p => isPending(p) && p.settledAt === null && p.phase === "attention").map(p => ({
    key: `pause:${p.id}`,
    ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
    agentId: p.agentId,
    title: "Paused session needs a look",
    detail: "Session Guard paused it at the usage limit, then something changed, so it won't continue on its own.",
    severity: "warning" as const,
  }));
  const stopped = pauses.filter(p => p.phase === "cancelled" && p.unattended === true).map(p => ({
    key: `pause:${p.id}`,
    ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
    agentId: p.agentId,
    title: "Session stopped mid-task",
    detail: "Session Guard paused it at the usage limit and the hold ended without a continue. Send it a message to carry on.",
    severity: "warning" as const,
  }));
  return [...held, ...stopped];
}

/** The held pauses a workspace badge still shows: an `attention` hold Follow-up shows in Needs you is left to it. */
export function badgePauses(pauses: readonly Pause[], taken: ReadonlySet<string>): Pause[] {
  return pauses.filter(p => !(p.phase === "attention" && taken.has(`pause:${p.id}`)));
}
