/**
 * `open-tasks-survive-compaction`: the first turn after a compaction sees every open task the agent owns (Follow-up's,
 * through one read), and a request for a compaction names the developer turns that have no task yet, as advice.
 * Without Follow-up, or with `compactionTasks` off, the pointer and the reply are what they were.
 */
import "./test-tmp.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleCompactEvent } from "./server/hooklib/compact-event.mjs";
import { OPEN_WORK_MAX_BYTES, openTasksBlock, undisposedLines } from "./server/hooklib/open-work.mjs";
import { undisposedForRequest } from "./server/unmapped-items.ts";
import { agentTools } from "./server/agent-tools.mjs";
import type { CallPlugin } from "./server/call-plugin/index.ts";

const NOT_A_STOP = /\b(stop|halt|pause)/i;

function sandbox(t: { after: (fn: () => void) => void }, settings: Record<string, unknown> = {}) {
  const home = mkdtempSync(join(tmpdir(), "ss-open-work-"));
  const before = { home: process.env.PASEO_HOME, agent: process.env.PASEO_AGENT_ID, state: process.env.SMART_SESSION_STATE_FILE };
  process.env.PASEO_HOME = home;
  process.env.PASEO_AGENT_ID = "agent-open-1";
  delete process.env.SMART_SESSION_STATE_FILE;
  const dir = join(home, "plugin-data", "smart-session");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  const state = join(dir, "state", "agent-open-1.md");
  writeFileSync(state, "# Task\n\n## Current step\nWire the uploader retry.\n");
  t.after(() => {
    for (const [key, value] of [["PASEO_HOME", before.home], ["PASEO_AGENT_ID", before.agent], ["SMART_SESSION_STATE_FILE", before.state]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { home, dir, state };
}

const work = {
  tasks: [
    { id: "4f1e2d3c", title: "Retry uploads after a dropped socket", status: "working", why: "owner" },
    { id: "9a8b7c6d", title: "Docs for the retry setting", status: "waiting", why: "linked" },
  ],
  more: 3,
  undisposed: [{ turn: "b7c1", at: "2026-01-01T09:00:00.000Z", words: "also make the banner say which file failed" }],
};

const compactStart = { hook_event_name: "SessionStart", session_id: "s-open", source: "compact" };

test("open-tasks-survive-compaction: after a forced compaction the pointer note lists the agent's open tasks", async (t) => {
  sandbox(t);
  const calls: unknown[] = [];
  const out = await handleCompactEvent(compactStart, { openWork: async (agentId: string) => { calls.push(agentId); return work; } });
  assert.ok(out, "SessionStart:compact speaks");
  const text = JSON.parse(out).hookSpecificOutput.additionalContext as string;
  assert.match(text, /Wire the uploader retry/, "the state file head is still there");
  assert.match(text, /4f1e2d3c/);
  assert.match(text, /9a8b7c6d/);
  assert.match(text, /3 more/);
  assert.deepEqual(calls, ["agent-open-1"], "one read per compaction");
});

test("open-tasks-survive-compaction: the pending note PostCompact leaves carries the tasks too", async (t) => {
  const { dir } = sandbox(t);
  await handleCompactEvent({ hook_event_name: "PostCompact", session_id: "s-open", trigger: "auto", compact_summary: "" }, { openWork: async () => work });
  const note = JSON.parse(readFileSync(join(dir, "pointers", "agent-open-1.json"), "utf8")) as { text?: string };
  assert.match(note.text ?? "", /4f1e2d3c/);
});

test("open-tasks-survive-compaction: without Follow-up, on a failed read, or with the setting off, the pointer is unchanged", async (t) => {
  sandbox(t);
  const plain = JSON.parse((await handleCompactEvent(compactStart, { openWork: async () => null }))!).hookSpecificOutput.additionalContext;
  const failed = JSON.parse((await handleCompactEvent(compactStart, { openWork: async () => { throw new Error("socket gone"); } }))!).hookSpecificOutput.additionalContext;
  assert.equal(failed, plain);
  assert.doesNotMatch(plain, /Open tasks/);
  const empty = JSON.parse((await handleCompactEvent(compactStart, { openWork: async () => ({ tasks: [], more: 0, undisposed: [] }) }))!).hookSpecificOutput.additionalContext;
  assert.equal(empty, plain, "no tasks, no block");
});

test("open-tasks-survive-compaction: compactionTasks off makes no read", async (t) => {
  sandbox(t, { compactionTasks: false });
  let called = false;
  const out = await handleCompactEvent(compactStart, { openWork: async () => { called = true; return work; } });
  assert.equal(called, false);
  assert.doesNotMatch(JSON.parse(out!).hookSpecificOutput.additionalContext, /4f1e2d3c/);
});

test("open-tasks-survive-compaction: the block stays within 1.5 KB and never reads as a stop", () => {
  const long = Array.from({ length: 12 }, (_, i) => ({ id: `aa${String(i).padStart(6, "0")}`, title: "x".repeat(80), status: "working", why: "owner" }));
  const block = openTasksBlock({ tasks: long, more: 40, undisposed: [] })!;
  assert.ok(Buffer.byteLength(block) <= OPEN_WORK_MAX_BYTES, `${Buffer.byteLength(block)} bytes`);
  assert.match(block, /more/);
  assert.doesNotMatch(block, NOT_A_STOP);
  assert.equal(openTasksBlock({ tasks: "nope" }), null, "another plugin's shape is validated");
  assert.equal(openTasksBlock(null), null);
});

test("open-tasks-survive-compaction: request_compaction names the turns with no task, once, as advice", async (t) => {
  sandbox(t);
  const call = (async () => ({ status: "ok" as const, value: work })) as CallPlugin;
  const first = await undisposedForRequest("agent-open-1", call);
  assert.deepEqual(first.map((u) => u.turn), ["b7c1"]);
  assert.deepEqual(await undisposedForRequest("agent-open-1", call), [], "each turn is named once");
  assert.deepEqual(await undisposedForRequest("agent-open-2", (async () => ({ status: "absent" as const, reason: "not-installed" as const })) as CallPlugin), [], "without Follow-up, nothing");
  const lines = undisposedLines(first).join("\n");
  assert.match(lines, /b7c1/);
  assert.match(lines, /which file failed/);
  assert.match(lines, /still goes out/i, "the compaction is not refused");
  assert.doesNotMatch(lines, NOT_A_STOP);
  assert.deepEqual(undisposedLines([]), []);
});

test("open-tasks-survive-compaction: compactionTasks off asks nothing at request time", async (t) => {
  sandbox(t, { compactionTasks: false });
  let called = false;
  const out = await undisposedForRequest("agent-open-1", (async () => { called = true; return { status: "ok" as const, value: work }; }) as CallPlugin);
  assert.deepEqual(out, []);
  assert.equal(called, false);
});

test("open-tasks-survive-compaction: the agent tool's reply carries the advice and still queues", async (t) => {
  const { state } = sandbox(t);
  utimesSync(state, new Date(), new Date());
  const tools = agentTools({
    agentId: "agent-open-1",
    call: async (method: string) => {
      assert.equal(method, "smart-session.compact.request");
      return { request: { id: "req-12345678", statePath: state, continueAfterCompaction: true, continuationMessage: null }, undisposed: work.undisposed };
    },
  }) as Record<string, { run: (args: Record<string, unknown>) => Promise<string> }>;
  const reply = await tools.request_compaction.run({ reason: "context is full" });
  assert.match(reply, /Compaction queued/);
  assert.match(reply, /b7c1/);
});

test("open-tasks-survive-compaction: the real hook with no Follow-up to reach still says the pointer, promptly", async (t) => {
  const { home } = sandbox(t);
  const { execFile } = await import("node:child_process");
  const started = Date.now();
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ["hooks/post-compact.mjs"], { env: { ...process.env, PASEO_HOME: home, PASEO_AGENT_ID: "agent-open-1", PASEO_DAEMON_URL: "ws://127.0.0.1:9/ws" }, timeout: 15_000 }, (error, out) => (error ? reject(error) : resolve(out)));
    child.stdin?.end(JSON.stringify(compactStart));
  });
  assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /Wire the uploader retry/);
  assert.ok(Date.now() - started < 9_000, "inside the hook's 10 s timeout");
});

test("open-tasks-survive-compaction: the setting survives a settings save (the person's switch through settings.set)", async (t) => {
  sandbox(t);
  const { clearSettingsCache, readSettings, writeSettings } = await import("./server/settings.ts");
  clearSettingsCache();
  t.after(clearSettingsCache);
  assert.equal((await readSettings()).compactionTasks, true, "on by default");
  await writeSettings({ compactionTasks: false });
  await writeSettings({ showPill: false });
  clearSettingsCache();
  assert.equal((await readSettings()).compactionTasks, false, "another setting's save keeps it off");
  const { compactionTasksOn } = await import("./server/hooklib/open-work.mjs");
  assert.equal(compactionTasksOn(), false, "the hooks read the same file");
});
