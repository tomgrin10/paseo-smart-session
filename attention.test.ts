/**
 * attention-works-without-follow-up: a hold that needs a person goes to Follow-up's Needs you when Follow-up takes it,
 * and only then does the workspace badge leave it to that row. Follow-up missing, too old for the RPC, or slow leaves
 * every surface exactly as it was.
 */
import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttentionReporter, type AttentionItem } from "./server/call-plugin/attention.ts";
import { pluginCaller, type CallPlugin, type InvokePluginRpc } from "./server/call-plugin/index.ts";
import { badgePauses, guardAttentionItems } from "./shared/guard/attention.ts";
import { heldBadge } from "./shared/guard/row-badge.ts";
import { PauseSchema, PolicySchema } from "./shared/guard/policy.ts";
import type { GuardClient } from "./server/guard/client.ts";
import { heldCounts, pillPause, type GuardStatus } from "./client/guard/status.ts";
import { describePill } from "./client/pill-view.ts";

process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:9/ws";
process.env.PASEO_PASSWORD = "attention-test";
const { contributeGuard } = await import("./server/guard/index.ts");

const pause = (over: Record<string, unknown> = {}) => PauseSchema.parse({ id: "p1", agentId: "a", workspaceId: "w", provider: "claude", title: "Task", windowId: "five_hour", anchorResetsAt: null,
  pausedAt: "2026-10-06T00:00:00Z", lastUserMessageAt: null, turnId: null, phase: "attention", manualResume: true, note: null, settledAt: null, ...over });

/** The Follow-up a test stands in for: present (accepts), missing, too old, slow, or failing. */
type Followup = "present" | "absent" | "too-old" | "slow" | "broken";
function followUp(kind: Followup, sent: unknown[] = []): InvokePluginRpc {
  return async (plugin, method, input) => {
    sent.push(input);
    if (kind === "absent") throw new Error(`Plugin is not available: ${plugin}`);
    if (kind === "too-old") throw new Error(`Plugin ${plugin} does not contribute RPC ${method}`);
    if (kind === "slow") return new Promise(resolve => setTimeout(() => resolve({ accepted: 0 }), 300));
    if (kind === "broken") throw new Error("Follow-up failed");
    return { accepted: (input as { items: unknown[] }).items.length, expiresAt: "2026-10-06T00:15:00Z" };
  };
}
const caller = (kind: Followup, sent?: unknown[]): CallPlugin => pluginCaller(followUp(kind, sent), { absentTtlMs: 0 });
const pills = { enrolled: new Set<string>(), thresholds: null, compactOn: true };
const item = (key: string): AttentionItem => ({ key, title: "Needs a look", severity: "warning" });

test("only a hold in attention is an item; a normal plan-limit pause never is", () => {
  const items = guardAttentionItems([pause(), pause({ id: "p2", phase: "waiting" }), pause({ id: "p3", settledAt: "2026-10-06T01:00:00Z" })]);
  assert.deepEqual(items.map(i => i.key), ["pause:p1"]);
  assert.equal(items[0]!.workspaceId, "w");
  assert.equal(items[0]!.agentId, "a");
});

test("reporter: Follow-up present takes the items; the set is resent at half the TTL only while one is open", async () => {
  const sent: unknown[] = [];
  const timers: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const r = new AttentionReporter({ source: "smart-session", call: caller("present", sent), ttlMs: 600_000,
    setTimer: (run, ms) => { const t = { ms, run, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; } });
  await r.update([]);
  assert.equal(sent.length, 1, "the first set always goes, clearing what an earlier run left");
  assert.equal(timers.length, 0, "nothing open: no resend");
  await r.update([item("k")]);
  assert.deepEqual([...r.taken()], ["k"]);
  assert.deepEqual(sent[1], { source: "smart-session", ttlMs: 600_000, items: [item("k")] });
  await r.update([item("k")]);
  assert.equal(sent.length, 2, "an unchanged set isn't sent again");
  const live = timers.filter(t => !t.cancelled);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.ms, 300_000);
  live[0]!.cancelled = true; // fired
  live[0]!.run();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(sent.length, 3, "resent before it expires");
  await r.update([]);
  assert.equal(r.taken().size, 0);
  assert.equal(timers.filter(t => !t.cancelled).length, 0, "cleared: no more resends");
  r.stop();
});

for (const kind of ["absent", "too-old", "slow", "broken"] as const) {
  test(`reporter: Follow-up ${kind} takes nothing`, async () => {
    const call: CallPlugin = kind === "slow" ? (id, m, input) => pluginCaller(followUp("slow"))(id, m, input, { timeoutMs: 20 }) : caller(kind);
    const r = new AttentionReporter({ source: "smart-session", call, setTimer: () => ({ cancel() {} }) });
    await r.update([item("k")]);
    assert.equal(r.taken().size, 0);
    assert.equal(r.lastStatus, kind === "absent" || kind === "too-old" ? "absent" : "unknown");
    r.stop();
  });
}

test("badge: without Follow-up an attention hold still reads Check session; taken, the badge leaves it to Needs you", () => {
  const held = [pause()];
  const moment = (iso: string) => iso;
  assert.deepEqual(heldBadge(badgePauses(held, new Set()), 0, moment)?.label, "Check session");
  assert.equal(heldBadge(badgePauses(held, new Set()), 0, moment)?.tone, "danger");
  assert.equal(heldBadge(badgePauses(held, new Set(["pause:p1"])), 0, moment), null);
  const both = [pause(), pause({ id: "p2", phase: "waiting" })];
  assert.equal(heldBadge(badgePauses(both, new Set(["pause:p1"])), 0, moment)?.tone, "warning", "a plain hold still shows");
});

/** The real contributeGuard, with a fake host and a stand-in Follow-up. */
async function guard(t: { after(fn: () => Promise<void>): void }, kind: Followup) {
  const home = await mkdtemp(join(tmpdir(), "guard-attention-"));
  process.env.PASEO_HOME = home;
  const dir = join(home, "plugin-data", "session-guard");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "state.json"), JSON.stringify({ version: 1, overrides: {}, pauses: [pause()] }));
  const handlers = new Map<string, (input: unknown, context: { paseo: unknown }) => unknown>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "r", values: PolicySchema.parse({ enabled: true }) }), subscribe: () => () => {} }),
    handle: (contract: { name: string }, handler: (input: unknown, context: { paseo: unknown }) => unknown) => { handlers.set(contract.name, handler); },
    on: () => () => {},
    before: () => () => {},
  };
  const idle = { id: "a", provider: "claude", status: "idle", title: "Task", workspaceId: "w", lastUserMessageAt: null, activeTurn: null };
  const client = {
    close: async () => {},
    fetchAgents: async () => ({ entries: [{ agent: idle }] }),
    fetchAgent: async (id: string) => (id === "a" ? { agent: idle } : null),
    listProviderUsage: async () => ({ fetchedAt: new Date().toISOString(), providers: [] }),
    listPlugins: async () => [{ id: "smart-session", enabled: true }],
    cancelAgent: async () => {},
    sendMessage: async () => { throw new Error("no message may be sent in these tests"); },
  } as unknown as GuardClient;
  const sent: unknown[] = [];
  const call: CallPlugin = kind === "slow" ? (id, m, input) => pluginCaller(followUp("slow", sent))(id, m, input, { timeoutMs: 20 }) : caller(kind, sent);
  const cleanup = contributeGuard(server as never, { connect: work => work(client), callPlugin: call });
  t.after(async () => { await cleanup(); await rm(home, { recursive: true, force: true }); });
  const status = async () => (await handlers.get("smart-session.guard.status")!({}, { paseo: {} })) as { governor: string; pauses: ReturnType<typeof pause>[]; inbox?: string[] };
  for (let i = 0; i < 300; i++) { const s = await status(); if (s.governor === "active" && sent.length > 0) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  await new Promise(resolve => setTimeout(resolve, 60));
  return { status, sent };
}

test("guard: with Follow-up the attention hold is sent and its badge goes; the pause itself is unchanged", async t => {
  const g = await guard(t, "present");
  const s = await g.status();
  assert.equal(s.governor, "active");
  assert.deepEqual((g.sent.at(-1) as { items: { key: string }[] }).items.map(i => i.key), ["pause:p1"]);
  assert.deepEqual(s.inbox, ["pause:p1"]);
  assert.equal(heldBadge(badgePauses(s.pauses, new Set(s.inbox)), 0, iso => iso), null);
  const gs = s as unknown as GuardStatus;
  assert.equal(pillPause(gs, "a"), undefined, "the composer pill goes back to its ring");
  assert.notEqual(describePill("a", undefined, pills, gs).label, "Check session");
  assert.deepEqual(heldCounts(gs), { waiting: 0, attention: 0 }, "no red held count in the sidebar row");
  assert.equal(s.pauses[0]!.phase, "attention", "the guard's own screen keeps the detail");
});

for (const kind of ["absent", "too-old", "slow"] as const) {
  test(`guard: Follow-up ${kind}, everything is as it was without it`, async t => {
    const g = await guard(t, kind);
    const s = await g.status();
    assert.equal(s.governor, "active");
    assert.deepEqual(s.inbox, []);
    const badge = heldBadge(badgePauses(s.pauses, new Set(s.inbox)), 0, iso => iso);
    assert.equal(badge?.label, "Check session");
    assert.equal(badge?.tone, "danger");
    const gs = s as unknown as GuardStatus;
    assert.equal(pillPause(gs, "a")?.id, "p1");
    assert.equal(describePill("a", undefined, pills, gs).label, "Check session");
    assert.deepEqual(heldCounts(gs), { waiting: 0, attention: 1 });
  });
}
