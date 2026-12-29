/**
 * Invariant `push-before-poll`: the display document and the guard status reach the client as server pushes on a host
 * with plugin subscriptions, with no poll RPC, also after the worker restarts (a plugin reload); a host without them
 * (or one that refuses the feed) keeps the 5 s poll. Runs the real server feed, the real client store and the real
 * sidebar wiring over a fake host that serves subscriptions the way Paseo does (ack, push, close on a worker restart).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mock, test } from "node:test";
import ts from "typescript";

import { ValueFeed, serveFeed } from "./server/feed.ts";
import { FEED_FIRST_MS, FEED_STEADY_MS, openFeed } from "./client/feed.ts";
import { guardFailing, guardSnapshot, watchGuard } from "./client/guard/status.ts";
import { statusFeed, statusRpc } from "./shared/guard/contracts.ts";
import { PolicySchema } from "./shared/guard/policy.ts";
import * as display from "./shared/display.ts";
import { appFeedHub, serveAppFeed } from "./server/app-feed.ts";
import { watchApp } from "./client/app-feed.ts";
import { pillSnapshot } from "./client/pill-store.ts";
import { subscriptionsSnapshot } from "./client/subscriptions.ts";
import type { AppFeedEvent } from "./shared/app-feed.ts";

/** Lets every pending promise (an ack, a push, a read) run; the mocked timers don't move. */
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/**
 * A host and its plugin worker. `subscribe` acks a feed the worker serves and refuses one it doesn't (an older
 * worker or daemon); `restart` is a plugin reload: every open subscription closes, and the new worker serves again.
 */
function fakeHost(o: { subscriptions?: boolean; rpc: (method: string) => unknown }) {
  const handlers = new Map<string, (input: unknown, context: { push(event: unknown): Promise<void>; signal: AbortSignal }) => unknown>();
  const open = new Set<{ abort: AbortController; onClosed?: () => void }>();
  const rpcCalls: string[] = [];
  let subscribes = 0;
  const server = { handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) { handlers.set(contract.name, handler as never); } };
  const client: Record<string, unknown> = {
    rpc: async (contract: { name?: string; method?: string }) => {
      const method = contract.name ?? contract.method ?? "settings.read";
      rpcCalls.push(method);
      return o.rpc(method);
    },
  };
  if (o.subscriptions !== false) client.subscribe = (contract: { name: string }, input: unknown, onEvent: (event: unknown) => void, options?: { onClosed?: () => void }) => {
    subscribes += 1;
    const abort = new AbortController();
    const entry = { abort, onClosed: options?.onClosed };
    const handler = handlers.get(contract.name);
    let ready: Promise<void>;
    if (handler === undefined) { ready = Promise.reject(new Error(`unknown subscription ${contract.name}`)); ready.catch(() => undefined); }
    else {
      open.add(entry);
      const cleanup = handler(input, { push: async (event) => { if (!abort.signal.aborted) onEvent(event); }, signal: abort.signal });
      abort.signal.addEventListener("abort", () => { if (typeof cleanup === "function") cleanup(); }, { once: true });
      ready = Promise.resolve();
    }
    const release = () => { open.delete(entry); abort.abort(); };
    return Object.assign(release, { ready, release: async () => release() });
  };
  return {
    server, client, rpcCalls,
    get subscribes() { return subscribes; },
    get open() { return open.size; },
    restart(serve: () => void) {
      handlers.clear();
      for (const entry of [...open]) { open.delete(entry); entry.abort.abort(); entry.onClosed?.(); }
      serve();
    },
  };
}

const guardStatus = (overrides: Record<string, boolean>) => statusRpc.output.parse({
  governor: "active", standalone: false, checkedAt: null, error: null, pauses: [], overrides, policy: PolicySchema.parse({ enabled: true }), providers: [],
});

test("guard status: a change shows at once with no poll RPC, also after a plugin reload", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  let value = guardStatus({});
  const host = fakeHost({ rpc: () => value });
  const serve = () => { const feed = new ValueFeed({ read: async () => value }); serveFeed(host.server, statusFeed, feed); return feed; };
  let feed = serve();
  const stop = watchGuard(host.client as never);
  t.after(stop);
  await settle();
  assert.equal(host.open, 1);
  const reads = host.rpcCalls.length;
  assert.equal(reads, 0, "the feed brings the first value: nothing is read for it");

  value = guardStatus({ a: false });
  void feed.changed();
  await settle();
  assert.deepEqual(guardSnapshot()?.overrides, { a: false }, "pushed, without waiting out a poll");
  mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(host.rpcCalls.length, reads, "no poll while the feed is open");

  // A plugin reload: the worker restarts and every subscription closes.
  host.restart(() => { feed = serve(); });
  await settle();
  const afterClose = host.rpcCalls.length;
  assert.equal(afterClose, reads + 1, "the store reads once when the feed drops");
  mock.timers.tick(1_000); // the first retry
  await settle();
  assert.equal(host.open, 1, "subscribed again to the new worker");
  value = guardStatus({ b: true });
  void feed.changed();
  await settle();
  assert.deepEqual(guardSnapshot()?.overrides, { b: true }, "pushed after the reload too");
  mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(host.rpcCalls.length, afterClose, "and still no poll");
});

test("guard status: with no subscriptions, or a feed the host refuses, the 5 s poll still runs", async (t) => {
  t.after(() => mock.timers.reset());
  for (const subscriptions of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let value = guardStatus({});
    // `true` with nothing served: a host whose worker doesn't know the feed refuses it.
    const host = fakeHost({ subscriptions, rpc: () => value });
    const stop = watchGuard(host.client as never);
    await settle();
    const first = host.rpcCalls.length;
    value = guardStatus({ c: true });
    mock.timers.tick(5_000);
    await settle();
    assert.equal(host.rpcCalls.length, first + 1, `polled (subscriptions: ${subscriptions})`);
    assert.deepEqual(guardSnapshot()?.overrides, { c: true });
    for (let i = 0; i < 12; i++) { mock.timers.tick(5_000); await settle(); }
    assert.equal(host.rpcCalls.length, first + 13, "every 5 s");
    stop();
    mock.timers.reset();
  }
});

test("a failed read is shown until the next reading arrives", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  let fail = true;
  const host = fakeHost({ subscriptions: false, rpc: () => { if (fail) throw new Error("disconnected"); return guardStatus({}); } });
  const stop = watchGuard(host.client as never);
  t.after(stop);
  await settle();
  assert.equal(guardFailing(), true);
  fail = false;
  mock.timers.tick(5_000);
  await settle();
  assert.equal(guardFailing(), false);
});

test("a host that acknowledges a feed and drops it at once costs a read per retry, backing off", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const host = fakeHost({ rpc: () => null });
  // Served, but closed right after each ack.
  const dropping = () => { queueMicrotask(() => host.restart(() => host.server.handle(statusFeed, dropping))); return undefined; };
  host.server.handle(statusFeed, dropping);
  let downs = 0;
  const feed = openFeed(host.client, statusFeed, { event: () => {}, up: () => {}, down: () => { downs += 1; } });
  t.after(() => feed?.stop());
  for (let i = 0; i < 10 * 60; i++) { mock.timers.tick(1_000); await settle(); }
  assert.ok(host.subscribes > 15 && host.subscribes < 60, `retries back off (${host.subscribes} subscribes in 10 min)`);
  assert.ok(downs <= host.subscribes);
  assert.ok(FEED_STEADY_MS >= 10_000);
});

/** `client/display.tsx` compiled for Node with its UI imports stubbed, so the real wiring runs here. */
function loadDisplay() {
  const source = ts.transpileModule(readFileSync(new URL("./client/display.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const shown: boolean[] = [];
  const stubs: Record<string, unknown> = {
    "../shared/display": display,
    "./feed": { openFeed },
    "./sidebar-visibility": { sidebarVisibility: () => ({ set: (value: boolean) => shown.push(value), dispose() {} }) },
    "@getpaseo/plugin/client/ui": {}, "react-native": {}, "./kit": {}, "./live": {}, "./overview": {}, "./theme": {},
  };
  const require = createRequire(import.meta.url);
  const module = { exports: {} as { contributeDisplay(client: unknown, live: unknown): () => void } };
  new Function("require", "module", "exports", source)((id: string) => (id in stubs ? stubs[id] : require(id)), module, module.exports);
  return { contributeDisplay: module.exports.contributeDisplay, shown };
}

const displayDoc = (showSidebar: boolean) => ({ status: "ready", revision: String(showSidebar), values: display.displayPreferences.schema.parse({ showSidebar }) });

test("display: a settings write shows at once with no poll RPC, also after a plugin reload; no push polls", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const { contributeDisplay, shown } = loadDisplay();
  let doc = displayDoc(true);
  const host = fakeHost({ rpc: () => doc });
  const serve = () => { const feed = new ValueFeed({ read: async () => doc }); serveFeed(host.server, display.displayFeed, feed); return feed; };
  let feed = serve();
  const stop = contributeDisplay(host.client, {});
  t.after(stop);
  await settle();
  const reads = host.rpcCalls.length;
  assert.equal(reads, 0, "the feed brings the first value");
  assert.equal(shown.at(-1), true);
  doc = displayDoc(false);
  void feed.changed();
  await settle();
  assert.equal(shown.at(-1), false, "pushed");
  mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(host.rpcCalls.length, reads, "no poll while the feed is open");

  host.restart(() => { feed = serve(); });
  await settle();
  mock.timers.tick(1_000);
  await settle();
  const afterReload = host.rpcCalls.length;
  doc = displayDoc(true);
  void feed.changed();
  await settle();
  assert.equal(shown.at(-1), true, "pushed after the reload too");
  mock.timers.tick(5 * 60_000);
  await settle();
  assert.equal(host.rpcCalls.length, afterReload, "and still no poll");

  // Fallback: a host without subscriptions polls every 5 s, as before.
  const old = fakeHost({ subscriptions: false, rpc: () => doc });
  const stopOld = contributeDisplay(old.client, {});
  t.after(stopOld);
  await settle();
  doc = displayDoc(false);
  mock.timers.tick(5_000);
  await settle();
  assert.equal(shown.at(-1), false, "the poll still carries it");
  assert.equal(old.rpcCalls.length, 2);
});

test("the chat's pause card reads the bundle's one status reading and has no poll of its own", () => {
  const source = readFileSync(new URL("./client/guard/timeline.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /setInterval|setTimeout/);
  assert.match(source, /useSyncExternalStore\(subscribeGuard, guardSnapshot/);
});

/** The three things an open app keeps on screen, as the server's readers answer them. */
function appValues() {
  const values = {
    pills: { showPill: true, enabled: true, agents: [], enrolled: ["a"], version: "1", lines: {} } as NonNullable<AppFeedEvent["pills"]>,
    subscriptions: { zerosub: true, autoSwitch: false, accounts: [], agents: {}, error: null } as NonNullable<AppFeedEvent["subscriptions"]>,
    budget: { windows: [], recorder: { newestAt: null, ageSeconds: 1, source: null, samplesHeld: 0, firstSampleAt: null, dataDir: "/data" }, error: null } as NonNullable<AppFeedEvent["budget"]>,
    usageCards: { cards: [{ key: "claude-two", emailHash: "H2" }] } as NonNullable<AppFeedEvent["usageCards"]>,
  };
  const reads = { pills: 0, subscriptions: 0, budget: 0, usageCards: 0 };
  const read = {
    pills: async () => { reads.pills++; return values.pills; },
    subscriptions: async () => { reads.subscriptions++; return values.subscriptions; },
    budget: async () => { reads.budget++; return values.budget; },
    usageCards: async () => { reads.usageCards++; return values.usageCards; },
  };
  const rpc = (method: string) => method === "smart-session.enrolment.state" ? values.pills : method === "smart-session.subscriptions" ? values.subscriptions : values.budget;
  const shown = { budget: 0, subscriptions: 0, cards: 0, cardReads: 0 };
  const live = { setBudget: () => { shown.budget++; }, setSubscriptions: () => { shown.subscriptions++; } };
  const cards = { set: () => { shown.cards++; }, refresh: () => { shown.cardReads++; } };
  return { values, reads, read, rpc, live, cards, shown };
}

test("the app feed: one subscription carries enrolment, subscriptions, budget and usage cards, with no read RPC, also after a reload", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const app = appValues();
  const host = fakeHost({ rpc: app.rpc });
  let remove = serveAppFeed(host.server, app.read);
  t.after(() => remove());
  assert.equal(appFeedHub.open, false);
  appFeedHub.changed("pills", "subscriptions", "budget");
  assert.deepEqual(app.reads, { pills: 0, subscriptions: 0, budget: 0, usageCards: 0 }, "with no app open a change costs nothing");

  const stop = watchApp(host.client as never, app.live, app.cards);
  await settle();
  assert.equal(host.open, 1, "one subscription for everything");
  assert.equal(appFeedHub.open, true);
  assert.equal(pillSnapshot().enrolled.has("a"), true);
  assert.equal(subscriptionsSnapshot()?.zerosub, true);
  assert.deepEqual(app.shown, { budget: 1, subscriptions: 1, cards: 1, cardReads: 0 });

  app.values.pills = { ...app.values.pills, enrolled: ["a", "b"], version: "2" };
  appFeedHub.changed("pills");
  await settle();
  assert.equal(pillSnapshot().enrolled.has("b"), true, "pushed");
  assert.deepEqual(app.reads, { pills: 2, subscriptions: 1, budget: 1, usageCards: 1 }, "only the part that changed is read");
  assert.deepEqual(app.shown, { budget: 1, subscriptions: 1, cards: 1, cardReads: 0 }, "and sent");
  app.values.budget = { ...app.values.budget, recorder: { ...app.values.budget.recorder, ageSeconds: 61 } };
  appFeedHub.changed("budget");
  await settle();
  assert.equal(app.shown.budget, 1, "a reading that only got older isn't sent");
  mock.timers.tick(10 * 60_000);
  await settle();
  assert.deepEqual(host.rpcCalls, [], "no RPC at the start, and no poll");

  host.restart(() => { remove(); remove = serveAppFeed(host.server, app.read); });
  await settle();
  assert.equal(host.rpcCalls.length, 3, "each is read once when the feed drops");
  mock.timers.tick(1_000);
  await settle();
  assert.equal(host.open, 1);
  app.values.pills = { ...app.values.pills, enrolled: ["c"], version: "3" };
  appFeedHub.changed("pills");
  await settle();
  assert.equal(pillSnapshot().enrolled.has("c"), true, "pushed after the reload too");
  mock.timers.tick(10 * 60_000);
  await settle();
  assert.equal(host.rpcCalls.length, 3, "and still no poll");
  stop();
  assert.equal(appFeedHub.open, false, "nothing is read for a closed app");
});

test("the app feed: with no subscriptions, or a feed the host refuses, the three polls run as before", async (t) => {
  t.after(() => mock.timers.reset());
  for (const subscriptions of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const app = appValues();
    const host = fakeHost({ subscriptions, rpc: app.rpc });
    const stop = watchApp(host.client as never, app.live, app.cards);
    await settle();
    assert.equal(host.rpcCalls.length, 3, "read at once");
    assert.equal(app.shown.cardReads, 1);
    for (let i = 0; i < 120; i++) { mock.timers.tick(1_000); await settle(); }
    const count = (method: string) => host.rpcCalls.filter((call) => call === method).length;
    assert.deepEqual([count("smart-session.enrolment.state"), count("smart-session.subscriptions"), count("smart-session.budget")], [7, 5, 2], `20 s, 30 s and 2 min (subscriptions: ${subscriptions})`);
    stop();
    mock.timers.tick(10 * 60_000);
    await settle();
    assert.equal(host.rpcCalls.length, 14, "stopped");
    mock.timers.reset();
  }
});

test("the app feed opens after the next paint, and a hidden tab opens it anyway", async (t) => {
  const globals = globalThis as { requestAnimationFrame?: unknown };
  t.after(() => { delete globals.requestAnimationFrame; mock.timers.reset(); });
  for (const paints of [true, false]) {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let frame: (() => void) | null = null;
    globals.requestAnimationFrame = (callback: () => void) => { frame = callback; };
    const app = appValues();
    const host = fakeHost({ rpc: app.rpc });
    const remove = serveAppFeed(host.server, app.read);
    const stop = watchApp(host.client as never, app.live, app.cards);
    await settle();
    assert.equal(host.subscribes, 0, "nothing before the paint");
    if (paints) frame!();
    mock.timers.tick(paints ? 1 : 1_000);
    await settle();
    assert.equal(host.subscribes, 1);
    assert.equal(app.shown.budget, 1);
    stop();
    // Closed before the paint: never opened.
    watchApp(host.client as never, app.live, app.cards)();
    frame!();
    mock.timers.tick(5_000);
    await settle();
    assert.equal(host.subscribes, 1);
    remove();
    mock.timers.reset();
  }
});

test("a feed the host never answers is read and polled after FEED_FIRST_MS, once", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  let downs = 0, acknowledge!: () => void, ups = 0;
  const client = { subscribe: () => Object.assign(() => {}, { ready: new Promise<void>((resolve) => { acknowledge = resolve; }) }) };
  const feed = openFeed(client, statusFeed, { event: () => {}, up: () => { ups += 1; }, down: () => { downs += 1; } });
  t.after(() => feed?.stop());
  mock.timers.tick(FEED_FIRST_MS - 1);
  await settle();
  assert.equal(downs, 0);
  mock.timers.tick(1);
  await settle();
  assert.equal(downs, 1);
  acknowledge();
  await settle();
  assert.equal(ups, 1, "and it takes over when it answers late");
});
