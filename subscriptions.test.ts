import "./test-tmp.ts";
import { test } from "node:test";
import { formatMoment } from "./shared/forecast.ts";
import assert from "node:assert/strict";

import {
  atTheLimit, leadPool, poolForecast, poolHeadline, poolTrailing, roomLeft, sessionWindowState, subscriptionName, subscriptionState, windowResetText, type Subscription,
} from "./shared/subscriptions.ts";

const NOW = Date.parse("2026-11-05T15:00:00Z");
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const clock = (ms: number) => iso(ms).slice(11, 16);

function account(id: string, patch: Partial<Subscription> & { p5?: number; r5?: number | null; rate?: number | null; week?: number; wr?: number } = {}): Subscription {
  const { p5 = 20, r5 = NOW + 3 * H, rate = null, week = 30, wr = NOW + 4 * 24 * H, ...rest } = patch;
  return {
    id, family: "claude", kind: id === "claude-main" ? "main" : "managed", name: id, named: true, isDefault: false,
    signedIn: true, disabled: false, limitedUntil: null, createdAt: iso(NOW - 30 * 24 * H), agents: 0, readAt: iso(NOW - 60_000),
    windows: [
      { id: "five_hour", pct: p5, resetsAt: r5 === null ? null : iso(r5), burnPctPerHour: rate },
      { id: "seven_day", pct: week, resetsAt: iso(wr), burnPctPerHour: null },
    ],
    credits: null,
    ...rest,
  };
}

test("names: the person's own, else a neutral one; never an email", () => {
  const all = [
    { id: "claude-main", family: "claude" as const, kind: "main" as const, label: null, createdAt: iso(NOW - 3 * H) },
    { id: "b", family: "claude" as const, kind: "managed" as const, label: null, createdAt: iso(NOW - 2 * H) },
    { id: "c", family: "claude" as const, kind: "managed" as const, label: "Personal", createdAt: iso(NOW - H) },
  ];
  assert.deepEqual(subscriptionName(all[0]!, all), { name: "Main", named: false });
  assert.deepEqual(subscriptionName(all[1]!, all), { name: "Account 2", named: false });
  assert.deepEqual(subscriptionName(all[2]!, all), { name: "Personal", named: true });
});

test("state chip: room, the limit with its end, set aside, signed out, stale age", () => {
  assert.equal(subscriptionState(account("a"), NOW).kind, "room");
  const full = subscriptionState(account("a", { p5: 100, r5: NOW + 2 * H }), NOW);
  assert.equal(full.kind, "limit");
  assert.equal(full.until, NOW + 2 * H);
  assert.equal(subscriptionState(account("a", { limitedUntil: iso(NOW + H) }), NOW).until, NOW + H);
  assert.equal(subscriptionState(account("a", { disabled: true }), NOW).label, "Set aside");
  assert.equal(subscriptionState(account("a", { signedIn: false }), NOW).label, "Signed out");
  assert.equal(subscriptionState(account("a", { readAt: iso(NOW - 25 * 60_000) }), NOW).staleMs, null, "25 minutes is still ZeroSub's normal refresh");
  assert.equal(subscriptionState(account("a", { readAt: iso(NOW - 45 * 60_000) }), NOW).staleMs, 45 * 60_000);
  // A full window whose reset has passed is not a limit any more.
  assert.equal(subscriptionState(account("a", { p5: 100, r5: NOW - 60_000 }), NOW).kind, "room");
  assert.equal(roomLeft(account("a", { p5: 40, week: 70 }), NOW), 30, "room is the tightest window's");
});

test("pool: the work moves to the account with the most room, in ZeroSub's order", () => {
  const accounts = [
    account("claude-main", { p5: 80, rate: 20, agents: 2 }),
    account("work", { p5: 50 }),
    account("personal", { p5: 10, r5: NOW + 6 * H, createdAt: iso(NOW - H) }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.current, "claude-main");
  assert.equal(pool.pace, 20);
  // 80 → 100 at 20%/h: one hour. Then the least-used account, Personal at 10%.
  assert.equal(pool.takeovers[0]!.accountId, "personal");
  assert.ok(Math.abs(pool.takeovers[0]!.at - (NOW + H)) <= 60_000);
  // Personal 10 → 100 takes 4.5 h; then Work at 50 for 2.5 h. The main account reset at +3 h,
  // so it has room again and is the least used.
  assert.equal(pool.takeovers[1]!.accountId, "claude-main");
  assert.equal(pool.withRoom, 3);
});

test("pool: work moves to an account under ZeroSub's 5-hour gate before one past it, as ZeroSub picks", () => {
  // 2026-11-12 shape: the account in use fills; Seat B is past the gate (85%) with a lower peak than
  // the CLI login (88% of its week). ZeroSub pace.10 sends the work to the CLI login.
  const accounts = [
    account("a", { p5: 95, rate: 20, agents: 2, week: 50 }),
    account("claude-main", { p5: 7, week: 88 }),
    account("b", { p5: 85, week: 60 }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.takeovers[0]!.accountId, "claude-main");
});

test("pool: ties go to the default account, then the CLI login", () => {
  const accounts = [
    account("claude-main", { p5: 100, r5: NOW + 4 * H, rate: 10, agents: 1 }),
    account("a", { p5: 30 }),
    account("b", { p5: 30, isDefault: true }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.current, "b", "the work in use is at the limit, so ZeroSub moves it now: to the default on a tie");
});

test("pool: runs dry when every account is full, and says when the first is back", () => {
  const accounts = [
    account("claude-main", { p5: 90, r5: NOW + 4 * H, rate: 30, agents: 1 }),
    account("work", { p5: 85, r5: NOW + 2 * H }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  // main 90 → 100 in 20 min; work 85 → 100 in 30 more.
  assert.ok(pool.runsOutAt !== null && Math.abs(pool.runsOutAt - (NOW + 50 * 60_000)) <= 2 * 60_000, clock(pool.runsOutAt ?? 0));
  assert.equal(pool.backAccount, "work");
  assert.ok(Math.abs(pool.backAt! - (NOW + 2 * H)) <= 60_000);
  const head = poolHeadline(pool, accounts, NOW);
  assert.match(head.title, /last until about/);
  assert.equal(head.tone, "warning");
  assert.match(poolTrailing(pool, NOW).label, /^out /);
});

test("pool: all at the limit now leads with the first one back", () => {
  const accounts = [
    account("claude-main", { p5: 100, r5: NOW + 3 * H }),
    account("work", { p5: 40, limitedUntil: iso(NOW + 90 * 60_000), name: "Work" }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.runsOutAt, NOW);
  assert.equal(pool.backAccount, "work");
  const head = poolHeadline(pool, accounts, NOW);
  assert.equal(head.title, "Both Claude subscriptions are at the limit");
  assert.match(head.detail, /^First one back at .* · Work · in 1h 30m/);
  assert.equal(head.tone, "danger");
  assert.equal(poolTrailing(pool, NOW).tone, "danger");
});

test("pool: set-aside and signed-out accounts are never room", () => {
  const accounts = [
    account("claude-main", { p5: 95, rate: 10, agents: 1 }),
    account("aside", { p5: 0, disabled: true }),
    account("out", { p5: 0, signedIn: false }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.takeovers.length, 0);
  assert.ok(pool.runsOutAt !== null && pool.runsOutAt - NOW <= 31 * 60_000);
  assert.equal(pool.withRoom, 1);
});

test("pool: a stale reading adds no pace and is not extrapolated", () => {
  const stale = account("claude-main", { p5: 60, rate: 40, agents: 1, readAt: iso(NOW - 2 * H) });
  const pool = poolForecast([stale, account("work", { p5: 10 })], "claude", NOW, { autoSwitch: true });
  assert.equal(pool.pace, null, "a two-hour-old rate is not the pace now");
  assert.equal(pool.runsOutAt, null);
  assert.equal(pool.stale, 1);
  const head = poolHeadline(pool, [stale], NOW);
  assert.match(head.title, /2 of 2 subscriptions with room/);
  assert.match(head.detail, /1 reading is over 30 min old/);
});

test("pool: a window past its reset has refilled, even on an old reading", () => {
  const old = account("work", { p5: 100, r5: NOW - 10 * 60_000, readAt: iso(NOW - 3 * H) });
  const pool = poolForecast([account("claude-main", { p5: 100, r5: NOW + 2 * H }), old], "claude", NOW, { autoSwitch: true });
  assert.equal(pool.withRoom, 1);
  assert.equal(pool.runsOutAt, null);
});

test("pool: a week that runs out at its own pace takes the account out until the weekly reset", () => {
  // 95% of the week used two days in: it runs out within hours at its average pace.
  const tired = account("claude-main", { p5: 10, rate: 10, agents: 1, week: 99, wr: NOW + 5 * 24 * H });
  const pool = poolForecast([tired, account("work", { p5: 0 })], "claude", NOW, { autoSwitch: true });
  assert.equal(pool.takeovers[0]?.accountId, "work");
  assert.ok(pool.takeovers[0]!.at - NOW < 2 * H);
});

test("pool: with automatic switching off the work stays put", () => {
  const accounts = [account("claude-main", { p5: 90, rate: 20, agents: 1 }), account("work", { p5: 0 })];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: false });
  assert.equal(pool.takeovers.length, 0);
  assert.ok(pool.runsOutAt !== null && pool.runsOutAt - NOW <= 31 * 60_000);
  assert.match(poolHeadline(pool, accounts, NOW).detail, /automatic switching is off/);
});

test("pool: nothing in use says how many have room", () => {
  const pool = poolForecast([account("claude-main"), account("work", { p5: 100 })], "claude", NOW, { autoSwitch: true });
  assert.equal(pool.pace, null);
  assert.equal(poolHeadline(pool, [], NOW).title, "Claude · 1 of 2 subscriptions with room");
  assert.equal(poolTrailing(pool, NOW).label, "1 of 2");
});

test("pool: lasting at this pace names the next account and keeps a normal tone", () => {
  const accounts = [account("claude-main", { p5: 70, rate: 5, agents: 1 }), account("work", { p5: 0, name: "Personal" })];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.runsOutAt, null);
  const head = poolHeadline(pool, accounts, NOW);
  assert.match(head.title, /^Claude · 2 subscriptions last past /, "a time, even when the pool outlasts the forecast");
  assert.equal(head.tone, "default");
});

test("headline: each account is named once in the hand-off chain, in the order it takes over", () => {
  // Two accounts fill and both hand their work to the same account a few minutes apart: two
  // takeovers onto "team". The chain read "team takes over at …, then team at …".
  const accounts = [
    account("claude-main", { p5: 90, rate: 10, agents: 1 }),
    account("personal", { p5: 88, rate: 10, agents: 1 }),
    account("team", { p5: 0, week: 0 }),
    account("spare", { p5: 60, week: 60 }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.ok(pool.takeovers.filter((m) => m.accountId === "team").length >= 2, "the simulation keeps every stream's move");
  const head = poolHeadline(pool, accounts, NOW);
  const named = head.detail.split(" · ")[0]!;
  assert.equal(named.match(/\bteam\b/g)?.length, 1, named);
  assert.match(named, /^team takes over at /);
  assert.doesNotMatch(named, /then team/);
});

test("a reset in the past is never shown as the next reset; a window not started says so", () => {
  // Live: "5h reset · was Wed 3:59 PM" on a fresh reading whose 5-hour window had not started.
  const notStarted = account("seat", { p5: 0, r5: null, week: 0 });
  assert.equal(sessionWindowState(notStarted, NOW), "not-started");
  assert.equal(windowResetText(notStarted.windows[0]!, NOW), "starts at first use");
  // A stale reading past its reset: past tense, and that nothing was read since.
  const rolled = account("seat", { p5: 40, r5: NOW - 2 * H });
  assert.equal(sessionWindowState(rolled, NOW), "rolled");
  const said = windowResetText(rolled.windows[0]!, NOW);
  assert.match(said, /no reading since$/);
  assert.doesNotMatch(said, /resets|was /);
  assert.match(windowResetText(account("seat").windows[0]!, NOW), /^resets /);
  // Codex here reports only its week: no 5-hour window at all, not "none recorded yet".
  const codex: Subscription = { ...account("codex-main", { family: "codex" }), windows: [{ id: "seven_day", pct: 3, resetsAt: iso(NOW + 5 * 24 * H), burnPctPerHour: null }] };
  assert.equal(sessionWindowState(codex, NOW), "none");
  assert.equal(sessionWindowState({ ...codex, windows: [] }, NOW), "unknown");
});

test("pool: a reset in the past refills the account; nothing hands over at a moment already gone", () => {
  // An account whose week and 5-hour window reset since its last reading has room now.
  const accounts = [
    account("claude-main", { p5: 90, rate: 20, agents: 1 }),
    account("seat", { p5: 100, r5: NOW - 2 * 24 * H, week: 100, wr: NOW - 5 * H }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  assert.equal(pool.withRoom, 2);
  assert.equal(pool.takeovers[0]!.accountId, "seat");
  assert.ok(pool.takeovers.every((m) => m.at > NOW));
});

test("lead: the family in trouble leads, Claude on a tie", () => {
  const claude = poolForecast([account("claude-main")], "claude", NOW, { autoSwitch: true });
  const codex = poolForecast([account("codex-main", { family: "codex", p5: 100 })], "codex", NOW, { autoSwitch: true });
  assert.equal(leadPool([claude, codex], NOW)?.family, "codex");
  assert.equal(leadPool([claude, poolForecast([account("codex-main", { family: "codex" })], "codex", NOW, { autoSwitch: true })], NOW)?.family, "claude");
});

test("at the limit: when this session runs out and where the work goes, from the same simulation", () => {
  const opts = { autoSwitch: true, protectedHere: false };
  // In use, runs out in an hour, Personal takes it.
  const moving = [account("claude-main", { p5: 80, rate: 20, agents: 1 }), account("work", { p5: 36, name: "Personal" })];
  const move = atTheLimit(moving, "claude-main", NOW, opts);
  assert.match(move.text, /^Runs out ~.+ · ZeroSub moves it to Personal$/);
  assert.equal(move.target, "work");
  // Lasts to its reset.
  assert.match(atTheLimit([account("claude-main", { p5: 20, rate: 5, agents: 1 }), account("work")], "claude-main", NOW, opts).text, /^Lasts to its .* reset at this pace$/);
  // Runs out with nowhere to go: the pause waits for this account's own reset.
  const none = [account("claude-main", { p5: 90, rate: 20, agents: 1, r5: NOW + 2 * H }), account("full", { p5: 100, r5: NOW + 3 * H })];
  assert.match(atTheLimit(none, "claude-main", NOW, { autoSwitch: true, protectedHere: true }).text, /^Runs out ~.+ · no other account has room, so Smart Session pauses it until its .* reset$/);
  // Every account out, another back before this one: held until then, and moved there (Tom, 2026-11-12).
  const sooner = [account("claude-main", { p5: 100, r5: NOW + 4 * H }), account("work", { p5: 100, r5: NOW + 2 * H, name: "Personal" })];
  assert.equal(atTheLimit(sooner, "claude-main", NOW, { autoSwitch: true, protectedHere: true }).text,
    `No other account has room · Smart Session holds it until ${formatMoment(iso(NOW + 2 * H), NOW)}, then ZeroSub moves it to Personal`);
  assert.match(atTheLimit(sooner, "claude-main", NOW, { autoSwitch: false, protectedHere: true }).text, /pauses it until its .* reset$/, "automatic switching off: its own reset");
  // Already full: ZeroSub's move now, or a wait naming whichever account is back first.
  assert.match(atTheLimit([account("claude-main", { p5: 100 }), account("work", { p5: 36, name: "Personal" })], "claude-main", NOW, opts).text, /^At the limit · ZeroSub moves it to Personal/);
  const both = [account("claude-main", { p5: 100, r5: NOW + 2 * H }), account("work", { p5: 100, r5: NOW + H, name: "Personal" })];
  assert.match(atTheLimit(both, "claude-main", NOW, opts).text, /^No other account has room · it waits until .* \(Personal\)$/);
  // Not in use.
  assert.match(atTheLimit([account("claude-main"), account("work", { name: "Personal" })], "claude-main", NOW, opts).text, /^If it fills, ZeroSub moves it to Personal$/);
  assert.match(atTheLimit([account("claude-main"), account("work")], "claude-main", NOW, { autoSwitch: false, protectedHere: false }).text, /^If it fills: automatic switching is off$/);
});

test("recorder: keeps each new ZeroSub reading once, keyed by account id, never an email", async () => {
  const { mkdtemp, mkdir, writeFile, readdir, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "ss-subs-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const { recordAccounts, forgetAccounts, buildView } = await import("./server/subscriptions.ts");
    const { readAccounts } = await import("./server/store.ts");
    const { parseZeroSub } = await import("./shared/guard/zerosub.ts");
    forgetAccounts();
    await mkdir(join(home, "zerosub"), { recursive: true });
    await writeFile(join(home, "config.json"), JSON.stringify({ plugins: { zerosub: { enabled: true } } }));
    const state = {
      accounts: [
        { id: "claude-main", family: "claude", label: "me@example.com", autoLabel: true, kind: "main", signedIn: true, createdAt: iso(NOW - 9 * H) },
        { id: "claude-x1", family: "claude", label: "Personal", autoLabel: false, kind: "managed", email: "p@example.com", signedIn: true, createdAt: iso(NOW - 8 * H) },
        { id: "claude-x2", family: "claude", label: "w@example.com", autoLabel: true, kind: "managed", email: "w@example.com", signedIn: true, disabled: true, createdAt: iso(NOW - 7 * H) },
        { id: "codex-main", family: "codex", label: "me@example.com", autoLabel: true, kind: "main", signedIn: true, createdAt: iso(NOW - 9 * H) },
      ],
      defaults: { claude: "claude-x1", codex: null },
      sessions: { a1: { accountId: "claude-x1", family: "claude", openedAt: iso(NOW) } },
    };
    const reading = (pct: number, at: number) => ({ fetchedAt: iso(at), cached: false, error: null, windows: [
      { id: "five_hour", label: "5h", usedPercent: pct, resetsAt: iso(NOW + 2 * H) },
      { id: "seven_day", label: "Week", usedPercent: 20, resetsAt: iso(NOW + 3 * 24 * H) },
    ] });
    const codex = { fetchedAt: iso(NOW - 40 * 60_000), cached: false, error: null, credits: { balance: 120, unlimited: false }, windows: [
      { id: "primary", label: "5h", usedPercent: 55, resetsAt: iso(NOW + H), minutes: 300 },
      { id: "secondary", label: "Week", usedPercent: 70, resetsAt: iso(NOW + 2 * 24 * H), minutes: 10080 },
    ] };
    const usage = { "claude-main": reading(80, NOW - 60_000), "claude-x1": reading(10, NOW - 20 * 60_000), "codex-main": codex };
    await writeFile(join(home, "zerosub", "state.json"), JSON.stringify(state));
    await writeFile(join(home, "zerosub", "usage.json"), JSON.stringify(usage));

    assert.equal(await recordAccounts(NOW - 19 * 60_000), 2, "the CLI login is the recorder's; the others are kept");
    assert.equal(await recordAccounts(NOW - 18 * 60_000), 0, "the same reading is not kept twice");
    usage["claude-x1"] = reading(20, NOW - 60_000);
    await writeFile(join(home, "zerosub", "usage.json"), JSON.stringify(usage));
    forgetAccounts(); // a reload reads what was kept back from the log
    assert.equal(await recordAccounts(NOW), 1);
    const rows = await readAccounts();
    assert.deepEqual(rows.map((r) => r.accountId), ["claude-x1", "codex-main", "claude-x1"]);
    assert.equal(rows[1]!.windows.five_hour!.pct, 55, "Codex windows use the same ids");
    const files = await readdir(join(home, "plugin-data", "smart-session"));
    const written = (await Promise.all(files.map((f) => readFile(join(home, "plugin-data", "smart-session", f), "utf8")))).join("");
    assert.ok(!written.includes("@"), "no email reaches Smart Session's storage");

    const snapshot = parseZeroSub(state, usage, undefined)!;
    const view = buildView(snapshot, { recorded: [], accountRows: rows, liveAgents: [{ id: "a1", provider: "claude" }, { id: "a2", provider: "claude" }] }, NOW);
    assert.ok(!JSON.stringify(view).includes("@"), "no email in the RPC output");
    const byId = Object.fromEntries(view.accounts.map((a) => [a.id, a]));
    assert.deepEqual([byId["claude-main"]!.name, byId["claude-x1"]!.name, byId["claude-x2"]!.name, byId["codex-main"]!.name], ["Main", "Personal", "Account 3", "Main"]);
    assert.equal(byId["claude-x1"]!.isDefault, true);
    assert.equal(byId["claude-x1"]!.agents, 1);
    assert.equal(byId["claude-main"]!.agents, 1, "an agent with no session of its own runs on the CLI login");
    assert.equal(view.agents.a1, "claude-x1");
    assert.ok(byId["claude-x1"]!.windows.find((w) => w.id === "five_hour")!.burnPctPerHour! > 0, "a pace from the kept history");
    assert.equal(byId["codex-main"]!.windows.find((w) => w.id === "five_hour")!.burnPctPerHour, null, "a 40-minute-old reading has no pace");
    assert.deepEqual(byId["codex-main"]!.credits, { balance: 120, unlimited: false });
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("runway lanes: each account's run of in use, room and the limit, without gaps", () => {
  const accounts = [
    account("claude-main", { p5: 90, r5: NOW + 4 * H, rate: 30, agents: 1 }),
    account("work", { p5: 85, r5: NOW + 2 * H }),
    account("aside", { disabled: true }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true, horizonMs: 3 * H });
  const kinds = (id: string) => pool.lanes[id]!.map((s) => s.kind);
  assert.deepEqual(kinds("claude-main").slice(0, 2), ["active", "limit"]);
  assert.deepEqual(kinds("work").slice(0, 4), ["room", "active", "limit", "active"], "used, full, then back after its reset and picks the work up");
  assert.deepEqual(kinds("aside"), ["out"]);
  for (const lane of Object.values(pool.lanes)) {
    assert.equal(lane[0]!.from, NOW);
    assert.equal(lane[lane.length - 1]!.to, NOW + 3 * H);
    for (let i = 1; i < lane.length; i++) assert.equal(lane[i]!.from, lane[i - 1]!.to);
  }
});

test("pool: work stays on its own account, so the takeover lands when that account's row says it runs out", () => {
  const accounts = [
    account("claude-main", { p5: 77, rate: 19, agents: 3 }),
    account("personal", { p5: 34, rate: 1, agents: 1 }),
    account("team", { p5: 8 }),
  ];
  const pool = poolForecast(accounts, "claude", NOW, { autoSwitch: true });
  // 77 → 100 at 19%/h: 72.6 minutes. Personal's own trickle does not speed it up.
  assert.equal(pool.takeovers[0]!.accountId, "team");
  assert.ok(Math.abs(pool.takeovers[0]!.at - (NOW + 72.6 * 60_000)) <= 60_000, String((pool.takeovers[0]!.at - NOW) / 60_000));
  assert.equal(pool.current, "claude-main");
  assert.equal(pool.lanes.personal![0]!.kind, "active", "the other account's own work keeps running there");
});

test("out uses the guard's own rule: a full week holds the account even with room in its session window", async () => {
  const { buildView } = await import("./server/subscriptions.ts");
  const { parseZeroSub } = await import("./shared/guard/zerosub.ts");
  const weekEnd = NOW + 2 * 24 * H;
  const state = { accounts: [
    { id: "claude-main", family: "claude", label: "x@example.com", kind: "main", createdAt: iso(NOW - 9 * H) },
    { id: "claude-w", family: "claude", label: "Work", autoLabel: false, kind: "managed", createdAt: iso(NOW - 8 * H) },
  ] };
  const usage = { "claude-w": { fetchedAt: iso(NOW - 60_000), windows: [
    { id: "five_hour", usedPercent: 12, resetsAt: iso(NOW + 3 * H) }, { id: "seven_day", usedPercent: 100, resetsAt: iso(weekEnd) },
  ] } };
  const view = buildView(parseZeroSub(state, usage, undefined)!, { recorded: [], accountRows: [], liveAgents: [] }, NOW);
  const work = view.accounts.find((a) => a.id === "claude-w")!;
  assert.equal(work.outUntil, iso(weekEnd));
  const st = subscriptionState(work, NOW);
  assert.equal(st.kind, "limit");
  assert.equal(st.until, weekEnd);
  // The pool agrees: no room there until the week resets.
  assert.equal(poolForecast(view.accounts, "claude", NOW, { autoSwitch: true }).lanes["claude-w"]![0]!.kind, "limit");
});

test("at the limit: an old reading says so instead of reading as current", () => {
  const old = [account("claude-main", { p5: 20, rate: 5, agents: 1, readAt: iso(NOW - 47 * 60_000) }), account("work", { p5: 10, name: "Personal" })];
  const text = atTheLimit(old, "claude-main", NOW, { autoSwitch: true, protectedHere: false }).text;
  assert.match(text, /this reading is 47m old$/);
  assert.doesNotMatch(text, /at this pace/);
  const target = [account("claude-main", { p5: 100 }), account("work", { p5: 10, name: "Personal", readAt: iso(NOW - 2 * H) })];
  assert.match(atTheLimit(target, "claude-main", NOW, { autoSwitch: true, protectedHere: false }).text, /ZeroSub moves it to Personal · its reading is 2h( 0m)? old$/);
});

// Invariant: every account shows everything the main account shows. Before this, the page drew the
// session chart, the earlier windows and the per-model caps only for the CLI login (from the recorder);
// a seat's row had two mini meters, though its history sat in accounts-*.jsonl.
function seatHistory(id: string, family: "claude" = "claude") {
  const rows = [];
  // Two finished session windows on earlier days, then the open one.
  for (const [start, peak] of [[NOW - 50 * H, 64], [NOW - 26 * H, 100], [NOW - 3 * H, 41]] as const) {
    const reset = start + 5 * H;
    for (let t = start + 15 * 60_000; t <= Math.min(reset - 60_000, NOW); t += 15 * 60_000) {
      const pct = Math.min(peak, (peak * (t - start)) / Math.min(4 * H, NOW - start));
      rows.push({ at: iso(t), fetchedAt: iso(t), src: "zerosub" as const, account: null, accountId: id, family, credits: null,
        windows: { five_hour: { pct, resetsAt: iso(reset) }, seven_day: { pct: 30, resetsAt: iso(NOW + 4 * 24 * H) }, seven_day_opus: { pct: 22, resetsAt: iso(NOW + 4 * 24 * H) } } });
    }
  }
  return rows;
}

test("every account has the main account's sections: chart, earlier windows, caps, Extra usage and its history source", async () => {
  const { buildView } = await import("./server/subscriptions.ts");
  const { parseZeroSub } = await import("./shared/guard/zerosub.ts");
  const { accountSections, ACCOUNT_SECTIONS } = await import("./shared/subscriptions.ts");
  const state = { accounts: [
    { id: "claude-main", family: "claude", label: "alice@example.com", autoLabel: true, kind: "main", createdAt: iso(NOW - 90 * H) },
    { id: "claude-bob", family: "claude", label: "Bob", autoLabel: false, kind: "managed", createdAt: iso(NOW - 80 * H) },
    { id: "claude-carol", family: "claude", label: "carol@example.com", autoLabel: true, kind: "managed", createdAt: iso(NOW - 70 * H) },
  ] };
  const extra = { enabled: true, spend: 13991, limit: 22000, currency: "USD" };
  const reading = (pct: number) => ({ fetchedAt: iso(NOW - 60_000), windows: [
    { id: "five_hour", usedPercent: pct, resetsAt: iso(NOW + 2 * H) }, { id: "seven_day", usedPercent: 30, resetsAt: iso(NOW + 4 * 24 * H) },
    { id: "seven_day_opus", usedPercent: 22, resetsAt: iso(NOW + 4 * 24 * H) }], extraUsage: extra });
  const usage = { "claude-main": reading(41), "claude-bob": reading(41), "claude-carol": reading(41) };
  // The recorder keeps the CLI login's history; the seats' sits in accounts-*.jsonl.
  const recorded = seatHistory("claude-main").map(({ accountId, family, src, ...row }) => ({ ...row, src: "upstream" as const,
    windows: { five_hour: row.windows.five_hour, seven_day: row.windows.seven_day, "weekly_model:opus": row.windows.seven_day_opus } }));
  const accountRows = [...seatHistory("claude-bob"), ...seatHistory("claude-carol")];
  const view = buildView(parseZeroSub(state, usage, undefined)!, { recorded, accountRows, liveAgents: [] }, NOW);
  const main = view.accounts.find((a) => a.kind === "main")!;
  const mainSections = accountSections(main);
  assert.ok(ACCOUNT_SECTIONS.every((s) => mainSections[s]), `main has every section: ${JSON.stringify(mainSections)}`);
  for (const account of view.accounts) {
    assert.deepEqual(accountSections(account), mainSections, `${account.name} shows what main shows`);
    assert.deepEqual(account.windows.map((w) => w.id).sort(), main.windows.map((w) => w.id).sort(), `${account.name}: the same windows, under the same ids`);
    assert.equal(account.past!.length, 2, `${account.name}: both earlier session windows`);
    assert.equal(account.past!.filter((p) => p.peakPct >= 99.5).length, 1);
    assert.ok(account.history!.length > 3, `${account.name}: the open window's chart`);
    assert.deepEqual(account.extraUsage, extra);
  }
  assert.equal(main.recorded!.source, "recorder");
  assert.equal(view.accounts.find((a) => a.id === "claude-bob")!.recorded!.source, "zerosub");
});

test("history renders for a non-main account from accounts-*.jsonl alone, with nothing in usage.json", async () => {
  const { buildView } = await import("./server/subscriptions.ts");
  const { parseZeroSub } = await import("./shared/guard/zerosub.ts");
  const state = { accounts: [
    { id: "claude-main", family: "claude", label: "a@example.com", kind: "main", createdAt: iso(NOW - 90 * H) },
    { id: "claude-bob", family: "claude", label: "Bob", autoLabel: false, kind: "managed", createdAt: iso(NOW - 80 * H) },
  ] };
  const view = buildView(parseZeroSub(state, {}, undefined)!, { recorded: [], accountRows: seatHistory("claude-bob"), liveAgents: [] }, NOW);
  const bob = view.accounts.find((a) => a.id === "claude-bob")!;
  assert.ok(bob.history!.length > 3);
  assert.equal(bob.past!.length, 2);
  assert.ok(bob.windows.some((w) => w.id === "weekly_model:opus"), "ZeroSub's seven_day_opus reads as the recorder's weekly_model:opus");
  assert.equal(view.accounts.find((a) => a.id === "claude-main")!.name, "Main", "never \"CLI login\" in user copy");
});
