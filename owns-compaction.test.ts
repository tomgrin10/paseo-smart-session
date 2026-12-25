/**
 * Invariant (`smart-session-owns-compaction`): a managed session's compactions are all Smart Session's, and none is
 * ever lost to a restart.
 *
 * Root cause (2026-12-16): an agent asked to compact; a VM reset came before it was idle. After the restart its
 * session was listed closed (or not yet listed), the tick failed the queued request as "The target session is gone.",
 * and nothing asked again. Claude Code's own auto-compact then compacted it 26 minutes later, mechanically, with none
 * of the agent's context attached.
 *
 * These run the real governor tick against real files with a fake daemon, and the real session-open contribution.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentRow } from "./server/daemon.ts";
import type { CompactionRequest } from "./shared/governor.ts";
import { GONE, LAST_RESORT_COOLDOWN_MS, LOST_CAP_MS, compactionLine, retryVerdict } from "./shared/governor.ts";
import { DEFAULT_HARD_LIMIT, DEFAULT_THRESHOLDS, hardLimitFirst, hardLimitHint } from "./shared/thresholds.ts";
import { linesFor } from "./shared/session-lines.mjs";

const AGENT = "agent-owned";

const dir = mkdtempSync(join(tmpdir(), "owns-compaction-"));
process.env.PASEO_HOME = dir;
const data = join(dir, "plugin-data", "smart-session");
mkdirSync(data, { recursive: true });

const { flush, resetTick } = await import("./server/compaction-tick.ts");
const { queue } = await import("./server/compaction-queue.ts");
const { queueLastResort, markManaged, isManaged } = await import("./server/last-resort.ts");
const { contributeSessionMcp } = await import("./server/session-mcp.ts");
const { setEnrolled, writeSettings, clearSettingsCache } = await import("./server/settings.ts");

function request(patch: Partial<CompactionRequest> = {}): CompactionRequest {
  return {
    id: "req-1", agentId: AGENT, reason: "Context is at 70%.", statePath: "/state/task.md", continueAfterCompaction: true, continuationMessage: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(), state: "pending", settledAt: null, confirmedAt: null, error: null,
    preTokens: null, postTokens: null, resumedAt: null, resumedVia: null, attempt: 0, retryOf: null, retriedBy: null, cancelledAt: null, cancelCause: null,
    ...patch,
  };
}

function reset(items: CompactionRequest[] = []) {
  resetTick();
  writeFileSync(join(data, "compactions.json"), JSON.stringify({ version: 1, items }), "utf8");
  writeFileSync(join(data, "compaction-events.jsonl"), "", "utf8");
}

function compacted(at: string, trigger = "manual") {
  for (const event of ["SessionStart", "PostCompact"]) {
    appendFileSync(join(data, "compaction-events.jsonl"), `${JSON.stringify({ at, event, agentId: AGENT, trigger })}\n`);
  }
}

const rows = () => (JSON.parse(readFileSync(join(data, "compactions.json"), "utf8")) as { items: CompactionRequest[] }).items;

function daemon(agent: Partial<AgentRow> | null) {
  const sends: string[] = [];
  const state = { agent };
  const io = {
    withDaemon: <T,>(work: (client: null) => Promise<T>) => work(null),
    readAgents: async () => (state.agent === null ? [] : [{ id: AGENT, provider: "claude", status: "idle", usedTokens: 150_000, maxTokens: 200_000, ...state.agent } as AgentRow]),
    sendToAgent: async (_client: null, _agentId: string, text: string) => { sends.push(text); },
  };
  return { io, sends, state };
}

test("a queued compaction waits out a restart: closed or not yet listed is not gone", async () => {
  reset([request()]);
  const fake = daemon({ status: "closed" });
  await flush(fake.io);
  assert.equal(rows()[0].state, "pending", "closed after a restart: still queued");
  fake.state.agent = null;
  await flush(fake.io);
  assert.equal(rows()[0].state, "pending", "not listed yet: still queued");
  fake.state.agent = { status: "idle" };
  await flush(fake.io);
  assert.equal(fake.sends.length, 1, "delivered once the session is back and idle");
  assert.match(fake.sends[0], /^\/compact /);
  assert.equal(rows()[0].state, "sent");
});

test("an archived session's queued compaction fails, and so does one the session never came back for", async () => {
  reset([request()]);
  await flush(daemon({ status: "closed", archivedAt: new Date().toISOString() }).io);
  assert.equal(rows()[0].state, "failed");
  assert.equal(rows()[0].error, GONE);
  reset([request({ createdAt: new Date(Date.now() - LOST_CAP_MS - 60_000).toISOString() })]);
  await flush(daemon(null).io);
  assert.equal(rows()[0].state, "failed");
});

test("startup re-queues a compaction an earlier version failed as gone across a restart", async () => {
  const lost = request({ state: "failed", error: "The target session is gone.", settledAt: new Date(Date.now() - 50_000).toISOString() });
  reset([lost]);
  assert.equal(await queue.recoverLost(), 1);
  assert.equal(rows()[0].state, "pending");
  assert.equal(rows()[0].error, null);
  assert.ok(rows()[0].recoveredAt, "marked as recovered");
  const fake = daemon({ status: "idle" });
  await flush(fake.io);
  assert.equal(fake.sends.length, 1);

  // Not when a compaction followed it anyway, a newer request exists, or it is too old to matter.
  reset([lost]);
  compacted(new Date(Date.now() - 10_000).toISOString(), "auto");
  assert.equal(await queue.recoverLost(), 0);
  reset([lost, request({ id: "req-2", createdAt: new Date().toISOString() })]);
  assert.equal(await queue.recoverLost(), 0);
  reset([{ ...lost, createdAt: new Date(Date.now() - LOST_CAP_MS - 60_000).toISOString() }]);
  assert.equal(await queue.recoverLost(), 0);
});

test("a send a restart interrupted is re-queued, unless a compaction followed it", async () => {
  reset([request({ state: "sending", preTokens: 180_000 })]);
  assert.equal(await queue.recoverLost(), 1);
  assert.equal(rows()[0].state, "pending");

  const at = new Date(Date.now() - 5_000).toISOString();
  reset([request({ state: "sending", preTokens: 180_000 })]);
  compacted(at);
  assert.equal(await queue.recoverLost(), 1);
  assert.equal(rows()[0].state, "sent");
  assert.equal(rows()[0].confirmedAt, at, "the compaction it did run is the one recorded");
});

test("a recovered row is not sent again when its compaction landed after all", async () => {
  // A plugin reload mid-send: the /compact arrived and ran while the plugin was down.
  reset([request({ state: "sending", preTokens: 180_000 })]);
  await queue.recoverLost();
  const fake = daemon({ status: "idle", usedTokens: 30_000 });
  await flush(fake.io);
  assert.equal(fake.sends.length, 0, "the context already emptied: no second /compact");
  assert.equal(rows()[0].state, "sent");
  assert.ok(rows()[0].confirmedAt);

  reset([request({ state: "sending", preTokens: 180_000 })]);
  await queue.recoverLost();
  compacted(new Date().toISOString());
  const again = daemon({ status: "idle", usedTokens: 180_000 });
  await flush(again.io);
  assert.equal(again.sends.length, 0, "the hook recorded one: no second /compact");
});

const lastResortLine = (thresholds: typeof DEFAULT_THRESHOLDS, maxTokens: number, hardLimitPct?: number) => linesFor({ thresholds, maxTokens, hardLimitPct }).lastResort;
const small = lastResortLine(DEFAULT_THRESHOLDS, 200_000);
const over = Math.ceil((small / 100) * 200_000) + 1_000;

test("the last-resort line sits below Claude Code's own block, and never above the hard limit (never-stuck-full)", () => {
  // Root cause (2026-12-24): Claude Code refuses a 200k conversation at 177,000 tokens, so a line at 90% was never reached.
  assert.ok((small / 100) * 200_000 < 177_000, `small ${small}`);
  assert.ok(small > DEFAULT_THRESHOLDS.small.compact, "the agent is asked first");
  const large = lastResortLine(DEFAULT_THRESHOLDS, 1_000_000);
  assert.ok(large > DEFAULT_THRESHOLDS.large.now && large < 98, `large ${large}`);
  assert.equal(lastResortLine(DEFAULT_THRESHOLDS, 1_000_000, 50), 50, "a person's own hard limit caps any window's");
  const high = { ...DEFAULT_THRESHOLDS, large: { ...DEFAULT_THRESHOLDS.large, compact: 92, now: 96 } };
  assert.equal(lastResortLine(high, 1_000_000), DEFAULT_HARD_LIMIT, "lines set above it don't raise it");
});

test("past the last-resort line Smart Session compacts a managed session itself, deferral or not, with its state file", async () => {
  reset();
  markManaged(AGENT, true);
  // The agent deferred: the hooks will not ask again, and the context keeps growing.
  mkdirSync(join(data, "asks"), { recursive: true });
  writeFileSync(join(data, "asks", `${AGENT}.json`), JSON.stringify({ deferredUntil: new Date(Date.now() + 3_600_000).toISOString(), deferReason: "mid-refactor", deferredAt: new Date().toISOString() }));
  const agent = { id: AGENT, provider: "claude", status: "running", usedTokens: over, maxTokens: 200_000 } as AgentRow;
  const queued = await queueLastResort([agent]);
  assert.equal(queued.length, 1);
  const row = rows()[0];
  assert.equal(row.origin, "last-resort");
  assert.equal(row.continueAfterCompaction, true, "it was mid-task: it carries on after");
  assert.match(row.statePath ?? "", new RegExp(`state/${AGENT}\\.md$`));
  assert.match(compactionLine(row, Date.now()), /last-resort/);

  // Busy: it waits for the turn to end, like any request.
  const fake = daemon({ status: "running", usedTokens: over });
  await flush(fake.io);
  assert.equal(fake.sends.length, 0);
  fake.state.agent = { status: "idle", usedTokens: over };
  await flush(fake.io);
  assert.equal(fake.sends.length, 1);
  assert.match(fake.sends[0], /Authoritative state lives at .*state\/agent-owned\.md/);

  // Not twice: the delivered one is still out.
  assert.equal((await queueLastResort([agent])).length, 0);
});

test("the last resort leaves alone what it doesn't own", async () => {
  const agent = { id: AGENT, provider: "claude", status: "idle", usedTokens: over, maxTokens: 200_000 } as AgentRow;
  reset();
  markManaged(AGENT, false);
  assert.equal((await queueLastResort([agent])).length, 0, "Claude Code's auto-compact still runs in this session");
  markManaged(AGENT, true);
  assert.equal((await queueLastResort([{ ...agent, usedTokens: 100_000 }])).length, 0, "below the line");
  assert.equal((await queueLastResort([{ ...agent, labels: { "smart-session.helper": "publish-as" } }])).length, 0, "a publish helper");
  assert.equal((await queueLastResort([{ ...agent, archivedAt: new Date().toISOString() }])).length, 0, "archived");
  reset([request({ state: "pending" })]);
  assert.equal((await queueLastResort([agent])).length, 0, "its own request is already queued");
  reset([request({ state: "sent", settledAt: new Date(Date.now() - LAST_RESORT_COOLDOWN_MS / 2).toISOString() })]);
  assert.equal((await queueLastResort([agent])).length, 0, "one went out moments ago");
});

test("a cancelled last-resort compaction is retried like the agent's own", () => {
  const item = request({ id: "x", origin: "last-resort", state: "sent" });
  assert.equal(retryVerdict([item], item, "replaced", Date.now()), "retry");
});

async function opener() {
  let callback: any;
  contributeSessionMcp({ before(_name: string, handler: unknown) { callback = handler; return () => undefined; } } as unknown as PluginServerContext, async () => ({}));
  return (request: Partial<PluginSessionOpenRequest>) => callback({ request: { agentId: AGENT, provider: "claude", purpose: "interactive", reason: "resume", workspaceId: "w", cwd: "/fixture", labels: {}, env: {}, mcpServers: {}, tools: [], ...request } });
}

test("a managed Claude session launches with Claude Code's auto-compact off, and /compact still on", async () => {
  const open = await opener();
  await setEnrolled(AGENT, true);
  const managed = await open({});
  assert.equal(managed.env.DISABLE_AUTO_COMPACT, "1");
  assert.equal(managed.env.DISABLE_COMPACT, undefined, "DISABLE_COMPACT would block Smart Session's own /compact");
  assert.equal(isManaged(AGENT), true);

  await setEnrolled(AGENT, false);
  const unmanaged = await open({});
  assert.equal(unmanaged.env.DISABLE_AUTO_COMPACT, undefined, "a session Smart Compact doesn't speak to keeps Claude Code's");
  assert.equal(isManaged(AGENT), false);

  await setEnrolled(AGENT, true);
  const codex = await open({ provider: "codex" });
  assert.equal(codex.env.DISABLE_AUTO_COMPACT, undefined, "only Claude sessions");
  const own = await open({ env: { DISABLE_AUTO_COMPACT: "0" } });
  assert.equal(own.env.DISABLE_AUTO_COMPACT, "1");

  await writeSettings({ installHooks: false });
  clearSettingsCache();
  const hookless = await open({});
  assert.equal(hookless.env.DISABLE_AUTO_COMPACT, undefined, "without the hooks nothing would ask it to compact");
  assert.equal(isManaged(AGENT), false);
  await writeSettings({ installHooks: true });
  assert.ok(existsSync(data));
});

test("Settings doesn't contradict itself: a mid-turn line the hard limit comes before says so", () => {
  assert.equal(hardLimitFirst(90, 200_000, 90), " On a 200k window the hard limit (86%) comes first.");
  assert.equal(hardLimitFirst(80, 200_000, 90), "", "a person's lower line still comes first");
  assert.equal(hardLimitFirst(40, 1_000_000, 90), "");
  assert.equal(hardLimitFirst(80, 1_000_000, 75), " On a 1M window the hard limit (75%) comes first.");
  assert.equal(hardLimitFirst(null, 200_000, 90), "", "nothing valid typed yet");
  assert.match(hardLimitHint(90), /^Past 90% a Claude agent .*On a 200k window: 86% at most\.$/);
  assert.doesNotMatch(hardLimitHint(75), /200k/, "75% holds on every window");
});
