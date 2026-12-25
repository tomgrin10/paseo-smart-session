/**
 * "Compact before the prompt cache expires" (`shared/idle-compact.ts`, `server/idle-compact.ts`).
 *
 * Invariant: with the setting on, an idle, enrolled Claude session above the minimum size is compacted once per idle
 * spell, between a minute and 15 s before its prompt cache expires; never a running, held, background-waiting or
 * archived session, a publish helper, one with a compaction queued or in flight, or one compacted since its last turn
 * end. The idle spell is read from the Stop hook's record on disk, so a reload re-arms it. The ticks run the real
 * governor tick against real files with a fake daemon, and the real Stop hook in a child process.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { AgentRow } from "./server/daemon.ts";
import { cancelledError, compactionLine, retryVerdict, type CompactionRequest } from "./shared/governor.ts";
import {
  DEFAULT_IDLE_COMPACT,
  IDLE_REASON_PREFIX,
  idleVerdict,
  normalizeIdleCompact,
  type IdleCandidate,
  type IdleCompactSettings,
} from "./shared/idle-compact.ts";
// @ts-expect-error -- a dependency-free hook module with no type declarations.
import * as cancelledHook from "./hooks/cancelled.mjs";

const AGENT = "agent-idle";
const MIN = 60_000;
const ON: IdleCompactSettings = { enabled: true, cacheLifetime: "auto", minTokens: 100_000 };

// ---- The rule -------------------------------------------------------------------------------------------------------

const NOW = Date.parse("2026-11-29T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function candidate(patch: Partial<IdleCandidate> = {}, agent: Partial<IdleCandidate["agent"]> = {}): IdleCandidate {
  return {
    agent: { id: AGENT, provider: "claude", status: "idle", usedTokens: 300_000, labels: {}, lastUserMessageAt: ago(70 * MIN), archivedAt: null, ...agent },
    turnEnd: { at: ago(4.5 * MIN), cacheTtl: "5m", background: false, tokens: 300_000 },
    requests: [],
    grading: false,
    held: false,
    enrolled: true,
    stateWrittenAt: ago(10 * MIN),
    freshStateMinutes: 30,
    ...patch,
  };
}

const why = (c: IdleCandidate, settings = ON) => {
  const verdict = idleVerdict(settings, c, NOW);
  return verdict.fire ? "fire" : verdict.why;
};

test("fires between a minute and 15 s before a 5-minute cache expires, above the minimum", () => {
  assert.equal(why(candidate()), "fire");
  assert.equal(why(candidate({ turnEnd: { at: ago(4 * MIN), cacheTtl: "5m", background: false, tokens: null } })), "fire", "at exactly lifetime - margin");
  assert.equal(why(candidate({ turnEnd: { at: ago(3.9 * MIN), cacheTtl: "5m", background: false, tokens: null } })), "not yet");
  assert.equal(why(candidate({ turnEnd: { at: ago(4.8 * MIN), cacheTtl: "5m", background: false, tokens: null } })), "cache already expired");
});

test("the lifetime is read from the session, or set by the person", () => {
  const hour = candidate({ turnEnd: { at: ago(59 * MIN), cacheTtl: "1h", background: false, tokens: null } });
  assert.equal(why(hour), "fire", "a 1-hour cache, detected");
  assert.equal(why(candidate({ turnEnd: { at: ago(4.5 * MIN), cacheTtl: "1h", background: false, tokens: null } })), "not yet", "a 1-hour cache is not due at 5 minutes");
  assert.equal(why(hour, { ...ON, cacheLifetime: "5m" }), "cache already expired", "the person's 5 minutes outranks detection");
  assert.equal(why(candidate({ turnEnd: { at: ago(4.5 * MIN), cacheTtl: null, background: false, tokens: null } })), "fire", "unknown is 5 minutes");
  assert.equal(why(candidate({ turnEnd: { at: ago(4.5 * MIN), cacheTtl: null, background: false, tokens: null } }), { ...ON, cacheLifetime: "1h" }), "not yet");
});

test("never when off, below the minimum, or for a session that isn't idle and ours to compact", () => {
  assert.equal(why(candidate(), { ...ON, enabled: false }), "off");
  assert.equal(why(candidate({}, { usedTokens: 99_999 })), "below the minimum size");
  assert.equal(why(candidate({}, { usedTokens: null })), "fire", "the turn end's own reading stands in");
  assert.equal(why(candidate({}, { status: "running" })), "not idle");
  assert.equal(why(candidate({}, { provider: "codex" })), "not a Claude session");
  assert.equal(why(candidate({}, { labels: { "smart-session.helper": "publish-as" } })), "publish helper");
  assert.equal(why(candidate({}, { archivedAt: ago(MIN) })), "archived");
  assert.equal(why(candidate({ held: true })), "held");
  assert.equal(why(candidate({ enrolled: false })), "not enrolled");
  assert.equal(why(candidate({ turnEnd: null })), "no turn end recorded");
  assert.equal(why(candidate({ turnEnd: { at: ago(4.5 * MIN), cacheTtl: "5m", background: true, tokens: null } })), "waiting on background work");
  assert.equal(why(candidate({}, { lastUserMessageAt: ago(MIN) })), "a message arrived");
});

test("never with a compaction queued or in flight, and once per idle spell", () => {
  assert.equal(why(candidate({ grading: true })), "a compaction is in flight");
  assert.equal(why(candidate({ requests: [{ state: "pending", settledAt: null, createdAt: ago(MIN) }] })), "a compaction is queued");
  assert.equal(why(candidate({ requests: [{ state: "sending", settledAt: null, createdAt: ago(MIN) }] })), "a compaction is queued");
  assert.equal(why(candidate({ requests: [{ state: "sent", settledAt: ago(MIN), createdAt: ago(MIN) }] })), "already compacted this idle spell");
  assert.equal(why(candidate({ requests: [{ state: "sent", settledAt: ago(20 * MIN), createdAt: ago(20 * MIN) }] })), "fire", "one from an earlier spell doesn't count");
});

test("keeps request_compaction's state-file rule, measured at the turn end", () => {
  assert.equal(why(candidate({ stateWrittenAt: null })), "no task state");
  assert.equal(why(candidate({ stateWrittenAt: ago(4.5 * MIN + 31 * MIN) })), "task state is stale");
  assert.equal(why(candidate({ stateWrittenAt: ago(4.5 * MIN + 29 * MIN) })), "fire");
});

test("settings default off, with a 100k minimum and the lifetime read from the session", () => {
  assert.deepEqual(DEFAULT_IDLE_COMPACT, { enabled: false, cacheLifetime: "auto", minTokens: 100_000 });
  assert.deepEqual(normalizeIdleCompact(undefined), DEFAULT_IDLE_COMPACT);
  assert.deepEqual(normalizeIdleCompact({ enabled: "yes", cacheLifetime: "2h", minTokens: 5 }), { enabled: false, cacheLifetime: "auto", minTokens: 10_000 });
  assert.deepEqual(normalizeIdleCompact({ enabled: true, cacheLifetime: "1h", minTokens: 200_000 }), { enabled: true, cacheLifetime: "1h", minTokens: 200_000 });
});

// ---- Cancels and the popover ----------------------------------------------------------------------------------------

function row(patch: Partial<CompactionRequest> = {}): CompactionRequest {
  return {
    id: "req-idle", agentId: AGENT, reason: `${IDLE_REASON_PREFIX} idle 4 min`, statePath: "/state/task.md", continueAfterCompaction: false, continuationMessage: null,
    createdAt: new Date(Date.now() - MIN).toISOString(), state: "pending", settledAt: null, confirmedAt: null, error: null,
    preTokens: null, postTokens: null, resumedAt: null, resumedVia: null, attempt: 0, retryOf: null, retriedBy: null, cancelledAt: null, cancelCause: null,
    origin: "idle-cache",
    ...patch,
  };
}

test("a cancelled idle-cache compaction is never retried, in the governor and in the hook's mirror", () => {
  assert.equal(retryVerdict([], row(), "replaced", Date.now()), "idle");
  assert.equal(cancelledHook.retryVerdict([], row(), "replaced", Date.now()), "idle");
  assert.equal(retryVerdict([], row(), "stopped", Date.now()), "stopped");
  assert.equal(retryVerdict([], row({ origin: undefined }), "replaced", Date.now()), "retry", "an agent's own request still is");
  assert.match(cancelledHook.cancelNotice("idle"), /not retried/);
});

test("the popover says why it compacted", () => {
  const now = Date.now();
  assert.equal(compactionLine(row(), now), "Queued · before the prompt cache expires");
  const done = row({ state: "sent", settledAt: new Date(now - 2 * MIN).toISOString(), confirmedAt: new Date(now - 2 * MIN).toISOString(), preTokens: 300_000, postTokens: 20_000 });
  assert.match(compactionLine(done, now), / · before the prompt cache expired$/);
  const replaced = row({ state: "sent", settledAt: new Date(now - MIN).toISOString(), cancelledAt: new Date(now - MIN).toISOString(), cancelCause: "replaced", error: cancelledError("idle") });
  assert.match(compactionLine(replaced, now), /^Interrupted · a message came first/);
  assert.match(compactionLine(row({ state: "cancelled", settledAt: new Date(now).toISOString() }), now), /^Skipped/);
});

// ---- The governor tick, on real files -------------------------------------------------------------------------------

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "idle-compact-"));
  mkdirSync(join(dir, "plugin-data", "smart-session", "state"), { recursive: true });
  process.env.PASEO_HOME = dir;
  return dir;
}
const data = (dir: string) => join(dir, "plugin-data", "smart-session");

async function settings(idleCompact: IdleCompactSettings) {
  const { clearSettingsCache, writeSettings } = await import("./server/settings.ts");
  clearSettingsCache();
  await writeSettings({ idleCompact });
}

/** The turn end the Stop hook would have recorded `idleMs` ago, and a state file written just before it. */
function idleFor(dir: string, idleMs: number, patch: Record<string, unknown> = {}) {
  mkdirSync(join(data(dir), "turn-ends"), { recursive: true });
  writeFileSync(join(data(dir), "turn-ends", `${AGENT}.json`), JSON.stringify({ at: new Date(Date.now() - idleMs).toISOString(), cacheTtl: "5m", background: false, tokens: 300_000, ...patch }));
  writeFileSync(join(data(dir), "state", `${AGENT}.md`), "# Task\n");
}

function daemon() {
  const sends: string[] = [];
  const state = { status: "idle" as AgentRow["status"], usedTokens: 300_000 as number | null, lastUserMessageAt: null as string | null };
  const io = {
    withDaemon: <T,>(work: (client: null) => Promise<T>) => work(null),
    readAgents: async () => [{ id: AGENT, provider: "claude", status: state.status, usedTokens: state.usedTokens, labels: {}, lastUserMessageAt: state.lastUserMessageAt } as unknown as AgentRow],
    sendToAgent: async (_client: null, _agentId: string, text: string) => {
      sends.push(text);
    },
  };
  return { io, sends, state };
}

async function tick(io: ReturnType<typeof daemon>["io"]) {
  const { flush } = await import("./server/compaction-tick.ts");
  await flush(io);
}

async function rows(): Promise<CompactionRequest[]> {
  const { queue } = await import("./server/compaction-queue.ts");
  return queue.list();
}

test.beforeEach(async () => {
  const { resetTick } = await import("./server/compaction-tick.ts");
  resetTick();
});

test("the tick sends one /compact, with no continuation, once the session has sat idle a minute short of the cache", async () => {
  const dir = home();
  await settings(ON);
  const { io, sends } = daemon();

  idleFor(dir, 3 * MIN);
  await tick(io);
  assert.equal(sends.length, 0, "not yet");

  idleFor(dir, 4.5 * MIN);
  await tick(io);
  assert.equal(sends.length, 1);
  assert.match(sends[0]!, /^\/compact .*Before the prompt cache expires: idle 5 min at 300k tokens/);
  const [sent] = await rows();
  assert.equal(sent!.origin, "idle-cache");
  assert.equal(sent!.state, "sent");
  assert.equal(sent!.continueAfterCompaction, false);

  await tick(io);
  assert.equal(sends.length, 1, "once per idle spell");
});

test("not when off, below the minimum, running or held", async () => {
  const dir = home();
  const { io, sends, state } = daemon();
  idleFor(dir, 4.5 * MIN);

  await settings({ ...ON, enabled: false });
  await tick(io);
  assert.equal(sends.length, 0, "off");

  await settings({ ...ON, minTokens: 400_000 });
  await tick(io);
  assert.equal(sends.length, 0, "below the minimum");

  await settings(ON);
  state.status = "running";
  await tick(io);
  assert.equal(sends.length, 0, "running");
  state.status = "idle";

  mkdirSync(join(dir, "plugin-data", "session-guard"), { recursive: true });
  writeFileSync(join(dir, "plugin-data", "session-guard", "state.json"), JSON.stringify({ version: 1, overrides: {}, pauses: [{
    id: "p1", agentId: AGENT, provider: "claude", title: null, windowId: "five_hour", anchorResetsAt: new Date(Date.now() + 60 * MIN).toISOString(),
    pausedAt: new Date(Date.now() - 10 * MIN).toISOString(), lastUserMessageAt: null, turnId: null, phase: "waiting", note: null, settledAt: null,
  }] }));
  await tick(io);
  assert.equal(sends.length, 0, "held by Session Guard");
  assert.equal((await rows()).length, 0, "nothing queued");
});

test("not with a compaction pending, and not again after one this idle spell", async () => {
  const dir = home();
  await settings(ON);
  const { io, sends } = daemon();
  idleFor(dir, 4.5 * MIN);
  writeFileSync(join(data(dir), "compactions.json"), JSON.stringify({ version: 1, items: [row({ origin: undefined, state: "sent", settledAt: new Date(Date.now() - MIN).toISOString(), createdAt: new Date(Date.now() - MIN).toISOString() })] }));
  await tick(io);
  assert.equal(sends.length, 0, "the agent's own compaction since its turn end settles the spell");
});

test("a reload re-arms from disk: nothing in memory decides it", async () => {
  const dir = home();
  await settings(ON);
  const first = daemon();
  idleFor(dir, 3 * MIN);
  await tick(first.io);
  assert.equal(first.sends.length, 0);

  // The plugin reloads: a new tick state, the same files.
  const { resetTick } = await import("./server/compaction-tick.ts");
  resetTick();
  const second = daemon();
  idleFor(dir, 4.25 * MIN);
  await tick(second.io);
  assert.equal(second.sends.length, 1, "due after the reload");

  resetTick();
  const third = daemon();
  await tick(third.io);
  assert.equal(third.sends.length, 0, "and not again after another: the queue remembers this spell");
});

test("a row queued but not sent in its moment is dropped, not delivered at the next idle moment", async () => {
  const dir = home();
  await settings(ON);
  const { io, sends } = daemon();
  writeFileSync(join(data(dir), "compactions.json"), JSON.stringify({ version: 1, items: [row({ createdAt: new Date(Date.now() - 3 * MIN).toISOString() })] }));
  await tick(io);
  assert.equal(sends.length, 0);
  const [skipped] = await rows();
  assert.equal(skipped!.state, "cancelled");
});

// ---- The Stop hook's record -----------------------------------------------------------------------------------------

async function stop(dir: string, transcript: string, event: Record<string, unknown> = {}) {
  const child = spawn(process.execPath, ["hooks/ask-compact.mjs"], { env: { ...process.env, PASEO_HOME: dir, PASEO_AGENT_ID: AGENT }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: dir, hook_event_name: "Stop", stop_hook_active: false, ...event }));
  await new Promise((resolve) => child.once("close", resolve));
  return JSON.parse(readFileSync(join(data(dir), "turn-ends", `${AGENT}.json`), "utf8")) as { at: string; cacheTtl: string | null; background: boolean; tokens: number | null };
}

function transcript(dir: string, cacheCreation: Record<string, number> | null): string {
  const path = join(dir, "t.jsonl");
  const usage = { input_tokens: 10, cache_read_input_tokens: 299_000, cache_creation_input_tokens: 900, output_tokens: 90, ...(cacheCreation === null ? {} : { cache_creation: cacheCreation }) };
  writeFileSync(path, `${JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", usage } })}\n`);
  return path;
}

test("the Stop hook records the turn end with the cache lifetime it read, and keeps it when a turn wrote none", async () => {
  const dir = home();
  const before = Date.now();
  const hour = await stop(dir, transcript(dir, { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 0 }));
  assert.equal(hour.cacheTtl, "1h");
  assert.equal(hour.tokens, 300_000);
  assert.equal(hour.background, false);
  assert.ok(Date.parse(hour.at) >= before - 1000);

  assert.equal((await stop(dir, transcript(dir, null))).cacheTtl, "1h", "kept from the previous turn");
  assert.equal((await stop(dir, transcript(dir, { ephemeral_5m_input_tokens: 900 }))).cacheTtl, "5m");
  assert.equal((await stop(dir, transcript(dir, null), { background_tasks: [{ id: "b1" }] })).background, true);
});

test("a publish helper and a subagent record nothing", async () => {
  const dir = home();
  const path = transcript(dir, null);
  for (const [env, event] of [[{ SMART_SESSION_PUBLISH_HELPER: "1" }, {}], [{}, { agent_id: "sub-1" }]] as const) {
    const child = spawn(process.execPath, ["hooks/ask-compact.mjs"], { env: { ...process.env, PASEO_HOME: dir, PASEO_AGENT_ID: AGENT, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify({ session_id: "s1", transcript_path: path, cwd: dir, hook_event_name: "Stop", ...event }));
    await new Promise((resolve) => child.once("close", resolve));
  }
  assert.throws(() => readFileSync(join(data(dir), "turn-ends", `${AGENT}.json`)));
});
