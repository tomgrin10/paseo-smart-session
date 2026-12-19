import { test } from "node:test";
import assert from "node:assert/strict";
import { UPSTREAM_BASE_MS, UPSTREAM_MAX_MS, nextUpstreamDelayMs, retryAfterMs } from "./server/upstream-pace.ts";

const MIN = 60_000;

test("the base pace is five minutes, the ceiling Paseo's own fifteen", () => {
  assert.equal(UPSTREAM_BASE_MS, 5 * MIN);
  assert.equal(UPSTREAM_MAX_MS, 15 * MIN);
});

test("a reading or a non-429 failure keeps the base pace", () => {
  assert.equal(nextUpstreamDelayMs({ kind: "ok", body: {} }, 15 * MIN), UPSTREAM_BASE_MS);
  assert.equal(nextUpstreamDelayMs({ kind: "needs-auth" }, 10 * MIN), UPSTREAM_BASE_MS);
  assert.equal(nextUpstreamDelayMs({ kind: "unavailable", reason: "x", status: 502 }, 10 * MIN), UPSTREAM_BASE_MS);
  assert.equal(nextUpstreamDelayMs({ kind: "unavailable", reason: "x" }, 10 * MIN), UPSTREAM_BASE_MS);
});

test("each 429 in a row doubles the wait, up to fifteen minutes", () => {
  const limited = { kind: "unavailable", reason: "x", status: 429 } as const;
  assert.equal(nextUpstreamDelayMs(limited, UPSTREAM_BASE_MS), 10 * MIN);
  assert.equal(nextUpstreamDelayMs(limited, 10 * MIN), 15 * MIN);
  assert.equal(nextUpstreamDelayMs(limited, 15 * MIN), 15 * MIN);
});

test("a 429's Retry-After wins when it asks for longer, still capped", () => {
  assert.equal(nextUpstreamDelayMs({ kind: "unavailable", reason: "x", status: 429, retryAfterMs: 12 * MIN }, UPSTREAM_BASE_MS), 12 * MIN);
  assert.equal(nextUpstreamDelayMs({ kind: "unavailable", reason: "x", status: 429, retryAfterMs: 60 * MIN }, UPSTREAM_BASE_MS), 15 * MIN);
  assert.equal(nextUpstreamDelayMs({ kind: "unavailable", reason: "x", status: 429, retryAfterMs: 1_000 }, UPSTREAM_BASE_MS), 10 * MIN);
});

test("Retry-After reads seconds or an HTTP date, else nothing", () => {
  const now = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(retryAfterMs("120", now), 120_000);
  assert.equal(retryAfterMs("Tue, 01 Jan 2030 00:03:00 GMT", now), 180_000);
  assert.equal(retryAfterMs("Tue, 31 Dec 2029 23:00:00 GMT", now), 0);
  assert.equal(retryAfterMs(null, now), null);
  assert.equal(retryAfterMs("soon", now), null);
});
