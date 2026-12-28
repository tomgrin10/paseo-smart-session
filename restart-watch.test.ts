/**
 * Invariant (`background-restart`), with **Pause at the limit** off: a daemon restart still doesn't strand an idle
 * session's background agents or jobs. The rules are `background-restart.test.ts`'s; this is who runs them, on the
 * real wiring (`contributeGuard`).
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { GuardClient } from "./server/guard/client.ts";
import type { ProcessControl } from "./server/guard/processes.ts";
import { Store } from "./server/guard/store.ts";
import { PolicySchema, type Agent } from "./shared/guard/policy.ts";
import { listedBy } from "./test-listing.ts";

process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:9/ws";
process.env.PASEO_PASSWORD = "restart-watch-test";
const { contributeGuard } = await import("./server/guard/index.ts");
const { WATCH_MS } = await import("./server/guard/restart-watch.ts");
const { WAKE_GAP_MS } = await import("./server/guard/background-restart.ts");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) { if (check()) return; await sleep(5); }
  assert.fail(`timed out waiting until ${what}`);
}

async function machine(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "restart-watch-"));
  process.env.PASEO_HOME = home;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T10:00:00Z") });
  const dir = join(home, "plugin-data", "session-guard");
  const agent: Agent = { id: "a", provider: "claude", status: "idle", lastUserMessageAt: "m1" };
  const world = { daemon: "boot:one", busy: true, lists: 0 };
  const sent: string[] = [];
  const client = {
    close: async () => {},
    fetchAgents: async (options: never) => { world.lists++; return { entries: [agent].filter(listedBy(options)).map((a) => ({ agent: { ...a } })) }; },
    fetchAgent: async (id: string) => (id === agent.id ? { agent: { ...agent } } : null),
    listProviderUsage: async () => ({ fetchedAt: new Date().toISOString(), providers: [] }),
    listProviderSubagents: async () => ({ subagents: world.busy ? [{ status: "running", title: "writer" }] : [] }),
    listPlugins: async () => [{ id: "smart-session", enabled: true }],
    sendMessage: async (_id: string, text: string) => { sent.push(text); },
  } as unknown as GuardClient;
  const processes = { daemonIdentity: async () => world.daemon } as unknown as ProcessControl;
  const running: (() => Promise<void>)[] = [];
  t.after(async () => { for (const stop of running) await stop(); await rm(home, { recursive: true, force: true }); });

  /** One plugin process. `next` runs its watch's next pass, `null` when none is planned. */
  const boot = (values: Record<string, unknown>) => {
    let document = values;
    let planned: { run: () => void; delay: number } | null = null;
    const listeners = new Set<() => void>();
    const cleanup = contributeGuard({
      registerSettings: () => ({ read: async () => ({ status: "ready", values: PolicySchema.parse(document) }), subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); } }),
      handle: () => {}, on: () => () => {}, before: () => () => {},
    } as never, {
      connect: (work) => work(client), processes,
      restartWatch: { schedule: (run, delay) => { const mine = { run, delay }; planned = mine; return () => { if (planned === mine) planned = null; }; } },
    });
    let stopped = false;
    const stop = async () => { if (!stopped) { stopped = true; await cleanup(); } };
    running.push(stop);
    return {
      stop,
      planned: () => planned,
      save(next: Record<string, unknown>) { document = next; for (const listener of listeners) listener(); },
      async next() {
        await until(() => planned !== null, "a pass is planned");
        const { run, delay } = planned!;
        planned = null;
        t.mock.timers.tick(delay);
        run();
        await until(() => planned !== null, "the pass ended");
      },
    };
  };
  const restart = () => { world.daemon = "boot:two"; world.busy = false; agent.status = "closed"; };
  return { dir, agent, world, sent, boot, restart, notes: () => readFile(join(dir, "background-restart.json"), "utf8") };
}

test("with Pause at the limit off, a restart that killed an idle session's work still wakes it, once", async (t) => {
  const m = await machine(t);
  const before = m.boot({});
  await before.next();
  assert.match(await m.notes(), /writer/, "noted while it ran");
  assert.equal(existsSync(join(m.dir, "governor.lock")), false, "without the quota lock");
  assert.equal(existsSync(join(m.dir, "state.json")), false, "or any quota state");
  await before.stop();
  m.restart();
  const after = m.boot({});
  await after.next();
  assert.deepEqual(m.sent, [], "not while Paseo is still loading");
  assert.ok(WATCH_MS >= WAKE_GAP_MS);
  await after.next();
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0]!, /Paseo restarted while .*the agent "writer"/);
  await after.next(); await after.next();
  assert.equal(m.sent.length, 1, "once");
});

test("a host where nothing runs in the background gets no lock and no file", async (t) => {
  const m = await machine(t);
  m.world.busy = false;
  const plugin = m.boot({});
  await plugin.next(); await plugin.next();
  assert.ok(m.world.lists >= 2, "it looked");
  assert.equal(existsSync(m.dir), false);
});

test("with Retry transient API errors off it doesn't look at all", async (t) => {
  const m = await machine(t);
  const plugin = m.boot({ retryTransientErrors: false });
  await sleep(50);
  assert.equal(plugin.planned(), null);
  assert.equal(m.world.lists, 0);
  plugin.save({});
  await plugin.next();
  assert.match(await m.notes(), /writer/, "and starts when it is turned on");
  plugin.save({ retryTransientErrors: false });
  await until(() => plugin.planned() === null, "it stops");
  await until(() => !existsSync(join(m.dir, "background-restart", "governor.lock")), "the lock is free");
});

test("only one of two installs wakes the agent", async (t) => {
  const m = await machine(t);
  const first = m.boot({});
  await first.next();
  await assert.rejects(new Store(join(m.dir, "background-restart")).lock(), /already running/);
  await first.stop();
  m.restart();
  const held = await new Store(join(m.dir, "background-restart")).lock(); // The other install has it.
  const second = m.boot({});
  await second.next(); await second.next(); await second.next();
  assert.deepEqual(m.sent, []);
  await held();
  await second.next(); await second.next();
  assert.equal(m.sent.length, 1, "and this one does once the other is gone");
});

test("turning Pause at the limit on hands the notes to the guard's own pass", async (t) => {
  const m = await machine(t);
  const plugin = m.boot({});
  await plugin.next();
  plugin.save({ enabled: true });
  await until(() => existsSync(join(m.dir, "governor.lock")), "the guard governs");
  await until(() => !existsSync(join(m.dir, "background-restart", "governor.lock")), "the watch let go");
  assert.equal(plugin.planned(), null, "one pass at a time writes the file");
  assert.match(await m.notes(), /writer/);
});
