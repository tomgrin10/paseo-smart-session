import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_RECENT_MS, BackgroundRestart, WORK_RECHECK_MS, WORK_SETTLE_MS, backgroundRestartText, WAKE_GAP_MS, WAKES_PER_PASS } from "./server/guard/background-restart.ts";
import type { Agent } from "./shared/guard/policy.ts";
import type { GuardClient } from "./server/guard/client.ts";
import { listedBy } from "./test-listing.ts";

/** The guard hands over only open agents (`pass-costs-the-open-agents`). */
const OPEN = { filter: { statuses: ["initializing", "idle", "running", "error"] } };

const base = Date.parse("2026-10-06T10:00:00Z");

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "background-restart-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = base;
  const traces: string[] = [];
  const agents: Agent[] = [{ id: "a", provider: "claude", status: "idle", lastUserMessageAt: "m1" }];
  const running = new Set<string>(["a"]);
  const sent: { id: string; text: string; messageId: string }[] = [];
  const client = {
    fetchAgent: async (id: string) => { const agent = agents.find(a => a.id === id); return agent ? { agent: { ...agent } } : null; },
    listProviderSubagents: async (id: string) => ({ subagents: running.has(id) ? [{ status: "running" }] : [{ status: "completed" }] }),
    sendMessage: async (id: string, text: string, options?: { messageId: string }) => { sent.push({ id, text, messageId: options!.messageId }); },
  } as unknown as GuardClient;
  // A new instance per pass, as after a plugin restart: everything it knows is on disk.
  const pass = (daemon: string, held: (id: string) => boolean = () => false) =>
    new BackgroundRestart(dir, () => clock, line => traces.push(line)).pass(client, agents.filter(listedBy(OPEN)).map(a => ({ ...a })), daemon, held);
  return { agents, running, sent, traces, pass, time: (ms: number) => { clock = ms; } };
}

test("an idle session whose background agents a daemon restart stopped is continued once", async t => {
  // Live 2026-12-17: the session launched two background writers and went idle; an out-of-memory
  // kill restarted the daemon, Paseo's resumeOnStartup skipped it (not running), and it sat 17 hours.
  const h = await setup(t);
  await h.pass("boot:daemon-one");
  h.time(base + 60_000); await h.pass("boot:daemon-one");
  assert.equal(h.sent.length, 0);
  h.agents[0].status = "closed"; h.running.clear(); h.time(base + 90_000);
  await h.pass("boot:daemon-two");
  assert.equal(h.sent.length, 0, "not while Paseo is still loading");
  h.time(base + 90_000 + WAKE_GAP_MS); await h.pass("boot:daemon-two");
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].id, "a"); assert.equal(h.sent[0].text, backgroundRestartText(['the agent "without a name"']));
  assert.match(h.traces.join(), /background-restart a continued/);
  for (const [i, daemon] of ["boot:daemon-two", "boot:daemon-three", "boot:daemon-three"].entries()) { h.time(base + 120_000 + i * WAKE_GAP_MS); await h.pass(daemon); }
  assert.equal(h.sent.length, 1, "never twice, also across a later restart");
});

test("a session closed without a restart (Paseo's idle collector) is not woken", async t => {
  const h = await setup(t);
  await h.pass("boot:daemon-one");
  h.agents[0].status = "closed"; h.running.clear();
  await h.pass("boot:daemon-one"); await h.pass("boot:daemon-one");
  assert.deepEqual(h.sent, []);
});

test("a first pass under a daemon, with nothing noted before, never sends", async t => {
  const h = await setup(t); h.agents[0].status = "closed";
  await h.pass("boot:daemon-two"); h.time(base + WAKE_GAP_MS); await h.pass("boot:daemon-two");
  assert.deepEqual(h.sent, []);
});

/** Twelve idle sessions with background agents, noted, then stopped by a restart; `step` is one pass a gap later. */
async function twelve(t: { after(fn: () => Promise<void>): void }) {
  const h = await setup(t);
  const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
  h.agents.splice(0, h.agents.length, ...ids.map(id => ({ id, provider: "claude", status: "idle", lastUserMessageAt: "m1" }) as Agent));
  ids.forEach(id => h.running.add(id));
  await h.pass("one");
  h.running.clear(); h.agents.forEach(a => { a.status = "closed"; });
  let at = base;
  const step = async (daemon: string, ms = WAKE_GAP_MS) => { at += ms; h.time(at); const before = h.sent.length; await h.pass(daemon); return h.sent.length - before; };
  return { ...h, ids, step };
}

test("twelve sessions are woken a few at a time with a gap between, each once", async t => {
  // About 20 agents starting at once stalled a host for minutes, just as Paseo resumes its own.
  const h = await twelve(t);
  assert.equal(await h.step("two"), 0, "none while Paseo is still loading");
  assert.equal(await h.step("two", 1_000), 0, "a pass inside the gap (a settings change) wakes none");
  const woken = [await h.step("two"), await h.step("two", 1_000), await h.step("two"), await h.step("two"), await h.step("two"), await h.step("two")];
  assert.deepEqual(woken, [WAKES_PER_PASS, 0, WAKES_PER_PASS, WAKES_PER_PASS, WAKES_PER_PASS, 0]);
  assert.deepEqual(h.sent.map(s => s.id), h.ids);
});

test("the sessions still waiting survive a second restart, and those already told are not told again", async t => {
  const h = await twelve(t);
  await h.step("two"); await h.step("two"); await h.step("two");
  assert.equal(h.sent.length, 6);
  assert.equal(await h.step("three", 60_000), 0, "the gap starts over: Paseo is loading again");
  for (let i = 0; i < 4; i++) await h.step("three");
  assert.deepEqual(h.sent.map(s => s.id), h.ids);
});

test("a session that moved on while it waited is not woken; one listed late or being opened still is", async t => {
  const h = await twelve(t);
  const find = (id: string) => h.agents.find(a => a.id === id)!;
  await h.step("two"); await h.step("two");
  const late = h.agents.splice(h.agents.indexOf(find("s3")), 1)[0];
  find("s4").status = "initializing"; find("s5").lastUserMessageAt = "m2"; find("s6").status = "running"; find("s7").archivedAt = "2026-10-06T10:01:00Z";
  assert.equal(await h.step("two"), 3);
  h.agents.push(late); find("s4").status = "idle"; find("s6").status = "idle";
  for (let i = 0; i < 3; i++) await h.step("two");
  assert.deepEqual(h.sent.map(s => s.id).sort(), ["s0", "s1", "s10", "s11", "s2", "s3", "s4", "s8", "s9"]);
});

test("a long outage still wakes them: the host stalled out of memory and then rebooted", async t => {
  // 2026-12-28: the last pass ran at 07:34, the host rebooted at 07:50 and the next pass ran at 07:59.
  const h = await twelve(t);
  assert.equal(await h.step("two", 25 * 60_000), 0, "none while Paseo is still loading");
  for (let i = 0; i < 4; i++) await h.step("two");
  assert.deepEqual(h.sent.map(s => s.id), h.ids);
});

test("what waits is dropped once no pass looked for twelve hours", async t => {
  const h = await twelve(t);
  await h.step("two"); await h.step("two");
  assert.equal(await h.step("two", BACKGROUND_RECENT_MS + 1), 0);
  assert.equal(await h.step("two"), 0);
});

for (const change of ["finished", "running", "message", "archived", "held", "stale", "permission", "provider"] as const) {
  test(`no continuation when, before or across the restart, the session ${change}`, async t => {
    const h = await setup(t);
    await h.pass("boot:daemon-one");
    const a = h.agents[0];
    if (change === "finished") { h.running.clear(); await h.pass("boot:daemon-one"); }
    // Running at the restart: Paseo's own resumeOnStartup continues it, so this must not as well.
    if (change === "running") { a.status = "running"; await h.pass("boot:daemon-one"); }
    a.status = "closed";
    if (change === "message") { a.status = "idle"; a.lastUserMessageAt = "m2"; }
    if (change === "archived") a.archivedAt = "2026-10-06T10:01:00Z";
    if (change === "permission") { a.status = "idle"; a.pendingPermissions = [{}]; }
    if (change === "provider") a.provider = "codex";
    const restart = change === "stale" ? base + BACKGROUND_RECENT_MS + 1 : base;
    for (const at of [0, WAKE_GAP_MS, 2 * WAKE_GAP_MS]) { h.time(restart + at); await h.pass("boot:daemon-two", change === "held" ? () => true : undefined); }
    assert.deepEqual(h.sent, []);
  });
}

/** Paseo's view of one idle session's background work: the count in the listing, the items on request. */
async function jobs(t: { after(fn: () => Promise<void>): void }, items: { id: string; kind: string; description: string | null; command?: string }[]) {
  const dir = await mkdtemp(join(tmpdir(), "background-restart-test-"));
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  t.after(async () => { if (before === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = before; await rm(dir, { recursive: true, force: true }); });
  const world = { items, sent: [] as { id: string; text: string; how: unknown }[] };
  const client = {
    listAgentBackgroundWork: async () => world.items,
    sendMessage: async (id: string, text: string, options: { activeTurnBehavior?: string }) => { world.sent.push({ id, text, how: options.activeTurnBehavior }); },
  } as unknown as GuardClient;
  let clock = base;
  const pass = (daemon: string, status = "idle") => {
    clock += WAKE_GAP_MS;
    const heartbeatCount = world.items.filter(item => item.kind === "heartbeat").length;
    const agent = { id: "a", provider: "claude", status, lastUserMessageAt: "m1", backgroundWork: { count: world.items.length, runningCount: world.items.length - heartbeatCount, heartbeatCount } } as Agent;
    return new BackgroundRestart(join(dir, "guard"), () => clock, () => {}).pass(client, [agent], daemon, () => false);
  };
  const restart = async () => { world.items = world.items.filter(item => /^(daemon|heartbeat):/.test(item.id)); for (const daemon of ["two", "two", "two", "three", "three"]) await pass(daemon, "closed"); };
  return { world, pass, restart, dir };
}

test("a restart that killed an idle session's jobs wakes it once and names them", async t => {
  // 2026-12-23: only background agents were noted, so a session waiting on a test run stayed idle after a restart.
  const h = await jobs(t, [{ id: "job-1", kind: "shell", description: "Run the billing tests" }, { id: "job-2", kind: "shell", description: null, command: "API_TOKEN=abc npm run seed" }]);
  await h.pass("one"); await h.restart();
  assert.equal(h.world.sent.length, 1, "once, also across a later restart");
  assert.equal(h.world.sent[0].how, "queue");
  assert.match(h.world.sent[0].text, /"Run the billing tests"; `API_TOKEN=… npm run seed`\./);
  const told = JSON.parse(await readFile(join(h.dir, "plugin-data", "smart-session", "killed-jobs", "a.json"), "utf8")).told;
  assert.deepEqual(Object.keys(told).sort(), ["job-1", "job-2"], "the hooks don't name them again");
});

test("only the jobs that died count: one that ended before the restart, a heartbeat and Paseo's own watch don't", async t => {
  const ended = await jobs(t, [{ id: "job-1", kind: "shell", description: "Run the billing tests" }]);
  await ended.pass("one"); ended.world.items = []; await ended.pass("one"); await ended.restart();
  assert.deepEqual(ended.world.sent, []);
  const own = await jobs(t, [{ id: "heartbeat:h1", kind: "heartbeat", description: "Hourly check" }, { id: "daemon:watch:1", kind: "monitor", description: "Watching a pull request" }]);
  await own.pass("one"); await own.restart();
  assert.deepEqual(own.world.sent, []);
  const mixed = await jobs(t, [{ id: "daemon:watch:1", kind: "monitor", description: "Watching a pull request" }, { id: "job-1", kind: "shell", description: "Run the billing tests" }]);
  await mixed.pass("one"); await mixed.restart();
  assert.equal(mixed.world.sent.length, 1);
  assert.doesNotMatch(mixed.world.sent[0].text, /pull request/);
});

test("a daemon that lists no background work does nothing", async t => {
  const dir = await mkdtemp(join(tmpdir(), "background-restart-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sent: string[] = [];
  const client = { sendMessage: async (id: string) => { sent.push(id); } } as unknown as GuardClient;
  const r = new BackgroundRestart(dir, () => base, () => {});
  await r.pass(client, [{ id: "a", provider: "claude", status: "idle" }], "one", () => false);
  await r.pass(client, [{ id: "a", provider: "claude", status: "closed" }], "two", () => false);
  assert.doesNotMatch(await readFile(join(dir, "background-restart.json"), "utf8"), /waiting/);
  assert.deepEqual(sent, []);
});

/** The Stop hook's record, as `recordTurnEnd` writes it. */
async function turnEnd(dir: string, at: number, background = true) {
  const folder = join(dir, "plugin-data", "smart-session", "turn-ends");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "a.json"), JSON.stringify({ at: new Date(at).toISOString(), cacheTtl: null, background, tokens: 1 }));
}

test("work started after the last pass is covered too: the Stop hook's record names the session", async t => {
  // A host out of memory runs no pass for minutes before it goes down (16 of them on 2026-12-28).
  const h = await jobs(t, []);
  await h.pass("one", "running");
  await turnEnd(h.dir, base + WAKE_GAP_MS + 1_000);
  await h.restart();
  assert.equal(h.world.sent.length, 1, "once, also across a later restart");
  assert.match(h.world.sent[0].text, /^Paseo restarted while .* so they were stopped\. Check how far/);
});

for (const change of ["ended before the last pass", "ended with nothing running", "ended another turn since"] as const) {
  test(`the Stop hook's record doesn't wake a session that ${change}`, async t => {
    const h = await jobs(t, []);
    await h.pass("one", "running");
    await turnEnd(h.dir, base + (change === "ended before the last pass" ? 0 : WAKE_GAP_MS + 1_000), change !== "ended with nothing running");
    if (change === "ended another turn since") { await h.pass("two", "closed"); await turnEnd(h.dir, base + 2 * WAKE_GAP_MS + 1_000); }
    await h.restart();
    assert.deepEqual(h.world.sent, []);
  });
}

/** `restart-check-asks-what-moved`: one plugin's memory over many passes, with Paseo's rows as they really move. */
async function quiet(t: { after(fn: () => Promise<void>): void }, count = 1) {
  const dir = await mkdtemp(join(tmpdir(), "background-restart-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = base;
  const asked: string[] = [], jobsAsked: string[] = [], sent: { id: string; text: string }[] = [];
  const subagents = new Map<string, string>(), work = new Map<string, string>();
  const agents: Agent[] = Array.from({ length: count }, (_, i) => ({ id: `s${i}`, provider: "claude", status: "idle", lastUserMessageAt: "m1", updatedAt: "u0" }));
  const client = {
    fetchAgent: async (id: string) => { const agent = agents.find(a => a.id === id); return agent ? { agent: { ...agent } } : null; },
    listProviderSubagents: async (id: string) => { asked.push(id); return { subagents: subagents.has(id) ? [{ status: "running", title: subagents.get(id) }] : [] }; },
    listAgentBackgroundWork: async (id: string) => { jobsAsked.push(id); return work.has(id) ? [{ id: `job-${id}`, kind: "shell", description: work.get(id)! }] : []; },
    sendMessage: async (id: string, text: string) => { sent.push({ id, text }); },
  } as unknown as GuardClient;
  const make = () => new BackgroundRestart(dir, () => clock, () => {});
  let check = make();
  const pass = async (daemon = "one") => {
    const listed = agents.map(a => ({ ...a, ...(work.has(a.id) ? { backgroundWork: { count: 1, runningCount: 1 } } : {}) }));
    await check.pass(client, listed.filter(listedBy(OPEN)), daemon, () => false);
  };
  return {
    agents, subagents, work, asked, jobsAsked, sent, pass,
    later: (ms: number) => { clock += ms; },
    /** A turn that ends and leaves this running: Paseo moves `updatedAt`. */
    turn(id: string) { agents.find(a => a.id === id)!.updatedAt = `u${clock}`; },
    /** Every process is gone, the plugin's memory too. */
    async restart() {
      subagents.clear(); work.clear(); check = make();
      for (const agent of agents) agent.status = "closed";
      for (let i = 0; i < 3; i++) { await pass("two"); clock += WAKE_GAP_MS; }
    },
    /** Long enough that nothing is asked any more but once a minute. */
    async settle() { for (let at = 0; at <= WORK_SETTLE_MS; at += 5_000) { await pass(); clock += 5_000; } },
  };
}

test("restart-check-asks-what-moved: quiet sessions are asked once a minute, not on every pass", async t => {
  const h = await quiet(t, 30);
  await h.settle();
  h.asked.length = 0;
  for (let i = 0; i < 20; i++) { await h.pass(); h.later(3_000); }
  assert.equal(WORK_RECHECK_MS, 60_000);
  assert.equal(h.asked.length, 30, "20 passes in a minute, each session once");
});

for (const kind of ["subagents", "work"] as const) {
  test(`restart-check-asks-what-moved: ${kind} started right before a restart is still seen, in a session that was quiet`, async t => {
    const h = await quiet(t, 3);
    await h.settle(); await h.pass();
    h.asked.length = 0; h.later(1_000);
    // The turn that starts it ends one second after a pass asked nobody; the next pass is the last before the restart.
    h[kind].set("s1", "billing tests"); h.turn("s1");
    await h.pass();
    assert.deepEqual(h.asked, ["s1"], "only the one that moved");
    h.later(1_000); await h.restart();
    assert.deepEqual(h.sent.map(m => m.id), ["s1"]);
    assert.match(h.sent[0]!.text, /billing tests/);
  });
}

test("restart-check-asks-what-moved: a job that starts without a turn moves the count, so it is seen at once", async t => {
  const h = await quiet(t);
  await h.settle(); await h.pass();
  h.later(1_000); h.work.set("s0", "billing tests");
  await h.pass(); await h.restart();
  assert.equal(h.sent.length, 1);
});

test("restart-check-asks-what-moved: a subagent that registers just after the row moved is seen by the next pass", async t => {
  const h = await quiet(t);
  await h.settle(); h.turn("s0"); await h.pass();
  h.later(5_000); h.subagents.set("s0", "writer");
  await h.pass(); await h.restart();
  assert.equal(h.sent.length, 1);
});

test("restart-check-asks-what-moved: running subagents are asked about on every pass, so one that ended isn't named", async t => {
  const h = await quiet(t);
  h.subagents.set("s0", "writer");
  await h.settle(); await h.pass();
  h.later(1_000); h.subagents.clear();
  await h.pass(); await h.restart();
  assert.deepEqual(h.sent, []);
});

test("restart-check-asks-what-moved: a subagent that starts with no turn and no change to the row is seen within a minute", async t => {
  const h = await quiet(t);
  await h.settle();
  h.subagents.set("s0", "writer");
  h.later(WORK_RECHECK_MS); await h.pass(); await h.restart();
  assert.equal(h.sent.length, 1);
});

test("restart-check-asks-what-moved: a Paseo whose rows don't say when they moved is asked every time", async t => {
  const h = await quiet(t);
  delete h.agents[0]!.updatedAt;
  await h.settle(); h.asked.length = 0;
  await h.pass(); h.later(1_000); await h.pass();
  assert.equal(h.asked.length, 2);
});
