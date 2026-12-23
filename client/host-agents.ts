/**
 * Agents read from the host's own client state (Paseo 0.20+), instead of a directory this bundle lists itself.
 *
 * Paseo keeps every agent and workspace in a replica cache it restores on open, and hands it to plugin surfaces
 * through the state hooks (`useAgent`, `useAgents`). Opening our own `agents.list({ subscribe: {} })` on top cost every
 * app open a full directory download (358 KB at 760 agents) on the same socket as the workspace being opened, so on a
 * host that can mount the pill per composer this bundle lists nothing: the pill, its popover and the row badges read
 * the host's state, and the one field it lacks, an agent's context occupancy (`lastUsage`), is fetched for that one
 * agent only, when its pill mounts, when its turn ends and when its popover opens (`agent-usage.ts`); no timer.
 *
 * The hooks come from the host at runtime; the repo builds against 0.14's types, so they are typed here and read off
 * the module namespace, never assumed (an older host simply has none and keeps `client/agents.ts`).
 */
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";

/** The part of `PluginAgentSnapshot` this bundle reads. */
export interface HostAgent {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly updatedAt: string;
  readonly lastActivityAt: string;
}

export { createAgentUsage, readsUsage, type AgentUsage, type AgentUsageStore } from "./agent-usage.ts";

type Equals<T> = (left: T | null, right: T | null) => boolean;
export interface HostStateHooks {
  useAgent<S>(agentId: string, selector: (agent: HostAgent) => S, equals?: Equals<S>): S | null;
  /** Runs over every agent on every agent change: once per plugin, never per row (`row-costs-nothing`). */
  useAgents(query: { groupBy: (agent: HostAgent) => readonly string[] }): readonly { readonly key: string; readonly items: readonly { readonly id: string }[] }[];
}

export interface ComposerPillItemProps {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly theme: import("@getpaseo/plugin").PluginTheme;
  readonly layout: { compact: boolean; platform: "ios" | "android" | "web" };
  openScreen(input: { screenId: string; params?: Record<string, string> }): void;
  openPopover(Content: ComponentType<ComposerPillPopoverProps>): void;
}
export interface ComposerPillPopoverProps {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly theme: import("@getpaseo/plugin").PluginTheme;
  readonly layout: { compact: boolean; platform: "ios" | "android" | "web" };
  close(): void;
}
export interface ComposerPillProps {
  icon: ComponentType<{ size: number; color: string }> | string;
  label: string;
  title?: string;
  onPress(): void;
}
type PillItemHost = PluginClientContext & {
  addComposerPillItem?: (item: { id: string; title: string; Component: ComponentType<ComposerPillItemProps> }) => () => void | Promise<void>;
};

/** Paseo 0.20's declarative pill and the state hooks, or null on an older host. */
export interface HostAgentState {
  readonly hooks: HostStateHooks;
  readonly ComposerPill: ComponentType<ComposerPillProps>;
  addComposerPillItem(item: { id: string; title: string; Component: ComponentType<ComposerPillItemProps> }): () => void | Promise<void>;
}

export function hostAgentState(client: PluginClientContext): HostAgentState | null {
  const host = client as PillItemHost;
  const hooks = pluginClient as unknown as Partial<HostStateHooks>;
  const ComposerPill = (ui as unknown as { ComposerPill?: ComponentType<ComposerPillProps> }).ComposerPill;
  if (typeof host.addComposerPillItem !== "function" || ComposerPill === undefined) return null;
  if (typeof hooks.useAgent !== "function" || typeof hooks.useAgents !== "function") return null;
  return {
    hooks: hooks as HostStateHooks,
    ComposerPill,
    addComposerPillItem: (item) => host.addComposerPillItem!(item),
  };
}

