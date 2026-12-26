/**
 * Invariant (`one-place-resolves-the-lines`): where a session is asked to compact, and where Smart Session compacts it
 * itself, is decided by `linesFor` alone. A person can set one session's lines in the pill's pop-up; a reader that
 * skipped the resolver would still ask it, or compact it, at the defaults (55% on a 1M window for one set to 60%).
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import type { AgentRow } from "./server/daemon.ts";
import type { CompactionRequest } from "./shared/governor.ts";
import { linesOf, noteOwnLines, ownOf, pillSnapshot, refreshPills } from "./client/pill-store.ts";
import { pillPresentation } from "./client/pill-view.ts";
import { linesSentence } from "./shared/compact-lines.ts";
import { compactionLine, LINE_MOVED } from "./shared/governor.ts";
import { linesFor, ownLinesProblem } from "./shared/session-lines.mjs";
import { DEFAULT_THRESHOLDS } from "./shared/thresholds.ts";

const home = mkdtempSync(join(tmpdir(), "session-lines-"));
process.env.PASEO_HOME = home;
const data = join(home, "plugin-data", "smart-session");
for (const name of ["asks", "managed", "state", "turn-ends"]) mkdirSync(join(data, name), { recursive: true });

const { queue } = await import("./server/compaction-queue.ts");
const { flush, resetTick } = await import("./server/compaction-tick.ts");
const { markManaged, queueLastResort } = await import("./server/last-resort.ts");
const { listOwnLines, setOwnLines, sweepSessionLines } = await import("./server/session-lines.ts");
const { enrolledSince, setEnrolled } = await import("./server/settings.ts");

const M = 1_000_000;
const settings = { thresholds: DEFAULT_THRESHOLDS, hardLimitPct: 90 };
const linesFile = () => JSON.parse(readFileSync(join(data, "session-lines.json"), "utf8"));
const own = (compact: number, now: number | null = null) => ({ compact, now });
const resolve = (lines: ReturnType<typeof own> | null, maxTokens = M, hardLimitPct = 90) => linesFor({ ...settings, hardLimitPct, maxTokens, own: lines });

test("setting 60% is enough: the mid-turn and last-resort lines and the early notices move along", () => {
  assert.deepEqual(resolve(null), { ...DEFAULT_THRESHOLDS.large, lastResort: 55, hard: 90 }, "the defaults, untouched");
  assert.deepEqual(resolve(own(60)), { notice: 45, closing: 52, compact: 60, now: 70, lastResort: 85, hard: 90 }, "each as far before the line as by default");
  assert.deepEqual(resolve(own(20)).now, 30, "and down again");
  const low = resolve(own(10));
  assert.deepEqual([low.notice, low.closing], [5, 7], "below the default the early notices scale, never to zero");
  assert.equal(resolve(own(60, 62)).now, 62, "unless it was set");
  assert.deepEqual([resolve(own(60), 200_000).now, resolve(own(60), 200_000).lastResort], [65, 68], "a small window's distances");
});

test("the hard limit caps a session's own lines too", () => {
  const near = resolve(own(85));
  assert.deepEqual([near.compact, near.now, near.lastResort], [85, 89, 90]);
  const lowered = resolve(own(80, 85), M, 75);
  assert.deepEqual([lowered.compact, lowered.now, lowered.lastResort], [74, 75, 75], "lowered in Settings since");
  assert.equal(ownLinesProblem(own(89), 90), null);
  assert.match(ownLinesProblem(own(90), 90)!, /hard limit, 90%/);
  assert.match(ownLinesProblem(own(60, 90), 90)!, /hard limit, 90%/);
  assert.match(ownLinesProblem(own(60, 60), 90)!, /above the end-of-turn line/);
  for (const bad of [0, 100, 60.5, Number.NaN]) assert.match(ownLinesProblem(own(bad), 90)!, /whole number/);
});

test("nothing else picks a window's lines", () => {
  const files = ["client", "server", "server/hooklib", "server/guard", "shared", "hooks", "."].flatMap((dir) =>
    readdirSync(dir).filter((name) => /\.(ts|tsx|mjs)$/.test(name) && !name.includes(".test.")).map((name) => join(dir, name)));
  // The defaults themselves: their definition, their clean-up on reading, and the Settings form.
  const own = new Set(["shared/session-lines.mjs", "shared/thresholds.ts", "server/hooklib/context.mjs", "client/settings.tsx"]);
  const others = files.filter((file) => !own.has(file) && /profileFor|thresholds\.(large|small)\b|LAST_RESORT_GAP/.test(readFileSync(file, "utf8")));
  assert.deepEqual(others, []);
});

let n = 0;
function transcript(used: number): string {
  const path = join(home, `t${n++}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "assistant", isSidechain: false, message: { model: "claude-opus-5-6", usage: { input_tokens: used, output_tokens: 0 } } })}\n`);
  return path;
}
async function hook(agentId: string, script: "ask-compact" | "context-threshold", pct: number): Promise<string> {
  const child = promisify(execFile)(process.execPath, [`hooks/${script}.mjs`], {
    env: { ...process.env, PASEO_HOME: home, PASEO_AGENT_ID: agentId, SMART_SESSION_SHELL_OF: "", CODEX_THREAD_ID: "", PASEO_DAEMON_URL: "ws://127.0.0.1:9/ws" },
  });
  child.child.stdin?.end(JSON.stringify({ session_id: `s-${agentId}`, transcript_path: transcript(pct * 10_000 + 100), cwd: home, hook_event_name: script === "ask-compact" ? "Stop" : "PostToolUse" }));
  const out = (await child).stdout.trim();
  return out === "" ? "" : JSON.parse(out).hookSpecificOutput.additionalContext;
}
const atTurnEnd = (agentId: string, pct: number) => hook(agentId, "ask-compact", pct);
const midTurn = (agentId: string, pct: number) => hook(agentId, "context-threshold", pct);
const set = (agentId: string, lines: ReturnType<typeof own> | null, now?: number) => setOwnLines(agentId, lines, M, settings, now);
function managed(agentId: string) {
  markManaged(agentId, true);
  return setEnrolled(agentId, true);
}
const row = (agentId: string, pct: number, patch: Partial<AgentRow> = {}) => ({ id: agentId, provider: "claude", status: "idle", usedTokens: pct * 10_000 + 100, maxTokens: M, ...patch }) as AgentRow;
const ofAgent = async (agentId: string): Promise<CompactionRequest[]> => (await queue.list()).filter((item) => item.agentId === agentId);

test("raised: a session that was already asked is left alone until its new lines", async () => {
  await managed("raised");
  assert.match(await atTurnEnd("raised", 35), /request_compaction/, "the default asks");
  assert.match(await midTurn("raised", 41), /upper line of 40%/);
  await set("raised", own(60));
  assert.equal(await atTurnEnd("raised", 50), "");
  assert.equal(await midTurn("raised", 59), "", "no ask and no notice it already had");
  assert.match(await atTurnEnd("raised", 60), /request_compaction/, "asked again at the new line, however often it was before");
  assert.match(await midTurn("raised", 61), /worth compacting now/, "and its notices, at the new ones");
  assert.match(await midTurn("raised", 70), /upper line of 70%/);
  // And the rest go on as they were.
  await managed("other");
  assert.match(await atTurnEnd("other", 35), /request_compaction/);
});

test("raised: the last resort follows, and one it had queued for the old line doesn't go out", async () => {
  await managed("held-back");
  assert.equal((await queueLastResort([row("held-back", 56)])).length, 1, "past the default's 55%");
  await set("held-back", own(60));
  const sends: string[] = [];
  const tick = async (agentId: string, pct: number) => {
    resetTick();
    await flush({
      withDaemon: (async (work: (client: unknown) => Promise<unknown>) => work({})) as never,
      readAgents: async () => [row(agentId, pct)],
      sendToAgent: async (_client: unknown, id: string) => { sends.push(id); },
      sweepTurnEndErrors: async () => [],
    } as never);
  };
  await tick("held-back", 56);
  const [dropped] = await ofAgent("held-back");
  assert.deepEqual([sends, dropped!.state, dropped!.error], [[], "cancelled", LINE_MOVED]);
  assert.match(compactionLine(dropped, Date.now()), /lines were raised/);
  assert.equal((await queueLastResort([row("held-back", 84)])).length, 0, "nor at the old line again");
  writeFileSync(join(data, "turn-ends", "held-back.json"), JSON.stringify({ at: new Date(Date.now() + 1000).toISOString() }));
  assert.equal((await queueLastResort([row("held-back", 86)])).length, 1, "85% is its own last resort");

  // One the agent asked for goes out all the same, also when it joined the last resort's.
  await managed("asked");
  await queueLastResort([row("asked", 56)]);
  await queue.add({ agentId: "asked", reason: "Done with the harbour.", statePath: null, continueAfterCompaction: true, continuationMessage: null });
  await set("asked", own(60));
  await tick("asked", 56);
  assert.deepEqual(sends, ["asked"]);
});

test("lowered below where it is: asked at the next turn end, once, before the last resort", async () => {
  await managed("lowered");
  // It put the question off: a person's change is newer than that answer.
  writeFileSync(join(data, "asks", "lowered.json"), JSON.stringify({ askCount: 3, askedAtPct: 31, deferredUntil: new Date(Date.now() + 3_600_000).toISOString() }));
  await set("lowered", own(20));
  assert.equal(resolve(own(20)).lastResort, 45);
  assert.equal((await queueLastResort([row("lowered", 50)])).length, 0, "idle past its new last resort, but nobody has asked it");
  assert.match(await atTurnEnd("lowered", 50), /request_compaction/);
  assert.equal(await atTurnEnd("lowered", 50), "", "once");
  assert.equal((await queueLastResort([row("lowered", 50)])).length, 1, "asked: now it holds as for any session");
  await managed("full");
  await set("full", own(20));
  assert.equal((await queueLastResort([row("full", 91)])).length, 1, "past the hard limit there is no time to ask");
  // Back to the default is a change like any other.
  await managed("back");
  await set("back", own(60));
  await set("back", null);
  assert.equal((await queueLastResort([row("back", 58)])).length, 0);
});

test("the lines belong to the agent: other writes keep them, and they go when Paseo has deleted it", async () => {
  await set("kept", own(60));
  await setEnrolled("kept", false);
  await setEnrolled("kept", true);
  assert.deepEqual(listOwnLines().kept, own(60));
  await assert.rejects(set("kept", own(95)), /hard limit/);
  await assert.rejects(setOwnLines("kept", own(87), 200_000, settings), /hard limit, 86%/, "its own window's");
  assert.deepEqual(listOwnLines().kept, own(60), "a refused change changes nothing");
  const day = 24 * 3_600_000, start = Date.now() + day;
  const asked: string[] = [];
  const paseo = (gone: string[]) => ({ fetchAgent: async (id: string) => { asked.push(id); if (id === "raised") throw new Error("offline"); return gone.includes(id) ? null : { agent: { id, archivedAt: "2026-12-01T00:00:00.000Z" } }; } });
  await set("deleted", own(50));
  await sweepSessionLines(paseo(["deleted", "kept"]), start);
  const looks = asked.length;
  await sweepSessionLines(paseo(["deleted"]), start + 60_000);
  assert.equal(asked.length, looks, "once a day");
  assert.ok(linesFile().deleted, "one look may be a restart");
  await sweepSessionLines(paseo(["deleted"]), start + day);
  assert.equal(linesFile().deleted, undefined);
  assert.deepEqual([linesFile().kept.compact, linesFile().kept.missingSince, linesFile().raised.compact], [60, undefined, 60], "back, archived or unanswered: kept");
});

test("the pill, its title and the store use the session's own lines", async () => {
  const base = { showPill: true, enabled: true, thresholds: DEFAULT_THRESHOLDS, hardLimitPct: 90, agents: [] };
  const agents = [{ agentId: "a", enrolled: true, explicit: true }, { agentId: "b", enrolled: true, explicit: true }];
  let lines: Record<string, ReturnType<typeof own>> = { a: own(60) };
  const read = () => refreshPills(async ({ since }) => ({ ...base, ...enrolledSince(agents, since, lines) }));
  const title = (id: string) => pillPresentation(id, { usedTokens: 500_000, maxTokens: M }, pillSnapshot()).title;
  await read();
  assert.match(title("a"), /asks at 60%, mid-turn at 70%/);
  assert.match(title("b"), /asks at 30%, mid-turn at 40%/);
  await read();
  assert.deepEqual(ownOf(pillSnapshot(), "a"), own(60), "nothing changed: still known");
  lines = {};
  await read();
  assert.equal(ownOf(pillSnapshot(), "a"), null, "changed back elsewhere");
  noteOwnLines("b", own(50));
  assert.equal(linesOf(pillSnapshot(), "b", M).compact, 50, "a change made here shows at once");
});

test("the pop-up's sentence says when it is asked, and that it isn't only asked", () => {
  assert.equal(linesSentence(resolve(own(60)), true), "Asked at the end of a turn from 60%, mid-turn from 70%. Past 85% Smart Session compacts it.");
  assert.equal(linesSentence(resolve(null), false), "Asked at the end of a turn from 30%, mid-turn from 40%.", "Claude Code's auto-compact is still on in it");
  assert.equal(linesSentence(resolve(null, 200_000), true), "Asked at the end of a turn from 85%. Past 86% Smart Session compacts it.", "the hard limit comes before that window's mid-turn line");
});

test("an agent sets them through context_status, for itself or a session the person named", async () => {
  const { agentTools } = await import("./server/agent-tools.mjs");
  const calls: [string, any][] = [];
  const call = async (method: string, input: any) => {
    calls.push([method, input]);
    if (method === "smart-session.lines.set") {
      if (input.compact === 95) throw new Error("Has to be below this session's hard limit, 90%.");
      return { own: input.compact === null ? null : { compact: input.compact, now: input.now } };
    }
    return { agents: [{ agentId: input.agentId, usedTokens: 500_100, maxTokens: M, usedPct: 50, compactAtPct: 60, compactNowAtPct: 70, growthTokensPerHour: null, projectedFullAt: null, costUsd: null }] };
  };
  const status = agentTools({ agentId: "me", call, home }).context_status!;
  assert.doesNotMatch(await status.run({}) as string, /Saved/);
  assert.deepEqual(calls.map(([method]) => method), ["smart-session.context"], "reading changes nothing");
  assert.match(await status.run({ compact_at: 60 }) as string, /^Saved.*\n.*compacting from 60%/);
  assert.deepEqual(calls[1], ["smart-session.lines.set", { agentId: "me", compact: 60, now: null }]);
  const other = await status.run({ compact_at: 0, agent_id: "them" }) as string;
  assert.deepEqual(calls[3], ["smart-session.lines.set", { agentId: "them", compact: null, now: null }]);
  assert.doesNotMatch(other, /you should|Task state/i, "nothing about another session is this agent's to act on");
  assert.match(await status.run({ compact_at: 95 }) as string, /^Not changed: .*hard limit/);
  assert.match(await status.run({ mid_turn_at: 70 }) as string, /^Not changed/);
});

test("no file, or a broken one, means the defaults", async () => {
  writeFileSync(join(data, "session-lines.json"), "{ torn");
  await managed("plain");
  assert.match(await atTurnEnd("plain", 35), /request_compaction/);
  assert.deepEqual(listOwnLines(), {});
  assert.ok(existsSync(data));
});
