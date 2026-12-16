/**
 * One server feed kept open (plugin subscriptions, Paseo 0.17.1+; invariant `push-before-poll`). While `live` is true
 * the caller doesn't poll; while it is false it polls its RPC exactly as before.
 *
 * A subscription ends when the worker restarts (a plugin reload or a crash), and a host refuses one it can't serve (an
 * older daemon, or an older worker mid-reload). Either way the feed calls `down()` (the caller reads at once and polls)
 * and subscribes again: every second for the first 15 tries, then backing off to every 30 s. An acknowledged
 * subscription calls `up()` (the caller stops polling); the retry count starts over only once it stayed open for
 * `FEED_STEADY_MS`, so a host that acknowledges and drops at once costs a read per retry, never one a second for long.
 * A websocket reconnect is the host's: it replays open subscriptions itself. No subscribe at all (0.14-0.17.0): null.
 */
export type Feed = { readonly live: boolean; stop(): void };

export const FEED_RETRY_FAST = 15;
export const FEED_STEADY_MS = 30_000;
export const feedRetryMs = (attempt: number) => attempt < FEED_RETRY_FAST ? 1_000 : Math.min(30_000, 1_000 * 2 ** (attempt - FEED_RETRY_FAST + 1));

type Handle = (() => void) & { readonly ready?: Promise<void> };
type Subscribe = (contract: unknown, input: unknown, onEvent: (event: unknown) => void, options?: { onClosed?: () => void }) => Handle;

export function openFeed<E>(
  client: object,
  contract: { name: string; event: { safeParse(value: unknown): { success: true; data: E } | { success: false } } },
  o: { event: (event: E) => void; up: () => void; down: () => void },
): Feed | null {
  const subscribe = (client as { subscribe?: unknown }).subscribe;
  if (typeof subscribe !== "function") return null;
  let live = false;
  let stopped = false;
  let attempt = 0;
  let generation = 0;
  let handle: Handle | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let steady: ReturnType<typeof setTimeout> | null = null;
  const unsteady = () => { if (steady) clearTimeout(steady); steady = null; };
  const start = () => {
    retry = null;
    const mine = ++generation;
    const closed = () => {
      if (stopped || mine !== generation) return;
      generation += 1; // later callbacks from this subscription are stale
      unsteady();
      const old = handle;
      handle = null;
      try { old?.(); } catch { /* already gone */ }
      const wasLive = live;
      live = false;
      retry = setTimeout(start, feedRetryMs(attempt++));
      if (wasLive) o.down();
    };
    try {
      const h = (subscribe as Subscribe).call(client, contract, {}, (event) => {
        if (stopped || mine !== generation) return;
        const parsed = contract.event.safeParse(event);
        if (parsed.success) o.event(parsed.data);
      }, { onClosed: closed });
      handle = h;
      Promise.resolve(h.ready).then(() => {
        if (stopped || mine !== generation) return;
        if (!live) { live = true; o.up(); }
        unsteady();
        steady = setTimeout(() => { steady = null; if (!stopped && mine === generation) attempt = 0; }, FEED_STEADY_MS);
      }, closed);
    } catch { closed(); }
  };
  start();
  return {
    get live() { return live; },
    stop() {
      stopped = true;
      unsteady();
      if (retry) clearTimeout(retry);
      try { handle?.(); } catch { /* already gone */ }
      handle = null;
    },
  };
}
