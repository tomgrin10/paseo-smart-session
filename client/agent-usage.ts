/**
 * One agent's context occupancy, for a pill on screen (Paseo 0.20+; see `host-agents.ts`). Two sources, newest wins:
 * - pushed: while the pill is visible it subscribes to `smart-session.context.usage`, which re-sends the reading the
 *   server's recorder already takes every minute (only when it changed), so the ring moves during a turn;
 * - read: one `fetch_agent` for this agent when the pill mounts, when a turn ends (so the final value shows at once,
 *   not up to a minute later) and when its popover opens.
 * No timer and no listing. Kept free of host modules so `agent-usage.test.ts` can run it.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { HostStateHooks } from "./host-agents.ts";

/** Context occupancy as of the agent's last reading; null fields until it has run a turn. */
export interface AgentUsage {
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
}

/** A reading pushed from the server (`shared/context-push.ts`). */
export interface PushedUsage extends AgentUsage {
  readonly agentId: string;
  /** When the server's recorder read the daemon's listing. */
  readonly at: string;
}

/**
 * The slice of the plugin client this needs: `paseo.agents.ref(id).refresh()` (one `fetch_agent`) and, on a host with
 * plugin subscriptions, `subscribe(contract, input, onEvent)`.
 */
interface UsageClient {
  readonly paseo: { readonly agents: unknown };
  readonly subscribe?: unknown;
}

type Subscribe = (contract: unknown, input: { agentId: string }, onEvent: (event: PushedUsage) => void) => (() => void) & { readonly ready?: Promise<void> };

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
export function createAgentUsage(client: UsageClient, contract: unknown = null, now: () => number = Date.now) {
  const usage = new Map<string, AgentUsage>();
  /** When each agent's kept reading was taken, so an older push never replaces a newer turn-end read. */
  const takenAt = new Map<string, number>();
  const pushes = new Map<string, { count: number; release: () => void }>();
  const inFlight = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let disposed = false;

  function set(agentId: string, next: AgentUsage, at: number): void {
    const known = usage.get(agentId);
    // A reading with no usage is not a reading of zero: keep the last one.
    if (next.usedTokens === null && known !== undefined) return;
    // Newest wins: a push taken before the last read (the recorder's minute is older than a turn-end read) is stale.
    if ((takenAt.get(agentId) ?? -Infinity) > at) return;
    takenAt.set(agentId, at);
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
        // Stamped when asked: the daemon's answer is at least this fresh.
        const asked = now();
        const result = await ref.call(client.paseo.agents, agentId).refresh();
        if (!disposed && result?.agent) set(agentId, usageOf(result.agent.lastUsage), asked);
      } catch {
        // The popover's own context read still answers; the next status change retries.
      } finally {
        inFlight.delete(agentId);
      }
    })();
    inFlight.set(agentId, task);
    return task;
  }

  /** A pushed reading from the server. */
  function receive(event: PushedUsage): void {
    if (disposed || typeof event?.agentId !== "string") return;
    const at = Date.parse(event.at);
    set(event.agentId, usageOf({ contextWindowUsedTokens: event.usedTokens ?? undefined, contextWindowMaxTokens: event.maxTokens ?? undefined }), Number.isFinite(at) ? at : -Infinity);
  }

  /**
   * Subscribes to this agent's pushed readings while a visible pill holds it; pills of one agent share one
   * subscription, released with the last. Nothing on a host without plugin subscriptions, or with no contract.
   */
  function follow(agentId: string): () => void {
    const subscribeTo = client.subscribe as Subscribe | undefined;
    if (disposed || contract === null || typeof subscribeTo !== "function" || agentId === "") return () => {};
    let held = pushes.get(agentId);
    if (held === undefined) {
      let release: () => void = () => {};
      try {
        const handle = subscribeTo.call(client, contract, { agentId }, receive);
        // A daemon without plugin subscriptions refuses: the reads still answer.
        handle.ready?.catch(() => undefined);
        release = () => {
          try { handle(); } catch { /* already gone */ }
        };
      } catch {
        // Same: no subscription, reads only.
      }
      held = { count: 0, release };
      pushes.set(agentId, held);
    }
    held.count += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = pushes.get(agentId);
      if (current === undefined) return;
      current.count -= 1;
      if (current.count <= 0) {
        pushes.delete(agentId);
        current.release();
      }
    };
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
    receive,
    follow,
    following: () => [...pushes.keys()],
    subscribe,
    version: getVersion,
    /**
     * This agent's usage, for a component on screen: pushed while `visible`, read on mount and when a turn ends
     * (`readsUsage`). No timer, and nothing for agents not on screen.
     */
    useUsage(hooks: HostStateHooks, agentId: string, visible = true): AgentUsage | undefined {
      useSyncExternalStore(subscribe, getVersion, getVersion);
      // Pushed readings only while this pill is shown: subscribe when it appears, release when it hides or unmounts.
      useEffect(() => (visible ? follow(agentId) : undefined), [agentId, visible]);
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
      for (const held of pushes.values()) held.release();
      pushes.clear();
      listeners.clear();
      usage.clear();
    },
  };
}

export type AgentUsageStore = ReturnType<typeof createAgentUsage>;
