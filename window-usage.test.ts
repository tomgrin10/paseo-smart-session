import "./test-tmp.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { advanceWindowUsage, parseWindowUsage, type CostedAgent, type WindowUsage } from "./shared/window-usage.ts";

// Fictional agents, accounts and numbers throughout.
const T0 = Date.parse("2031-03-10T09:00:00Z");
const MIN = 60_000;
const RESET = "2031-03-10T12:00:00.000Z";
const MAIN = "claude-main";
const reading = { pct: 30, resetsAt: RESET };
const a = (id: string, costUsd: number | null, account: string | null = MAIN, createdAt: string | null = null): CostedAgent => ({ id, costUsd, account, createdAt });
const at = (minute: number) => new Date(T0 + minute * MIN).toISOString();
const step = (previous: WindowUsage | null, minute: number, agents: CostedAgent[], r: { pct: number; resetsAt: string | null } | null = reading) =>
  advanceWindowUsage(previous, { now: T0 + minute * MIN, account: MAIN, reading: r, agents });

test("window usage: the first minute only takes each agent's cost as its starting point", () => {
  const first = step(null, 0, [a("agent-1", 40), a("agent-2", 7.5)]);
  assert.equal(first.costUsd, 0);
  assert.deepEqual(first.seen, { "agent-1": 40, "agent-2": 7.5 });
  assert.equal(first.since, new Date(T0).toISOString());
  assert.equal(first.pct, 30);
  assert.equal(first.resetsAt, RESET);
});

test("window usage: increases add up, a new agent adds all of its cost, a restarted cost counts from 0", () => {
  let s = step(null, 0, [a("agent-1", 40)]);
  s = step(s, 1, [a("agent-1", 41.25), a("agent-new", 0.5, MAIN, at(1))]);
  assert.equal(s.costUsd, 1.75);
  s = step(s, 2, [a("agent-1", 0.25), a("agent-new", 0.5, MAIN, at(1))]);
  assert.equal(s.costUsd, 2);
});

test("window usage: only the main account's turns count, and a move counts only what came after it", () => {
  let s = step(null, 0, [a("agent-1", 10, "claude-seat-a")]);
  s = step(s, 1, [a("agent-1", 13, "claude-seat-a")]);
  assert.equal(s.costUsd, 0);
  s = step(s, 2, [a("agent-1", 14, MAIN)]);
  assert.equal(s.costUsd, 1);
  s = step(s, 3, [a("agent-1", 14, MAIN), a("codex-1", 9, "codex-cli")]);
  assert.equal(s.costUsd, 1);
});

test("window usage: a minute without an agent's cost keeps its figure, so nothing is counted twice", () => {
  let s = step(null, 0, [a("agent-1", 20)]);
  s = step(s, 1, [a("agent-1", null)]);
  assert.equal(s.seen["agent-1"], 20);
  s = step(s, 2, [a("agent-1", 21)]);
  assert.equal(s.costUsd, 1);
});

test("window usage: a new window starts at 0, whether its reset moved or the old one passed", () => {
  let s = step(null, 0, [a("agent-1", 20)]);
  s = step(s, 1, [a("agent-1", 25)]);
  assert.equal(s.costUsd, 5);
  // The old reset passes with no newer reading: a new window, not yet with a reset of its own.
  s = step(s, 180, [a("agent-1", 26)]);
  assert.equal(s.costUsd, 1, "only this minute's turn, which ran after the reset");
  assert.equal(s.resetsAt, null);
  assert.equal(s.pct, null);
  assert.equal(s.since, RESET);
  s = step(s, 181, [a("agent-1", 27)]);
  assert.equal(s.costUsd, 2, "the stale reading does not start a window every minute");
  // The first reading of the new window keeps what was counted since the reset.
  const next = { pct: 4, resetsAt: "2031-03-10T17:01:00.000Z" };
  s = step(s, 182, [a("agent-1", 28)], next);
  assert.equal(s.costUsd, 3);
  assert.equal(s.resetsAt, next.resetsAt);
  // A reading a few seconds off is the same window; one hours off is a new one.
  s = step(s, 183, [a("agent-1", 29)], { pct: 5, resetsAt: "2031-03-10T17:01:07.000Z" });
  assert.equal(s.costUsd, 4);
  s = step(s, 184, [a("agent-1", 30)], { pct: 1, resetsAt: "2031-03-10T16:40:00.000Z" });
  assert.equal(s.costUsd, 1);
  assert.equal(s.since, "2031-03-10T11:40:00.000Z");
});

test("window usage: the file round-trips, and a torn or foreign file reads as none", () => {
  const s = step(step(null, 0, [a("agent-1", 20)]), 1, [a("agent-1", 22)]);
  assert.deepEqual(parseWindowUsage(JSON.stringify(s)), s);
  assert.equal(parseWindowUsage('{"v":1,"account":"claude-main","since":"2031'), null);
  assert.equal(parseWindowUsage(JSON.stringify({ costUsd: 3 })), null);
});

test("window usage: the writer replaces the file atomically and keeps counting across a reload", async () => {
  const home = mkdtempSync(join(tmpdir(), "window-usage-"));
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const { updateWindowUsage, forgetWindowUsage } = await import("./server/window-usage.ts");
    const dir = join(home, "plugin-data", "smart-session");
    await updateWindowUsage({ now: T0, account: MAIN, reading, agents: [a("agent-1", 10)] });
    await updateWindowUsage({ now: T0 + MIN, account: MAIN, reading, agents: [a("agent-1", 12)] });
    forgetWindowUsage(); // a reload: the next process reads the file
    await updateWindowUsage({ now: T0 + 2 * MIN, account: MAIN, reading, agents: [a("agent-1", 13)] });
    const file = JSON.parse(readFileSync(join(dir, "window-usage.json"), "utf8")) as WindowUsage;
    assert.equal(file.costUsd, 3);
    assert.equal(file.resetsAt, RESET);
    assert.equal(file.pct, 30);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp file is left behind");
  } finally {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test("window usage: an agent that leaves the listing and comes back adds only its increase", () => {
  // The listing is paged and leaves archived agents out: an idle agent past the 200th row drops out of `seen`.
  let s = step(null, 0, [a("agent-old", 500, MAIN, "2031-02-01T00:00:00.000Z"), a("agent-1", 1)]);
  s = step(s, 1, [a("agent-1", 2)]);
  assert.equal(s.seen["agent-old"], undefined);
  s = step(s, 2, [a("agent-1", 2), a("agent-old", 503, MAIN, "2031-02-01T00:00:00.000Z")]);
  assert.equal(s.costUsd, 1, "its lifetime cost is its starting point, not this window's");
  s = step(s, 3, [a("agent-1", 2), a("agent-old", 504, MAIN, "2031-02-01T00:00:00.000Z")]);
  assert.equal(s.costUsd, 2);
  // Without a creation time it is never taken for new either.
  s = step(s, 4, [a("agent-1", 2), a("agent-unknown", 80)]);
  assert.equal(s.costUsd, 2);
});

test("window usage: an agent created inside the window adds all of its cost, even when first listed later", () => {
  let s = step(null, 0, [a("agent-1", 1)]);
  s = step(s, 5, [a("agent-1", 1), a("agent-late", 3.5, MAIN, at(2))]);
  assert.equal(s.costUsd, 3.5);
  // Created before counting began: not this window's.
  s = step(s, 6, [a("agent-1", 1), a("agent-late", 3.5, MAIN, at(2)), a("agent-before", 9, MAIN, at(-1))]);
  assert.equal(s.costUsd, 3.5);
});
