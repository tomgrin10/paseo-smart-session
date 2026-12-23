/**
 * Invariant `small-replies`: what the open app reads on its own stays small however many workspaces, holds and weeks of
 * history there are, and nothing it draws is missing. Sizes are at a real busy host's (450 workspaces, 1,160 agents with
 * task state, 200 finished holds, 5 accounts, 14 days), with invented data.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { publishGuard, readSettled, settledPause } from "./client/guard/status.ts";
import { noteEnrolment, pillSnapshot, refreshPills } from "./client/pill-store.ts";
import { buildView, shownSubscriptions } from "./server/subscriptions.ts";
import { enrolledSince } from "./server/settings.ts";
import { finishedWindows, segmentBlocks } from "./shared/blocks.ts";
import { DEFAULT_THRESHOLDS } from "./shared/thresholds.ts";
import { appPauses, PauseSchema, type Pause } from "./shared/guard/policy.ts";
import { pausedSessions } from "./shared/guard/presentation.ts";
import { parseZeroSub } from "./shared/guard/zerosub.ts";
import { pools } from "./client/subscriptions.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();
const kb = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) / 1024;

const pause = (i: number, phase: Pause["phase"]): Pause => ({ ...PauseSchema.parse({
  id: randomUUID(), agentId: randomUUID(), workspaceId: `wks_${i}`, provider: "claude", title: `Invented session ${i}`, windowId: "five_hour",
  anchorResetsAt: iso(NOW + H), pausedAt: iso(NOW - i * H), lastUserMessageAt: null, turnId: randomUUID(), phase, note: "Held at the session limit.",
  settledAt: phase === "resumed" ? iso(NOW - i * H + H) : null, daemonIdentity: "0123456789abcdef".repeat(5),
  followUp: phase === "resumed" ? { outcome: "sent", reason: "The window reset.", at: iso(NOW) } : undefined,
}),
  // The engine's delivery log for the hold's chat cards, about the size it has on a real host.
  notifications: [{ id: randomUUID(), delivery: "sent", data: { event: "paused", detail: "x".repeat(360) } }] as never,
});
const PENDING = Array.from({ length: 12 }, (_, i) => pause(i, i === 0 ? "attention" : "waiting"));
const SETTLED = Array.from({ length: 200 }, (_, i) => pause(i, "resumed"));

/** 14 days of 5-minute readings: a login in use, and an idle one whose reported reset slides with the clock. */
function rows(accountId: string, family: "claude" | "codex", idle: boolean) {
  return Array.from({ length: (14 * DAY) / (5 * MIN) }, (_, i) => {
    const at = NOW - 14 * DAY + i * 5 * MIN;
    const start = Math.floor(at / (5 * H)) * 5 * H;
    return { at: iso(at), fetchedAt: iso(at), account: null, credits: null, accountId, family, src: "zerosub", windows: { five_hour: idle ? { pct: 0, resetsAt: iso(at + 5 * H) } : { pct: Math.min(95, 1 + ((at - start) / (5 * H)) * 90), resetsAt: iso(start + 5 * H) } } };
  });
}
const ids = ["claude-main", "claude-b", "claude-c", "claude-d", "codex-main"];
const view = buildView(parseZeroSub({ accounts: ids.map((id, i) => ({ id, family: id.split("-")[0], kind: id.endsWith("main") ? "main" : "managed", label: `Invented ${i}`, autoLabel: false, createdAt: iso(NOW - 60 * DAY), signedIn: true })), defaults: { claude: "claude-main", codex: "codex-main" } }, {}, undefined)!,
  { recorded: [], accountRows: ids.flatMap((id) => rows(id, id.startsWith("codex") ? "codex" : "claude", id === "codex-main")) as never, liveAgents: [] }, NOW);

const AGENTS = Array.from({ length: 1160 }, (_, i) => ({ agentId: randomUUID(), enrolled: i % 50 !== 0, explicit: i % 50 === 0 }));
const settings = { showPill: true, enabled: true, thresholds: DEFAULT_THRESHOLDS };

test("small-replies: an idle app reads under 15 KB in 20 seconds on a very busy host", () => {
  const guard = kb({ governor: "active", pauses: appPauses([...SETTLED, ...PENDING]) });
  const subscriptions = kb(shownSubscriptions(view, { brief: true }));
  const { version } = enrolledSince(AGENTS, "");
  const enrolment = kb({ ...settings, agents: [], ...enrolledSince(AGENTS, version) });
  // Every 15 s pass, at worst a push; subscriptions every 30 s; enrolment every 20 s.
  const idle = guard * (20 / 15) + subscriptions * (20 / 30) + enrolment;
  assert.ok(guard < 9, `guard status ${guard.toFixed(1)} KB`);
  assert.ok(subscriptions < 5, `subscriptions ${subscriptions.toFixed(1)} KB`);
  assert.ok(enrolment < 0.5, `unchanged enrolment ${enrolment.toFixed(2)} KB`);
  assert.ok(idle < 15, `idle 20 s ${idle.toFixed(1)} KB`);
  assert.ok(kb(enrolledSince(AGENTS, "")) < 20, "the whole list, sent once and after a change");
  const before = kb([...SETTLED, ...PENDING]) * (20 / 15) + kb(view) * (20 / 30) + kb(AGENTS);
  if (process.env.SHOW_SIZES) console.log(JSON.stringify({ before: Math.round(before), after: +idle.toFixed(1), guard, subscriptions, enrolment }));
});

test("small-replies: the size doesn't follow the history: ten times the finished holds add nothing", () => {
  assert.deepEqual(appPauses([...SETTLED, ...SETTLED, ...PENDING]), appPauses(PENDING));
});

test("small-replies: the app still draws every pending hold, in the same order and words", () => {
  const strip = (list: Pause[]) => list.map(({ id, title, phase, note, anchorResetsAt }) => ({ id, title, phase, note, anchorResetsAt }));
  assert.deepEqual(strip(pausedSessions(appPauses([...SETTLED, ...PENDING]))), strip(pausedSessions([...SETTLED, ...PENDING])));
  const frozen = { ...PENDING[1]!, suspension: { rootPid: 7, processes: [{ pid: 7, startTime: "1" }] } };
  assert.ok(appPauses([frozen])[0]!.suspension, "a frozen hold still says so");
  assert.doesNotThrow(() => PauseSchema.array().parse(appPauses([...PENDING, frozen])));
});

test("small-replies: a finished hold's card reads how it ended once, for all of a session's cards", async () => {
  const [a, b, gone] = [SETTLED[0]!, { ...SETTLED[1]!, agentId: SETTLED[0]!.agentId }, "no-longer-kept"];
  let reads = 0;
  const read = async () => { reads += 1; return { pauses: [a, b].map(({ id, phase, settledAt }) => ({ id, phase, settledAt })) }; };
  assert.equal(settledPause(a.id), undefined, "not read yet");
  await Promise.all([readSettled(a.agentId, a.id, read), readSettled(a.agentId, b.id, read)]);
  assert.deepEqual([settledPause(a.id)?.settledAt, settledPause(b.id)?.phase, reads], [a.settledAt, "resumed", 1]);
  await readSettled(a.agentId, gone, read);
  await readSettled(a.agentId, gone, read);
  assert.deepEqual([settledPause(gone), reads], [null, 2], "one the server dropped is asked about once");
  await assert.rejects(readSettled(a.agentId, "x", async () => { throw new Error("offline"); }));
  assert.equal(settledPause("x"), undefined, "a failed read is no answer");
  publishGuard(null);
});

test("small-replies: the pill knows who is enrolled from the short list, and hears 'nothing changed'", async () => {
  let agents = AGENTS.map((agent) => ({ ...agent }));
  const sent: number[] = [];
  const fetch = async ({ since }: { since: string }) => { const answer = { ...settings, agents: [], ...enrolledSince(agents, since) }; sent.push(answer.enrolled?.length ?? 0); return answer; };
  await refreshPills(fetch);
  for (const agent of agents) assert.equal(pillSnapshot().enrolled.has(agent.agentId), agent.enrolled);
  assert.equal(pillSnapshot().enrolled.size, agents.filter((agent) => agent.enrolled).length);
  await refreshPills(fetch);
  assert.equal(sent.at(-1), 0, "unchanged: not sent again");
  assert.ok(pillSnapshot().enrolled.has(agents[1]!.agentId), "and still known");
  // A switch flipped here shows at once, and the next read is whole, so it can't stay wrong.
  noteEnrolment(agents[1]!.agentId, false);
  assert.equal(pillSnapshot().enrolled.has(agents[1]!.agentId), false);
  await refreshPills(fetch);
  assert.ok(pillSnapshot().enrolled.has(agents[1]!.agentId), "the server's word wins");
  agents = agents.map((agent, i) => (i === 1 ? { ...agent, enrolled: false } : agent));
  await refreshPills(fetch);
  assert.equal(pillSnapshot().enrolled.has(agents[1]!.agentId), false, "a change elsewhere arrives");
  // A switch flipped while a read is out: its "nothing changed" is about the list from before.
  await refreshPills(fetch);
  let first = true;
  await refreshPills(async (input) => { const answer = await fetch(input); if (first) { first = false; agents[2]!.enrolled = false; noteEnrolment(agents[2]!.agentId, false); } return answer; });
  assert.equal(pillSnapshot().enrolled.has(agents[2]!.agentId), false);
  // An older server's whole answer still works.
  await refreshPills(async () => ({ ...settings, agents: [{ agentId: "agent-1", enrolled: true, explicit: true }] }));
  assert.deepEqual([pillSnapshot().enrolled.has("agent-1"), pillSnapshot().enrolled.size], [true, 1]);
});

test("small-replies: without chart data the accounts say the same; an open row gets its own", () => {
  const brief = shownSubscriptions(view, { brief: true });
  const same = (forecasts: ReturnType<typeof pools>) => JSON.parse(JSON.stringify(forecasts));
  assert.deepEqual(same(pools({ ...brief, error: null } as never, NOW)), same(pools({ ...view, error: null } as never, NOW)));
  const one = shownSubscriptions(view, { accountId: "claude-b" });
  assert.deepEqual(one.accounts, view.accounts.filter((account) => account.id === "claude-b"));
  assert.ok(kb(one) < 25, `one account's charts ${kb(one).toFixed(1)} KB`);
  assert.equal(shownSubscriptions(view, {}), view, "a bare call is unchanged");
});

test("an idle login's sliding reset makes no windows; real ones stay, also an unused one that ran its time", () => {
  const codex = view.accounts.find((account) => account.id === "codex-main")!;
  assert.equal(codex.past!.length, 0);
  assert.ok(view.accounts.find((account) => account.id === "claude-b")!.past!.length > 60);
  const reading = (at: number, pct: number, reset: number) => ({ at: iso(at), fetchedAt: iso(at), src: "upstream", windows: { five_hour: { pct, resetsAt: iso(reset) } } });
  const blocks = segmentBlocks([
    reading(NOW, 0, NOW + 5 * H), reading(NOW + 4 * H, 0, NOW + 5 * H), // unused, but it ran to its reset
    reading(NOW + 5 * H + MIN, 0, NOW + 10 * H), reading(NOW + 6 * H, 0, NOW + 11 * H), // slid: never a window
    reading(NOW + 7 * H, 12, NOW + 12 * H), reading(NOW + 13 * H, 3, NOW + 18 * H),
  ] as never);
  assert.deepEqual(finishedWindows(blocks, "five_hour").map((block) => block.peakPct), [0, 12]);
});
