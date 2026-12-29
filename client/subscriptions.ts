/**
 * ZeroSub subscriptions for this client bundle: one reading of
 * `smart-session.subscriptions` (`client/app-feed.ts` keeps it current) that the overview, the sidebar row and the
 * pill's popover all read. Without ZeroSub it says `zerosub: false`, and every view looks exactly as it does without
 * this file.
 */
import type { z } from "zod";

import { subscriptionsStatus } from "../shared/smart-session.ts";
import { poolForecast, type Family, type PoolForecast } from "../shared/subscriptions.ts";

export type Subscriptions = z.infer<(typeof subscriptionsStatus)["output"]>;

let current: Subscriptions | null = null;
const listeners = new Set<() => void>();

export function subscriptionsSnapshot(): Subscriptions | null {
  return current;
}

export function subscribeSubscriptions(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishSubscriptions(next: Subscriptions | null): void {
  current = next;
  for (const listener of [...listeners]) listener();
}

/** The families worth a pooled view: ZeroSub on, and at least one account in them. */
export function pools(subs: Subscriptions | null, now: number): PoolForecast[] {
  if (!subs?.zerosub) return [];
  const families = (["claude", "codex"] as Family[]).filter((family) => subs.accounts.some((a) => a.family === family));
  return families.map((family) => poolForecast(subs.accounts, family, now, { autoSwitch: subs.autoSwitch }));
}

/** Whether the views speak about subscriptions at all: ZeroSub with more than one login. */
export function hasSubscriptions(subs: Subscriptions | null): subs is Subscriptions {
  return subs?.zerosub === true && subs.accounts.length > 1;
}
