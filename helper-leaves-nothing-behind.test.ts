/**
 * Invariant (`a-helper-leaves-nothing-behind`): a publish-as helper's background workspace is archived with the helper,
 * whatever the publish came to. Root cause (invented ids and counts here): Paseo puts an agent created without a
 * workspace into a new background workspace of its own, and only the agent was archived, so every publish left one
 * "stage" workspace in Paseo's lists; a month of publishing left a few hundred.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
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

/** The real daemon ops over a stand-in client. */
function client(options: { snapshotWorkspace?: string; fetched?: string; archiveReply?: unknown; noArchive?: boolean } = {}) {
  const sent: string[] = [];
  const fake: Partial<DaemonClient> = {
    async createAgent() { return options.snapshotWorkspace ? { id: "helper-1", workspaceId: options.snapshotWorkspace } : { id: "helper-1" }; },
    async fetchAgent(id) { sent.push(`fetch:${id}`); return options.fetched ? { agent: { id, workspaceId: options.fetched } } : null; },
    async archiveAgent(id) { sent.push(`archive:${id}`); return { archivedAt: "2026-03-04T05:06:07Z" }; },
  };
  if (!options.noArchive) fake.archiveWorkspace = async (id) => { sent.push(`archive-workspace:${id}`); return options.archiveReply ?? { workspaceId: id, archivedAt: "2026-03-04T05:06:07Z", error: null }; };
  return { ops: daemonOps(fake as DaemonClient, "zerosub"), sent };
}

test("a-helper-leaves-nothing-behind: the daemon ops read the helper's workspace from its snapshot, else from the agent", async () => {
  assert.equal(await client({ snapshotWorkspace: "wks-aa11" }).ops.create("helper-1", "/tmp/stage-x"), "wks-aa11");
  const fallback = client({ fetched: "wks-bb22" });
  assert.equal(await fallback.ops.create("helper-1", "/tmp/stage-x"), "wks-bb22");
  assert.deepEqual(fallback.sent, ["fetch:helper-1"]);
  assert.equal(await client().ops.create("helper-1", "/tmp/stage-x"), null);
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
  assert.deepEqual(skipped, { notStage: 2, noAgents: 1, otherAgents: 1, helperLive: 1 });
});
