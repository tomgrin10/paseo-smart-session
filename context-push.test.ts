/**
 * `server/context-push.ts` (`client-no-full-listing`): a visible pill's context is pushed from the recorder's existing
 * minute reading, only when it changed and only to that agent's subscribers, with no daemon read of its own.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { createContextHub } from "./server/context-push.ts";
import { ContextUsageEventSchema, contextUsageSubscription } from "./shared/context-push.ts";

const row = (id: string, usedTokens: number | null, maxTokens: number | null = 200_000) => ({ id, usedTokens, maxTokens });

test("a reading goes only to that agent's subscribers, and only when it changed", () => {
  const hub = createContextHub();
  const got: unknown[] = [];
  const stop = hub.subscribe("a1", (event) => got.push(event));
  assert.equal(hub.publish([row("a1", 10_000), row("a2", 50_000)], "2026-01-01T10:00:00.000Z"), 1);
  assert.deepEqual(got, [{ agentId: "a1", usedTokens: 10_000, maxTokens: 200_000, at: "2026-01-01T10:00:00.000Z" }]);
  // Same reading next minute: nothing sent.
  assert.equal(hub.publish([row("a1", 10_000), row("a2", 60_000)], "2026-01-01T10:01:00.000Z"), 0);
  assert.equal(hub.publish([row("a1", 12_000)], "2026-01-01T10:02:00.000Z"), 1);
  assert.equal(got.length, 2);
  for (const event of got) ContextUsageEventSchema.parse(event);
  stop();
  assert.equal(hub.publish([row("a1", 14_000)], "2026-01-01T10:03:00.000Z"), 0);
  assert.equal(hub.subscriberCount(), 0);
});

test("a new subscriber gets the last reading at once, without a read", () => {
  const hub = createContextHub();
  hub.publish([row("a1", 30_000)], "2026-01-01T10:00:00.000Z");
  const got: unknown[] = [];
  hub.subscribe("a1", (event) => got.push(event));
  assert.equal(got.length, 1);
  // An agent no longer listed is forgotten.
  hub.publish([], "2026-01-01T10:01:00.000Z");
  const later: unknown[] = [];
  hub.subscribe("a1", (event) => later.push(event));
  assert.equal(later.length, 0);
});

test("the push reuses the recorder's tick: no daemon read of its own", async () => {
  const hubSource = await readFile(new URL("server/context-push.ts", import.meta.url), "utf8");
  assert.doesNotMatch(hubSource, /\bimport\b[^;]*\.\/daemon/, "the hub imports nothing from the daemon client");
  assert.doesNotMatch(hubSource, /readAgents|fetchAgents|withDaemon|fetch_agent/);
  const recorder = await readFile(new URL("server/recorder.ts", import.meta.url), "utf8");
  // Exactly the one listing the recorder already made, and the hub is fed from it.
  assert.equal(recorder.match(/readAgents\(/g)?.length, 1);
  assert.match(recorder, /const agents = await readAgents\(client\);\s*\n(?:\s*\/\/.*\n)*\s*try \{ contextHub\.publish\(agents, at\);/);
  // The subscription handler only joins the hub.
  const server = await readFile(new URL("index.server.ts", import.meta.url), "utf8");
  const start = server.indexOf("      contextUsageSubscription,\n");
  assert.ok(start > 0, "the subscription is served in index.server.ts");
  const handler = server.slice(start, server.indexOf("server.handle(contextStatus", start));
  assert.match(handler, /contextHub\.subscribe\(agentId/);
  assert.doesNotMatch(handler, /readAgents|fetchAgents|withDaemon/);
  assert.equal(contextUsageSubscription.name, "smart-session.context.usage");
});
