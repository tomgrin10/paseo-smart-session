/**
 * Delivery for compaction requests.
 *
 * The queue lives on the daemon so a request survives a plugin reload, a Paseo
 * restart, and the client that made it going away. Delivery waits for the target
 * agent to be idle, then sends `/compact <instructions>` — which Paseo routes as a
 * real command rather than as text the model reads.
 *
 * This file decides nothing. Every request in the queue was put there by the agent
 * it belongs to, a person, a setting a person turned on, or the last resort for a session
 * whose auto-compact Smart Session took over (`server/last-resort.ts`); the governor's whole job is to carry it out at a
 * moment when doing so is safe, and then, when requested, to hand the emptied
 * session back its state file. Those are the only things this plugin ever says to
 * an agent.
 */

import { appFeedHub } from "./app-feed.ts";
import { daemonVersion, readAgent, readAgents, sendToAgent, withdrawFromAgent, withDaemon } from "./daemon.ts";
import { flush, resetTick } from "./compaction-tick.ts";
import { queue } from "./compaction-queue.ts";
import { lifecycle } from "../shared/lifecycle.ts";
import { conversationFull } from "../shared/full.ts";
import { readCompactOutcome, readFreed, readPlan, recoverFull, resend } from "./full.ts";
import { readSettings } from "./settings.ts";

export { queue };

const TICK_MS = 15_000;
/** Paseo tells of a turn's end a moment before it lists the agent at rest. */
const SETTLE_MS = 750;

/**
 * A turn ended. When it failed on a full conversation, that is compacted now; and a compaction already queued goes out
 * now rather than up to a tick later, when the next message may have started another turn.
 */
let ended: (agentId: string, error: string | null) => void = () => undefined;
export const turnEnded = (agentId: string, error: string | null): void => ended(agentId, error);

function startGovernor(): void {
  let running = false;
  let stopped = false;
  let again = false;

  const tick = async () => {
    if (stopped) return;
    if (running) {
      again = true; // A turn ended meanwhile: look once more, not a whole tick later.
      return;
    }
    running = true;
    again = false;
    try {
      await queue.announceFull((await readSettings()).enabled);
      await flush({ withDaemon, readAgents, sendToAgent, withdraw: withdrawFromAgent, daemonVersion, readPlan, readCompactOutcome, readFreed, resend });
    } catch (error) {
      console.error("[smart-session] governor tick failed", String(error));
    } finally {
      running = false;
      if (again && !stopped) void tick();
    }
  };

  const soon = new Set<ReturnType<typeof setTimeout>>();
  ended = (agentId, error) => {
    const timer = setTimeout(() => {
      soon.delete(timer);
      void (async () => {
        if (conversationFull(error)) {
          await withDaemon(async (client) => {
            const agent = await readAgent(client, agentId);
            if (agent !== null) await recoverFull(client, agent);
          });
        } else if (!(await queue.list()).some((row) => row.agentId === agentId && (row.state === "pending" || (row.origin === "full" && row.state === "sent" && row.resentAt === undefined && (row.resend?.length ?? 0) > 0)))) return;
        await tick();
      })().catch((failure: unknown) => console.error("[smart-session] could not follow a turn's end", String(failure)));
    }, SETTLE_MS);
    timer.unref?.();
    soon.add(timer);
  };

  void queue
    .recoverLost()
    .then((count) => {
      if (count > 0) console.log(`[smart-session] re-queued ${count} compaction(s) a restart interrupted or lost`);
    })
    .catch((error: unknown) => console.error("[smart-session] recovery failed", String(error)))
    .then(tick);

  const timer = setInterval(() => {
    // Agents write their task state from their own processes, which enrols them: an open app hears of it here.
    appFeedHub.changed("pills");
    void tick();
  }, TICK_MS);

  lifecycle.teardowns.push(() => {
    stopped = true;
    ended = () => undefined;
    clearInterval(timer);
    for (const waiting of soon) clearTimeout(waiting);
    resetTick();
    return queue.announceFull(false);
  });
}

startGovernor();
