import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundRestart, BACKGROUND_RESTART_TEXT } from "./server/guard/background-restart.ts";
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
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].id, "a"); assert.equal(h.sent[0].text, BACKGROUND_RESTART_TEXT);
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

test("a daemon without the subagent listing does nothing", async t => {
  const dir = await mkdtemp(join(tmpdir(), "background-restart-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sent: string[] = [];
  const client = { sendMessage: async (id: string) => { sent.push(id); } } as unknown as GuardClient;
  const r = new BackgroundRestart(dir, () => base, () => {});
  await r.pass(client, [{ id: "a", provider: "claude", status: "idle" }], "one", () => false);
  await r.pass(client, [{ id: "a", provider: "claude", status: "closed" }], "two", () => false);
  assert.deepEqual(sent, []);
});
