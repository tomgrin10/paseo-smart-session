/**
 * Invariant (`a-helper-leaves-nothing-behind`): a publish-as helper's background workspace is archived with the helper,
 * whatever the publish came to. Root cause (invented ids and counts here): Paseo puts an agent created without a
 * workspace into a new background workspace of its own, and only the agent was archived, so every publish left one
 * "stage" workspace in Paseo's lists; a month of publishing left a few hundred.
 */
import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonOps, runHelper, type HelperOps } from "./server/publish-as.ts";
import type { DaemonClient } from "./server/daemon.ts";
import type { ZeroSubAccount } from "./shared/guard/zerosub.ts";

const TARGET = { id: "acct-main", family: "claude", kind: "main", label: "Main", home: null, createdAt: "2026-01-01T00:00:00Z" } as unknown as ZeroSubAccount;
const PAGE = "https://claude.ai/artifact/Zz9Yy8";

type Ending = "published" | "wrong-account" | "timeout" | "pin" | "send" | "wait" | "turn";

/** A helper that runs to the given end; records every create and archive. */
function host(ending: Ending, workspace: string | null = "wks-0f0f") {
  const calls: string[] = [];
  const fail = (step: Ending) => { if (ending === step) throw new Error(`${step} broke`); };
  const ops: HelperOps = {
    async create(id) { calls.push(`create:${id}`); return workspace; },
    async pin() { fail("pin"); },
    async reload() {},
    async sessionAccount() { return ending === "wrong-account" ? "acct-other" : TARGET.id; },
    async send() { fail("send"); },
    async wait() { fail("wait"); return { status: ending === "timeout" ? "timeout" : "idle", error: null, lastMessage: `{"url": "${PAGE}", "error": null}` }; },
    async turn() { fail("turn"); return []; },
    async archive(id) { calls.push(`archive:${id}`); },
    async asks() { return []; },
    async answer() {},
    async archiveWorkspace(id) { calls.push(`archive-workspace:${id}`); },
  };
  return { ops, calls };
}

test("a-helper-leaves-nothing-behind: the helper's workspace is archived after the helper, however the publish ends", async () => {
  for (const ending of ["published", "wrong-account", "timeout", "pin", "send", "wait", "turn"] as const) {
    const { ops, calls } = host(ending);
    await runHelper(ops, { target: TARGET, input: { file_path: "x.html" }, cwd: "/tmp/stage-x" }, { newId: () => "helper-7", turnMs: 5 });
    assert.deepEqual(calls.slice(-2), ["archive:helper-7", "archive-workspace:wks-0f0f"], `${ending}: agent, then its workspace`);
  }
});

test("a-helper-leaves-nothing-behind: a failed workspace archive doesn't change the publish result", async () => {
  const { ops } = host("published");
  ops.archiveWorkspace = async () => { throw new Error("archive refused"); };
  const result = await runHelper(ops, { target: TARGET, input: { file_path: "x.html" }, cwd: "/tmp/stage-x" }, { newId: () => "helper-8" });
  assert.equal(result.outcome, "published");
  assert.equal(result.url, PAGE);
});

test("a-helper-leaves-nothing-behind: no workspace known, nothing else archived", async () => {
  const { ops, calls } = host("published", null);
  await runHelper(ops, { target: TARGET, input: { file_path: "x.html" }, cwd: "/tmp/stage-x" }, { newId: () => "helper-9" });
  assert.deepEqual(calls, ["create:helper-9", "archive:helper-9"]);
});

/** The real daemon ops over a stand-in client, with a data folder of its own (never the person's `~/.paseo`). */
function client(options: { snapshotWorkspace?: string; fetched?: string; archiveReply?: unknown; noArchive?: boolean; gone?: Set<string>; goneCallers?: Set<string> } = {}) {
  const sent: string[] = [];
  const created: Record<string, unknown>[] = [];
  const fake: Partial<DaemonClient> = {
    async createAgent(request) {
      created.push(request as Record<string, unknown>);
      const into = (request as { workspaceId?: string }).workspaceId;
      const caller = (request as { callerAgentId?: string }).callerAgentId;
      if (caller !== undefined && options.goneCallers?.has(caller)) throw new Error(`Caller agent ${caller} not found`);
      if (caller !== undefined) return { id: "helper-1", workspaceId: `wks-of-${caller}` };
      if (into !== undefined && options.gone?.has(into)) throw new Error(`Workspace ${into} not found`);
      const workspaceId = into ?? options.snapshotWorkspace;
      return workspaceId ? { id: "helper-1", workspaceId } : { id: "helper-1" };
    },
    async fetchAgent(id) { sent.push(`fetch:${id}`); return options.fetched ? { agent: { id, workspaceId: options.fetched } } : null; },
    async archiveAgent(id) { sent.push(`archive:${id}`); return { archivedAt: "2026-03-04T05:06:07Z" }; },
  };
  if (!options.noArchive) fake.archiveWorkspace = async (id) => { sent.push(`archive-workspace:${id}`); return options.archiveReply ?? { workspaceId: id, archivedAt: "2026-03-04T05:06:07Z", error: null }; };
  return { ops: daemonOps(fake as DaemonClient, "zerosub"), sent, created };
}

async function ownHome(t: { after(fn: () => Promise<void>): void }) {
  const previous = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "helper-subagent-"));
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
}

test("helper-is-a-subagent invariant: a helper runs in its caller's own workspace, as its subagent, with the stage folder added", async t => {
  await ownHome(t);
  for (const n of [1, 2]) {
    const run = client({ snapshotWorkspace: `wks-new-${n}` });
    assert.equal(await run.ops.create(`helper-${n}`, "/tmp/stage-x", `caller-${n}`), null, "the caller's workspace is never archived");
    assert.equal(run.created.length, 1, "no stage workspace made or tried");
    assert.equal(run.created[0]!.callerAgentId, `caller-${n}`, "Paseo places it in the caller's workspace");
    assert.equal(run.created[0]!.workspaceId, undefined);
    assert.deepEqual((run.created[0]!.providerOptions as { additionalDirectories?: string[] }).additionalDirectories, ["/tmp/stage-x"], "the staged copies stay reachable");
    assert.equal((run.created[0]!.labels as Record<string, string>)["paseo.parent-agent-id"], `caller-${n}`);
  }
});

test("helper-is-a-subagent: a caller Paseo no longer has falls back to the one shared stage workspace, still as its subagent", async t => {
  await ownHome(t);
  const first = client({ snapshotWorkspace: "wks-aa11", goneCallers: new Set(["caller-1"]) });
  assert.equal(await first.ops.create("helper-1", "/tmp/stage-x", "caller-1"), null, "kept for the next helper, never archived per run");
  assert.deepEqual(first.created.map(c => c.callerAgentId), ["caller-1", undefined], "tried the caller's, then made the stage workspace");
  assert.equal((first.created[1]!.labels as Record<string, string>)["paseo.parent-agent-id"], "caller-1");
  const next = client({ snapshotWorkspace: "wks-new-2" });
  assert.equal(await next.ops.create("helper-2", "/tmp/stage-x", null), null);
  assert.equal(next.created.length, 1);
  assert.equal(next.created[0]!.workspaceId, "wks-aa11", "a helper with no caller reuses it");
});

test("helper-is-a-subagent: a stage workspace that is gone is replaced, a helper with no caller has no parent, another folder never shares it", async t => {
  await ownHome(t);
  await client({ snapshotWorkspace: "wks-aa11" }).ops.create("helper-1", "/tmp/stage-x", null);
  const after = client({ snapshotWorkspace: "wks-bb22", gone: new Set(["wks-aa11"]) });
  assert.equal(await after.ops.create("helper-2", "/tmp/stage-x", null), null);
  assert.deepEqual(after.created.map(c => c.workspaceId), ["wks-aa11", undefined], "tried the old one, then made a new one");
  assert.equal((after.created[1]!.labels as Record<string, string>)["paseo.parent-agent-id"], undefined);
  const next = client({ snapshotWorkspace: "wks-cc33" });
  await next.ops.create("helper-3", "/tmp/stage-x", null);
  assert.equal(next.created[0]!.workspaceId, "wks-bb22", "the replacement is the one kept now");
  const elsewhere = client({ snapshotWorkspace: "wks-dd44" });
  await elsewhere.ops.create("helper-4", "/tmp/stage-y", null);
  assert.equal(elsewhere.created[0]!.workspaceId, undefined, "a different stage folder makes its own");
});

test("helper-is-a-subagent: any refusal of the shared workspace still publishes, in a new one; no workspace known means nothing to archive", async t => {
  await ownHome(t);
  const fallback = client({ fetched: "wks-bb22" });
  assert.equal(await fallback.ops.create("helper-1", "/tmp/stage-x"), null);
  assert.deepEqual(fallback.sent, ["fetch:helper-1"], "the workspace read from the agent when the snapshot lacks it");
  assert.equal(await client().ops.create("helper-2", "/tmp/stage-z"), null);
  const tried: (string | undefined)[] = [];
  const fake: Partial<DaemonClient> = { async createAgent(request) { const into = (request as { workspaceId?: string }).workspaceId; tried.push(into); if (into) throw new Error("daemon busy"); return { id: "h", workspaceId: "wks-x" }; } };
  assert.equal(await daemonOps(fake as DaemonClient, "zerosub").create("helper-3", "/tmp/stage-x", null), null);
  assert.deepEqual(tried, ["wks-bb22", undefined]);
});

test("a-helper-leaves-nothing-behind: the daemon ops archive the workspace and surface a refusal", async () => {
  const ok = client();
  await ok.ops.archiveWorkspace("wks-cc33");
  assert.deepEqual(ok.sent, ["archive-workspace:wks-cc33"]);
  const refused = client({ archiveReply: { workspaceId: "wks-cc33", archivedAt: null, error: "an agent is still running" } });
  await assert.rejects(refused.ops.archiveWorkspace("wks-cc33"), /still running/);
  // A client too old to archive workspaces: nothing to do, and no throw.
  const old = client({ noArchive: true });
  await old.ops.archiveWorkspace("wks-cc33");
  assert.deepEqual(old.sent, []);
});

// ------------------------------------------------------------------ the one-time cleanup of earlier leaks

test("cleanup: picks only background stage workspaces whose agents are all gone publish-as helpers", async () => {
  const { selectLeaked, stageDirOf, HELPER_LABEL } = await import("./cleanup-stage-workspaces.mjs");
  const home = "/home/someone";
  const stage = stageDirOf(`${home}/.paseo`);
  const helper = { labels: { [HELPER_LABEL.key]: HELPER_LABEL.value } };
  const workspaces = [
    { workspaceId: "w-gone", background: true, cwd: stage },
    { workspaceId: "w-closed", background: true, cwd: stage },
    { workspaceId: "w-tilde", background: true, cwd: "~/.paseo/plugin-data/smart-session/publish-as/stage" },
    { workspaceId: "w-running", background: true, cwd: stage },
    { workspaceId: "w-mixed", background: true, cwd: stage },
    { workspaceId: "w-empty", background: true, cwd: stage },
    { workspaceId: "w-foreground", background: false, cwd: stage },
    { workspaceId: "w-elsewhere", background: true, cwd: "/srv/other" },
  ];
  const agents = [
    { ...helper, workspaceId: "w-gone", status: "closed", archivedAt: "2026-02-03T04:05:06Z" },
    { ...helper, workspaceId: "w-closed", status: "closed", archivedAt: null },
    { ...helper, workspaceId: "w-tilde", status: "idle", archivedAt: "2026-02-03T04:05:06Z" },
    { ...helper, workspaceId: "w-running", status: "running", archivedAt: null },
    { ...helper, workspaceId: "w-mixed", status: "closed", archivedAt: "2026-02-03T04:05:06Z" },
    { workspaceId: "w-mixed", status: "closed", archivedAt: "2026-02-03T04:05:06Z", labels: {} },
    { ...helper, workspaceId: "w-foreground", status: "closed", archivedAt: "2026-02-03T04:05:06Z" },
    { ...helper, workspaceId: "w-elsewhere", status: "closed", archivedAt: "2026-02-03T04:05:06Z" },
  ];
  const { picked, skipped } = selectLeaked(workspaces, agents, stage, home);
  assert.deepEqual(picked.map((row: { workspaceId: string }) => row.workspaceId), ["w-gone", "w-closed", "w-tilde"]);
  assert.deepEqual(skipped, { notStage: 2, noAgents: 1, otherAgents: 1, helperLive: 1, notLogged: 0, shared: 0 });
});

test("cleanup: a helper whose run isn't logged, and the stage workspace helpers share now, are never archived", async () => {
  const { selectLeaked, stageDirOf, HELPER_LABEL } = await import("./cleanup-stage-workspaces.mjs");
  const stage = stageDirOf("/home/someone/.paseo");
  const helper = (id: string, workspaceId: string) => ({ id, workspaceId, status: "closed", archivedAt: "2026-02-03T04:05:06Z", labels: { [HELPER_LABEL.key]: HELPER_LABEL.value } });
  const workspaces = ["w-logged", "w-unlogged", "w-shared"].map((workspaceId) => ({ workspaceId, background: true, cwd: stage }));
  const agents = [helper("h-1", "w-logged"), helper("h-2", "w-unlogged"), helper("h-3", "w-shared")];
  const { picked, skipped } = selectLeaked(workspaces, agents, stage, "/home/someone", { logged: new Set(["h-1", "h-3"]), keep: "w-shared" });
  assert.deepEqual(picked.map((row: { workspaceId: string }) => row.workspaceId), ["w-logged"]);
  assert.deepEqual([skipped.notLogged, skipped.shared], [1, 1]);
});
