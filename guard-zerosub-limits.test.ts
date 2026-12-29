/**
 * Session Guard × ZeroSub when every account is out: the agent is paused (whichever of
 * the guard and the CLI sees the limit first), held while only another account has room,
 * and continued exactly once when its own account has room again.
 *
 * ZeroSub is played by fixture `state.json` / `usage.json` / preferences, parsed by the
 * real reader, plus a stand-in for what ZeroSub 1.5.0 does on a limit notice
 * (`server/service.ts` `handleUnavailable`): record the limit on the account, then
 * either move the agent to a usable account and send its own continue prompt, or stop.
 */
import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "./server/guard/engine.ts";
import { Store } from "./server/guard/store.ts";
import { PolicySchema, type Agent, type Pause, type Policy, type Usage } from "./shared/guard/policy.ts";
import { accountView, parseZeroSub } from "./shared/guard/zerosub.ts";
import { limitNotice, turnRows } from "./shared/guard/limit-notice.ts";
import * as hold from "./shared/guard/hold.ts";
import { ENDED_MOVED, heldUntil, waitsOnBackground, ZEROSUB_MOVE_GRACE_MS, ZeroSubMoves } from "./shared/guard/hold.ts";
import { heldLine, limitWord } from "./shared/guard/presentation.ts";
import { promptCard } from "./shared/chat.ts";
import { moveAskDue, readMoveReply } from "./shared/guard/move-reply.ts";
import { guardAttentionItems } from "./shared/guard/attention.ts";
import type { GuardClient } from "./server/guard/client.ts";
import type { ProcessControl } from "./server/guard/processes.ts";
import { listedBy } from "./test-listing.ts";

const T0 = Date.parse("2026-11-05T10:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const NOTICE = "You've hit your 5-hour limit · resets 3pm (UTC)";

// --------------------------------------------------------------------------- ZeroSub fixture

interface Acct { id: string; family: "claude" | "codex"; kind: "main" | "managed"; disabled?: boolean; signedIn?: boolean; limitedUntil?: string | null; limitKind?: "window" | "budget" | null }
interface Reading { at: number; fiveHour: number; fiveResets: number; weekly?: number; weeklyResets?: number }

/** ZeroSub's files, as 1.5.0 writes them (emails are fixtures, never read back). */
class ZeroSub {
  accounts: Acct[];
  sessions: Record<string, string> = {};
  /** When each session was opened, if not at T0. */
  opened: Record<string, number> = {};
  readings: Record<string, Reading> = {};
  autoSwitch = true;
  /** ZeroSub's bindings: why each agent is where it is (`source: "user"` is a pin). */
  bindings: Record<string, { accountId: string; source: string; at: string }> = {};
  constructor(accounts: Acct[]) { this.accounts = accounts; }
  account(id: string) { return this.accounts.find(a => a.id === id)!; }
  state() {
    return {
      version: 1,
      accounts: this.accounts.map(a => ({ label: `${a.id}@example.com`, autoLabel: true, home: a.kind === "main" ? null : `/nowhere/${a.id}`, email: `${a.id}@example.com`, signedIn: true, disabled: false, limitedUntil: null, createdAt: iso(T0 - 86_400_000), ...a })),
      defaults: { claude: null, codex: null }, bindings: this.bindings,
      sessions: Object.fromEntries(Object.entries(this.sessions).map(([agentId, accountId]) => [agentId, { accountId, family: accountId.split("-")[0], openedAt: iso(this.opened[agentId] ?? T0) }])),
      continuations: {},
    };
  }
  usage() {
    return Object.fromEntries(Object.entries(this.readings).map(([id, r]) => {
      const family = this.account(id).family;
      const windows = family === "claude"
        ? [{ id: "five_hour", label: "5h", usedPercent: r.fiveHour, resetsAt: iso(r.fiveResets) }, { id: "seven_day", label: "Week", usedPercent: r.weekly ?? 10, resetsAt: iso(r.weeklyResets ?? T0 + 3 * 86_400_000) }]
        : [{ id: "primary", label: "5h", usedPercent: r.fiveHour, resetsAt: iso(r.fiveResets), minutes: 300 }, { id: "secondary", label: "Week", usedPercent: r.weekly ?? 10, resetsAt: iso(r.weeklyResets ?? T0 + 3 * 86_400_000), minutes: 10080 }];
      return [id, { fetchedAt: iso(r.at), windows, error: null, cached: false }];
    }));
  }
  prefs() { return { version: 1, values: { autoSwitch: this.autoSwitch } }; }
  snapshot() { return parseZeroSub(JSON.parse(JSON.stringify(this.state())), JSON.parse(JSON.stringify(this.usage())), this.prefs()); }
  /** ZeroSub's `markLimited` from a turn's notice. */
  markLimited(id: string, until: number) { Object.assign(this.account(id), { limitedUntil: iso(until), limitKind: "window" }); }
  /** A reading under the limit lifts it, as ZeroSub's `refreshUsage` does. */
  read(id: string, reading: Reading) {
    this.readings[id] = reading;
    if (Math.max(reading.fiveHour, reading.weekly ?? 0) < 90) Object.assign(this.account(id), { limitedUntil: null, limitKind: null });
  }
  /** ZeroSub reopens the agent's session on another account (`moveIdleAgentsOff`). */
  move(agentId: string, to: string, at: number) { this.sessions[agentId] = to; this.opened[agentId] = at; }
  /** `mostAvailable`: a signed-in, enabled account with no recorded limit. */
  usable(family: string, except: string, now: number) {
    return this.accounts.find(a => a.family === family && a.id !== except && a.signedIn !== false && !a.disabled && !(a.limitedUntil && Date.parse(a.limitedUntil) > now));
  }
}

/** Tom's layout: the CLI login set aside, two managed Claude accounts. */
const claudeAccounts = (): Acct[] => [
  { id: "claude-main", family: "claude", kind: "main", disabled: true },
  { id: "claude-a", family: "claude", kind: "managed" },
  { id: "claude-b", family: "claude", kind: "managed" },
  { id: "codex-main", family: "codex", kind: "main" },
];

// --------------------------------------------------------------------------- engine fixture

function nativeControl() {
  const calls = { frozen: [] as number[], released: [] as number[] };
  const stopped = new Set<number>();
  const controller: ProcessControl = {
    discover: async () => ({ rootPid: 1234, processes: [{ pid: 1234, startTime: "111" }] }),
    freeze: async (s, journal) => { await journal(); calls.frozen.push(s.rootPid); stopped.add(s.rootPid); },
    resume: async s => { calls.released.push(s.rootPid); stopped.delete(s.rootPid); },
    stopped: async s => stopped.has(s.rootPid),
  };
  return { calls, controller };
}

async function fixture(t: { after(fn: () => Promise<void>): void }, options: { zerosub?: ZeroSub | null; provider?: string; native?: boolean; policy?: Partial<Policy>; paseoPct?: number; rpc?: (method: string, input: any) => Promise<unknown>; subagents?: () => boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "guard-zerosub-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  let now = T0;
  const provider = options.provider ?? "claude";
  const policy = PolicySchema.parse({ enabled: true, includeNativeSubagents: !!options.native, resumeSpacingSeconds: 0, ...options.policy });
  const zs = options.zerosub === undefined ? new ZeroSub(claudeAccounts()) : options.zerosub;
  const agent: Agent = { id: "x", provider, status: "running", title: "Task", workspaceId: "w", lastUserMessageAt: iso(T0 - MIN), activeTurn: { turnId: "t1" } };
  // Paseo's reading measures only the CLI login.
  let paseoPct = options.paseoPct ?? 0;
  let paseoResets = T0 + 2 * HOUR;
  let paseoAt: number | null = null; // Paseo's cache: when its reading was taken, if not now.
  const paseo = (): Usage => ({ fetchedAt: iso(now), providers: [{ providerId: provider, status: "available", fetchedAt: iso(paseoAt ?? now),
    windows: [{ id: provider === "codex" ? "session" : "five_hour", usedPct: paseoPct, resetsAt: iso(paseoResets) }] }] });
  const log: string[] = [];
  const sent: string[] = [];
  const client: GuardClient = {
    fetchAgents: async options => ({ entries: [agent].filter(listedBy(options)).map(a => ({ agent: structuredClone(a) })) }),
    fetchAgent: async id => (id === agent.id ? { agent: structuredClone(agent) } : null),
    listProviderUsage: async () => paseo(),
    cancelAgent: async () => { log.push("guard:interrupt"); agent.status = "idle"; agent.activeTurn = null; },
    sendMessage: async (_id, text, opts) => { log.push(`guard:continue:${opts?.messageId}`); sent.push(text); userTurn("c"); },
    getDaemonStatus: async () => ({ pid: 9001 }),
    listProviderSubagents: async () => ({ subagents: options.subagents?.() ? [{ status: "running" }] : [] }),
    ...(options.rpc ? { invokePluginRpc: async (plugin: string, method: string, input: unknown) => { log.push(`rpc:${plugin}:${method}:${JSON.stringify(input)}`); return options.rpc!(method, input); } } : {}),
  };
  let turns = 0;
  const userTurn = (prefix: string) => { turns++; agent.status = "running"; agent.lastUserMessageAt = iso(now + turns); agent.activeTurn = { turnId: `${prefix}${turns}` }; };
  const native = nativeControl();
  const engine = new Engine(store, async () => policy, async work => work(client), () => now, options.native ? native.controller : undefined, undefined,
    async c => c.listProviderUsage(), async (usage, p) => { const s = zs?.snapshot(); return s ? accountView(s, usage, p, now) : null; });

  /**
   * The CLI reaches the limit: the turn completes with the notice, and ZeroSub reacts
   * as it does (records the limit, then moves the agent and continues it, or stops).
   * `guardSeesNoticeFirst` runs a guard pass between the notice and ZeroSub's move.
   */
  const hitLimit = async (opts: { guardSeesNoticeFirst?: boolean; zerosubReacts?: boolean } = {}) => {
    const turnId = agent.activeTurn?.turnId ?? null;
    agent.status = "idle"; agent.activeTurn = null;
    log.push(`cli:limit-notice:${turnId}`);
    if (zs) engine.limitReached(agent.id, turnId); // What the turn_ended hook reports under ZeroSub.
    else engine.quotaFailure(agent.id, NOTICE, turnId); // (Without ZeroSub nothing reads the notice.)
    if (opts.guardSeesNoticeFirst) await engine.tick();
    if (!zs || opts.zerosubReacts === false) return;
    const family = provider === "codex" ? "codex" : "claude";
    const on = zs.sessions[agent.id] ?? `${family}-main`;
    zs.markLimited(on, T0 + 5 * HOUR);
    const next = zs.autoSwitch ? zs.usable(family, on, now) : undefined;
    if (next) { zs.sessions[agent.id] = next.id; log.push(`zerosub:switch:${next.id}`); log.push("zerosub:continue"); userTurn("z"); }
    else log.push("zerosub:stayed");
  };
  return {
    store, engine, agent, zs: zs!, log, native, sent,
    at: (ms: number) => { now = ms; },
    get now() { return now; },
    paseoReads: (pct: number, resets = paseoResets, at: number | null = null) => { paseoPct = pct; paseoResets = resets; paseoAt = at; },
    hitLimit,
    async pauses(): Promise<Pause[]> { return (await store.read()).pauses; },
    continuations: () => log.filter(l => l.startsWith("guard:continue") || l === "zerosub:continue"),
  };
}

/** Both managed accounts full and fresh, as ZeroSub records them. */
function bothFull(zs: ZeroSub, at = T0) {
  zs.read("claude-a", { at, fiveHour: 100, fiveResets: T0 + 5 * HOUR });
  zs.read("claude-b", { at, fiveHour: 100, fiveResets: T0 + 3 * HOUR });
  zs.markLimited("claude-a", T0 + 5 * HOUR);
  zs.markLimited("claude-b", T0 + 3 * HOUR);
}

// --------------------------------------------------------------------------- the notice itself

test("the limit notice is read the way ZeroSub reads it, from this turn's rows only", () => {
  assert.equal(limitNotice("claude", [{ type: "user_message", text: "go" }, { type: "assistant_message", text: NOTICE }]), NOTICE);
  assert.equal(limitNotice("claude", [{ type: "assistant_message", text: "You’ve hit your weekly limit · resets Nov 9, 3pm (UTC)" }]) !== null, true);
  assert.equal(limitNotice("claude", [{ type: "assistant_message", text: "You've hit your GitHub API rate limit, retrying" }]), null, "prose is not a notice");
  assert.equal(limitNotice("claude", [{ type: "assistant_message", text: NOTICE }, { type: "user_message", text: "next" }, { type: "assistant_message", text: "done" }]), null, "an earlier turn's notice");
  assert.equal(limitNotice("codex", [{ type: "assistant_message", text: "You've hit your usage limit." }]), null, "Codex replies are the model's");
  assert.equal(limitNotice("codex", [{ type: "error", message: "You've hit your usage limit. Try again later." }]) !== null, true);
  assert.equal(limitNotice("opencode", [{ type: "assistant_message", text: NOTICE }]), null);
  const entries = [
    { turnId: "1", item: { type: "user_message", text: "a" } }, { turnId: "1", item: { type: "assistant_message", text: NOTICE } },
    { turnId: "1", item: { type: "user_message", text: "b" } }, { turnId: "1", item: { type: "assistant_message", text: "fine" } },
  ];
  assert.equal(limitNotice("claude", turnRows(entries, "1")), null, "a reused turn id's earlier notice is not this turn's");
  assert.deepEqual(turnRows([{ turnId: "0", item: { type: "user_message", text: "z" } }, ...entries.slice(0, 2), { turnId: "2", item: { type: "user_message", text: "n" } }], "1").map(r => r.text), ["a", NOTICE], "another turn's rows are left out");
});

// --------------------------------------------------------------------------- (a) + (b)

test("(a,b) every account full: the guard pauses first; B getting room keeps the hold, A's own reset continues it once", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt"], "no account has room, so the guard pauses before the CLI hits it");
  const [pause] = await f.pauses();
  assert.equal(pause!.phase, "waiting");

  // B's 5-hour window resets; ZeroSub reads it. A is still out for two more hours.
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "room on B is not a reason to run a turn on A: held until a person resumes it or A resets");
  assert.equal((await f.pauses())[0]!.phase, "waiting");

  // A resets; ZeroSub re-reads it.
  f.at(T0 + 5 * HOUR + 2 * MIN);
  f.zs.read("claude-a", { at: f.now, fiveHour: 0, fiveResets: T0 + 10 * HOUR });
  await f.engine.tick(); await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "one continuation, on A");
  assert.equal(f.zs.sessions.x, "claude-a");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});
test("(a) the CLI reaches the limit first: the notice turn records a waiting pause once ZeroSub has recorded the limit", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  // Readings lag behind the CLI: A last read at 96 %, B is out.
  f.zs.read("claude-a", { at: T0 - 2 * MIN, fiveHour: 96, fiveResets: T0 + 5 * HOUR });
  f.zs.read("claude-b", { at: T0 - 2 * MIN, fiveHour: 100, fiveResets: T0 + 3 * HOUR });
  f.zs.markLimited("claude-b", T0 + 3 * HOUR);
  await f.engine.tick();
  assert.equal(f.log.length, 0, "96 % is not the threshold: the turn runs on");

  // The guard's pass lands between the notice and ZeroSub's reaction: nothing to anchor on yet.
  await f.hitLimit({ guardSeesNoticeFirst: true });
  assert.equal((await f.pauses()).length, 0, "no pause without a recorded limit to anchor on");
  assert.deepEqual(f.log.slice(-1), ["zerosub:stayed"], "no account has room, so ZeroSub stops");
  await f.engine.tick();
  await f.engine.tick();
  const pauses = await f.pauses();
  assert.equal(pauses.length, 1, "exactly one pause");
  assert.equal(pauses[0]!.phase, "waiting");
  assert.equal(pauses[0]!.wasQuotaFailure, true);
  assert.equal(pauses[0]!.anchorResetsAt, iso(T0 + 5 * HOUR), "anchored on when A has room again");
  assert.ok(!f.log.includes("guard:interrupt"), "the turn already ended: nothing to interrupt");
  assert.equal(f.continuations().length, 0);
});

// --------------------------------------------------------------------------- (c)

test("(c) every account out after the notice, then A resets first: one continuation, on A", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  f.zs.read("claude-a", { at: T0 - MIN, fiveHour: 97, fiveResets: T0 + 2 * HOUR });
  f.zs.read("claude-b", { at: T0 - MIN, fiveHour: 100, fiveResets: T0 + 6 * HOUR });
  f.zs.markLimited("claude-b", T0 + 6 * HOUR);
  await f.hitLimit();
  f.zs.markLimited("claude-a", T0 + 2 * HOUR); // ZeroSub's exact reset from its re-read.
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(pause!.phase, "waiting");

  f.at(T0 + HOUR);
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "nothing has room yet");

  // A resets; ZeroSub re-reads it (a reading past its reset) and lifts the limit.
  f.at(T0 + 2 * HOUR + 2 * MIN);
  f.zs.read("claude-a", { at: f.now, fiveHour: 0, fiveResets: T0 + 7 * HOUR });
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`]);
  assert.equal(f.zs.sessions.x, "claude-a", "it stays where it was");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

// --------------------------------------------------------------------------- (d) (e) (f)

test("(d) a reading taken before the pause, or too old to trust, never counts as room", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(pause!.phase, "waiting");
  f.at(T0 + 5 * HOUR + MIN); // A's limit has expired, but no one has looked since.
  f.zs.readings["claude-a"] = { at: T0 - MIN, fiveHour: 40, fiveResets: T0 + 5 * HOUR }; // Before the pause.
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "a reading from before the pause is not room");
  f.zs.readings["claude-a"] = { at: T0 + 2 * MIN, fiveHour: 40, fiveResets: T0 + 5 * HOUR }; // After the pause, but stale now.
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "a 5-hour-old reading is not room");
  f.zs.read("claude-a", { at: f.now, fiveHour: 0, fiveResets: T0 + 10 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 1, "a fresh reading after the pause is");
});
test("(e) room on another account never continues a held session, set aside or not", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.account("claude-b").disabled = true;
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  f.zs.read("claude-main", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR }); // The set-aside CLI login, empty.
  await f.engine.tick();
  assert.equal(f.continuations().length, 0);
  f.zs.account("claude-b").disabled = false;
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "B usable again is still not A's reset");
  assert.equal((await f.pauses())[0]!.phase, "waiting");
});
test("(f) a full weekly window makes an account out, even while its 5-hour window has room", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  f.zs.read("claude-a", { at: T0, fiveHour: 40, fiveResets: T0 + 2 * HOUR, weekly: 100, weeklyResets: T0 + 30 * HOUR });
  f.zs.read("claude-b", { at: T0, fiveHour: 100, fiveResets: T0 + 3 * HOUR });
  f.zs.markLimited("claude-b", T0 + 3 * HOUR);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt"], "A is out for the week and B is full");
  const [pause] = await f.pauses();
  assert.equal(pause!.anchorResetsAt, iso(T0 + 30 * HOUR), "anchored on the weekly reset, not the 5-hour one");

  f.at(T0 + 2 * HOUR + 5 * MIN); // A's 5-hour window rolls over; its week has not.
  f.zs.read("claude-a", { at: f.now, fiveHour: 0, fiveResets: T0 + 7 * HOUR, weekly: 100, weeklyResets: T0 + 30 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "a 5-hour reset does not lift a weekly limit");

  f.at(T0 + 3 * HOUR + 5 * MIN); // B's 5-hour resets, but B's week is full too.
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR, weekly: 100, weeklyResets: T0 + 40 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 0, "B's full week is not room");

  f.at(T0 + 30 * HOUR + 5 * MIN); // A's week rolls over.
  f.zs.read("claude-a", { at: f.now, fiveHour: 0, fiveResets: T0 + 35 * HOUR, weekly: 0, weeklyResets: T0 + 198 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 1);
});

// --------------------------------------------------------------------------- (g) (h)

test("(g) Codex, one account: a failed limit turn pauses on ZeroSub's recorded limit and continues once after the reset", async t => {
  const f = await fixture(t, { provider: "codex", paseoPct: 90, zerosub: new ZeroSub(claudeAccounts()) });
  // Codex fails the turn; Paseo's reading still lags at 90 %.
  f.agent.status = "error"; f.agent.activeTurn = null; f.agent.lastError = "You've hit your usage limit. Try again at 3:00 PM.";
  f.zs.markLimited("codex-main", T0 + 2 * HOUR);
  await f.engine.tick();
  const pauses = await f.pauses();
  assert.equal(pauses.length, 1, "ZeroSub's recorded limit is enough when Paseo's reading lags");
  assert.equal(pauses[0]!.phase, "waiting");
  f.at(T0 + HOUR); await f.engine.tick();
  assert.equal(f.continuations().length, 0);
  f.at(T0 + 2 * HOUR + 2 * MIN);
  f.paseoReads(0, T0 + 7 * HOUR);
  await f.engine.tick(); await f.engine.tick();
  assert.equal(f.continuations().length, 1);
});

test("newest-reading-decides invariant: after an early reset the agent continues once, though Paseo's cached reading still says full", async t => {
  const f = await fixture(t, { provider: "codex", paseoPct: 100, zerosub: new ZeroSub(claudeAccounts()) });
  const weeklyResets = T0 + 30 * HOUR;
  f.paseoReads(100, weeklyResets);
  f.zs.read("codex-main", { at: T0, fiveHour: 0, fiveResets: T0 + 5 * HOUR, weekly: 100, weeklyResets });
  await f.engine.tick(); await f.engine.tick();
  assert.equal((await f.pauses()).length, 1);

  f.at(T0 + HOUR); // The week was reset 29 hours early. ZeroSub has read it; Paseo still serves its row from before.
  f.paseoReads(100, weeklyResets, f.now - 2 * MIN);
  f.zs.read("codex-main", { at: f.now - 10_000, fiveHour: 0, fiveResets: f.now + 5 * HOUR, weekly: 0, weeklyResets: f.now + 168 * HOUR });
  await f.engine.tick(); await f.engine.tick();
  f.at(f.now + MIN); f.paseoReads(1, f.now + 168 * HOUR);
  await f.engine.tick();
  assert.equal(f.continuations().length, 1, "one continuation");
  assert.equal((await f.pauses()).length, 1, "and no second hold on the old reading");

  f.at(f.now + HOUR); // The other way round: Paseo's reading is the newer one, and it is full again.
  f.paseoReads(100, f.now + 2 * HOUR);
  await f.engine.tick();
  assert.equal((await f.pauses()).length, 2, "a newer full reading from Paseo still holds");
});

test("(h) without ZeroSub nothing changes: a notice turn alone records no pause, a full reading interrupts", async t => {
  const f = await fixture(t, { zerosub: null, paseoPct: 96 });
  await f.engine.tick();
  await f.hitLimit();
  await f.engine.tick();
  assert.equal((await f.pauses()).length, 0, "a completed turn at 96 % is not a pause, as before");
  const g = await fixture(t, { zerosub: null, paseoPct: 100 });
  await g.engine.tick();
  assert.deepEqual(g.log, ["guard:interrupt"]);
});

test("an interrupt racing the CLI's notice keeps its one pause instead of releasing it and pausing again", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt"]);
  // The interrupted turn reports "completed" — it ended on the notice, not with the work done.
  await f.engine.turnEnded("x", "t1", "completed", true);
  f.engine.limitReached("x", "t1");
  await f.engine.tick(); await f.engine.tick();
  const pauses = await f.pauses();
  assert.deepEqual(pauses.map(p => [p.phase, p.wasQuotaFailure]), [["waiting", true]], "one pause, still waiting");
  // `hold-ends-accounted`: a turn the guard interrupted that reports completed stays held and is still owed
  // its continuation; Paseo reports an interrupted turn as completed too, so completed is not "work done".
  const g = await fixture(t);
  g.zs.sessions.x = "claude-a";
  bothFull(g.zs);
  await g.engine.tick();
  await g.engine.turnEnded("x", "t1", "completed");
  assert.deepEqual((await g.pauses()).map(p => [p.phase, p.idle]), [["waiting", undefined]]);
});

// --------------------------------------------------------------------------- frozen sessions

test("a frozen session is let go when B gets room, ZeroSub moves it, and it continues there", async t => {
  // Tom, 2026-11-12: hold only when no account the session could move to has room.
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [1234], "no account has room: held as before");
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  assert.deepEqual(f.native.calls.released, [1234], "thawed so ZeroSub can reopen it");
  assert.deepEqual(f.log, ["guard:interrupt"], "and its turn stopped in the foreground, not run on A's limit (Extra usage)");
  assert.equal((await f.pauses())[0]!.phase, "waiting");
  f.zs.move("x", "claude-b", f.now + 10_000);
  f.at(f.now + 15_000);
  await f.engine.tick();
  assert.deepEqual(f.continuations().length, 1, "continued on B");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});
test("autoResume off: room on another account leaves the pause for a person", async t => {
  const f = await fixture(t, { policy: { autoResume: false } });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  assert.equal(f.continuations().length, 0);
  assert.equal((await f.pauses())[0]!.phase, "waiting");
});

// --------------------------------------------------------------------------- the hook, end to end in-process

test("the turn-ended hook reads the notice from the agent's timeline and the host records the pause", async t => {
  const home = await mkdtemp(join(tmpdir(), "guard-zerosub-hook-"));
  let stop: () => Promise<void> = async () => {};
  // Stop the guard before removing its home: it may still be writing there.
  t.after(async () => { await stop(); await rm(home, { recursive: true, force: true }); });
  process.env.PASEO_HOME = home;
  process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:9/ws";
  process.env.PASEO_PASSWORD = "guard-zerosub-test";
  const { contributeGuard } = await import("./server/guard/index.ts");
  const now = Date.now();
  // A fake ZeroSub install in this home only: both accounts out, A by the notice just now.
  const zs = new ZeroSub(claudeAccounts());
  zs.sessions.x = "claude-a";
  zs.read("claude-a", { at: now - 2 * MIN, fiveHour: 97, fiveResets: now + 2 * HOUR });
  zs.read("claude-b", { at: now - 2 * MIN, fiveHour: 100, fiveResets: now + 3 * HOUR });
  zs.markLimited("claude-b", now + 3 * HOUR);
  await mkdir(join(home, "zerosub"), { recursive: true });
  await mkdir(join(home, "plugins", "zs"), { recursive: true });
  await writeFile(join(home, "plugins", "zs", "package.json"), JSON.stringify({ name: "@kapybara/zerosub" }));
  await writeFile(join(home, "config.json"), JSON.stringify({ plugins: { zerosub: { source: "directory", path: join(home, "plugins", "zs"), enabled: true } } }));
  const writeZs = async () => {
    await writeFile(join(home, "zerosub", "state.json"), JSON.stringify(zs.state()));
    await writeFile(join(home, "zerosub", "usage.json"), JSON.stringify(zs.usage()));
  };
  await writeZs();

  const agent = { id: "x", provider: "claude", status: "idle", title: "Task", workspaceId: "w", lastUserMessageAt: new Date(now - MIN).toISOString(), activeTurn: null };
  const events = new Map<string, (event: unknown, context: unknown) => void>();
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "r", values: PolicySchema.parse({ enabled: true, includeNativeSubagents: false }) }), subscribe: () => () => {} }),
    handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) => { handlers.set(contract.name, handler); },
    on: (name: string, handler: (event: unknown, context: unknown) => void) => { events.set(name, handler); return () => events.delete(name); },
    before: () => () => {},
  };
  const client = {
    close: async () => {},
    fetchAgents: async () => ({ entries: [{ agent }] }),
    fetchAgent: async () => ({ agent }),
    listProviderUsage: async () => ({ fetchedAt: new Date().toISOString(), providers: [] }),
    listPlugins: async () => [{ id: "smart-session", enabled: true }, { id: "zerosub", enabled: true }],
    cancelAgent: async () => { throw new Error("nothing to interrupt"); },
    sendMessage: async () => { throw new Error("nothing has room"); },
  } as unknown as GuardClient;
  stop = contributeGuard(server as never, { connect: work => work(client) });
  const status = async () => (await handlers.get("smart-session.guard.status")!({}, { paseo: {} })) as { governor: string; pauses: Pause[] };
  const until = async (check: () => Promise<boolean>, what: string) => {
    for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); }
    assert.fail(`timed out waiting until ${what}`);
  };
  await until(async () => (await status()).governor === "active", "it governs");
  await until(async () => { events.get("agent.turn_started")?.({}, {}); return (await status()).governor === "active"; }, "a pass with ZeroSub's view");
  await new Promise(r => setTimeout(r, 50));

  // ZeroSub records the limit from the same notice; then the turn-ended hook fires.
  zs.markLimited("claude-a", now + 2 * HOUR);
  await writeZs();
  const timeline = { entries: [
    { turnId: "t1", item: { type: "user_message", text: "work" } },
    { turnId: "t1", item: { type: "assistant_message", text: NOTICE } },
  ] };
  const context = { paseo: { agents: { ref: () => ({ timeline: { refetch: async () => timeline } }) } } };
  events.get("agent.turn_ended")!({ agent: { id: "x", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" }, timeline: [] }, context);
  await until(async () => (await status()).pauses.some(p => p.phase === "waiting" && p.wasQuotaFailure), "the notice becomes a waiting pause");
  assert.equal((await status()).pauses.length, 1);
});

// --------------------------------------------------------------------------- switch first, hold as the fallback (2026-11-12)

/** A full, B with room; the agent on A. The CLI login is set aside, as in Tom's layout. */
function aFullBRoomy(zs: ZeroSub, at = T0) {
  zs.read("claude-a", { at, fiveHour: 100, fiveResets: T0 + 47 * MIN, weekly: 87 });
  zs.markLimited("claude-a", T0 + 47 * MIN); // ZeroSub's reading marks it (limitSource "reading").
  zs.read("claude-b", { at, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 88 });
}

test("the grace ZeroSub gets to move a session is short, and pinned", () => {
  assert.equal(ZEROSUB_MOVE_GRACE_MS, 2 * MIN);
  const moves = new ZeroSubMoves();
  moves.begin();
  assert.equal(moves.moves("x", T0), true);
  moves.end();
  moves.begin();
  assert.equal(moves.moves("x", T0 + ZEROSUB_MOVE_GRACE_MS - 1), true);
  assert.equal(moves.moves("x", T0 + ZEROSUB_MOVE_GRACE_MS), false);
  moves.end();
  moves.begin(); moves.end(); // A pass where it isn't movable: its grace is gone.
  moves.begin();
  assert.equal(moves.moves("x", T0 + HOUR), true, "a new stretch starts a new grace");
});

test("invariant: an idle session ZeroSub can move is never held while ZeroSub moves it", async t => {
  // The live case: the seat at 100% (ZeroSub's reading marked it), the CLI login with room,
  // idle sessions on the seat. beta.9 froze them all.
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  aFullBRoomy(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [], "not frozen");
  assert.deepEqual(await f.pauses(), [], "no hold");
  f.zs.move("x", "claude-b", T0 + 20_000);
  f.at(T0 + 30_000);
  await f.engine.tick();
  f.at(T0 + 10 * MIN);
  await f.engine.tick();
  assert.deepEqual(await f.pauses(), [], "on B it has room: nothing to hold");
  assert.deepEqual(f.log, []);
});

test("a running session ZeroSub can move is stopped in the foreground, never frozen, and continues where ZeroSub moved it", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  aFullBRoomy(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [], "a frozen process can't be reopened on B");
  assert.deepEqual(f.log, ["guard:interrupt"], "the turn doesn't run on A's limit");
  const [pause] = await f.pauses();
  assert.equal(pause!.phase, "waiting");
  assert.equal(pause!.suspension, undefined);
  // ZeroSub reopens it on B: for a moment Paseo shows it closed. That is not a person closing it.
  f.agent.status = "closed";
  f.at(T0 + 20_000);
  await f.engine.tick();
  assert.equal((await f.pauses())[0]!.phase, "waiting", "kept through the reopen");
  f.zs.move("x", "claude-b", T0 + 25_000);
  f.agent.status = "idle";
  f.at(T0 + 30_000);
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "continued on B, well before A's reset");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

test("a session ZeroSub didn't move within the grace is held as before", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  aFullBRoomy(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS - 1000);
  f.zs.read("claude-b", { at: f.now, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 88 });
  await f.engine.tick();
  assert.deepEqual(await f.pauses(), [], "still ZeroSub's turn");
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS);
  await f.engine.tick();
  const pauses = await f.pauses();
  assert.deepEqual(pauses.map(p => [p.phase, p.idle]), [["waiting", true]]);
  assert.deepEqual(f.native.calls.frozen, [1234], "frozen, as beta.9 holds an idle Claude session");
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS + 5 * MIN);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.released, [], "and not let go again for the same stretch");
});

for (const [name, setUpCase] of [
  ["no other account has room", (zs: ZeroSub) => bothFull(zs)],
  ["automatic switching is off", (zs: ZeroSub) => { aFullBRoomy(zs); zs.autoSwitch = false; }],
  ["B's reading is too old to trust", (zs: ZeroSub) => { aFullBRoomy(zs); zs.read("claude-b", { at: T0 - 31 * MIN, fiveHour: 6, fiveResets: T0 + 5 * HOUR }); }],
] as const) {
  test(`unchanged from beta.9 when ${name}: an idle session is frozen, a running one too`, async t => {
    for (const status of ["idle", "running"] as const) {
      const f = await fixture(t, { native: true });
      f.zs.sessions.x = "claude-a";
      setUpCase(f.zs);
      if (status === "idle") { f.agent.status = "idle"; f.agent.activeTurn = null; }
      await f.engine.tick();
      assert.deepEqual(f.native.calls.frozen, [1234], status);
      assert.deepEqual(f.log, [], `${status}: frozen, not interrupted`);
      assert.deepEqual((await f.pauses()).map(p => p.phase), ["waiting"]);
    }
  });
}

test("unchanged without ZeroSub: the CLI login at the limit freezes an idle session", async t => {
  const f = await fixture(t, { native: true, zerosub: null, paseoPct: 100 });
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [1234]);
  assert.deepEqual((await f.pauses()).map(p => [p.phase, p.idle]), [["waiting", true]]);
});

// --------------------------------------------------------------------------- the closest reset (Tom, 2026-11-12)

/**
 * Tom: "When a session is paused, it displays the time to the closest reset out of the
 * accounts, and when unpaused the session also moves to that account."
 *
 * The invariant: a hold's displayed reset is the earliest moment any account the session
 * could use has room again, and names that account; the hold ends by moving the session
 * there, never by running a turn on the account that is still out.
 */
test("invariant: a hold shows the earliest reset across the accounts it could use, names it, and is released onto that account", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs); // A is out until T0+5h, B until T0+3h.
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [1234], "no account has room: held");
  const [pause] = await f.pauses();
  assert.equal(heldUntil(pause!), iso(T0 + 3 * HOUR), "B's reset, not A's: the earliest");
  assert.equal(pause!.anchorResetsAt, iso(T0 + 5 * HOUR), "A's own reset still decides when A has room (\`resetReady\`)");
  assert.equal(pause!.resetAccount, "Account 3", "and it says whose (a neutral name, never the email)");

  // ZeroSub last read B ten minutes before its reset (it reads an idle account every 20 minutes).
  f.zs.read("claude-b", { at: T0 + 3 * HOUR - 10 * MIN, fiveHour: 100, fiveResets: T0 + 3 * HOUR });
  f.at(T0 + 3 * HOUR - MIN);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.released, [], "held until B resets");

  f.at(T0 + 3 * HOUR + MIN);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.released, [1234], "B's window rolled over: thawed so ZeroSub can move it there");
  assert.deepEqual(f.log, ["guard:interrupt"], "its turn stopped in the foreground");
  assert.equal(f.continuations().length, 0, "never continued on A, which is still out");

  f.zs.move("x", "claude-b", f.now + 10_000); // ZeroSub's next move-off pass.
  f.at(f.now + 15_000);
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "continued once");
  assert.equal(f.zs.sessions.x, "claude-b", "on the account the hold named");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

test("the hold names the session's own account when it resets first, and moves earlier when a reading shows an earlier one", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  f.zs.read("claude-a", { at: T0, fiveHour: 100, fiveResets: T0 + 4 * HOUR });
  f.zs.markLimited("claude-a", T0 + 4 * HOUR);
  f.zs.markLimited("claude-b", T0 + 6 * HOUR); // Out, by the CLI's notice; no reading yet.
  await f.engine.tick();
  let [pause] = await f.pauses();
  assert.equal(heldUntil(pause!), iso(T0 + 4 * HOUR));
  assert.equal(pause!.resetAccount, "Account 2", "A itself");
  // A reading shows B's limit lifts sooner than its recorded one.
  f.zs.account("claude-b").limitedUntil = iso(T0 + 2 * HOUR);
  f.zs.read("claude-b", { at: T0 + MIN, fiveHour: 100, fiveResets: T0 + 2 * HOUR });
  f.at(T0 + 2 * MIN);
  await f.engine.tick();
  [pause] = await f.pauses();
  assert.equal(heldUntil(pause!), iso(T0 + 2 * HOUR), "the earlier reset, now that it is known");
  assert.equal(pause!.resetAccount, "Account 3");
});

for (const [name, setUp] of [
  ["automatic switching is off", (zs: ZeroSub) => { bothFull(zs); zs.autoSwitch = false; }],
  ["the other account is set aside", (zs: ZeroSub) => { bothFull(zs); zs.account("claude-b").disabled = true; }],
] as const) {
  test(`unchanged when ${name}: the hold shows its own account's reset, unnamed`, async t => {
    const f = await fixture(t);
    f.zs.sessions.x = "claude-a";
    setUp(f.zs);
    await f.engine.tick();
    const [pause] = await f.pauses();
    assert.equal(heldUntil(pause!), iso(T0 + 5 * HOUR));
    assert.equal(pause!.resetAccount, undefined);
  });
}

test("unchanged for Codex: a thread can't change accounts, so its hold shows its own reset", async t => {
  const zs = new ZeroSub([...claudeAccounts(), { id: "codex-b", family: "codex", kind: "managed" }]);
  const f = await fixture(t, { provider: "codex", zerosub: zs });
  f.zs.read("codex-main", { at: T0, fiveHour: 100, fiveResets: T0 + 5 * HOUR });
  f.zs.read("codex-b", { at: T0, fiveHour: 100, fiveResets: T0 + 2 * HOUR });
  f.zs.markLimited("codex-b", T0 + 2 * HOUR);
  f.paseoReads(100, T0 + 5 * HOUR);
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(heldUntil(pause!), iso(T0 + 5 * HOUR));
  assert.equal(pause!.resetAccount, undefined);
});

test("Resume now prefers an account with room: the session moves there first, then continues", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  aFullBRoomy(f.zs);
  await f.engine.tick(); // Stopped in the foreground for ZeroSub to move…
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 88 });
  await f.engine.tick(); // …which it didn't, within the grace: held.
  const [pause] = await f.pauses();
  assert.equal(pause!.phase, "waiting");
  await f.engine.resumeNow("x", pause!.id);
  assert.equal(f.continuations().length, 0, "not sent on A, which is out");
  f.zs.move("x", "claude-b", f.now + 10_000);
  f.at(f.now + 15_000);
  await f.engine.tick();
  assert.equal(f.continuations().length, 1, "continued once, on B");
  const after = (await f.pauses())[0]!;
  assert.equal(after.phase, "resumed");
  assert.equal(after.manualResume, true);
  assert.equal((await f.store.read()).overrides.x, false, "Resume now still turns pausing off for the session");
});

test("Resume now that ZeroSub doesn't act on within the grace resumes in place, as before", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  aFullBRoomy(f.zs);
  await f.engine.tick();
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 88 });
  await f.engine.tick();
  const [pause] = await f.pauses();
  await f.engine.resumeNow("x", pause!.id);
  f.at(f.now + ZEROSUB_MOVE_GRACE_MS + 1000);
  await f.engine.tick();
  assert.equal(f.continuations().length, 1, "continued where it is");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

test("Resume now with no account that has room resumes in place, as before", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  const [pause] = await f.pauses();
  await f.engine.resumeNow("x", pause!.id);
  assert.deepEqual(f.native.calls.released, [1234], "thawed in place at once");
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

// --------------------------------------------------------------------------- audit B: the re-hold after Resume now

/**
 * 2026-11-12, one session: Resume now at 11:43:57 thawed a frozen hold and turned pausing off
 * for the session; at 11:44:06 the guard held the same turn again, which it does only once
 * protection is back on. Nothing in the engine turns it back on; only a person's protection
 * change does (the popover's switch or "Use default", the overview's "Use default"), and the
 * daemon log can't say which, if any. This is that sequence, and the trail it now leaves.
 */
test("audit B: a Resume now undone by a protection change is re-held, and the log says who did what", async t => {
  const f = await fixture(t, { native: true });
  const lines: string[] = [];
  f.engine.log = line => lines.push(line);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  const [first] = await f.pauses();
  await f.engine.resumeNow("x", first!.id);
  assert.equal((await f.store.read()).overrides.x, false);
  f.at(T0 + 9_000);
  await f.engine.tick();
  assert.equal((await f.pauses()).filter(p => p.phase === "waiting").length, 0, "nothing re-holds it on its own");

  await f.engine.setProtection("x", null, "popover-use-default"); // Back to the default: pausing on.
  f.at(T0 + 18_000);
  await f.engine.tick();
  assert.equal((await f.pauses()).filter(p => p.phase === "waiting").length, 1, "held again: protection is on and the account is at the limit");

  const trail = lines.map(line => line.replace(/^\[smart-session\] guard /, ""));
  assert.deepEqual(trail.map(line => line.split(" ")[0]), ["hold", "resume-now", "protection", "hold"]);
  assert.match(trail[0]!, /^hold x pause \S+ kind=interrupt frozen=yes override=default 100% resets \S+ shows \S+ \(Account 3\)$/);
  assert.match(trail[1]!, /^resume-now x pause \S+ in-place protection=off$/);
  assert.equal(trail[2], "protection x off -> default (popover-use-default)");
  assert.match(trail[3]!, /override=default/);
});

// --------------------------------------------------------------------------- seam C

// Seam C (2026-11-12): the guard holds at its own threshold (90% here), below ZeroSub's 100%. There
// ZeroSub sees no limit and moves nothing, so the switch-first grace ran out and the session was held
// while another account had room. Invariant: the guard never holds a session at its threshold while
// ZeroSub could move it; it asks ZeroSub (`zerosub.agents.move_before_limit`) to move it first.
const MOVE_RPC = "zerosub.agents.move_before_limit";
function aNearlyBRoomy(zs: ZeroSub, at = T0) {
  zs.read("claude-a", { at, fiveHour: 92, fiveResets: T0 + 47 * MIN, weekly: 60 }); // Not out to ZeroSub.
  zs.read("claude-b", { at, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 40 });
}
/** ZeroSub 1.5.1-pace.13: moves the agent between turns and says so. */
const zerosubMoves = (f: () => { zs: ZeroSub; now: number }) => async (method: string, input: { agentId: string; accountId: string }) => {
  assert.equal(method, MOVE_RPC);
  f().zs.move(input.agentId, input.accountId, f().now + 1_000); // The reopen lands a moment later.
  return { outcome: "moved", detail: null };
};

test("seam C invariant: a running session at the guard's threshold is moved to an account with room, not held", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: (m, i) => zerosubMoves(() => f)(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt", `rpc:zerosub:${MOVE_RPC}:{"agentId":"x","accountId":"claude-b"}`], "stopped, then ZeroSub is asked to move it to B");
  assert.deepEqual(f.native.calls.frozen, [], "never frozen: a frozen process can't be reopened");
  const [pause] = await f.pauses();
  f.at(T0 + 30_000);
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "continued on B");
  assert.equal(f.zs.sessions.x, "claude-b");
});

// `one-move-per-hold` (2026-12-24): with a third account that also has room, the pass after a move still asked
// ZeroSub about the held session, so it moved to the right account and 0.2 s later on to another one.
const threeClaude = () => new ZeroSub([...claudeAccounts(), { id: "claude-c", family: "claude", kind: "managed" }]);
const cHalfUsed = (zs: ZeroSub, fiveHour = 60) => zs.read("claude-c", { at: T0, fiveHour, fiveResets: T0 + 5 * HOUR, weekly: 50 });
const asks = (log: string[]) => log.filter(line => line.startsWith("rpc:")).map(line => (JSON.parse(line.slice(line.indexOf("{"))) as { accountId: string }).accountId);

test("one-move-per-hold: a session ZeroSub just moved is not moved on to a third account", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { zerosub: threeClaude(), native: true, policy: { thresholdPct: 90 }, rpc: async (_m, i) => { f.zs.move(i.agentId, i.accountId, f.now + 50); return { outcome: "moved", detail: null }; } });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs); cHalfUsed(f.zs);
  await f.engine.tick();
  f.at(T0 + 200);
  await f.engine.tick();
  assert.deepEqual(asks(f.log), ["claude-b"], "exactly one move");
  assert.equal(f.zs.sessions.x, "claude-b");
  assert.equal(f.continuations().length, 1, "and it goes on there");
  assert.match(f.sent[0]!, /moved to another account/);
});

test("one-move-per-hold: a move that landed without an answer is not followed by a second one", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { zerosub: threeClaude(), native: true, policy: { thresholdPct: 90 }, rpc: async (_m, i) => { f.zs.move(i.agentId, i.accountId, f.now + 50); throw new Error("Timed out"); } });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs); cHalfUsed(f.zs);
  await f.engine.tick();
  f.at(T0 + 200);
  await f.engine.tick();
  assert.deepEqual(asks(f.log), ["claude-b"]);
  assert.equal(f.continuations().length, 1);
});

test("one-move-per-hold: Resume now and Move now leave a session ZeroSub just moved where it is", async t => {
  for (const action of ["move", "resume"] as const) {
    let f: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(t, { zerosub: threeClaude(), native: true, policy: { thresholdPct: 90, autoResume: false }, rpc: async (_m, i) => { f.zs.move(i.agentId, i.accountId, f.now + 50); return { outcome: "moved", detail: null }; } });
    f.engine.zerosubPluginId = async () => "zerosub";
    f.zs.sessions.x = "claude-a";
    aNearlyBRoomy(f.zs); cHalfUsed(f.zs);
    await f.engine.tick();
    f.at(T0 + 200);
    await f.engine.tick();
    const [pause] = await f.pauses();
    assert.equal(pause!.phase, "waiting", "automatic continuation is off");
    if (action === "move") assert.equal((await f.engine.moveNow("x", pause!.id)).outcome, "already");
    else await f.engine.resumeNow("x", pause!.id);
    assert.deepEqual(asks(f.log), ["claude-b"], action);
    if (action === "resume") assert.equal(f.sent.length, 1, "it continues where it is");
  }
});

for (const outcome of ["moved", "pending"]) test(`one-move-per-hold: no second question while the first move is being applied (${outcome})`, async t => {
  // ZeroSub answered, but its state still names the old account, and a new reading makes another account the best one.
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { zerosub: threeClaude(), native: true, policy: { thresholdPct: 90 },
    rpc: async (_m, i) => ({ outcome, reason: null, retryable: false, accountId: outcome === "moved" ? i.accountId : "claude-a", detail: null, waitingFor: null, backgroundWork: [], stopped: [] }) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs); cHalfUsed(f.zs);
  await f.engine.tick();
  cHalfUsed(f.zs, 1); f.zs.readings["claude-c"]!.weekly = 1;
  f.at(T0 + 200);
  await f.engine.tick();
  assert.deepEqual(asks(f.log), ["claude-b"], "exactly one move");
  f.zs.move("x", "claude-b", f.now + 50);
  f.at(T0 + 5_000);
  await f.engine.tick();
  assert.deepEqual(asks(f.log), ["claude-b"]);
  assert.equal(f.continuations().length, 1);
});

test("seam C: an idle session at the guard's threshold is moved, never held", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: (m, i) => zerosubMoves(() => f)(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  assert.deepEqual(f.log, [`rpc:zerosub:${MOVE_RPC}:{"agentId":"x","accountId":"claude-b"}`]);
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS + MIN);
  await f.engine.tick();
  assert.deepEqual(await f.pauses(), [], "on B it has room: nothing to hold");
  assert.deepEqual(f.native.calls.frozen, []);
});

test("seam C: ZeroSub is asked once per stretch, and not at all when the account is out to ZeroSub too", async t => {
  let asked = 0;
  const f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: async () => { asked++; return { outcome: "waiting", detail: null }; } });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  f.at(T0 + 30_000);
  await f.engine.tick();
  assert.equal(asked, 1, "one request while ZeroSub works on it");

  // At 100% ZeroSub has recorded the limit and moves the session itself: asking too would move it twice.
  let askedFull = 0;
  const full = await fixture(t, { native: true, rpc: async () => { askedFull++; return { outcome: "moved", detail: null }; } });
  full.engine.zerosubPluginId = async () => "zerosub";
  full.zs.sessions.x = "claude-a";
  aFullBRoomy(full.zs);
  await full.engine.tick();
  assert.equal(askedFull, 0);
});

test("seam C: with a ZeroSub that can't be asked, the session is held after the grace, as before", async t => {
  const f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: async () => { throw new Error("Unknown plugin RPC method"); } });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  await f.engine.tick();
  f.at(T0 + ZEROSUB_MOVE_GRACE_MS);
  f.zs.read("claude-a", { at: f.now, fiveHour: 92, fiveResets: T0 + 47 * MIN, weekly: 60 });
  f.zs.read("claude-b", { at: f.now, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 40 });
  await f.engine.tick();
  assert.deepEqual((await f.pauses()).map(p => [p.phase, p.idle]), [["waiting", true]]);
});

// --------------------------------------------------------------------------- seam D

// Seam D (2026-11-12): after ZeroSub moved a held session to another account, the continuation said
// "The usage window has now reset", which wasn't what happened. Invariant: the continuation says what
// ended the hold: a move to another account, or the reset.
const { MOVED_LEAD, continuationText } = hold as unknown as { MOVED_LEAD: string; continuationText: (policy: Policy, moved: boolean) => string };
test("seam D invariant: a session continued after a move is told it moved, not that the window reset", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: (m, i) => zerosubMoves(() => f)(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  aNearlyBRoomy(f.zs);
  await f.engine.tick();
  f.at(T0 + 30_000);
  await f.engine.tick();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!, new RegExp(`^${MOVED_LEAD.replace(/[.]/g, "\\.")}`));
  assert.doesNotMatch(f.sent[0]!, /reset/i);
  assert.match(f.sent[0]!, /Continue the unfinished task from where you left off/);
});

test("seam D: a session continued at its own account's reset still says the window reset", async t => {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.ok(pause, "held");
  f.at(T0 + 5 * HOUR + MIN);
  f.zs.read("claude-a", { at: f.now, fiveHour: 2, fiveResets: T0 + 10 * HOUR });
  await f.engine.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0], PolicySchema.parse({}).continuation);
});

test("seam D: the chat card for a move continuation says it moved", () => {
  const text = continuationText(PolicySchema.parse({}), true);
  assert.equal(promptCard(text)?.kind, "guard-moved");
  assert.equal(promptCard(PolicySchema.parse({}).continuation)?.kind, "guard-continue");
  // A custom continuation keeps its own words after the move's lead.
  assert.equal(continuationText(PolicySchema.parse({ continuation: "Carry on." }), true), `${MOVED_LEAD} Carry on.`);
});

// --------------------------------------------------------------------------- held-background-work

// 2026-11-22: an account hit its limit; two held sessions each had one background job, so ZeroSub's
// move waited for them, and they sat stopped for up to 43 minutes while another account had room.
// Invariant (`held-background-work`): waiting for background work is right only while it's short.
// The guard waits up to its grace (10 min), unless the session's own account resets within it,
// then stops the work and moves the session; the continuation names what it stopped.
const { HELD_LABELS, heldLabel, moveWaitLine } = hold;
const TEST_JOB = { kind: "shell", description: "Run the test suite", command: "npm test" };
/** ZeroSub with `stopBackgroundWork` (1.5.1-pace.14): waits for the agent's jobs unless asked to stop them. */
function zerosubWithJobs(f: () => { zs: ZeroSub; now: number }, jobs: { kind: string; description: string | null; command: string | null }[]) {
  const calls: { stop: boolean }[] = [];
  const rpc = async (method: string, input: { agentId: string; accountId: string; stopBackgroundWork?: boolean }) => {
    assert.equal(method, MOVE_RPC);
    calls.push({ stop: input.stopBackgroundWork === true });
    if (jobs.length > 0 && !input.stopBackgroundWork) return { outcome: "waiting", detail: "It moves once its background jobs end.", waitingFor: "background", backgroundWork: jobs, stopped: [] };
    f().zs.move(input.agentId, input.accountId, f().now + 1_000);
    const stopped = jobs.splice(0);
    return { outcome: "moved", detail: null, waitingFor: null, backgroundWork: [], stopped };
  };
  return { rpc, calls };
}
/** A at 92% resetting at `aResets`, B with room; both read at `at`. */
function heldOnA(zs: ZeroSub, at: number, aResets = T0 + 47 * MIN) {
  zs.read("claude-a", { at, fiveHour: 92, fiveResets: aResets, weekly: 60 });
  zs.read("claude-b", { at, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 40 });
}
async function heldWithJobs(t: Parameters<typeof fixture>[0], jobs: { kind: string; description: string | null; command: string | null }[] = [{ ...TEST_JOB }], opts: { aResets?: number; policy?: Partial<Policy> } = {}) {
  let f: Awaited<ReturnType<typeof fixture>>;
  const zerosub = zerosubWithJobs(() => f, jobs);
  f = await fixture(t, { native: true, policy: { thresholdPct: 90, ...opts.policy }, rpc: (m, i) => zerosub.rpc(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  heldOnA(f.zs, T0, opts.aResets);
  const tickAt = async (ms: number) => { f.at(ms); heldOnA(f.zs, ms, opts.aResets); await f.engine.tick(); };
  return { f, zerosub, tickAt, jobs };
}

test("held-background-work invariant: past the grace, with the reset further away, the guard stops the work and moves the session", async t => {
  const { f, zerosub, tickAt } = await heldWithJobs(t);
  await tickAt(T0);
  const [pause] = await f.pauses();
  assert.deepEqual(pause!.moveWait, { since: iso(T0), jobs: [TEST_JOB], plan: "move", at: iso(T0 + 10 * MIN) });
  assert.equal(heldLabel(pause!), HELD_LABELS.moving);
  assert.equal(moveWaitLine(pause!, T0, (at: string) => at), `Moves at ${iso(T0 + 10 * MIN)} unless its background job "Run the test suite" ends first`);
  await tickAt(T0 + 9 * MIN);
  assert.ok(zerosub.calls.every(c => !c.stop), "no job is stopped within the grace");
  await tickAt(T0 + 10 * MIN);
  assert.deepEqual(zerosub.calls.at(-1), { stop: true }, "at the grace's end ZeroSub is asked to stop the work and move it");
  assert.equal(f.zs.sessions.x, "claude-b");
  assert.equal(f.sent.length, 0);
  await tickAt(T0 + 10 * MIN + 30_000);
  assert.equal(f.sent.length, 1, "continued on B");
  assert.match(f.sent[0]!, /^Your previous turn was paused at the usage limit, and this session has since moved/);
  assert.match(f.sent[0]!, /stopped the background job it had running: "Run the test suite" \(shell\)\. Start again any you still need\./);
  assert.equal((await f.pauses())[0]!.phase, "resumed");
});

test("held-background-work: a job that ends within the grace moves the session without stopping anything", async t => {
  const { f, zerosub, tickAt, jobs } = await heldWithJobs(t);
  await tickAt(T0);
  await tickAt(T0 + 3 * MIN);
  jobs.splice(0); // The test run finished; ZeroSub's upkeep moves the session then.
  f.zs.move("x", "claude-b", T0 + 4 * MIN);
  await tickAt(T0 + 4 * MIN + 30_000);
  assert.ok(zerosub.calls.every(c => !c.stop));
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0]!, /stopped/);
});

test("held-background-work: when the account resets within the grace, the session waits for the reset and no job is stopped", async t => {
  const { f, zerosub, tickAt } = await heldWithJobs(t, undefined, { aResets: T0 + 15 * MIN });
  await tickAt(T0);
  const [pause] = await f.pauses();
  assert.deepEqual(pause!.moveWait, { since: iso(T0), jobs: [TEST_JOB], plan: "reset", at: iso(T0 + 15 * MIN) });
  assert.equal(heldLabel(pause!), HELD_LABELS.reset);
  assert.equal(moveWaitLine(pause!, T0, (at: string) => at), `Waits for the ${iso(T0 + 15 * MIN)} reset, so its background job "Run the test suite" keeps running`);
  await tickAt(T0 + 12 * MIN);
  assert.ok(zerosub.calls.every(c => !c.stop));
  assert.equal(f.zs.sessions.x, "claude-a");
});

test("held-background-work: work that only watches moves at once", async t => {
  const { f, zerosub, tickAt } = await heldWithJobs(t, [{ kind: "monitor", description: "Watch CI", command: null as string | null }]);
  await tickAt(T0);
  assert.equal((await f.pauses())[0]!.moveWait?.at, iso(T0));
  await tickAt(T0 + 15_000);
  assert.deepEqual(zerosub.calls.at(-1), { stop: true });
  assert.equal(f.zs.sessions.x, "claude-b");
});

test("held-background-work: never stopped for a pinned session, a protection override, the setting at 0, or automatic switching off", async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void> | void, Partial<Policy>?][] = [
    ["pinned", f => { f.zs.bindings.x = { accountId: "claude-a", source: "user", at: iso(T0 - HOUR) }; }],
    ["override", async f => { await f.engine.setProtection("x", true, "test"); }],
    ["setting", () => undefined, { stopBackgroundWorkAfterMinutes: 0 }],
    ["autoSwitch", () => undefined],
  ];
  for (const [why, arrange, policy] of cases) {
    const { f, zerosub, tickAt } = await heldWithJobs(t, undefined, { policy });
    await arrange(f);
    await tickAt(T0);
    if (why === "autoSwitch") f.zs.autoSwitch = false;
    else assert.equal((await f.pauses())[0]!.moveWait?.why, why, why);
    await tickAt(T0 + 15 * MIN);
    await tickAt(T0 + 30 * MIN);
    assert.ok(zerosub.calls.every(c => !c.stop), `${why}: nothing stopped`);
    assert.equal(f.zs.sessions.x, "claude-a", why);
  }
});

test("held-background-work: a closed or archived session is never moved or woken", async t => {
  for (const change of [(a: Agent) => { a.status = "closed"; }, (a: Agent) => { a.archivedAt = iso(T0 + MIN); }]) {
    const { f, zerosub, tickAt } = await heldWithJobs(t);
    await tickAt(T0);
    change(f.agent);
    await tickAt(T0 + 10 * MIN);
    await tickAt(T0 + 11 * MIN);
    assert.ok(zerosub.calls.every(c => !c.stop));
    assert.equal(f.sent.length, 0);
  }
});

test("held-background-work: Move now stops the work and moves the session at once", async t => {
  const { f, zerosub, tickAt } = await heldWithJobs(t);
  await tickAt(T0);
  const [pause] = await f.pauses();
  const result = await f.engine.moveNow("x", pause!.id);
  assert.equal(result.outcome, "moved");
  assert.match(result.detail, /^Moved to an account with room/);
  assert.deepEqual(zerosub.calls.at(-1), { stop: true });
  await tickAt(T0 + MIN);
  assert.match(f.sent[0]!, /"Run the test suite" \(shell\)/);
});

test("held-background-work: a ZeroSub without the option waits for the work, says so honestly, and Move now explains", async t => {
  let asked = 0;
  const f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: async (_m, input) => { asked++; assert.equal(input.stopBackgroundWork, undefined); return { outcome: "waiting", detail: "It moves once its turn and background jobs end." }; } });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  heldOnA(f.zs, T0);
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(pause!.moveWait?.why, "unsupported");
  assert.equal(heldLabel(pause!), HELD_LABELS.jobs);
  assert.equal(moveWaitLine(pause!, T0, (at: string) => at), "Moves to an account with room once its turn or background work ends");
  for (const at of [T0 + 10 * MIN, T0 + 20 * MIN]) { f.at(at); heldOnA(f.zs, at); await f.engine.tick(); }
  assert.ok(asked <= 3, "an older ZeroSub is asked once per grace at most");
  assert.equal(f.zs.sessions.x, "claude-a");
  const result = await f.engine.moveNow("x", pause!.id);
  assert.equal(result.outcome, "held");
  assert.match(result.detail, /^Not moved: the installed ZeroSub can't stop background work/);
});

test("held-background-work: the continuation names stopped jobs without their secrets", () => {
  const text = hold.continuationText(PolicySchema.parse({}), true, [{ kind: "shell", description: null, command: "DEPLOY_TOKEN=abc123 ./deploy.sh --password hunter2" }]);
  assert.doesNotMatch(text, /abc123|hunter2/);
  assert.match(text, /`DEPLOY_TOKEN=… \.\/deploy\.sh --password …` \(shell\)/);
  assert.equal(promptCard(text)?.kind, "guard-moved", "the chat card still reads it as a move");
});

// --------------------------------------------------------------------------- move-contract

// ZeroSub's reviewed move_before_limit (1.31.0+, fork 1.31.0-pace.16): `waiting` queues NOTHING, so the
// guard must ask again once the turn or the work ends; `pending` is a reload still in flight; `moved` only
// when the session runs on the target (`accountId`), else `refused` + `landed_elsewhere`; an unknown
// `reason` is a refusal not worth retrying. Invariant (`move-contract`): the guard asks again while it
// still wants the move, bounded by the answer, and never shows a move that landed elsewhere as moved.
const answer = (outcome: string, more: Record<string, unknown> = {}) =>
  ({ outcome, reason: null, retryable: false, accountId: "claude-a", detail: null, waitingFor: null, backgroundWork: [], stopped: [], ...more });
/** ZeroSub 1.31: answers from `replies` in order (the last repeats); `moves` lands the session on the target when it says moved. */
function zerosub131(f: () => { zs: ZeroSub; now: number }, replies: ((input: { agentId: string; accountId: string; stopBackgroundWork?: boolean }) => Record<string, unknown>)[]) {
  const calls: { at: number; stop: boolean }[] = [];
  const rpc = async (method: string, input: { agentId: string; accountId: string; stopBackgroundWork?: boolean }) => {
    assert.equal(method, MOVE_RPC);
    calls.push({ at: f().now, stop: input.stopBackgroundWork === true });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!(input);
    if (reply.outcome === "moved") f().zs.move(input.agentId, input.accountId, f().now + 1_000);
    return reply;
  };
  return { rpc, calls };
}
async function contractFixture(t: Parameters<typeof fixture>[0], replies: Parameters<typeof zerosub131>[1], opts: { idle?: boolean } = {}) {
  let f: Awaited<ReturnType<typeof fixture>>;
  const zerosub = zerosub131(() => f, replies);
  f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: (m, i) => zerosub.rpc(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  if (opts.idle) { f.agent.status = "idle"; f.agent.activeTurn = null; }
  const tickAt = async (ms: number) => { f.at(ms); heldOnA(f.zs, ms); await f.engine.tick(); };
  return { f, zerosub, tickAt };
}
const moved = (input: { accountId: string }) => answer("moved", { accountId: input.accountId });

test("move-contract invariant: a `waiting` for the turn queues nothing, so the guard asks again once the turn ended and it moves", async t => {
  const { f, zerosub, tickAt } = await contractFixture(t, [
    () => answer("waiting", { reason: "busy_turn", retryable: true, waitingFor: "turn", detail: "A turn is running." }),
    moved,
  ]);
  await tickAt(T0);
  assert.deepEqual(f.log.slice(0, 2), ["guard:interrupt", `rpc:zerosub:${MOVE_RPC}:{"agentId":"x","accountId":"claude-b"}`]);
  assert.equal(f.zs.sessions.x, "claude-a", "ZeroSub 1.31 queued nothing");
  await tickAt(T0 + 5_000);
  assert.equal(zerosub.calls.length, 1, "never sooner than TURN_ENDED_MS after the last ask");
  await tickAt(T0 + 15_000);
  assert.equal(zerosub.calls.length, 2, "the turn ended: asked again on the next pass, not a minute later");
  assert.equal(f.zs.sessions.x, "claude-b");
  await tickAt(T0 + 30_000);
  assert.equal(f.sent.length, 1, "continued on B");
  assert.match(f.sent[0]!, new RegExp(`^${MOVED_LEAD.replace(/[.]/g, "\\.")}`));
});

test("move-contract: a job that ends before the plan's time moves the session then (ZeroSub 1.31 doesn't do it on its own)", async t => {
  let jobsLeft = true;
  const { f, zerosub, tickAt } = await contractFixture(t, [
    (input) => jobsLeft && !input.stopBackgroundWork
      ? answer("waiting", { reason: "background_work", retryable: true, waitingFor: "background", backgroundWork: [TEST_JOB] })
      : moved(input),
  ]);
  await tickAt(T0);
  const [pause] = await f.pauses();
  assert.equal(pause!.moveWait?.plan, "move");
  assert.equal(moveWaitLine(pause!, T0, (at: string) => at), `Moves at ${iso(T0 + 10 * MIN)} unless its background job "Run the test suite" ends first`);
  await tickAt(T0 + 3 * MIN);
  jobsLeft = false; // The test run finished. ZeroSub 1.31 moves nothing by itself.
  await tickAt(T0 + 4 * MIN);
  assert.equal(f.zs.sessions.x, "claude-b", "asked again within ASK_AGAIN_MS of the job ending, as the line promised");
  assert.ok(zerosub.calls.every(c => !c.stop), "nothing stopped");
  await tickAt(T0 + 4 * MIN + 30_000);
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0]!, /stopped/);
});

test("move-contract: `pending` is a move in flight; the guard doesn't ask again meanwhile and continues once ZeroSub's state shows it landed", async t => {
  const { f, zerosub, tickAt } = await contractFixture(t, [() => answer("pending", { accountId: "claude-a" })]);
  await tickAt(T0);
  for (let at = T0 + 15_000; at <= T0 + 90_000; at += 15_000) await tickAt(at);
  assert.equal(zerosub.calls.length, 1, "in flight: not asked again within IN_FLIGHT_MS");
  assert.equal(f.sent.length, 0, "not continued before it landed");
  f.zs.move("x", "claude-b", T0 + 95_000); // The reload lands; ZeroSub's state.json says so.
  await tickAt(T0 + 105_000);
  assert.equal(f.sent.length, 1, "continued on B");
  assert.equal(zerosub.calls.length, 1);
});

test("move-contract: a move that landed on another account is never shown as moved, and that target isn't asked for again soon", async t => {
  const elsewhere = () => answer("moved", { accountId: "claude-main" }); // `accountId` isn't the target: landed_elsewhere.
  let f: Awaited<ReturnType<typeof fixture>>;
  const zerosub = zerosub131(() => f, [
    (input) => input.stopBackgroundWork ? elsewhere() : answer("waiting", { reason: "background_work", retryable: true, waitingFor: "background", backgroundWork: [TEST_JOB] }),
    (input) => input.stopBackgroundWork ? answer("refused", { reason: "landed_elsewhere", accountId: "claude-main" }) : elsewhere(),
  ]);
  f = await fixture(t, { native: true, policy: { thresholdPct: 90 }, rpc: (m, i) => zerosub.rpc(m, i) });
  f.engine.zerosubPluginId = async () => "zerosub";
  f.zs.sessions.x = "claude-a";
  heldOnA(f.zs, T0);
  await f.engine.tick();
  const [pause] = await f.pauses();
  const result = await f.engine.moveNow("x", pause!.id);
  assert.equal(result.outcome, "held");
  assert.match(result.detail, /another account than the one with room/);
  assert.equal(f.zs.sessions.x, "claude-a", "the stand-in moved nothing for a reply that isn't `moved` to the target");
  const asked = zerosub.calls.length;
  for (let at = T0 + 15_000; at < T0 + 9 * MIN; at += 15_000) { f.at(at); heldOnA(f.zs, at); await f.engine.tick(); }
  assert.equal(zerosub.calls.length, asked, "a final refusal to the same account isn't asked again within REFUSED_MS");
});

test("move-contract: an unknown reason is a refusal not worth retrying, whatever `retryable` says", async t => {
  const { zerosub, tickAt } = await contractFixture(t, [() => answer("refused", { reason: "some_new_rule", retryable: true, detail: "No." })]);
  for (let at = T0; at < T0 + 10 * MIN; at += 15_000) await tickAt(at);
  assert.equal(zerosub.calls.length, 1, "asked once in REFUSED_MS, not every minute");
  await tickAt(T0 + 10 * MIN + 15_000);
  assert.equal(zerosub.calls.length, 2, "bounded, not never: conditions change");
});

test("move-contract: an idle hold stays held while ZeroSub 1.31 says it isn't moving it", async t => {
  // Held idle (the grace ran out), then another account gets room: the switch-first path asks.
  const { f } = await contractFixture(t, [() => answer("refused", { reason: "switch_guard", retryable: true, detail: "Too many moves." })], { idle: true });
  f.zs.read("claude-a", { at: T0, fiveHour: 92, fiveResets: T0 + 47 * MIN, weekly: 60 });
  f.zs.read("claude-b", { at: T0, fiveHour: 100, fiveResets: T0 + 5 * HOUR, weekly: 40 }); // No room yet.
  await f.engine.tick();
  assert.deepEqual((await f.pauses()).map(p => [p.phase, p.idle]), [["waiting", true]]);
  f.at(T0 + MIN);
  heldOnA(f.zs, T0 + MIN); // B has room now.
  await f.engine.tick();
  assert.deepEqual((await f.pauses()).map(p => p.phase), ["waiting"], "switch_guard: not moving, so still held");
});

test("move-contract: replies are read one way, the reviewed contract and an older ZeroSub alike", () => {
  // The reviewed contract.
  assert.deepEqual(pick(readMoveReply(answer("moved", { accountId: "claude-b" }), "claude-b")), { outcome: "moved", reason: null, retryable: false, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("moved", { accountId: "claude-c" }), "claude-b")), { outcome: "refused", reason: "landed_elsewhere", retryable: false, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("pending"), "claude-b")), { outcome: "pending", reason: null, retryable: false, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("waiting", { reason: "busy_turn", retryable: true, waitingFor: "turn" }), "claude-b")), { outcome: "waiting", reason: "busy_turn", retryable: true, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("waiting", { reason: "rainy_day", retryable: true }), "claude-b")), { outcome: "refused", reason: "unknown", retryable: false, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("teleported"), "claude-b")), { outcome: "refused", reason: "unknown", retryable: false, reasons: true });
  assert.deepEqual(pick(readMoveReply(answer("refused", { reason: "user_pinned", retryable: true }), "claude-b")), { outcome: "refused", reason: "user_pinned", retryable: false, reasons: true });
  assert.deepEqual(readMoveReply(answer("refused", { reason: "landed_elsewhere", stopped: [TEST_JOB] }), "claude-b")!.stopped, [TEST_JOB], "stopped on every outcome");
  // ZeroSub 1.28.1-pace.15 (and pace.14): no reason, and its `waiting` queued the move.
  const pace15 = readMoveReply({ outcome: "waiting", detail: "It moves once its background work ends.", waitingFor: "background", backgroundWork: [TEST_JOB], stopped: [] }, "claude-b")!;
  assert.deepEqual(pick(pace15), { outcome: "waiting", reason: "background_work", retryable: true, reasons: false });
  assert.equal(pace15.accountId, null);
  assert.deepEqual(pick(readMoveReply({ outcome: "refused", detail: "It changed accounts too often just now.", waitingFor: null, backgroundWork: [], stopped: [] }, "claude-b")), { outcome: "refused", reason: null, retryable: true, reasons: false });
  // pace.13: outcome and detail only.
  const pace13 = readMoveReply({ outcome: "moved", detail: null }, "claude-b")!;
  assert.deepEqual(pick(pace13), { outcome: "moved", reason: null, retryable: true, reasons: false });
  assert.equal(pace13.waitingFor, undefined, "no `waitingFor`: a ZeroSub that can't stop work");
  assert.equal(readMoveReply(null, "claude-b"), null);
  // An older ZeroSub keeps today's cadence.
  const legacy = { at: T0, target: "claude-b", answer: pace15 };
  assert.equal(moveAskDue(legacy, { now: T0 + 30_000, target: "claude-b", turnRunning: false, legacyEvery: MIN }), false);
  assert.equal(moveAskDue(legacy, { now: T0 + MIN, target: "claude-b", turnRunning: false, legacyEvery: MIN }), true);
  assert.equal(moveAskDue(legacy, { now: T0 + 1, target: "claude-a", turnRunning: false, legacyEvery: MIN }), true, "another target is a new question");
  const moved = { at: T0, target: "claude-b", answer: readMoveReply({ outcome: "moved", reason: null, retryable: false, accountId: "claude-b" }, "claude-b") };
  assert.equal(moveAskDue(moved, { now: T0 + 200, target: "claude-c", turnRunning: false, legacyEvery: MIN }), false, "but not while a move is being applied");
  assert.equal(moveAskDue(moved, { now: T0 + 2 * MIN, target: "claude-c", turnRunning: false, legacyEvery: MIN }), true, "a later limit moves it again");
});
const pick = (a: ReturnType<typeof readMoveReply>) => a && { outcome: a.outcome, reason: a.reason, retryable: a.retryable, reasons: a.reasons };

// --------------------------------------------------------------------------- idle-jobs-run (Tom, 2026-12-16)

/**
 * The 2026-12-16 case, with invented ids and numbers: account A's weekly window at 100% (ZeroSub records the
 * limit until the weekly reset, a day out) while its 5-hour window has room; B has room. ZeroSub moved A's
 * idle sessions off it, except the two waiting on background jobs (a reload would end them). The guard held
 * those two after the grace and froze their whole process tree, jobs included: the jobs never ended, so
 * ZeroSub never moved them, and they sat frozen until a person pressed Move now hours later.
 */
const WEEKLY_RESET = T0 + 30 * HOUR;
function weeklyOutOnA(zs: ZeroSub, at = T0) {
  zs.read("claude-a", { at, fiveHour: 26, fiveResets: T0 + 40 * MIN, weekly: 100, weeklyResets: WEEKLY_RESET });
  zs.markLimited("claude-a", WEEKLY_RESET);
  zs.read("claude-b", { at, fiveHour: 6, fiveResets: T0 + 5 * HOUR, weekly: 30 });
}
async function idleWithJobs(t: Parameters<typeof fixture>[0], opts: Parameters<typeof fixture>[1] = {}) {
  const f = await fixture(t, { native: true, ...opts });
  f.zs.sessions.x = "claude-a";
  weeklyOutOnA(f.zs);
  f.agent.status = "idle"; f.agent.activeTurn = null;
  f.agent.backgroundWork = { count: 1, runningCount: 1 };
  const tickAt = async (ms: number) => { f.at(ms); weeklyOutOnA(f.zs, ms); await f.engine.tick(); };
  return { f, tickAt };
}

test("idle-jobs-run invariant: an idle session waiting on background jobs is never frozen; only its next turn is held, and it moves once they end", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  await tickAt(T0);
  assert.deepEqual(await f.pauses(), [], "ZeroSub's grace first");
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  const [pause] = await f.pauses();
  assert.deepEqual(f.native.calls.frozen, [], "its jobs (and the shell they run in) keep running");
  assert.equal(pause!.phase, "waiting");
  assert.equal(pause!.idle, true);
  assert.equal(pause!.suspension, undefined);
  assert.equal(pause!.jobsRun, true);
  assert.equal(pause!.roomElsewhere, true, "B has room: Move now is offered");
  // Item 5: the hold anchors on the 5-hour window ZeroSub's weekly limit shows full, and says which limit it is.
  assert.equal(pause!.windowId, "five_hour");
  assert.equal(pause!.limitWindow, "weekly");
  assert.equal(heldUntil(pause!), iso(WEEKLY_RESET));
  assert.equal(heldLine(pause!, (at) => at), `Held until ${iso(WEEKLY_RESET)}, account at its weekly limit · its background jobs keep running · another account has room: Move now moves it there`);
  for (let at = T0 + 5 * MIN; at <= T0 + 2 * HOUR; at += 30 * MIN) await tickAt(at);
  assert.deepEqual(f.native.calls.frozen, [], "never frozen later either");
  assert.deepEqual(f.log, [], "nothing interrupted, nothing sent");
  // The job ends; ZeroSub's own mover moves the idle session off A within its minute.
  f.agent.backgroundWork = { count: 0 };
  f.zs.move("x", "claude-b", T0 + 2 * HOUR + 20_000);
  await tickAt(T0 + 2 * HOUR + 30_000);
  const [ended] = await f.pauses();
  assert.equal(ended!.phase, "resumed", "the hold ends on B, long before A's weekly reset");
  assert.equal(ended!.note, ENDED_MOVED);
  assert.deepEqual(f.continuations(), [], "an idle hold has nothing to continue");
});

test("idle-jobs-run: the turn a finished job starts on the full account is stopped at once, and continues where ZeroSub moves it", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  const [pause] = await f.pauses();
  // Claude Code starts a turn when the job's result comes in.
  f.agent.backgroundWork = { count: 0 };
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "job-done" };
  await tickAt(T0 + 30 * MIN);
  assert.deepEqual(f.log, ["guard:interrupt"], "it doesn't run on A's limit");
  assert.equal((await f.pauses())[0]!.idle, undefined, "now there is work to continue");
  f.zs.move("x", "claude-b", T0 + 31 * MIN);
  await tickAt(T0 + 32 * MIN);
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`]);
  assert.ok(f.sent[0]!.startsWith(MOVED_LEAD), "it says it moved, not that the window reset");
});

test("idle-jobs-run: a hold frozen before this rule is thawed and kept in the foreground", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  delete f.agent.backgroundWork; // As the guard saw it before: no count read, so it froze.
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  assert.deepEqual(f.native.calls.frozen, [1234]);
  f.agent.backgroundWork = { count: 2, runningCount: 2 };
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS + 15_000);
  const [pause] = await f.pauses();
  assert.deepEqual(f.native.calls.released, [1234], "thawed");
  assert.equal(pause!.suspension, undefined);
  assert.equal(pause!.phase, "waiting", "still held: its next turn waits");
  assert.equal(pause!.jobsRun, true);
  assert.deepEqual(f.log, [], "an idle session has no turn to stop");
});

test("idle-jobs-run: native subagents still freeze, because they spend quota", async t => {
  const { f, tickAt } = await idleWithJobs(t, { subagents: () => true });
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  assert.deepEqual(f.native.calls.frozen, [1234]);
  assert.equal((await f.pauses())[0]!.jobsRun, undefined);
});

test("idle-jobs-run: with no account with room, or without ZeroSub, jobs still run and a running turn is held in the foreground", async t => {
  for (const status of ["idle", "running"] as const) {
    const f = await fixture(t, { native: true });
    f.zs.sessions.x = "claude-a";
    bothFull(f.zs);
    f.zs.sessions.x = "claude-a";
    if (status === "idle") { f.agent.status = "idle"; f.agent.activeTurn = null; }
    f.agent.backgroundWork = { count: 1 };
    await f.engine.tick();
    assert.deepEqual(f.native.calls.frozen, [], status);
    assert.deepEqual(f.log, status === "running" ? ["guard:interrupt"] : [], `${status}: a running turn is interrupted, never frozen`);
    assert.deepEqual((await f.pauses()).map(p => [p.phase, p.jobsRun]), [["waiting", true]]);
  }
  const f = await fixture(t, { native: true, zerosub: null, paseoPct: 100 });
  f.agent.status = "idle"; f.agent.activeTurn = null;
  f.agent.backgroundWork = { count: 1 };
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [], "without ZeroSub too");
});

test("idle-jobs-run: on a daemon without the count, the Stop hook's record says the turn ended with background tasks", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  delete f.agent.backgroundWork;
  f.engine.endedWithTasks = (id) => id === "x";
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  assert.deepEqual(f.native.calls.frozen, []);
  assert.equal((await f.pauses())[0]!.jobsRun, true);
});

test("idle-jobs-run: background work counts only while it runs; heartbeats never do", () => {
  assert.equal(waitsOnBackground({ backgroundWork: { count: 1 } }, false), true);
  assert.equal(waitsOnBackground({ backgroundWork: { count: 2, runningCount: 0 } }, true), false, "the daemon's count wins over the hook");
  assert.equal(waitsOnBackground({ backgroundWork: { count: 1, heartbeatCount: 1 } }, false), false);
  assert.equal(waitsOnBackground({}, true), true);
  assert.equal(waitsOnBackground({}, false), false);
});

// --------------------------------------------------------------------------- move-now-says-what-happened (Tom, 2026-12-16)

test("move-now-says-what-happened invariant: the 12-16 Move now on a frozen hold says it unfroze it and why it didn't move, then how the hold ended", async t => {
  // The live sequence: a frozen idle hold on A (weekly limit recorded), ZeroSub not answering the ask.
  const { f, tickAt } = await idleWithJobs(t);
  delete f.agent.backgroundWork;
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  const [pause] = await f.pauses();
  assert.ok(pause!.suspension, "frozen, as the old guard held it");
  f.engine.zerosubPluginId = async () => null; // ZeroSub doesn't answer.
  const first = await f.engine.moveNow("x", pause!.id, (at) => at);
  assert.equal(first.outcome, "held");
  assert.match(first.detail, /^Not moved: ZeroSub didn't answer\. Session Guard unfroze it, so its background jobs run again and only its next turn is held\./);
  assert.deepEqual(f.native.calls.released, [1234]);
  // ZeroSub's own mover then moves the thawed session, and the hold ends.
  f.zs.move("x", "claude-b", T0 + 3 * MIN);
  await tickAt(T0 + 3 * MIN + 10_000);
  const second = await f.engine.moveNow("x", pause!.id, (at) => at);
  assert.deepEqual(second, { outcome: "not-held", detail: `Session Guard isn't holding that session any more: its hold ended at ${iso(T0 + 3 * MIN + 10_000)}. ${ENDED_MOVED}` });
  assert.deepEqual(await f.engine.moveNow("nobody", "nothing"), { outcome: "not-held", detail: "Session Guard hasn't held that session, so there is nothing to move." });
});

test("move-now-says-what-happened: Move now asks ZeroSub even while it records the limit on the session's own account", async t => {
  const asked: unknown[] = [];
  let f: Awaited<ReturnType<typeof fixture>>;
  const rpc = async (_method: string, input: { agentId: string; accountId: string; stopBackgroundWork?: boolean }) => {
    asked.push(input);
    f.zs.move(input.agentId, input.accountId, f.now + 1_000);
    return { outcome: "moved", detail: null, waitingFor: null, backgroundWork: [], stopped: [TEST_JOB], retryable: false, accountId: input.accountId };
  };
  ({ f } = await idleWithJobs(t, { rpc }));
  f.engine.zerosubPluginId = async () => "zerosub";
  for (const at of [T0, T0 + ZEROSUB_MOVE_GRACE_MS, T0 + 10 * MIN]) { f.at(at); weeklyOutOnA(f.zs, at); await f.engine.tick(); }
  assert.deepEqual(asked, [], "ZeroSub moves a limited account's sessions itself: the guard doesn't ask unasked");
  const [pause] = await f.pauses();
  const result = await f.engine.moveNow("x", pause!.id);
  assert.equal(result.outcome, "moved");
  assert.deepEqual(asked, [{ agentId: "x", accountId: "claude-b", stopBackgroundWork: true }]);
});

test("hold-says-why: the line names the limit and what is still running", () => {
  const base = { windowId: "five_hour", anchorResetsAt: iso(T0 + HOUR) } as const;
  assert.equal(limitWord({ windowId: "five_hour" }), "session");
  assert.equal(limitWord({ windowId: "five_hour", limitWindow: "weekly" }), "weekly");
  assert.equal(limitWord({ windowId: "five_hour", limitWindow: "limit" }), "");
  assert.equal(heldLine(base, (at) => at), `Held until ${iso(T0 + HOUR)}, account at its session limit`);
  assert.equal(heldLine({ ...base, limitWindow: "limit", jobsRun: true }, (at) => at), `Held until ${iso(T0 + HOUR)}, account at its limit · its background jobs keep running`);
  assert.equal(heldLine({ windowId: "weekly", anchorResetsAt: null }, (at) => at), "Held, account at its weekly limit");
});

/**
 * Invariant (`hold-ends-accounted`): no hold ends without a recorded continue or a recorded reason, and every
 * session the guard stopped mid-task gets exactly one continue. The 2026-12-16 wave, with invented ids and
 * numbers: three sessions held at 100%; the guard thawed and interrupted the frozen turns when another account
 * got room, and Paseo reported each interrupted turn `completed`. The guard read that as "its work finished
 * before the interrupt", marked the holds idle, and let them go to ZeroSub's move with nothing to continue:
 * every one sat idle with its task half done until a person or another agent noticed.
 */
test("hold-ends-accounted invariant: a frozen turn the guard thawed and interrupted is never taken as finished, and continues once where it moved", async t => {
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.native.calls.frozen, [1234]);
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt"]);
  // Paseo reports the turn the guard just interrupted as completed.
  await f.engine.turnEnded("x", "t1", "completed");
  f.at(f.now + 5_000);
  await f.engine.tick();
  f.zs.move("x", "claude-b", f.now + 5_000);
  f.at(f.now + 15_000);
  await f.engine.tick();
  f.at(f.now + 60_000);
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(f.continuations().length, 1, "the interrupted task gets exactly one continue");
  assert.ok(f.sent[0]!.startsWith(MOVED_LEAD));
  assert.ok(pause!.idle !== true, "a turn the guard cut mid-task is not finished work");
});

test("hold-ends-accounted: a notification that arrives during a hold is interrupted, then named in the one continue after the move", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  const [pause] = await f.pauses();
  assert.equal(pause!.idle, true);
  // The job's completion notification starts a turn; the guard stops it at once, and Paseo says completed.
  f.agent.backgroundWork = { count: 0 };
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "note-1" }; f.agent.lastUserMessageAt = iso(T0 + 20 * MIN);
  await tickAt(T0 + 20 * MIN);
  assert.deepEqual(f.log, ["guard:interrupt"]);
  await f.engine.turnEnded("x", "note-1", "completed");
  f.zs.move("x", "claude-b", T0 + 31 * MIN);
  await tickAt(T0 + 32 * MIN);
  await tickAt(T0 + 33 * MIN);
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "the notification is not lost");
  assert.match(f.sent[0]!, /1 message reached this session while it was held/);
});

test("hold-ends-accounted: an idle hold let go to ZeroSub's move sends nothing and records why", async t => {
  const { f, tickAt } = await idleWithJobs(t);
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  f.agent.backgroundWork = { count: 0 };
  f.zs.move("x", "claude-b", T0 + 2 * HOUR + 20_000);
  await tickAt(T0 + 2 * HOUR + 30_000);
  await tickAt(T0 + 2 * HOUR + 90_000);
  const [ended] = await f.pauses();
  assert.deepEqual(f.continuations(), [], "nothing was running, so nothing is woken");
  assert.equal(ended!.followUp?.outcome, "skipped");
  assert.equal(ended!.followUp?.reason, "nothing-running");
});

test("hold-ends-accounted: a background job's end notification during a hold is replayed in the continuation", async t => {
  // The 2026-12-16 render case, with invented ids: a working turn with a background job running is held at the
  // limit; the job ends during the hold and its notification starts a turn, which the guard stops at once. The
  // continuation after the move must say a message arrived, or the agent goes back to waiting for a job that ended.
  const f = await fixture(t, { native: true });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  f.agent.backgroundWork = { count: 1, runningCount: 1 };
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.equal(pause!.idle, undefined);
  assert.equal(pause!.suspension, undefined, "its job keeps running: held in the foreground");
  assert.deepEqual(f.log, ["guard:interrupt"]);
  f.at(T0 + 20 * MIN);
  f.agent.backgroundWork = { count: 0 };
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "job-end" }; f.agent.lastUserMessageAt = iso(T0 + 20 * MIN);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt", "guard:interrupt"], "the notification's turn doesn't run on the full account");
  await f.engine.turnEnded("x", "job-end", "completed");
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  f.zs.move("x", "claude-b", f.now + 5_000);
  f.at(f.now + 15_000);
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`]);
  assert.match(f.sent[0]!, /1 message reached this session while it was held; Session Guard stopped the turn it started, so read it above and act on it now\./);
  assert.equal((await f.pauses())[0]!.heldMessages, 1);
});

/**
 * Invariant (`a-guard-hold-always-hands-back`): a hold that stopped a turn ends in exactly one continuation, whatever
 * ends it, a ZeroSub move the guard didn't ask for included; or, when it can't send one, the stop is reported in
 * Follow-up's Needs you. Root cause it fixes (2026-12-16, invented ids and times here): ZeroSub reopened held sessions
 * on another account by its own mover, or more than five minutes after the guard asked; Paseo lists a session it
 * reopens as closed for a moment, the guard took that for a person's close and ended the hold with nothing sent.
 */
async function heldMidTask(t: { after(fn: () => Promise<void>): void }, policy: Partial<Policy> = {}) {
  const f = await fixture(t, { policy });
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.deepEqual(f.log, ["guard:interrupt"], "held mid-task");
  return f;
}
/** ZeroSub reopens the session on B: Paseo lists it closed, then idle again on the new account. */
function zerosubReopens(f: Awaited<ReturnType<typeof fixture>>, at: number) {
  f.zs.read("claude-b", { at: at - MIN, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  f.zs.move("x", "claude-b", at);
  f.agent.status = "closed"; f.agent.activeTurn = null;
}

test("a-guard-hold-always-hands-back: a move by ZeroSub's own mover, never asked for, gets one moved continuation once the session is idle", async t => {
  const f = await heldMidTask(t);
  const [pause] = await f.pauses();
  // The guard never saw B with room: ZeroSub read it and moved the session in between two passes.
  zerosubReopens(f, T0 + 40 * MIN);
  f.at(T0 + 40 * MIN + 10_000);
  await f.engine.tick();
  assert.equal((await f.pauses())[0]!.phase, "waiting", "a reopen is not a person's close: the hold waits for it");
  f.agent.status = "idle";
  f.at(T0 + 41 * MIN);
  await f.engine.tick();
  await f.engine.tick();
  f.at(T0 + 50 * MIN);
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "exactly one continuation, never a second");
  assert.ok(f.sent[0]!.startsWith(MOVED_LEAD), "it says the session moved");
  const [ended] = await f.pauses();
  assert.deepEqual([ended!.followUp?.outcome, ended!.followUp?.reason], ["sent", "moved"]);
});

test("a-guard-hold-always-hands-back: a move that lands more than five minutes after the guard asked still hands back", async t => {
  const f = await heldMidTask(t);
  const [pause] = await f.pauses();
  f.at(T0 + 3 * HOUR + MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 0, fiveResets: T0 + 8 * HOUR });
  await f.engine.tick();
  f.at(f.now + ZEROSUB_MOVE_GRACE_MS);
  await f.engine.tick();
  zerosubReopens(f, f.now + 9 * MIN);
  f.at(f.now + 9 * MIN + 10_000);
  await f.engine.tick();
  assert.equal((await f.pauses())[0]!.phase, "waiting");
  f.agent.status = "idle";
  f.at(f.now + 30_000);
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`]);
  assert.ok(f.sent[0]!.startsWith(MOVED_LEAD));
});

test("a-guard-hold-always-hands-back: a moved session that never reopens ends as a stop Needs you shows, never silently", async t => {
  const f = await heldMidTask(t);
  zerosubReopens(f, T0 + 40 * MIN);
  f.at(T0 + 40 * MIN + 10_000);
  await f.engine.tick();
  f.at(T0 + 40 * MIN + 11 * MIN);
  await f.engine.tick();
  const [ended] = await f.pauses();
  assert.equal(ended!.phase, "cancelled");
  assert.equal(f.continuations().length, 0, "a session that stays closed is never opened by the guard");
  assert.equal(ended!.unattended, true);
  const items = guardAttentionItems([ended!]);
  assert.equal(items.length, 1, "the stop goes to Needs you");
  assert.equal(items[0]!.agentId, "x");
  // Once the agent runs again (a person or another agent picked it up), the item goes.
  f.agent.status = "running"; f.agent.activeTurn = { turnId: "picked-up" }; f.agent.lastUserMessageAt = iso(f.now + 1);
  f.at(f.now + MIN);
  await f.engine.tick();
  assert.equal(guardAttentionItems(await f.pauses()).length, 0);
});

test("a-guard-hold-always-hands-back: a person's choice and an idle hold never become a Needs you item", async t => {
  const f = await heldMidTask(t);
  await f.engine.dismissPause("x", (await f.pauses())[0]!.id);
  const [dismissed] = await f.pauses();
  assert.equal(dismissed!.phase, "cancelled");
  assert.equal(guardAttentionItems([dismissed!]).length, 0, "Dismiss is a person's choice: they continue it");
  const { f: g, tickAt } = await idleWithJobs(t);
  await tickAt(T0);
  await tickAt(T0 + ZEROSUB_MOVE_GRACE_MS);
  g.agent.status = "closed";
  await tickAt(T0 + 20 * MIN);
  const [idle] = await g.pauses();
  assert.equal(idle!.phase, "cancelled");
  assert.equal(guardAttentionItems([idle!]).length, 0, "nothing was running, so nothing needs a look");
});

test("a-guard-hold-always-hands-back: with handBackAfterMove off, a reopened session ends as before (kill switch)", async t => {
  const f = await heldMidTask(t, { handBackAfterMove: false } as Partial<Policy>);
  zerosubReopens(f, T0 + 40 * MIN);
  f.at(T0 + 40 * MIN + 10_000);
  await f.engine.tick();
  const [ended] = await f.pauses();
  assert.equal(ended!.phase, "cancelled");
  assert.equal(ended!.followUp?.reason, "closed");
  assert.equal(ended!.unattended, undefined);
  f.agent.status = "idle";
  f.at(T0 + 41 * MIN);
  await f.engine.tick();
  assert.equal(f.continuations().length, 0);
});

// --------------------------------------------------------------------------- closed-hold-reopens-with-room

/** A running session held with every account full, then closed by Paseo's idle collector an hour in. */
async function closedHold(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t);
  f.zs.sessions.x = "claude-a";
  bothFull(f.zs);
  await f.engine.tick();
  assert.equal((await f.pauses())[0]!.phase, "waiting");
  f.agent.status = "closed"; f.agent.activeTurn = null; f.agent.updatedAt = iso(T0);
  delete f.zs.sessions.x; // ZeroSub keeps no session record for a closed agent: it reads as on Main.
  f.at(T0 + 61 * MIN);
  await f.engine.tick();
  const kept = (await f.pauses())[0]!;
  assert.deepEqual([kept.phase, kept.closedOnRestart], ["waiting", true]);
  return f;
}

test("closed-hold-reopens-with-room invariant: a closed hold continues once another account has room, long before its own reset", async t => {
  const f = await closedHold(t);
  f.at(T0 + 90 * MIN);
  f.zs.read("claude-b", { at: f.now, fiveHour: 10, fiveResets: T0 + 6 * HOUR });
  await f.engine.tick();
  await f.engine.tick();
  const [pause] = await f.pauses();
  assert.deepEqual(f.continuations(), [`guard:continue:smart-session-${pause!.id}`], "reopened once; ZeroSub opens it where there is room");
  assert.equal(pause!.phase, "resumed");
});

test("closed-hold-reopens-with-room: no account with room, a pin, or switching off keeps the closed hold", async t => {
  for (const why of ["no room", "pinned", "autoSwitch off"] as const) {
    const f = await closedHold(t);
    f.at(T0 + 90 * MIN);
    if (why !== "no room") f.zs.read("claude-b", { at: f.now, fiveHour: 10, fiveResets: T0 + 6 * HOUR });
    if (why === "pinned") f.zs.bindings.x = { accountId: "claude-a", source: "user", at: iso(T0) };
    if (why === "autoSwitch off") f.zs.autoSwitch = false;
    await f.engine.tick();
    await f.engine.tick();
    assert.deepEqual(f.continuations(), [], why);
    assert.equal((await f.pauses())[0]!.phase, "waiting", why);
  }
});
