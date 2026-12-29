/**
 * Invariant (`never-stuck-full`): an agent whose turn failed because its conversation is full is compacted at once, by
 * itself, then hears every message it refused, once each, in order, from whoever wrote it. If that can't be done, the
 * person is told once.
 *
 * Root cause (2026-12-23): an agent sat for hours with every message to it failing on "Prompt is too long". It had asked
 * three times to be compacted; each request was dropped after 6 hours and nobody heard. These run the real tick, queue
 * and recovery against real files and a made-up Paseo: one agent whose chat fills up, and a `/compact` that empties it.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

import { ownMessageId } from "./server/message-id.ts";
import type { AgentRow, DaemonClient } from "./server/daemon.ts";
import { compactOutcome, conversationFull, DROPPED_NOTICE, FULL_LIMIT, fullFailure, handlesProvider, planFull, resentText, type TimelineEntry } from "./shared/full.ts";
import { LOST_CAP_MS, type CompactionRequest } from "./shared/governor.ts";

const dir = mkdtempSync(join(tmpdir(), "full-"));
process.env.PASEO_HOME = dir;
const data = join(dir, "plugin-data", "smart-session");
mkdirSync(data, { recursive: true });

const { flush, resetTick } = await import("./server/compaction-tick.ts");
const { queue } = await import("./server/compaction-queue.ts");
const { chatNotice, followUp, observeFull, readCompactOutcome, readFreed, readPlan, recoverFull, resend } = await import("./server/full.ts");
const { clearSettingsCache, writeSettings } = await import("./server/settings.ts");

const FULL = "Prompt is too long";
const AGENT = "agent-full";
type Sent = { text: string; id: string; from?: string };

/** A made-up Paseo. `compact`: what a /compact does here. "silent": the turn ends and nothing was compacted. */
function paseo(o: { compact?: "works" | "fails" | "silent" | "throws" | "cancelled"; provider?: string; status?: AgentRow["status"] } = {}) {
  const rows: TimelineEntry[] = [];
  const sent: Sent[] = [];
  const seen = new Set<string>();
  const world = { compact: o.compact ?? "works", full: false, listed: true, refuseSends: false };
  let status: AgentRow["status"] = o.status ?? "idle";
  let lastError: string | null = null;
  let updatedAt = new Date().toISOString();
  const row = (item: TimelineEntry["item"]) => rows.push({ timestamp: new Date().toISOString(), item });
  const say = (text: string) => row({ type: "assistant_message", text });
  const receive = (text: string, id: string, from?: string) => {
    if (seen.has(id)) return; // Paseo delivers one id once.
    seen.add(id);
    updatedAt = new Date().toISOString();
    if (from === undefined) row({ type: "user_message", text, messageId: id });
    else row({ type: "tool_call", callId: `paseo-agent-message:${id}`, agentMessage: { event: "message", text: `${text}\n<paseo-message from="${from}"/>`, sender: { id: from, serverId: "srv" } } });
    if (text.startsWith("/compact")) {
      if ((o.provider ?? "claude") === "codex") { if (world.compact === "works") { world.full = false; row({ type: "compaction", status: "completed" }); } return; } // Outside any turn: the status stays.
      status = "idle";
      if (world.compact === "works") {
        world.full = false;
        lastError = null;
        row({ type: "compaction", status: "completed" });
        for (const event of ["SessionStart", "PostCompact"]) appendFileSync(join(data, "compaction-events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event, agentId: AGENT, trigger: "manual" })}\n`);
      } else if (world.compact === "fails") { status = "error"; lastError = FULL; say(`[System Error] ${FULL}\n\ncode: invalid_request`); }
      return;
    }
    if (world.full) { status = "error"; lastError = FULL; say(`[System Error] ${FULL}\n\ncode: invalid_request`); return; }
    status = "idle";
    lastError = null;
    say(`Did: ${text}`);
  };
  const client = {
    fetchAgentTimeline: async () => ({ entries: rows }),
    sendMessage: async (agentId: string, text: string, options?: { messageId?: string; sourceAgentId?: string }) => {
      assert.equal(agentId, AGENT);
      if (world.refuseSends) throw new Error("daemon away");
      const id = options?.messageId ?? `auto-${sent.length}`;
      if (!seen.has(id)) sent.push({ text, id, ...(options?.sourceAgentId === undefined ? {} : { from: options.sourceAgentId }) });
      receive(text, id, options?.sourceAgentId);
    },
  } as unknown as DaemonClient;
  const agent = () => ({ id: AGENT, provider: o.provider ?? "claude", status, lastError, updatedAt, usedTokens: null, maxTokens: 200_000, labels: {}, archivedAt: null }) as unknown as AgentRow;
  const io = {
    withDaemon: <T,>(work: (c: DaemonClient) => Promise<T>) => work(client),
    readAgents: async () => (world.listed ? [agent()] : []),
    sendToAgent: async (c: DaemonClient, agentId: string, text: string, options?: { messageId?: string }) => {
      if (world.compact === "throws") throw new Error("Paseo refused it");
      await c.sendMessage(agentId, text, { ...options, messageId: ownMessageId(options?.messageId) });
    },
    daemonVersion: () => "0.22.4",
    readPlan, readCompactOutcome, readFreed, resend,
  };
  return {
    world, sent, rows, client, agent, io, say, receive,
    /** A chat that fills up: work, then three refused messages, the second from another agent. */
    fill() {
      receive("Draw the harbour.", "m0");
      world.full = true;
      receive("Add the night boat.", "m1");
      receive("The tides changed on pier 7.", "m2", "agent-tides");
      receive("And the winter hours.", "m3");
    },
    tick: () => flush(io),
    recover: () => recoverFull(client, agent()),
  };
}

const REFUSED: Sent[] = [
  { text: "Add the night boat.", id: "m1" },
  { text: "The tides changed on pier 7.", id: "m2", from: "agent-tides" },
  { text: "And the winter hours.", id: "m3" },
];
/** What went out besides the /compact and the continuation, with its original id. */
const again = (sent: Sent[], rowId: string) => sent.filter((m) => m.id.startsWith("smart-session-resend-")).map((m) => ({ ...m, id: m.id.replace(`smart-session-resend-${rowId}-`, "") }));
const compacts = (sent: Sent[]) => sent.filter((m) => m.text.startsWith("/compact")).length;
const file = () => JSON.parse(readFileSync(join(data, "compactions.json"), "utf8")) as { handlesFull?: boolean; handlesFullFor?: string[]; items: CompactionRequest[] };
const stashes = () => (existsSync(join(data, "resend")) ? readdirSync(join(data, "resend")) : []);

const notices: { agentId: string; id: string; text: string }[] = [];
test.beforeEach(() => {
  resetTick();
  clearSettingsCache();
  notices.length = 0;
  rmSync(join(data, "resend"), { recursive: true, force: true });
  followUp.ask = async () => ({ status: "absent", reason: "not-installed" });
  chatNotice.write = async (agentId, id, text) => { notices.push({ agentId, id, text }); };
  writeFileSync(join(data, "compactions.json"), JSON.stringify({ version: 1, items: [] }), "utf8");
  writeFileSync(join(data, "compaction-events.jsonl"), "", "utf8");
});

test("the providers' own words for a full conversation, the same ones Follow-up knows", () => {
  for (const m of [FULL, "API Error: 400 prompt is too long: 212411 tokens > 200000 maximum", "prompt_too_long", "Input is too long for requested model.",
    "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.", "Your input exceeds the context window of this model. Please adjust your input and try again.",
    "This model's maximum context length is 128,000 tokens. However, your messages resulted in 130112 tokens.", "context_length_exceeded", "The input token count (1100000) exceeds the maximum number of tokens allowed (1048576).",
    "input length and `max_tokens` exceed context limit: 199000 + 8000 > 200000"]) assert.equal(conversationFull(m), true, m);
  assert.equal(conversationFull("Turn failed", "contextWindowExceeded"), true, "Codex's code alone");
  for (const m of ["You've hit your usage limit.", "Claude AI usage limit reached|1766230000", "API error 529 · overloaded_error", "Rate limit reached for tokens per minute", "Claude's response exceeded the 32000 output token maximum", "File name too long", "The context window opened", ""]) assert.equal(conversationFull(m), false, m);
});

test("both base providers, and custom ones built on them", () => {
  for (const p of ["claude", "codex", "claude-acme"]) assert.equal(handlesProvider(p), true, p);
  for (const p of ["opencode", "claudette", "pi"]) assert.equal(handlesProvider(p), false, p);
});

test("a full conversation is compacted by itself, then hears what it refused: once each, in order, from its sender", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  assert.equal(row?.origin, "full");
  assert.deepEqual(row?.resend, ["m1", "m2", "m3"]);
  assert.equal(statSync(join(data, "resend", `${row!.id}.json`)).mode & 0o777, 0o600, "the texts are the owner's only");
  assert.equal(await w.recover(), null, "one at a time");
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(compacts(w.sent), 1);
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
  assert.equal(w.sent[0]!.text.startsWith("/compact"), true, "the /compact first");
  assert.equal(w.sent.length, 4, "and nothing else: the messages are what it carries on with");
  const [done] = file().items;
  assert.notEqual(done!.confirmedAt, null);
  assert.notEqual(done!.resentAt, undefined);
  assert.deepEqual(done!.resend, ["m1", "m2", "m3"], "the original ids stay, for Follow-up");
  assert.deepEqual(stashes(), [], "their texts are not kept");
  assert.equal(notices.length, 0);
});

test("gone-agents-are-left-alone: refused messages never go to an agent archived meanwhile, which would unarchive it", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  w.world.refuseSends = false;
  await w.tick(); // The /compact.
  w.world.refuseSends = true;
  await w.tick(); // Compacted; the messages could not go out yet.
  assert.notEqual(file().items[0]!.confirmedAt, null);
  w.world.refuseSends = false;
  w.world.listed = false; // Archived: Paseo no longer lists it.
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id), [], "nothing is sent to it");
  w.world.listed = true; // Only a restart that listed it late, or unarchived.
  await w.tick();
  assert.deepEqual(again(w.sent, row!.id), REFUSED, "still owed once it is back");
});

test("Codex has no hooks: its compaction is read from the timeline", async () => {
  const w = paseo({ provider: "codex" });
  w.fill();
  const row = await w.recover();
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(compacts(w.sent), 1);
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
});

test("a message that arrives between the failure and the /compact is not lost", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  w.receive("One more pier.", "m4");
  for (let i = 0; i < 4; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id).map((m) => m.id), ["m1", "m2", "m3", "m4"]);
});

test("a crash between two sends repeats none and loses none", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  await w.tick();
  const send = w.client.sendMessage.bind(w.client);
  let left = 1;
  w.client.sendMessage = async (...args) => { if (left-- <= 0) throw new Error("daemon away"); return send(...args); };
  await w.tick();
  assert.equal(again(w.sent, row!.id).length, 1);
  w.client.sendMessage = send;
  resetTick(); // The worker restarted.
  await w.tick();
  await w.tick();
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
});

test("someone else compacted it first: nothing of ours goes out, and it reads as done", async () => {
  const w = paseo();
  w.fill();
  await w.recover();
  w.receive("/compact", "theirs");
  await w.tick();
  await w.tick();
  assert.deepEqual(w.sent, []);
  const [row] = file().items;
  assert.equal(row!.state, "sent");
  assert.notEqual(row!.confirmedAt, null);
  assert.deepEqual(row!.resend, []);
  assert.equal(await w.recover(), null, "and it isn't full any more");
});

for (const provider of ["claude", "codex"]) test(`the turn that filled it is carried on, not its message again (${provider})`, async () => {
  const w = paseo({ provider });
  w.receive("Draw the harbour.", "m0");
  w.rows.push({ timestamp: new Date().toISOString(), item: { type: "user_message", text: "Survey every pier.", messageId: "m1" } });
  w.say("Pier 1 is done.");
  w.say(`[System Error] ${FULL}`);
  w.world.full = true;
  w.receive("And the winter hours.", "m2");
  const row = await w.recover();
  assert.deepEqual(row?.resend, ["m2"], "Survey was under way");
  assert.equal(row?.continueAfterCompaction, true);
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(w.sent.length, 3);
  assert.equal(w.sent[1]!.text.startsWith("/compact"), false, "the continuation");
  assert.equal(again(w.sent, row!.id)[0]!.id, "m2", "then the refused message");
  assert.equal(w.sent[2]!.text, "And the winter hours.");
});

for (const [compact, says] of [["fails", /Prompt is too long/], ["throws", /Paseo refused it/]] as const) {
  test(`a /compact that ${compact} is said once`, async () => {
    const w = paseo({ compact });
    w.fill();
    await w.recover();
    for (let i = 0; i < 4; i++) await w.tick();
    const [row] = file().items;
    assert.equal(row!.state, "failed");
    assert.match(row!.error ?? "", says);
    assert.equal(again(w.sent, row!.id).length, 0, "nothing more is sent into a full conversation");
    assert.equal(notices.length, 1);
  });
}

for (const [name, answer, said] of [
  ["a Follow-up with the card says it", { status: "ok", value: { card: true, compactIds: [] } }, 0],
  ["a Follow-up that shows no card for this agent does not, so the chat does", { status: "ok", value: { card: false, compactIds: [] } }, 1],
  ["a Follow-up from before the card: the chat says it", { status: "absent", reason: "no-method" }, 1],
  ["a Follow-up that can't be asked: the chat says it", { status: "unknown", reason: "timeout", message: "slow" }, 1],
] as const) {
  test(name, async () => {
    followUp.ask = async () => answer;
    const w = paseo({ compact: "fails" });
    w.fill();
    await w.recover();
    for (let i = 0; i < 4; i++) await w.tick();
    assert.equal(file().items[0]!.state, "failed");
    assert.equal(notices.length, said);
  });
}

for (const reading of ["readPlan", "readCompactOutcome"] as const) {
  test(`one agent whose timeline can't be read holds up nobody else, and is given up (${reading})`, async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T09:00:00Z") });
    try {
      const w = paseo({ compact: "silent" });
      w.fill();
      mock.timers.tick(1_000);
      await w.recover();
      if (reading === "readCompactOutcome") await w.tick();
      const others: string[] = [];
      const send = w.io.sendToAgent;
      const io = {
        ...w.io,
        [reading]: async () => { throw new Error("timeline too big"); },
        readAgents: async () => [w.agent(), { ...w.agent(), id: "agent-other", status: "idle", lastError: null } as AgentRow],
        sendToAgent: async (...args: Parameters<typeof send>) => { if (args[1] === "agent-other") others.push(args[2]); else await send(...args); },
      };
      await queue.add({ agentId: "agent-other", reason: "Done.", statePath: null, continueAfterCompaction: false, continuationMessage: null });
      await flush(io);
      assert.equal(others.length, 1, "the row after it went out");
      assert.notEqual(file().items[0]!.state, "failed", "not at the first hiccup");
      mock.timers.tick(6 * 60_000);
      await flush(io);
      assert.equal(file().items[0]!.state, "failed");
      assert.match(file().items[0]!.error ?? "", /could not be read/);
      assert.equal(notices.length, 1);
    } finally {
      mock.timers.reset();
    }
  });
}

test("a missing or unreadable file of refused messages is said, never recorded as sent", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  await w.tick();
  writeFileSync(join(data, "resend", `${row!.id}.json`), "{ not json", "utf8");
  await w.tick();
  await w.tick();
  assert.equal(again(w.sent, row!.id).length, 0);
  assert.equal(file().items[0]!.state, "failed");
  assert.equal(file().items[0]!.resentAt, undefined);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /the 3 messages it had refused could not be sent again/);
});

for (const provider of ["claude", "codex"]) {
  test(`after a failure, a person's own /compact that works sends the refused messages too (${provider})`, async () => {
    const w = paseo({ provider, compact: provider === "claude" ? "fails" : "throws" });
    w.fill();
    const row = await w.recover();
    for (let i = 0; i < 3; i++) await w.tick();
    assert.equal(file().items[0]!.state, "failed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    w.world.compact = "works";
    w.receive("/compact", "theirs");
    for (let i = 0; i < 3; i++) await w.tick();
    assert.deepEqual(again(w.sent, row!.id), REFUSED);
    assert.equal(file().items[0]!.state, "sent");
    assert.equal(file().items[0]!.error, null);
    assert.deepEqual(stashes(), []);
  });
}

test("after a failure, Follow-up's own /compact: Follow-up sends them, not us", async () => {
  followUp.ask = async () => ({ status: "ok", value: { card: true, compactIds: ["fu-compact"] } });
  const w = paseo({ compact: "fails" });
  w.fill();
  const row = await w.recover();
  for (let i = 0; i < 3; i++) await w.tick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  w.world.compact = "works";
  w.receive("/compact", "fu-compact");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id), []);
  assert.equal(file().items[0]!.state, "sent");
});

test("whose /compact it was can't be asked: asked again, then said, never sent on a guess", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T09:00:00Z") });
  try {
    const w = paseo({ compact: "fails" });
    w.fill();
    mock.timers.tick(1_000);
    const row = await w.recover();
    for (let i = 0; i < 3; i++) await w.tick();
    notices.length = 0;
    mock.timers.tick(1_000);
    w.world.compact = "works";
    w.receive("/compact", "theirs");
    followUp.ask = async () => ({ status: "unknown", reason: "timeout", message: "slow" });
    await w.tick();
    assert.deepEqual(again(w.sent, row!.id), []);
    followUp.ask = async () => { throw new Error("away"); };
    await w.tick();
    assert.deepEqual(again(w.sent, row!.id), []);
    mock.timers.tick(61 * 60_000);
    await w.tick();
    await w.tick();
    assert.deepEqual(again(w.sent, row!.id), []);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /could not be sent again/);
  } finally {
    mock.timers.reset();
  }
});

test("after a failure and a working /compact, a message its author sent again is not sent twice", async () => {
  const w = paseo({ compact: "fails" });
  w.fill();
  const row = await w.recover();
  for (let i = 0; i < 3; i++) await w.tick();
  await new Promise((resolve) => setTimeout(resolve, 5));
  w.world.compact = "works";
  w.receive("/compact", "theirs");
  w.receive("Add the night boat.", "m1-by-hand");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id), REFUSED.slice(1));
});

// `a-refused-message-reaches-once` (2026-12-25): somebody types a refused message again before the conversation is freed.
for (const how of ["ours", "theirs"] as const) test(`a-refused-message-reaches-once: typed again while the conversation is still full, it goes out once (${how === "ours" ? "our" : "somebody's"} /compact works)`, async () => {
  const w = paseo({ compact: how === "ours" ? "works" : "fails" });
  w.fill();
  if (how === "ours") w.receive("Add the night boat.", "m1-by-hand");
  const row = await w.recover();
  for (let i = 0; i < 3; i++) await w.tick();
  if (how === "theirs") {
    await new Promise((resolve) => setTimeout(resolve, 5));
    w.receive("Add the night boat.", "m1-by-hand");
    w.world.compact = "works";
    w.receive("/compact", "theirs");
    for (let i = 0; i < 3; i++) await w.tick();
  }
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
  assert.deepEqual(notices.filter((notice) => /could not be sent again/.test(notice.text)), []);
});
test("a-refused-message-reaches-once: typed again after the compaction, before ours went out", async () => {
  const w = paseo();
  w.fill();
  const row = await w.recover();
  await w.tick(); // The /compact.
  w.world.refuseSends = true;
  await w.tick(); // Compacted; the messages could not go out yet.
  await new Promise((resolve) => setTimeout(resolve, 5));
  w.receive("Add the night boat.", "m1-by-hand");
  w.receive("And the winter hours.", "other-agent", "agent-winter");
  w.world.refuseSends = false;
  for (let i = 0; i < 2; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id), REFUSED.slice(1), "the same words from somebody else are another message");
  assert.deepEqual(stashes(), []);
});
test("a-refused-message-reaches-once: a row from before, that kept both, sends one and says nothing is lost", async () => {
  const w = paseo({ compact: "fails" });
  w.fill();
  const row = await w.recover();
  for (let i = 0; i < 3; i++) await w.tick();
  const twice = [{ id: "m1", text: "Add the night boat.", from: null, fromServer: null, images: 0 }, { id: "m1-by-hand", text: "Add the night boat.", from: null, fromServer: null, images: 0 }];
  writeFileSync(join(data, "resend", `${row!.id}.json`), JSON.stringify(twice));
  await queue.update(row!.id, { resend: ["m1", "m1-by-hand"] });
  await new Promise((resolve) => setTimeout(resolve, 5));
  w.world.compact = "works";
  w.receive("/compact", "theirs");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id).filter((m) => m.text === "Add the night boat.").map((m) => m.id), ["m1"]);
  assert.deepEqual(notices.filter((notice) => /could not be sent again/.test(notice.text)), []);
});

/** Root cause (2026-12-23, seen with Follow-up beside it): the messages came while the failing /compact was still being judged, so its row owed none. */
for (const limit of [false, true]) test(`messages refused after ours went out are sent again too, once somebody's /compact works${limit ? " (past the hourly limit)" : ""}`, async () => {
  const w = paseo({ compact: "fails" });
  w.receive("Draw the harbour.", "m0");
  w.world.full = true;
  w.say("Pier 1 is done.");
  w.say(`[System Error] ${FULL}`);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  if (limit) for (let i = 1; i < FULL_LIMIT; i++) await queue.update((await queue.add({ agentId: AGENT, reason: "Full.", statePath: null, continueAfterCompaction: false, continuationMessage: null, origin: "full", resend: [] })).request.id, { state: "sent", settledAt: new Date().toISOString(), confirmedAt: new Date().toISOString() });
  const row = await w.recover();
  assert.deepEqual(row?.resend, []);
  await w.tick();
  if (!limit) {
    w.receive("Add the night boat.", "m1");
    w.receive("The tides changed on pier 7.", "m2", "agent-tides");
    w.receive("And the winter hours.", "m3");
  }
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(file().items.at(-1)!.state, "failed");
  await pause();
  if (limit) {
    w.receive("Add the night boat.", "m1");
    w.receive("The tides changed on pier 7.", "m2", "agent-tides");
    w.receive("And the winter hours.", "m3");
    assert.equal(await w.recover(), null, "no more tries this hour");
    await pause();
  }
  w.world.compact = "works";
  w.receive("/compact", "theirs");
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
  assert.equal(file().items.at(-1)!.state, "sent");
});

test("after a failure that refused nobody's message, a working /compact just ends it", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T09:00:00Z") });
  try {
    const w = paseo({ compact: "fails" });
    w.receive("Draw the harbour.", "m0");
    w.world.full = true;
    w.say("Pier 1 is done.");
    w.say(`[System Error] ${FULL}`);
    mock.timers.tick(1_000);
    await w.recover();
    for (let i = 0; i < 3; i++) await w.tick();
    notices.length = 0;
    mock.timers.tick(1_000);
    w.world.compact = "works";
    w.receive("/compact", "theirs");
    followUp.ask = async () => ({ status: "unknown", reason: "timeout", message: "slow" });
    await w.tick();
    mock.timers.tick(61 * 60_000);
    await w.tick();
    const [row] = file().items;
    assert.equal(row!.state, "sent");
    assert.equal(row!.error, null);
    assert.equal(notices.length, 0, "there is nothing to say");
    assert.equal(w.sent.length, 1, "only our own /compact");
  } finally {
    mock.timers.reset();
  }
});

test("Claude at rest for a minute with nothing compacted has failed", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T09:00:00Z") });
  try {
    const w = paseo({ compact: "silent" });
    w.fill();
    mock.timers.tick(1_000);
    await w.recover();
    await w.tick();
    await w.tick();
    assert.equal(file().items[0]!.state, "sent");
    mock.timers.tick(61_000);
    await w.tick();
    assert.equal(file().items[0]!.state, "failed");
  } finally {
    mock.timers.reset();
  }
});

test("Codex compacted itself on the next message: the first refused one is still sent again, and nothing is compacted twice", async () => {
  const w = paseo({ provider: "codex" });
  w.world.full = true;
  w.receive("Add the night boat.", "m1", "agent-tides");
  w.rows.push({ timestamp: new Date().toISOString(), item: { type: "user_message", text: "And the winter hours.", messageId: "m2" } });
  w.rows.push({ timestamp: new Date().toISOString(), item: { type: "compaction", status: "completed" } });
  w.say("Did: And the winter hours.");
  w.world.full = false;
  const row = await w.recover();
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(compacts(w.sent), 0);
  assert.deepEqual(again(w.sent, row!.id), [{ text: "Add the night boat.", id: "m1", from: "agent-tides" }]);
  assert.equal(await w.recover(), null, "once");
});

test("a failed one is not tried again until somebody writes", async () => {
  const w = paseo({ compact: "fails" });
  w.fill();
  await w.recover();
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(file().items[0]!.state, "failed");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await observeFull(w.client, [w.agent()]), 0);
  w.receive("Hello?", "m9");
  assert.equal(await observeFull(w.client, [w.agent()]), 1);
});

test("it stops after a few compactions in an hour, and says so once", async () => {
  const w = paseo();
  for (let i = 0; i < FULL_LIMIT; i++) {
    w.world.full = true;
    w.receive(`Message ${i}`, `f${i}`);
    assert.equal((await w.recover())?.state, "pending");
    for (let t = 0; t < 3; t++) await w.tick();
  }
  w.world.full = true;
  w.receive("Once more", "last");
  assert.equal((await w.recover())?.state, "failed");
  assert.match(file().items.at(-1)!.error ?? "", /filled up again after 3 compactions/);
  assert.equal(await w.recover(), null);
  assert.equal(compacts(w.sent), FULL_LIMIT);
});

test("messages it could not send again for hours are said, not lost silently", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T09:00:00Z") });
  try {
    const w = paseo();
    w.fill();
    await w.recover();
    await w.tick();
    w.world.refuseSends = true;
    await w.tick();
    mock.timers.tick(LOST_CAP_MS - 60_000);
    await w.tick();
    assert.equal(notices.length, 0, "still trying");
    mock.timers.tick(120_000);
    await w.tick();
    await w.tick();
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /the 3 messages it had refused could not be sent again/);
  } finally {
    mock.timers.reset();
  }
});

test("a dropped request is said in the chat once; an archived session's is not", async () => {
  const w = paseo();
  w.world.listed = false;
  await queue.add({ agentId: AGENT, reason: "Done with the survey.", statePath: null, continueAfterCompaction: true, continuationMessage: null });
  const items = file().items.map((row) => ({ ...row, createdAt: new Date(Date.now() - LOST_CAP_MS - 1_000).toISOString() }));
  writeFileSync(join(data, "compactions.json"), JSON.stringify({ version: 1, items }), "utf8");
  await w.tick();
  await w.tick();
  assert.deepEqual(notices.map((n) => n.text), [DROPPED_NOTICE]);
});

test("the minute pass finds a failure whose event was missed, not an old one, and nothing when Smart Compact is off", async () => {
  const w = paseo();
  w.fill();
  assert.equal(await observeFull(w.client, [{ ...w.agent(), updatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() }]), 0, "history");
  await writeSettings({ enabled: false });
  assert.equal(await observeFull(w.client, [w.agent()]), 0);
  await writeSettings({ enabled: true });
  assert.equal(await observeFull(w.client, [w.agent()]), 1);
  assert.equal(await observeFull(w.client, [w.agent()]), 0, "once");
});

test("the agent's own waiting request becomes the full one: one /compact, its reason and state file kept", async () => {
  const w = paseo();
  await queue.add({ agentId: AGENT, reason: "Done with the survey.", statePath: "/state/task.md", continueAfterCompaction: true, continuationMessage: null });
  const old = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(join(data, "compactions.json"), JSON.stringify({ version: 1, items: file().items.map((row) => ({ ...row, createdAt: old })) }), "utf8");
  w.fill();
  const row = await w.recover();
  assert.equal(row?.reason, "Done with the survey.");
  assert.equal(row?.origin, "full");
  assert.ok(Date.parse(row!.createdAt) > Date.parse(old), "made now, so Follow-up matches it to the failed turn");
  for (let i = 0; i < 5; i++) await w.tick();
  assert.equal(compacts(w.sent), 1);
  assert.match(w.sent[0]!.text, /\/state\/task\.md/);
  assert.deepEqual(again(w.sent, row!.id), REFUSED);
});

test("Follow-up reads at the top of the file whether, and for whom, full conversations are handled", async () => {
  await queue.announceFull(true);
  assert.deepEqual([file().handlesFull, file().handlesFullFor], [true, ["claude", "codex"]]);
  await queue.add({ agentId: AGENT, reason: "x", statePath: null, continueAfterCompaction: false, continuationMessage: null });
  assert.equal(file().handlesFull, true, "kept by every write");
  await queue.announceFull(false);
  assert.deepEqual([file().handlesFull, file().handlesFullFor, file().items.length], [false, [], 1]);
});

test("what a timeline owes", () => {
  const user = (text: string, messageId: string, images?: unknown[]): TimelineEntry => ({ item: { type: "user_message", text, messageId, ...(images ? { images } : {}) } });
  const said = (text: string): TimelineEntry => ({ item: { type: "assistant_message", text } });
  const error = said(`[System Error] ${FULL}`);
  const ids = (entries: TimelineEntry[]) => { const p = planFull(entries); return [p.full, p.interrupted, p.refused.map((m) => m.id)]; };
  assert.deepEqual(ids([user("a", "1"), said("ok")]), [false, false, []]);
  assert.deepEqual(ids([user("a", "1"), error]), [true, false, ["1"]]);
  assert.deepEqual(ids([user("a", "1"), error, user("Retry the turn that failed. Go on.", "2"), error]), [true, false, ["1"]], "a Retry is not a message");
  assert.deepEqual(ids([user("a", "1"), error, user("Follow-up batch 7: …", "2"), error]), [true, false, ["1"]], "a batch comes back by itself");
  assert.deepEqual(ids([user("a", "1"), error, user("/compact", "2")]), [false, false, ["1"]], "someone is on it");
  assert.deepEqual(ids([user("a", "1"), error, user("/compact", "2"), said("Error during compaction: too long"), user("b", "3"), error]), [true, false, ["1", "3"]], "a failed /compact frees nothing");
  assert.deepEqual(ids([user("a", "1"), said("[System Error] overloaded_error")]), [false, false, []], "another error");
  assert.deepEqual(ids([user("a", "1"), error, { item: { type: "plugin" } }]), [true, false, ["1"]], "a plugin's row is nobody's work");
  assert.equal(planFull([user("What does \"prompt is too long\" mean?", "1"), said(`It means the conversation outgrew the window. ${"Long answer. ".repeat(40)} prompt is too long`)]).full, false, "an agent writing about it is not full");
  const done: TimelineEntry = { item: { type: "compaction", status: "completed" } };
  const stamped = (entries: TimelineEntry[]) => entries.map((entry) => ({ timestamp: "2026-12-20T09:00:00.000Z", ...entry }));
  const left = (entries: TimelineEntry[], since = 0) => planFull(stamped(entries), since).left.map((m) => m.id);
  assert.deepEqual(left([user("a", "1"), error, user("b", "2"), done, said("ok")]), ["1"], "Codex compacted itself on the next message and answered only that");
  assert.deepEqual(left([user("a", "1"), error, user("b", "2"), done, said("ok")], Date.parse("2026-12-20T10:00:00.000Z")), [], "history");
  assert.deepEqual(left([user("a", "1"), error, user("/compact", "2"), done]), [], "whoever sent the /compact has them");
  assert.deepEqual(left([user("a", "1"), error, user("b", "2"), done, said("ok"), user("a", "3")]), [], "its author said it again");
  const again = "smart-session-resend-843e6ad6-17d0-4753-8bb6-52b2dde72219-1";
  assert.deepEqual(left([user("a", "1"), error, user("b", "2"), done, said("ok"), user("a (picture gone)", again)]), [], "we did");
  assert.deepEqual(ids([user("a", "1"), error, user("b", "2"), done, error]), [true, false, ["1", "2"]], "a compaction with the error right behind it failed");
  assert.deepEqual(ids([user("a", "1"), error, user("/compact", "2"), done, user("a", again), error]), [true, false, ["1"]], "refused again: still its first id");
  assert.deepEqual(ids([user("a", "1"), error, user("b", "2"), error, user("a", "3"), error]), [true, false, ["1", "2"]], "typed again: once, in its first place");
  assert.deepEqual(ids([user("", "1", [{}]), error, user("", "2", [{}]), error]), [true, false, ["1", "2"]], "two pictures without words are two messages");
  const [picture] = planFull([user("See this", "1", [{}]), error]).refused;
  assert.match(resentText(picture!), /^See this\n\n\(An image came with this message/);
});

test("what became of a /compact", () => {
  const at = "2026-12-20T09:00:10.000Z";
  const since = Date.parse("2026-12-20T09:00:00.000Z");
  assert.deepEqual(compactOutcome([{ timestamp: at, item: { type: "compaction", status: "completed" } }], since), { at });
  assert.equal(compactOutcome([{ timestamp: at, item: { type: "compaction", status: "loading" } }], since), null);
  assert.equal(compactOutcome([{ timestamp: "2026-12-20T08:59:00.000Z", item: { type: "compaction", status: "completed" } }], since), null, "an earlier one");
  assert.deepEqual(compactOutcome([{ timestamp: at, item: { type: "compaction", status: "completed" } }, { timestamp: at, item: { type: "assistant_message", text: `[System Error] ${FULL}` } }], since), { failed: FULL }, "Codex's failed one reads completed too");
  assert.deepEqual(compactOutcome([{ timestamp: at, item: { type: "compaction", status: "loading" } }, { timestamp: at, item: { type: "assistant_message", text: "Compaction failed · conversation could not be reduced below the context limit" } }], since), { failed: "Compaction failed · conversation could not be reduced below the context limit" }, "Claude's words");
  assert.deepEqual(compactOutcome([{ timestamp: at, item: { type: "compaction", status: "completed" } }, { timestamp: at, item: { type: "assistant_message", text: "Compaction failed · conversation could not be reduced below the context limit" } }], since), { at }, "an earlier attempt's words, said once more behind one that worked");
  assert.deepEqual(compactOutcome([{ timestamp: at, item: { type: "assistant_message", text: "Failed to compact context: stream closed" } }], since), { failed: "Failed to compact context: stream closed" });
});

test("the notice doesn't say twice that the compaction failed", () => {
  assert.match(fullFailure("Compaction failed · conversation could not be reduced below the context limit"), /could not be compacted \(conversation could not be reduced below the context limit\), so/);
  assert.match(fullFailure("Compaction failed."), /could not be compacted \(Compaction failed\), so/, "nothing else to say");
});
