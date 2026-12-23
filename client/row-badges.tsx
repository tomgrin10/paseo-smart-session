/**
 * Badges on a sidebar workspace row (Paseo 0.17.1+): the held badge, and with ZeroSub the account the
 * workspace's sessions run on. The words are `shared/guard/row-badge.ts`; this file only picks one
 * workspace's pauses and agents out of the bundle's existing reads (the guard status poll, the
 * subscriptions poll and the agents) and adds no poll of its own. The agents are read once for all rows,
 * and a row draws again only when its own badge changed (`row-costs-nothing`, `client/row-store.tsx`).
 *
 * Feature-detected: an older Paseo has no `addWorkspaceRowBadgeItem` (and no `WorkspaceRowBadge`), so
 * nothing registers and the server keeps the held workspace label (`server/guard/labels.ts`).
 */
import { useMemo, useSyncExternalStore, type ComponentType } from "react";
import * as ui from "@getpaseo/plugin/client/ui";
import type { PluginClientContext } from "@getpaseo/plugin/client";

import { formatMoment } from "../shared/forecast.ts";
import { isPending, type Pause } from "../shared/guard/policy.ts";
import { accountBadge, heldBadge, type RowBadgeView } from "../shared/guard/row-badge.ts";
import { badgePauses } from "../shared/guard/attention.ts";
import type { AgentDirectory } from "./agents.ts";
import type { HostAgent, HostAgentState } from "./host-agents.ts";
import { guardSnapshot, subscribeGuard } from "./guard/status.ts";
import { createKeeper, createRowViews } from "./row-store.tsx";
import { hasSubscriptions, subscribeSubscriptions, subscriptionsSnapshot } from "./subscriptions.ts";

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

  let placed: Placed = NOWHERE;
  const sameView = (a: RowBadgeView, b: RowBadgeView) => a.label === b.label && a.tone === b.tone && a.accessibilityLabel === b.accessibilityLabel;

  /** Holds the rows speak of: only those this process governs, as on the pill (another governor draws its own). */
  function holds(): Pause[] {
    const status = guardSnapshot();
    if (status === null || status.governor !== "active") return [];
    // An `attention` hold Follow-up shows in Needs you is left to that row (`badgePauses`); without Follow-up `inbox` is empty.
    return badgePauses(status.pauses, new Set(status.inbox ?? [])).filter(isPending);
  }
  const held = createRowViews<RowBadgeView>((workspaceId) => {
    const here = holds().filter((pause) => (placed.workspaceOf.get(pause.agentId) ?? pause.workspaceId) === workspaceId);
    const now = Date.now();
    return heldBadge(here, now, (iso) => formatMoment(iso, now));
  }, sameView);
  const account = createRowViews<RowBadgeView>((workspaceId) => accountBadge(subscriptionsSnapshot(), placed.open.get(workspaceId) ?? []), sameView);

  const keeper = createKeeper<Placed>({
    useReading: "hooks" in agents ? hostReading(agents) : directoryReading(agents),
    // With nothing held and no accounts to name, no row has a badge: read no agents.
    needed: () => holds().length > 0 || hasSubscriptions(subscriptionsSnapshot()),
    publish(reading) {
      placed = reading;
      held.update();
      account.update();
    },
    tick: () => held.update(),
  });
  const offGuard = subscribeGuard(() => { keeper.update(); held.update(); });
  const offSubscriptions = subscribeSubscriptions(() => { keeper.update(); account.update(); });

  const badge = (views: typeof held, icon: string): ComponentType<{ workspaceId: string }> => function PlacedBadge({ workspaceId }) {
    const view = views.useView(workspaceId);
    return (
      <>
        <keeper.Slot />
        {view === null ? null : <Badge icon={icon} label={view.label} tone={view.tone} accessibilityLabel={view.accessibilityLabel} />}
      </>
    );
  };

  return [
    add({ id: HELD_BADGE_ID, title: "Held sessions", icon: "Pause", Component: badge(held, "Pause") }),
    add({ id: ACCOUNT_BADGE_ID, title: "Accounts", icon: "UserRound", Component: badge(account, "UserRound") }),
    offGuard,
    offSubscriptions,
  ];
}

/** Where the agents are: what both badges need of them. */
interface Placed {
  workspaceOf: ReadonlyMap<string, string>;
  /** Each workspace's open agents. */
  open: ReadonlyMap<string, readonly string[]>;
}
const NOWHERE: Placed = { workspaceOf: new Map(), open: new Map() };

/** Older hosts: this bundle's own agent directory (`client/agents.ts`). */
function directoryReading(agents: AgentDirectory): () => Placed {
  return function useDirectory() {
    const version = useSyncExternalStore(agents.subscribe, agents.version, agents.version);
    return useMemo(() => {
      const workspaceOf = new Map<string, string>();
      const open = new Map<string, string[]>();
      for (const [id, agent] of agents.current()) {
        workspaceOf.set(id, agent.workspaceId);
        if (agent.closed) continue;
        const list = open.get(agent.workspaceId);
        if (list === undefined) open.set(agent.workspaceId, [id]);
        else list.push(id);
      }
      return { workspaceOf, open };
    }, [version]);
  };
}

const ALL = "all:";
const OPEN = "open:";

/**
 * Paseo 0.20+: the host's own agents, by workspace, in one grouped read; nothing listed by this bundle. The host keeps
 * the same groups until an agent opens, closes, moves or goes, so a session at work changes nothing here.
 */
function hostReading(state: HostAgentState): () => Placed {
  const groupBy = (agent: HostAgent) => agent.status === "closed" ? [ALL + agent.workspaceId] : [ALL + agent.workspaceId, OPEN + agent.workspaceId];
  return function useHostAgents() {
    const groups = state.hooks.useAgents({ groupBy });
    return useMemo(() => {
      const workspaceOf = new Map<string, string>();
      const open = new Map<string, readonly string[]>();
      for (const { key, items } of groups) {
        if (key.startsWith(OPEN)) open.set(key.slice(OPEN.length), items.map((ref) => ref.id));
        else for (const ref of items) workspaceOf.set(ref.id, key.slice(ALL.length));
      }
      return { workspaceOf, open };
    }, [groups]);
  };
}
