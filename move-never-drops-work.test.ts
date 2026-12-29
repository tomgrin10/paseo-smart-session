/**
 * Invariant (`a-move-never-drops-work`): a ZeroSub move that cut off a running turn or ended background jobs is followed
 * by exactly one moved continuation once the agent is idle, unless someone already carried on. Root cause (2026-12-16,
 * invented ids and times here): a wave of moves reopened working sessions; each reopen ended the turn and its jobs, and
 * the agents sat idle with nothing telling them, since only moves Session Guard asked for were followed by a message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SilentJobs, type SilentJobsIo } from "./server/silent-jobs.ts";
import { movedText } from "./shared/silent-jobs.ts";
import type { AgentRow } from "./server/daemon.ts";
import type { MoveRow } from "./shared/account-log.ts";

const T0 = Date.parse("2026-11-21T14:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
type Entry = { timestamp: string; item: Record<string, unknown> };

const live = (count: number) => Array.from({ length: count }, (_, n) => ({ id: `job${n}`, name: `"job${n}"`, startedAt: iso(T0) }));

function setup(opts: { moves?: boolean; held?: () => boolean } = {}) {
  const agent = { status: "running" as AgentRow["status"], backgroundCount: 0, lastUserMessageAt: iso(T0 - 5 * MIN), updatedAt: T0 };
  const timeline: Entry[] = [{ timestamp: iso(T0 - 5 * MIN), item: { type: "user_message", text: "go" } }];
  const sent: string[] = [];
  let tails = 0;
  const io: SilentJobsIo = {
    enabled: async () => true,
    movesEnabled: async () => opts.moves ?? true,
    held: async () => (opts.held?.() ? new Set(["m"]) : new Set()),
    jobs: async () => live(agent.backgroundCount).map((job) => ({ id: job.id, kind: "shell", description: job.id, startedAt: job.startedAt })),
    page: async () => { tails++; return { entries: timeline, hasOlder: false }; },
    send: async (_id, text) => { sent.push(text); },
    log: () => undefined,
  };
  const jobs = new SilentJobs();
  const row = (): AgentRow => ({ id: "m", title: null, provider: "claude", model: null, status: agent.status, cwd: null, workspaceId: null, usedTokens: null,
    maxTokens: null, costUsd: null, labels: {}, archivedAt: null, lastUserMessageAt: agent.lastUserMessageAt, backgroundCount: agent.backgroundCount, updatedAt: iso(agent.updatedAt) });
  const move = (at: number): MoveRow => ({ at: iso(at), agentId: "m", family: "claude", from: "claude-a", to: "claude-b", reason: "balance:spread", openedAt: iso(at - 20_000) });
  const tick = (at: number, moves: MoveRow[] = []) => jobs.observe([row()], io, at, moves);
  return { agent, timeline, sent, tick, move, tails: () => tails };
}

test("a-move-never-drops-work: a move that cut off a running turn sends one moved continuation once the agent is idle", async () => {
  const w = setup();
  w.timeline.push({ timestamp: iso(T0 + 30_000), item: { type: "tool_call", name: "Bash", status: "running" } });
  await w.tick(T0);
  // ZeroSub reopens it on another account: the turn is gone, the agent idle on the new account.
  w.agent.status = "idle"; w.agent.updatedAt = T0 + 50_000;
  await w.tick(T0 + MIN, [w.move(T0 + MIN)]);
  assert.deepEqual(w.sent, [], "not before the agent has been idle a minute");
  await w.tick(T0 + 2 * MIN);
  await w.tick(T0 + 3 * MIN);
  await w.tick(T0 + 30 * MIN);
  assert.deepEqual(w.sent, [movedText({ turn: true, jobs: [] })], "exactly once");
});

test("a-move-never-drops-work: jobs the move ended are named in that one message, never again as a silent job end", async () => {
  const w = setup();
  w.agent.status = "idle"; w.agent.backgroundCount = 2;
  w.timeline.push({ timestamp: iso(T0 - 4 * MIN), item: { type: "assistant_message", text: "started the jobs" } });
  await w.tick(T0);
  await w.tick(T0 + MIN, [w.move(T0 + MIN)]);
  // The reopen ended both jobs; the listing shows it a tick late.
  w.agent.backgroundCount = 0;
  for (let t = T0 + 2 * MIN; t <= T0 + 20 * MIN; t += MIN) await w.tick(t);
  assert.deepEqual(w.sent, [movedText({ turn: false, jobs: live(2) })], "one message, naming both jobs");
});

test("a-move-never-drops-work: no message when someone carried on, the work had finished, or the session is held", async () => {
  // ZeroSub continued the moved turn with its own prompt (a new user message).
  const a = setup();
  a.timeline.push({ timestamp: iso(T0 + 30_000), item: { type: "tool_call", name: "Bash" } });
  await a.tick(T0);
  a.agent.status = "idle"; a.agent.lastUserMessageAt = iso(T0 + 70_000);
  await a.tick(T0 + MIN, [a.move(T0 + MIN)]);
  for (let t = T0 + 2 * MIN; t <= T0 + 10 * MIN; t += MIN) await a.tick(t);
  assert.deepEqual(a.sent, [], "ZeroSub's continue carried it on");
  // The turn had ended with its answer before the reopen.
  const b = setup();
  b.timeline.push({ timestamp: iso(T0 + 20_000), item: { type: "assistant_message", text: "done" } });
  await b.tick(T0);
  b.agent.status = "idle";
  await b.tick(T0 + MIN, [b.move(T0 + MIN)]);
  for (let t = T0 + 2 * MIN; t <= T0 + 10 * MIN; t += MIN) await b.tick(t);
  assert.deepEqual(b.sent, [], "finished work is not news");
  // An idle agent with no jobs: nothing to read, nothing to send.
  const c = setup();
  c.agent.status = "idle";
  await c.tick(T0);
  await c.tick(T0 + MIN, [c.move(T0 + MIN)]);
  for (let t = T0 + 2 * MIN; t <= T0 + 10 * MIN; t += MIN) await c.tick(t);
  assert.deepEqual([c.sent.length, c.tails()], [0, 0]);
  // Session Guard holds it: the guard's own hand-back owns it.
  const d = setup({ held: () => true });
  d.timeline.push({ timestamp: iso(T0 + 30_000), item: { type: "tool_call", name: "Bash" } });
  await d.tick(T0);
  d.agent.status = "idle";
  await d.tick(T0 + MIN, [d.move(T0 + MIN)]);
  for (let t = T0 + 2 * MIN; t <= T0 + 10 * MIN; t += MIN) await d.tick(t);
  assert.deepEqual(d.sent, []);
});

test("a-move-never-drops-work: wakeAfterMoves off sends nothing (kill switch)", async () => {
  const w = setup({ moves: false });
  w.timeline.push({ timestamp: iso(T0 + 30_000), item: { type: "tool_call", name: "Bash" } });
  await w.tick(T0);
  w.agent.status = "idle";
  await w.tick(T0 + MIN, [w.move(T0 + MIN)]);
  for (let t = T0 + 2 * MIN; t <= T0 + 10 * MIN; t += MIN) await w.tick(t);
  assert.deepEqual(w.sent, []);
});
