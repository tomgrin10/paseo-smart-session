/**
 * Badges on a sidebar workspace row (Paseo 0.17.1+): the held badge, and with ZeroSub the account the
 * workspace's sessions run on. The words are `shared/guard/row-badge.ts`; this file only picks one
 * workspace's pauses and agents out of the bundle's existing reads (the guard status poll, the
 * subscriptions poll and the agent directory) and adds no poll of its own.
 *
 * Feature-detected: an older Paseo has no `addWorkspaceRowBadgeItem` (and no `WorkspaceRowBadge`), so
 * nothing registers and the server keeps the held workspace label (`server/guard/labels.ts`).
 */
import { useSyncExternalStore, type ComponentType } from "react";
import * as ui from "@getpaseo/plugin/client/ui";
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";

import { formatMoment } from "../shared/forecast.ts";
import { isPending } from "../shared/guard/policy.ts";
import { accountBadge, heldBadge, type RowBadgeView } from "../shared/guard/row-badge.ts";
import { badgePauses } from "../shared/guard/attention.ts";
import type { AgentDirectory } from "./agents.ts";
import type { HostAgentState } from "./host-agents.ts";
import { guardSnapshot, subscribeGuard } from "./guard/status.ts";
import { subscribeSubscriptions, subscriptionsSnapshot } from "./subscriptions.ts";

/** The item ids, also each item's toggle in the sidebar's Show menu. `check-bundles.mjs` pins them. */
export const HELD_BADGE_ID = "held";
export const ACCOUNT_BADGE_ID = "account";

/** Paseo 0.17.1's badge API, typed here because the repo builds against 0.14's types. */
interface RowBadgeItem {
  id: string;
  title: string;
  icon: string;
  Component: ComponentType<{ workspaceId: string }>;
}
type BadgeHost = PluginClientContext & { addWorkspaceRowBadgeItem?: (item: RowBadgeItem) => () => void | Promise<void> };
type BadgeProps = { icon?: string; label?: string; tone?: RowBadgeView["tone"]; accessibilityLabel?: string };

export function rowBadgesSupported(client: PluginClientContext): boolean {
  return typeof (client as BadgeHost).addWorkspaceRowBadgeItem === "function"
    && typeof (ui as unknown as { WorkspaceRowBadge?: unknown }).WorkspaceRowBadge !== "undefined";
}

export function contributeRowBadges(client: PluginClientContext, agents: AgentDirectory | HostAgentState): Array<() => void | Promise<void>> {
  const host = client as BadgeHost;
  const Found = (ui as unknown as { WorkspaceRowBadge?: ComponentType<BadgeProps> }).WorkspaceRowBadge;
  if (typeof host.addWorkspaceRowBadgeItem !== "function" || Found === undefined) return [];
  const Badge: ComponentType<BadgeProps> = Found;
  const add = (item: RowBadgeItem) => host.addWorkspaceRowBadgeItem!(item);
  const read = "hooks" in agents ? hostReader(agents) : directoryReader(agents);

  function HeldBadge({ workspaceId }: { workspaceId: string }) {
    const status = useSyncExternalStore(subscribeGuard, guardSnapshot, guardSnapshot);
    const workspaceOf = read.useWorkspaceOf(workspaceId);
    // Only holds this process governs, as on the pill: another governor draws its own.
    if (status === null || status.governor !== "active") return null;
    // An `attention` hold Follow-up shows in Needs you is left to that row (`badgePauses`); without Follow-up `inbox` is empty.
    const here = badgePauses(status.pauses, new Set(status.inbox ?? [])).filter((pause) => isPending(pause) && workspaceOf(pause.agentId, pause.workspaceId) === workspaceId);
    const now = Date.now();
    const view = heldBadge(here, now, (iso) => formatMoment(iso, now));
    return view === null ? null : <Badge icon="Pause" label={view.label} tone={view.tone} accessibilityLabel={view.accessibilityLabel} />;
  }

  function AccountBadge({ workspaceId }: { workspaceId: string }) {
    const subs = useSyncExternalStore(subscribeSubscriptions, subscriptionsSnapshot, subscriptionsSnapshot);
    const open = read.useOpenAgents(workspaceId);
    const view = accountBadge(subs, open);
    return view === null ? null : <Badge icon="UserRound" label={view.label} tone={view.tone} accessibilityLabel={view.accessibilityLabel} />;
  }

  return [
    add({ id: HELD_BADGE_ID, title: "Held sessions", icon: "Pause", Component: HeldBadge }),
    add({ id: ACCOUNT_BADGE_ID, title: "Accounts", icon: "UserRound", Component: AccountBadge }),
  ];
}

/** Which workspace an agent is in, and a workspace's open agents: what both badges need of the agents. */
interface BadgeAgents {
  /** Returns `workspaceOf(agentId, fallback)`; `fallback` answers for an agent the source doesn't know. */
  useWorkspaceOf(workspaceId: string): (agentId: string, fallback?: string) => string | undefined;
  useOpenAgents(workspaceId: string): string[];
}

/** Older hosts: this bundle's own agent directory (`client/agents.ts`). */
function directoryReader(agents: AgentDirectory): BadgeAgents {
  const useDirectory = () => useSyncExternalStore(agents.subscribe, agents.version, agents.version);
  return {
    useWorkspaceOf() {
      useDirectory();
      return (agentId, fallback) => agents.current().get(agentId)?.workspaceId ?? fallback;
    },
    useOpenAgents(workspaceId) {
      useDirectory();
      return [...agents.current()].filter(([, agent]) => agent.workspaceId === workspaceId && !agent.closed).map(([id]) => id);
    },
  };
}

/** Paseo 0.20+: the host's own agents, one row's worth at a time; nothing listed by this bundle. */
function hostReader(state: HostAgentState): BadgeAgents {
  const source = () => (pluginClient as unknown as { usePluginClientStateSource?: () => { getAgent(id: string): { workspaceId: string } | null } | null }).usePluginClientStateSource?.() ?? null;
  return {
    useWorkspaceOf(workspaceId) {
      const here = new Set(state.hooks.useAgents({ where: (agent) => agent.workspaceId === workspaceId }).map((ref) => ref.id));
      const known = source();
      return (agentId, fallback) => (here.has(agentId) ? workspaceId : known?.getAgent(agentId)?.workspaceId ?? fallback);
    },
    useOpenAgents(workspaceId) {
      return state.hooks.useAgents({ where: (agent) => agent.workspaceId === workspaceId && agent.status !== "closed" }).map((ref) => ref.id);
    },
  };
}
