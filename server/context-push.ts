/**
 * Pushes each agent's context occupancy to the pills subscribed for it (`shared/context-push.ts`).
 *
 * Fed only by the recorder's existing minute tick (`publishContext`, called with the agents it already listed). This
 * module never reads the daemon itself, holds no timer, and sends an agent's reading only to its subscribers and only
 * when it changed since the last one they got. `context-push.test.ts` pins all three.
 */
import type { ContextUsageEvent } from "../shared/context-push.ts";

interface Row {
  readonly id: string;
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
}

type Listener = (event: ContextUsageEvent) => void;

export function createContextHub() {
  const subscribers = new Map<string, Set<Listener>>();
  /** The newest reading of every listed agent, so a new subscriber gets one at once without a read. */
  const latest = new Map<string, ContextUsageEvent>();

  return {
    /** Called by the recorder with the rows it already read; pushes only changed readings, only to subscribers. */
    publish(rows: readonly Row[], at: string): number {
      let pushed = 0;
      const seen = new Set<string>();
      for (const row of rows) {
        seen.add(row.id);
        const known = latest.get(row.id);
        if (known !== undefined && known.usedTokens === row.usedTokens && known.maxTokens === row.maxTokens) continue;
        const event: ContextUsageEvent = { agentId: row.id, usedTokens: row.usedTokens, maxTokens: row.maxTokens, at };
        latest.set(row.id, event);
        for (const listener of subscribers.get(row.id) ?? []) {
          listener(event);
          pushed += 1;
        }
      }
      for (const agentId of [...latest.keys()]) if (!seen.has(agentId)) latest.delete(agentId);
      return pushed;
    },
    /** A visible pill's subscription. Gets the last reading at once when there is one; returns its release. */
    subscribe(agentId: string, listener: Listener): () => void {
      let set = subscribers.get(agentId);
      if (set === undefined) subscribers.set(agentId, (set = new Set()));
      set.add(listener);
      const known = latest.get(agentId);
      if (known !== undefined) listener(known);
      return () => {
        set!.delete(listener);
        if (set!.size === 0 && subscribers.get(agentId) === set) subscribers.delete(agentId);
      };
    },
    subscriberCount: () => [...subscribers.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

/** The one hub of this server process: the recorder publishes into it, the subscription handler reads from it. */
export const contextHub = createContextHub();
