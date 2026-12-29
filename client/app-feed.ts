/**
 * What the open app keeps on screen from Smart Session: who is enrolled (the pills), ZeroSub's subscriptions, the
 * budget (the sidebar row) and the usage cards. One subscription for all of them, opened after the app's next paint;
 * while the host doesn't serve it, each is read at its own pace (`push-before-poll`).
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";

import { appFeed, type AppFeedEvent } from "../shared/app-feed.ts";
import { enrolmentState } from "../shared/governor.ts";
import { budgetStatus, subscriptionsStatus } from "../shared/smart-session.ts";
import { openFeed, type Feed } from "./feed.ts";
import type { Live } from "./live.ts";
import { refreshPills } from "./pill-store.ts";
import { publishSubscriptions, subscriptionsSnapshot } from "./subscriptions.ts";
import type { UsageCardsWatch } from "./usage-hide.ts";

/** With no push: enrolment, for changes made somewhere else. */
const PILLS_POLL_MS = 20_000;
/** ZeroSub refreshes an account in use every few minutes; half a minute keeps up. */
const ZEROSUB_POLL_MS = 30_000;
/** Without ZeroSub: only to notice it being turned on. */
const IDLE_POLL_MS = 5 * 60_000;
const BUDGET_POLL_MS = 2 * 60_000;
/** A hidden tab paints nothing: open the feed anyway after this long. */
const PAINT_MS = 1_000;

/** Runs `then` once the next frame is on screen; at once where there are no frames. Returns its cancel. */
function afterPaint(then: () => void): () => void {
  const frame = (globalThis as { requestAnimationFrame?: (callback: () => void) => unknown }).requestAnimationFrame;
  if (typeof frame !== "function") { then(); return () => {}; }
  let done = false;
  const go = () => { if (done) return; done = true; clearTimeout(timer); then(); };
  const timer = setTimeout(go, PAINT_MS);
  frame(() => { setTimeout(go, 0); });
  return () => { done = true; clearTimeout(timer); };
}

export function watchApp(client: PluginClientContext, live: Pick<Live, "setBudget" | "setSubscriptions">, cards: Pick<UsageCardsWatch, "set" | "refresh">): () => void {
  let stopped = false;
  let polling = false;
  let feed: Feed | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const receive = (event: AppFeedEvent) => {
    const { pills, subscriptions, budget, usageCards } = event;
    if (pills) void refreshPills(async () => pills);
    if (subscriptions) { publishSubscriptions(subscriptions); live.setSubscriptions(subscriptions); }
    if (budget) live.setBudget(budget);
    if (usageCards) cards.set(usageCards.cards);
  };
  /** Reads now, then again after `every()` for as long as there is no push. */
  const poll = (read: () => Promise<void>, every: () => number) => {
    const run = async () => {
      await read().catch(() => undefined); // Keep the last reading across a brief disconnect.
      if (stopped || !polling) return;
      const timer = setTimeout(() => { timers.delete(timer); void run(); }, every());
      timers.add(timer);
    };
    void run();
  };
  const startPolls = () => {
    if (stopped || polling) return;
    polling = true;
    const take = (event: AppFeedEvent) => { if (!stopped) receive(event); };
    poll(() => refreshPills((input) => client.rpc(enrolmentState, input)), () => PILLS_POLL_MS);
    poll(async () => take({ subscriptions: await client.rpc(subscriptionsStatus, { brief: true }) }), () => subscriptionsSnapshot()?.zerosub ? ZEROSUB_POLL_MS : IDLE_POLL_MS);
    poll(async () => take({ budget: await client.rpc(budgetStatus, { brief: true }) }), () => BUDGET_POLL_MS);
    cards.refresh(); // Read again when the pointer nears the cards, as they always are.
  };
  const stopPolls = () => {
    polling = false;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };

  const cancelOpen = afterPaint(() => {
    feed = openFeed(client, appFeed, { event: (event) => { if (!stopped) receive(event); }, up: stopPolls, down: startPolls });
    if (feed === null) startPolls();
  });
  return () => {
    stopped = true;
    cancelOpen();
    feed?.stop();
    stopPolls();
  };
}
