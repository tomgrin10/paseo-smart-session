/**
 * One agent's context occupancy, read for that agent alone and only while something on screen needs it (Paseo 0.20+;
 * see `host-agents.ts`). Kept free of host modules so `agent-usage.test.ts` can run it.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { HostStateHooks } from "./host-agents.ts";

/** Context occupancy as of the agent's last reading; null fields until it has run a turn. */
export interface AgentUsage {
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
}

/** The slice of the plugin client this needs: `paseo.agents.ref(id).refresh()`, one `fetch_agent`. */
interface UsageClient {
  readonly paseo: { readonly agents: unknown };
}

/**
 * When the on-screen pill reads its agent's usage: when it mounts, and when a turn ends (the host's snapshot of the
 * agent goes from working to settled, a change the host already pushes). Never on a timer: Paseo's snapshot doesn't
 * carry `lastUsage` and isn't touched when it changes, so mid-turn the pill keeps its last reading until the turn ends.
 * `previous` is undefined before the first render's decision.
 */
export function readsUsage(previous: boolean | undefined, settled: boolean | null): boolean {
  if (previous === undefined) return true;
  return previous === false && settled === true;
}

interface UsageAgentHandle {
  refresh(): Promise<{ agent?: { lastUsage?: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null } } | null>;
}

function usageOf(lastUsage: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null | undefined): AgentUsage {
  const used = lastUsage?.contextWindowUsedTokens;
  const max = lastUsage?.contextWindowMaxTokens;
  return {
    usedTokens: typeof used === "number" && Number.isFinite(used) ? used : null,
    maxTokens: typeof max === "number" && Number.isFinite(max) && max > 0 ? max : null,
  };
}

/**
 * Per-agent usage, fetched one agent at a time and only when asked. Shared by the pill and its popover, so opening
 * the popover reads what the pill already has.
 */
export function createAgentUsage(client: UsageClient) {
  const usage = new Map<string, AgentUsage>();
  const inFlight = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let disposed = false;

  function set(agentId: string, next: AgentUsage): void {
    const known = usage.get(agentId);
    // A reading with no usage is not a reading of zero: keep the last one.
    if (next.usedTokens === null && known !== undefined) return;
    if (known !== undefined && known.usedTokens === next.usedTokens && known.maxTokens === next.maxTokens) return;
    usage.set(agentId, next);
    version += 1;
    for (const listener of [...listeners]) listener();
  }

  /** One `fetch_agent` for this agent; a read already in flight is shared. */
  function read(agentId: string): Promise<void> {
    const pending = inFlight.get(agentId);
    if (pending) return pending;
    const ref = (client.paseo.agents as unknown as { ref?: (id: string) => UsageAgentHandle }).ref;
    if (disposed || typeof ref !== "function" || agentId === "") return Promise.resolve();
    const task = (async () => {
      try {
        const result = await ref.call(client.paseo.agents, agentId).refresh();
        if (!disposed && result?.agent) set(agentId, usageOf(result.agent.lastUsage));
      } catch {
        // The popover's own context read still answers; the next status change retries.
      } finally {
        inFlight.delete(agentId);
      }
    })();
    inFlight.set(agentId, task);
    return task;
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getVersion = () => version;

  return {
    get: (agentId: string): AgentUsage | undefined => usage.get(agentId),
    read,
    subscribe,
    version: getVersion,
    /**
     * This agent's usage, for a component on screen (`readsUsage`): read on mount and when a turn ends. No timer,
     * and nothing for agents not on screen.
     */
    useUsage(hooks: HostStateHooks, agentId: string): AgentUsage | undefined {
      useSyncExternalStore(subscribe, getVersion, getVersion);
      const settled = hooks.useAgent(agentId, (agent) => agent.status !== "running" && agent.status !== "initializing", Object.is);
      const previous = useRef<{ agentId: string; settled: boolean | null } | null>(null);
      useEffect(() => {
        const before = previous.current?.agentId === agentId ? previous.current.settled ?? undefined : undefined;
        if (readsUsage(before, settled)) void read(agentId);
        previous.current = { agentId, settled };
      }, [agentId, settled]);
      return usage.get(agentId);
    },
    dispose(): void {
      disposed = true;
      listeners.clear();
      usage.clear();
    },
  };
}

export type AgentUsageStore = ReturnType<typeof createAgentUsage>;
