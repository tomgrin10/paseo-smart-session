/**
 * `client/agent-usage.ts` (`client-no-full-listing`): on Paseo 0.20+ the pill's context is read one agent at a time,
 * never by listing the directory.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createAgentUsage, readsUsage } from "./client/agent-usage.ts";

function fakeClient(readings: Record<string, { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null>) {
  const calls: string[] = [];
  const pending: Array<() => void> = [];
  let hold = false;
  const agents = {
    list() {
      calls.push("list");
      throw new Error("a usage read must never list the directory");
    },
    ref(agentId: string) {
      return {
        async refresh() {
          calls.push(`refresh:${agentId}`);
          if (hold) await new Promise<void>((resolve) => pending.push(resolve));
          return { agent: { lastUsage: readings[agentId] ?? null } };
        },
      };
    },
  };
  return { client: { paseo: { agents } }, calls, holdReads: () => { hold = true; }, release: () => { hold = false; for (const go of pending.splice(0)) go(); } };
}

test("a read fetches only the agent asked for, and stores its context", async () => {
  const fake = fakeClient({ a1: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 200_000 } });
  const usage = createAgentUsage(fake.client);
  let changes = 0;
  usage.subscribe(() => { changes += 1; });
  await usage.read("a1");
  assert.deepEqual(fake.calls, ["refresh:a1"]);
  assert.deepEqual(usage.get("a1"), { usedTokens: 50_000, maxTokens: 200_000 });
  assert.equal(usage.get("a2"), undefined);
  assert.equal(changes, 1);
  assert.equal(usage.version(), 1);
});

test("reads of one agent in flight together share one fetch", async () => {
  const fake = fakeClient({ a1: { contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 } });
  const usage = createAgentUsage(fake.client);
  fake.holdReads();
  const first = usage.read("a1");
  const second = usage.read("a1");
  fake.release();
  await Promise.all([first, second]);
  assert.deepEqual(fake.calls, ["refresh:a1"]);
});

test("a reading without usage keeps the last one, and an unchanged one notifies nobody", async () => {
  const readings: Record<string, { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null> = { a1: { contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 } };
  const fake = fakeClient(readings);
  const usage = createAgentUsage(fake.client);
  await usage.read("a1");
  readings.a1 = null;
  await usage.read("a1");
  assert.deepEqual(usage.get("a1"), { usedTokens: 10, maxTokens: 100 });
  readings.a1 = { contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 };
  await usage.read("a1");
  assert.equal(usage.version(), 1);
});

test("a host without agents.ref, or a failed read, reads nothing and throws nothing", async () => {
  const usage = createAgentUsage({ paseo: { agents: {} } });
  await usage.read("a1");
  assert.equal(usage.get("a1"), undefined);
  const failing = createAgentUsage({ paseo: { agents: { ref: () => ({ refresh: async () => { throw new Error("gone"); } }) } } });
  await failing.read("a1");
  assert.equal(failing.get("a1"), undefined);
});

test("nothing is read after dispose", async () => {
  const fake = fakeClient({ a1: { contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 } });
  const usage = createAgentUsage(fake.client);
  usage.dispose();
  await usage.read("a1");
  assert.deepEqual(fake.calls, []);
});

test("the pill reads on mount and when a turn ends, never while one runs or on a timer", () => {
  // Mount, whatever the agent is doing.
  assert.equal(readsUsage(undefined, true), true);
  assert.equal(readsUsage(undefined, false), true);
  assert.equal(readsUsage(undefined, null), true);
  // A turn ends: working -> settled.
  assert.equal(readsUsage(false, true), true);
  // A turn starts, or nothing changed: no read.
  assert.equal(readsUsage(true, false), false);
  assert.equal(readsUsage(true, true), false);
  assert.equal(readsUsage(false, false), false);
  // The agent leaves the host's state (closed or archived): no read.
  assert.equal(readsUsage(true, null), false);
  assert.equal(readsUsage(false, null), false);
});

test("the client has no usage timer", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["client/agent-usage.ts", "client/host-agents.ts", "server/context-push.ts"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /setInterval|setTimeout/, `${file} must not poll`);
  }
});

test("turn ends: the final value shows at once, without waiting for the server's minute push", async () => {
  const readings: Record<string, { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null> = {};
  const fake = fakeClient(readings);
  let clock = Date.parse("2026-01-01T10:00:00Z");
  const usage = createAgentUsage(fake.client, null, () => clock);
  // Mid-turn: the recorder's minute reading arrives.
  usage.receive({ agentId: "a1", usedTokens: 80_000, maxTokens: 200_000, at: "2026-01-01T10:00:00Z" });
  assert.deepEqual(usage.get("a1"), { usedTokens: 80_000, maxTokens: 200_000 });
  // 40 s later the turn ends: the pill reads at once (no recorder tick in between).
  clock += 40_000;
  assert.equal(readsUsage(false, true), true);
  readings.a1 = { contextWindowUsedTokens: 95_000, contextWindowMaxTokens: 200_000 };
  await usage.read("a1");
  assert.deepEqual(usage.get("a1"), { usedTokens: 95_000, maxTokens: 200_000 });
  assert.deepEqual(fake.calls, ["refresh:a1"]);
  // A push taken before that read (sent late) doesn't take it back; a newer one does.
  usage.receive({ agentId: "a1", usedTokens: 90_000, maxTokens: 200_000, at: "2026-01-01T10:00:30Z" });
  assert.deepEqual(usage.get("a1"), { usedTokens: 95_000, maxTokens: 200_000 });
  usage.receive({ agentId: "a1", usedTokens: 99_000, maxTokens: 200_000, at: "2026-01-01T10:01:00Z" });
  assert.deepEqual(usage.get("a1"), { usedTokens: 99_000, maxTokens: 200_000 });
});

test("visible pills share one subscription per agent, released with the last", () => {
  const opened: string[] = [];
  const released: string[] = [];
  const contract = { name: "smart-session.context.usage" };
  const client = {
    paseo: { agents: {} },
    subscribe(given: unknown, input: { agentId: string }, onEvent: (event: unknown) => void) {
      assert.equal(given, contract);
      assert.equal(typeof onEvent, "function");
      opened.push(input.agentId);
      return Object.assign(() => { released.push(input.agentId); }, { ready: Promise.resolve() });
    },
  };
  const usage = createAgentUsage(client, contract);
  const first = usage.follow("a1");
  const second = usage.follow("a1");
  const other = usage.follow("a2");
  assert.deepEqual(opened, ["a1", "a2"]);
  first();
  first();
  assert.deepEqual(released, []);
  second();
  assert.deepEqual(released, ["a1"]);
  assert.deepEqual(usage.following(), ["a2"]);
  usage.dispose();
  assert.deepEqual(released, ["a1", "a2"]);
  other();
  assert.deepEqual(released, ["a1", "a2"]);
});

test("no subscription without a contract, on a host without subscribe, or when the daemon refuses", async () => {
  let calls = 0;
  const subscribing = { paseo: { agents: {} }, subscribe() { calls += 1; return Object.assign(() => {}, { ready: Promise.reject(new Error("unknown subscription")) }); } };
  createAgentUsage(subscribing).follow("a1")();
  assert.equal(calls, 0);
  createAgentUsage({ paseo: { agents: {} } }, {}).follow("a1")();
  const refused = createAgentUsage(subscribing, {});
  const release = refused.follow("a1");
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal(calls, 1);
});
