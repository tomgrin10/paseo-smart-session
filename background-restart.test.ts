import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundRestart, backgroundRestartText } from "./server/guard/background-restart.ts";
import type { Agent } from "./shared/guard/policy.ts";
import type { GuardClient } from "./server/guard/client.ts";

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
    listProviderSubagents: async (id: string) => ({ subagents: running.has(id) ? [{ status: "running" }] : [{ status: "completed" }] }),
    sendMessage: async (id: string, text: string, options?: { messageId: string }) => { sent.push({ id, text, messageId: options!.messageId }); },
  } as unknown as GuardClient;
  // A new instance per pass, as after a plugin restart: everything it knows is on disk.
  const pass = (daemon: string, held: (id: string) => boolean = () => false) =>
    new BackgroundRestart(dir, () => clock, line => traces.push(line)).pass(client, agents.map(a => ({ ...a })), daemon, held);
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
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].id, "a"); assert.equal(h.sent[0].text, backgroundRestartText(['the agent "without a name"']));
  assert.match(h.traces.join(), /background-restart a continued/);
  await h.pass("boot:daemon-two"); await h.pass("boot:daemon-three");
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
  await h.pass("boot:daemon-two");
  assert.deepEqual(h.sent, []);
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
    if (change === "stale") h.time(base + 11 * 60_000);
    await h.pass("boot:daemon-two", change === "held" ? () => true : undefined);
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
  const pass = (daemon: string, status = "idle") => {
    const heartbeatCount = world.items.filter(item => item.kind === "heartbeat").length;
    const agent = { id: "a", provider: "claude", status, lastUserMessageAt: "m1", backgroundWork: { count: world.items.length, runningCount: world.items.length - heartbeatCount, heartbeatCount } } as Agent;
    return new BackgroundRestart(join(dir, "guard"), () => base, () => {}).pass(client, [agent], daemon, () => false);
  };
  const restart = async () => { world.items = world.items.filter(item => /^(daemon|heartbeat):/.test(item.id)); await pass("two", "closed"); await pass("two", "closed"); await pass("three", "closed"); };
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
  assert.deepEqual(sent, []);
});
