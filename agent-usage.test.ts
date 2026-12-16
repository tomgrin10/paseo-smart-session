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
  for (const file of ["client/agent-usage.ts", "client/host-agents.ts"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /setInterval|setTimeout/, `${file} must not poll`);
  }
});
