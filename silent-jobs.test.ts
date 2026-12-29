/**
 * Invariant (`every-background-job-reports-its-outcome`): every background job that ends reaches its agent, as its own
 * task notification or as one short message from Smart Session, and an agent that already got its result is never
 * woken. The replay below has the shape of the 12-16 forensics (jobs Claude timed out at 15 min to 2 h with no
 * notification, agents left idle for hours), with invented ids, times and counts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SilentJobs, timelineSince, type PaseoJob, type SilentJobsIo } from "./server/silent-jobs.ts";
import { JobWatch, SILENT_IDLE_MS, SILENT_LOOK_BACK_MS, SILENT_PAGES, silentJobsText, unheardJobs } from "./shared/silent-jobs.ts";
import type { AgentRow } from "./server/daemon.ts";

const T0 = Date.parse("2026-11-20T09:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface Job { id?: string; agentId: string; start: number; end: number; how: "notified" | "silent" | "stopped" }
interface World {
  agents: Map<string, { status: string; updatedAt: number; provider: string; labels?: Record<string, string>; archivedAt?: string }>;
  jobs: Job[];
  timeline: Map<string, { timestamp: string; item: Record<string, unknown> }[]>;
}

function world(ids: string[]): World {
  return { agents: new Map(ids.map((id) => [id, { status: "idle", updatedAt: T0 - 10 * MIN, provider: "claude" }])), jobs: [], timeline: new Map(ids.map((id) => [id, []])) };
}

/** What the daemon lists at `now`: each agent's live jobs, and the turn a delivered notification starts. */
function listing(w: World, now: number): AgentRow[] {
  return [...w.agents].map(([id, a]) => {
    const count = w.jobs.filter((j) => j.agentId === id && j.start <= now && j.end > now).length;
    let { status, updatedAt } = a;
    for (const j of w.jobs.filter((j) => j.agentId === id && j.how !== "silent" && j.end <= now)) {
      // A notification (or the agent's own stop call) runs a short turn right after the end.
      if (now < j.end + 20_000) status = "running";
      updatedAt = Math.max(updatedAt, j.end + 20_000);
    }
    return { id, title: null, provider: a.provider, model: null, status: (a.status === "idle" ? status : a.status) as AgentRow["status"], cwd: null, workspaceId: null,
      usedTokens: null, maxTokens: null, costUsd: null, labels: a.labels ?? {}, archivedAt: a.archivedAt ?? null, backgroundCount: count, updatedAt: iso(updatedAt) };
  });
}

/** A job as the message names it. */
const told = (job: Job) => ({ id: job.id!, name: `"Job ${job.id}"`, startedAt: iso(job.start) });

function addJob(w: World, job: Job) {
  job.id ??= `b${w.jobs.length}xy`;
  w.jobs.push(job);
  if (job.how === "notified") w.timeline.get(job.agentId)!.push({ timestamp: iso(job.end + 2_000), item: { type: "tool_call", name: "task_notification", status: "completed", detail: { type: "plain_text" }, metadata: { taskId: job.id } } });
  if (job.how === "stopped") w.timeline.get(job.agentId)!.push({ timestamp: iso(job.end - 1_000), item: { type: "tool_call", name: "KillShell", status: "completed", detail: { input: { shell_id: job.id } } } });
}

function io(w: World, opts: { enabled?: boolean; held?: () => Set<string> } = {}) {
  const sent: { agentId: string; text: string; at: number }[] = [];
  let now = T0;
  let tails = 0;
  let lists = 0;
  const value: SilentJobsIo = {
    enabled: async () => opts.enabled ?? true,
    held: async () => opts.held?.() ?? new Set(),
    jobs: async (agentId) => { lists++; return w.jobs.filter((j) => j.agentId === agentId && j.start <= now && j.end > now)
      .map((j): PaseoJob => ({ id: j.id!, kind: "shell", description: `Job ${j.id}`, startedAt: iso(j.start) })); },
    page: async (agentId) => { tails++; return { entries: w.timeline.get(agentId) ?? [], hasOlder: false }; },
    send: async (agentId, text) => { sent.push({ agentId, text, at: now }); },
    log: () => undefined,
  };
  return { value, sent, setNow: (ms: number) => { now = ms; }, tails: () => tails, lists: () => lists };
}

/** The recorder's minute tick, from `from` to `to`. */
async function run(w: World, jobs: SilentJobs, x: ReturnType<typeof io>, from: number, to: number) {
  for (let t = from; t <= to; t += MIN) { x.setNow(t); await jobs.observe(listing(w, t), x.value, t); }
}

test("every-background-job-reports-its-outcome (Layer A, bg-never shape): each silent end wakes its agent once within 3 minutes; notified ends wake no one", async () => {
  const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "b1", "b2", "b3", "b4"];
  const w = world(ids);
  // Six jobs Claude's background timeout ended with no notification (15, 30, 55, 60, 90, 120 min), four that notified.
  [15, 30, 55, 60, 90, 120].forEach((minutes, i) => addJob(w, { agentId: `a${i + 1}`, start: T0 + 2 * MIN, end: T0 + 2 * MIN + minutes * MIN + 7_000, how: "silent" }));
  [12, 40, 75, 110].forEach((minutes, i) => addJob(w, { agentId: `b${i + 1}`, start: T0 + 3 * MIN, end: T0 + 3 * MIN + minutes * MIN + 3_000, how: "notified" }));
  const jobs = new SilentJobs();
  const x = io(w);
  await run(w, jobs, x, T0, T0 + 5 * 60 * MIN);
  assert.deepEqual(x.sent.map((s) => s.agentId).sort(), ["a1", "a2", "a3", "a4", "a5", "a6"], "every silent end, and only those");
  for (const s of x.sent) {
    const job = w.jobs.find((j) => j.agentId === s.agentId)!;
    assert.ok(s.at - job.end <= 3 * MIN, `${s.agentId} woke ${(s.at - job.end) / MIN} min after its job ended`);
    assert.equal(s.text, silentJobsText([told(job)]));
  }
  assert.equal(x.tails(), 10, "one timeline read per drop, none otherwise");
});

test("every-background-job-reports-its-outcome: a job the agent stopped itself, and a notified one beside a silent one, are not news", async () => {
  const w = world(["s", "m"]);
  addJob(w, { agentId: "s", start: T0, end: T0 + 10 * MIN, how: "stopped" });
  addJob(w, { agentId: "m", start: T0, end: T0 + 20 * MIN + 1_000, how: "notified" });
  addJob(w, { agentId: "m", start: T0, end: T0 + 20 * MIN + 2_000, how: "silent" });
  const jobs = new SilentJobs();
  const x = io(w);
  await run(w, jobs, x, T0 - MIN, T0 + 60 * MIN);
  assert.deepEqual(x.sent.map((s) => [s.agentId, s.text]), [["m", silentJobsText([told(w.jobs[2])])]], "only the unheard one, counted once");
});

test("every-background-job-reports-its-outcome: the result Session Guard held is delivered by its continuation, never a second time here (job ended inside a hold)", async () => {
  // The job ends during a hold; its notification arrived (it is in the timeline) and the guard stopped the turn it
  // started; the hold's continuation names it. Smart Session must not add a message.
  const w = world(["h"]);
  addJob(w, { agentId: "h", start: T0, end: T0 + 30 * MIN, how: "notified" });
  let holding = true;
  const jobs = new SilentJobs();
  const x = io(w, { held: () => (holding ? new Set(["h"]) : new Set()) });
  await run(w, jobs, x, T0 - MIN, T0 + 50 * MIN);
  holding = false;
  await run(w, jobs, x, T0 + 51 * MIN, T0 + 90 * MIN);
  assert.deepEqual(x.sent, []);
});

test("every-background-job-reports-its-outcome: a silent end during a hold waits for the hold to end, then wakes once", async () => {
  const w = world(["h"]);
  addJob(w, { agentId: "h", start: T0, end: T0 + 30 * MIN, how: "silent" });
  let holding = true;
  const jobs = new SilentJobs();
  const x = io(w, { held: () => (holding ? new Set(["h"]) : new Set()) });
  await run(w, jobs, x, T0 - MIN, T0 + 50 * MIN);
  assert.equal(x.sent.length, 0, "never into a held session");
  holding = false;
  await run(w, jobs, x, T0 + 51 * MIN, T0 + 90 * MIN);
  assert.deepEqual(x.sent.map((s) => s.at), [T0 + 51 * MIN]);
});

test("every-background-job-reports-its-outcome: jobs a restart or move killed wake the agent once it is open again", async () => {
  const w = world(["r"]);
  addJob(w, { agentId: "r", start: T0, end: T0 + 20 * MIN, how: "silent" });
  addJob(w, { agentId: "r", start: T0, end: T0 + 20 * MIN, how: "silent" });
  w.agents.get("r")!.status = "closed";
  const jobs = new SilentJobs();
  const x = io(w);
  await run(w, jobs, x, T0 - MIN, T0 + 25 * MIN);
  assert.equal(x.sent.length, 0, "a closed session is never woken");
  w.agents.get("r")!.status = "idle";
  await run(w, jobs, x, T0 + 26 * MIN, T0 + 40 * MIN);
  assert.deepEqual(x.sent.map((s) => s.text), [silentJobsText(w.jobs.map(told))]);
});

test("every-background-job-reports-its-outcome: off, Codex and helpers are never woken (kill switch)", async () => {
  const w = world(["c", "p", "z"]);
  w.agents.get("c")!.provider = "codex";
  w.agents.get("p")!.labels = { "smart-session.helper": "publish-as" };
  for (const id of ["c", "p", "z"]) addJob(w, { agentId: id, start: T0, end: T0 + 5 * MIN, how: "silent" });
  const x = io(w);
  await run(w, new SilentJobs(), x, T0 - MIN, T0 + 20 * MIN);
  assert.deepEqual(x.sent.map((s) => s.agentId), ["z"]);
  const off = io(w, { enabled: false });
  await run(w, new SilentJobs(), off, T0 - MIN, T0 + 20 * MIN);
  assert.deepEqual(off.sent, [], "wakeOnSilentJobs false sends nothing");
  assert.equal(off.tails(), 0, "and reads no timeline");
});

test("every-background-job-reports-its-outcome: nothing ending costs nothing; a drop never checked in time is forgotten", async () => {
  const watch = new JobWatch();
  const none = new Map();
  const row = (count: number, status = "idle") => ({ id: "q", provider: "claude", status, backgroundCount: count, updatedAt: iso(T0) });
  const [a, b] = ["ja", "jb"].map((id) => ({ id, name: `"${id}"`, startedAt: null }));
  assert.deepEqual(watch.stale([row(2)]), ["q"], "read when first seen with work");
  watch.observe([row(2)], T0, new Map([["q", [a, b]]]));
  for (let t = T0 + MIN; t < T0 + 60 * MIN; t += MIN) { assert.deepEqual(watch.stale([row(2)]), [], "an agent that only waits is not read"); assert.deepEqual(watch.observe([row(2)], t, none), []); }
  watch.observe([row(1, "running")], T0 + 60 * MIN, new Map([["q", [a]]]));
  assert.deepEqual(watch.observe([row(1, "running")], T0 + 60 * MIN + SILENT_LOOK_BACK_MS + 1, none), [], "a running agent past the look-back is dropped");
  assert.deepEqual(watch.observe([row(1)], T0 + 60 * MIN + SILENT_LOOK_BACK_MS + 2 * MIN, new Map([["q", [a]]])), []);
  assert.equal(SILENT_IDLE_MS, 60_000);
});

test("every-background-job-reports-its-outcome: no subscription, no timer, and memory bounded by the current listing (resource check)", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["server/silent-jobs.ts", "shared/silent-jobs.ts"]) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, /setInterval|setTimeout|subscribe\(/, `${file} adds no timer or subscription`);
  }
  const watch = new JobWatch();
  // 2,000 minute ticks of 300 agents each, a third replaced every tick: what it keeps is only who is listed now.
  for (let tick = 0; tick < 2_000; tick++) {
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `g${i < 200 ? i : `${tick}-${i}`}`, provider: "claude", status: "running", backgroundCount: (tick + i) % 3, updatedAt: iso(T0) }));
    watch.observe(rows, T0 + tick * MIN, new Map(watch.stale(rows).map((id) => [id, [{ id: `${id}-${tick}`, name: "a", startedAt: null }]])));
  }
  const inner = watch as unknown as { last: Map<string, unknown>; drops: Map<string, unknown> };
  assert.equal(inner.last.size, 300);
  assert.ok(inner.drops.size <= 300);
});

test("every-background-job-reports-its-outcome: Paseo's own items ending (a watch on a merged pull request, a heartbeat) are never news (2026-12-28)", async () => {
  const w = world(["pr"]);
  addJob(w, { id: "daemon:change-request-watch:example/app#7", agentId: "pr", start: T0, end: T0 + 20 * MIN, how: "silent" });
  addJob(w, { id: "heartbeat:h1", agentId: "pr", start: T0, end: T0 + 30 * MIN, how: "silent" });
  const x = io(w);
  await run(w, new SilentJobs(), x, T0 - MIN, T0 + 60 * MIN);
  assert.deepEqual(x.sent, []);
  assert.equal(x.tails(), 0, "and no timeline is read for them");
});

test("every-background-job-reports-its-outcome: another job's notification never hides a silent one, and the message names the job", async () => {
  const w = world(["n"]);
  addJob(w, { id: "bquiet1", agentId: "n", start: T0, end: T0 + 20 * MIN + 1_000, how: "silent" });
  addJob(w, { id: "bheard1", agentId: "n", start: T0, end: T0 + 20 * MIN + 2_000, how: "notified" });
  w.timeline.get("n")!.push({ timestamp: iso(T0 + 21 * MIN), item: { type: "tool_call", name: "task_notification", metadata: { taskId: "bother99" } } });
  const x = io(w);
  await run(w, new SilentJobs(), x, T0 - MIN, T0 + 60 * MIN);
  assert.equal(x.sent.length, 1);
  assert.match(x.sent[0].text, /^A background job of yours ended .*: "Job bquiet1" \(started 2026-11-20 09:00 UTC\)\. Check/);
});

test("every-background-job-reports-its-outcome: a notification far back in a busy timeline still counts; a timeline that can't be read that far sends nothing", async () => {
  const at = (n: number) => ({ timestamp: iso(T0 + n * 1_000), item: { type: "tool_call", name: "Bash" } as Record<string, unknown> });
  const entries = Array.from({ length: 900 }, (_, n) => at(n));
  entries[5].item = { type: "tool_call", name: "task_notification", metadata: { taskId: "bfar1" } };
  const page: SilentJobsIo["page"] = async (_, cursor) => { const end = (cursor as number | undefined) ?? entries.length, from = Math.max(0, end - 200); return { entries: entries.slice(from, end), hasOlder: from > 0, startCursor: from }; };
  const read = await timelineSince({ page }, "a", T0);
  assert.deepEqual(unheardJobs(read, [{ id: "bfar1", name: "x", startedAt: null }]), []);
  let reads = 0;
  await assert.rejects(timelineSince({ page: async () => { reads++; return { entries: [at(5_000)], hasOlder: true, startCursor: 1 }; } }, "a", T0), /far enough/);
  assert.equal(reads, SILENT_PAGES);
});

test("every-background-job-reports-its-outcome: a job list that can't be read says nothing about its jobs, and is read again", async () => {
  const w = world(["f"]);
  addJob(w, { agentId: "f", start: T0, end: T0 + 40 * MIN, how: "silent" });
  const x = io(w);
  const list = x.value.jobs;
  let broken = false;
  x.value.jobs = async (id) => { if (broken) throw new Error("Transport closed"); return list(id); };
  const jobs = new SilentJobs();
  await run(w, jobs, x, T0 - MIN, T0 + 10 * MIN);
  broken = true; w.agents.get("f")!.updatedAt = T0 + 11 * MIN;
  await run(w, jobs, x, T0 + 11 * MIN, T0 + 20 * MIN);
  assert.deepEqual(x.sent, [], "the job still runs");
  broken = false;
  await run(w, jobs, x, T0 + 21 * MIN, T0 + 60 * MIN);
  assert.equal(x.sent.length, 1, "its real end is still told, once");
});
