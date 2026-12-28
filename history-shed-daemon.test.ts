/**
 * `shed-asks-the-daemon`: Paseo 0.23.0 moved the agent records out of `$PASEO_HOME/agents` into its database, so every
 * read of a saved session goes through the daemon. No test here has an `agents` folder.
 */
import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { contributeHistoryShed } from "./server/history-shed-host.ts";
import type { DaemonClient } from "./server/daemon.ts";

type Reply = { ok: boolean; why?: string; error?: string; plan?: { sessionId: string; reused: boolean } };
type Status = { plans: { title: string | null; state: string }[]; candidates?: { agentId: string; title: string | null }[]; candidatesError?: string };

/** One closed Claude agent with a 7 MB transcript and one compaction, and a daemon that knows it as `shape` says. */
async function host(t: { after(fn: () => Promise<void>): void }, shape: (sessionId: string) => Record<string, unknown> | null | Error, dataSettings: object = {}) {
  const root = await mkdtemp(join(tmpdir(), "history-shed-daemon-"));
  const saved = { PASEO_HOME: process.env.PASEO_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.PASEO_HOME = join(root, "paseo"); process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const agentId = randomUUID(), sessionId = randomUUID(), project = join(root, "claude", "projects", "-work-example");
  await mkdir(project, { recursive: true });
  const data = join(root, "paseo", "plugin-data", "smart-session");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "settings.json"), JSON.stringify(dataSettings));
  const lines: string[] = []; let parent: string | null = null;
  const add = (record: Record<string, unknown>) => { const uuid = randomUUID(); lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, sessionId, uuid, timestamp: "2026-11-01T10:00:00.000Z", ...record })); parent = uuid; return uuid; };
  for (let i = 0; i < 70; i++) add({ type: i % 2 ? "assistant" : "user", message: { role: i % 2 ? "assistant" : "user", content: "x".repeat(100_000) } });
  const last = parent; parent = null;
  add({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", logicalParentUuid: last, compactMetadata: { trigger: "manual", preTokens: 10 } });
  add({ type: "user", isCompactSummary: true, message: { role: "user", content: "summary" } });
  add({ type: "assistant", message: { role: "assistant", content: "ok" } });
  const transcript = join(project, `${sessionId}.jsonl`);
  await writeFile(transcript, `${lines.join("\n")}\n`);
  const agent = () => { const extra = shape(sessionId); if (extra instanceof Error) throw extra; return extra && { id: agentId, provider: "claude", status: "closed", title: "Example agent", ...extra }; };
  const client = { fetchAgent: async () => { const a = agent(); return a && { agent: a }; }, fetchAgents: async () => { const a = agent(); return { entries: a ? [{ agent: a }] : [] }; } } as unknown as DaemonClient;
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  let open!: (event: unknown, context: unknown) => Promise<unknown>;
  const server = { before: (_: string, f: typeof open) => { open = f; return () => {}; }, on: () => () => {}, handle: (rpc: { name: string }, f: never) => { handlers.set(rpc.name, f); } } as unknown as PluginServerContext;
  const contribute = contributeHistoryShed as (server: PluginServerContext, daemon: <T>(work: (client: DaemonClient) => Promise<T>) => Promise<T>) => () => void;
  const stop = contribute(server, (work) => work(client));
  t.after(async () => { stop(); for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; await rm(root, { recursive: true, force: true }); });
  assert.equal(existsSync(join(root, "paseo", "agents")), false, "no agent files, as on Paseo 0.23");
  const call = <T>(name: string, input: unknown) => handlers.get(`smart-session.history_shed.${name}`)!(input, { paseo: {} }) as Promise<T>;
  const log = async () => (await Promise.all((await readdir(join(data, "history-shed")).catch(() => [])).filter((n) => n.startsWith("runs-")).map((n) => readFile(join(data, "history-shed", n), "utf8")))).join("");
  return { agentId, sessionId, transcript, call, log, open: () => open({ request: { agentId, provider: "claude", reason: "resume", purpose: "interactive", env: {} } }, {}) };
}
const known = (sessionId: string) => ({ persistence: { provider: "claude", sessionId } });

test("without agent files, a closed agent is offered, prepared and moved at its next open", async (t) => {
  const h = await host(t, known);
  const before = (await readFile(h.transcript)).length;
  assert.deepEqual((await h.call<Status>("status", { candidates: true })).candidates?.map((c) => [c.agentId, c.title]), [[h.agentId, "Example agent"]]);
  const out = await h.call<Reply>("prepare", { agentId: h.agentId });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.plan?.sessionId, h.sessionId);
  assert.equal((await h.call<Status>("status", {})).plans[0]?.title, "Example agent");
  await h.open();
  assert.equal((await h.call<Status>("status", {})).plans[0]?.state, "committed");
  assert.ok((await readFile(h.transcript)).length < before / 2);
});

for (const [what, shape, says] of [
  ["doesn't know the agent", () => null, /Paseo doesn't know agent/],
  ["can't be reached", () => new Error("Connection timed out"), /Connection timed out/],
  ["has no session saved", () => ({ persistence: null }), /no Claude session saved/],
  ["answers with another agent", (s: string) => ({ ...known(s), id: "other" }), /Paseo doesn't know agent/],
] as const) {
  test(`when the daemon ${what}, a request says so and changes nothing`, async (t) => {
    const h = await host(t, shape as never);
    const before = await readFile(h.transcript);
    const out = await h.call<Reply>("prepare", { agentId: h.agentId });
    assert.equal(out.ok, false);
    assert.match(out.error!, says);
    assert.ok((await readFile(h.transcript)).equals(before));
    assert.deepEqual((await h.call<Status>("status", {})).plans, []);
  });
}

test("a failed agent list is reported, not shown as nothing to move", async (t) => {
  const h = await host(t, () => new Error("Connection timed out"));
  const status = await h.call<Status>("status", { candidates: true });
  assert.equal(status.candidates, undefined);
  assert.match(status.candidatesError!, /Connection timed out/);
});

test("an open whose agent can't be read leaves a prepared move alone and logs why", async (t) => {
  let answer: (sessionId: string) => Record<string, unknown> | null | Error = known;
  const h = await host(t, (s) => answer(s));
  assert.equal((await h.call<Reply>("prepare", { agentId: h.agentId })).ok, true);
  const before = await readFile(h.transcript);
  for (const [next, why] of [[() => new Error("Connection timed out"), /Connection timed out/], [() => null, /doesn't know agent/], [() => ({ persistence: null }), /no-session/]] as const) {
    answer = next;
    await h.open();
    assert.ok((await readFile(h.transcript)).equals(before));
    assert.match(await h.log(), why);
  }
  answer = known;
  await h.open();
  assert.equal((await h.call<Status>("status", {})).plans[0]?.state, "committed");
});
