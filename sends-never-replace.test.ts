/**
 * `sends-never-replace`: nothing Smart Session sends an agent may replace a turn that is starting or running.
 *
 * Root cause (2026-12-23): a plugin's plain message goes out as `interrupt`. An agent opened by a person's first message
 * had a turn starting; a `/compact` sent in that moment replaced it, and the person's message was gone for good. The
 * fake below models Paseo's rules (0.22.4): a plain send replaces, a steered slash command replaces, a queued message
 * waits for the turn to end and goes in order, a command alone.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { sendToAgent, withdrawFromAgent, type AgentRow, type DaemonClient } from "./server/daemon.ts";
import { ownMessageId, type OwnMessageId } from "./server/message-id.ts";
import { refusesQueue, sendQueued } from "./server/send-queued.ts";
import { sendReport, type ReportPaseo } from "./server/report-send.ts";
import { guardSend, type GuardClient } from "./server/guard/client.ts";
import { queuedResumeInstructions, resumeInstructions, type CompactionRequest } from "./shared/governor.ts";

const AGENT = "agent-one";
const STATE = "/state/task.md";
const NO_SENDER = "Update the Paseo host to queue a message behind a running turn without an agent sender.";
type Options = { messageId?: string; activeTurnBehavior?: "queue" | "steer" };

/** One agent in a Paseo that queues (or, with `queues: false`, one from before 0.18.2). */
function paseo({ queues = true } = {}) {
  let turn: string | null = null;
  let usedTokens = 300_000;
  let serial = 0;
  const waiting: { id: string; text: string }[] = [];
  const finished: string[] = [];
  const lost: string[] = [];
  const behaviors: (string | undefined)[] = [];
  const ids: (string | undefined)[] = [];
  const pump = () => { if (turn === null && waiting.length > 0) turn = waiting.shift()!.text; };
  const client = {
    async sendMessage(_agentId: string, text: string, options: Options = {}) {
      const how = options.activeTurnBehavior;
      ids.push(options.messageId);
      if (how === "queue" && !queues) throw new Error(NO_SENDER);
      behaviors.push(how);
      if (how === "queue") { waiting.push({ id: options.messageId ?? `m${++serial}`, text }); pump(); return; }
      if (turn !== null && how === "steer" && !text.startsWith("/")) { waiting.unshift({ id: `s${++serial}`, text }); return; }
      if (turn !== null) lost.push(turn);
      turn = text;
    },
    async withdrawAgentQueueItem(_agentId: string, messageId: string) {
      const at = waiting.findIndex((item) => item.id === messageId);
      if (at === -1) return { withdrawn: false };
      waiting.splice(at, 1);
      return { withdrawn: true };
    },
  } as unknown as DaemonClient;
  return {
    client, waiting, finished, lost, behaviors, ids,
    turn: () => turn,
    /** A person's message: the turn it starts is the one nothing may replace. */
    person: (text: string) => { assert.equal(turn, null); turn = text; },
    end: () => { finished.push(turn!); turn = null; pump(); },
    tokens: (value: number) => { usedTokens = value; },
    io: {
      withDaemon: <T,>(work: (c: DaemonClient) => Promise<T>) => work(client),
      readAgents: async () => [{ id: AGENT, status: turn === null ? "idle" : "running", usedTokens } as unknown as AgentRow],
      sendToAgent, withdraw: withdrawFromAgent,
      daemonVersion: () => (queues ? "0.22.4" : "0.16.2"),
    },
  };
}
type World = ReturnType<typeof paseo>;

function home(items: Partial<CompactionRequest>[]): string {
  const dir = mkdtempSync(join(tmpdir(), "never-replace-"));
  process.env.PASEO_HOME = dir;
  const data = join(dir, "plugin-data", "smart-session");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "compactions.json"), JSON.stringify({ version: 1, items: items.map((patch) => ({
    id: "req-1", agentId: AGENT, reason: "Context is at 70%.", statePath: STATE, continueAfterCompaction: true, continuationMessage: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(), state: "pending", settledAt: null, confirmedAt: null, error: null,
    preTokens: null, postTokens: null, resumedAt: null, resumedVia: null, attempt: 0, retryOf: null, retriedBy: null, cancelledAt: null, cancelCause: null, ...patch,
  })) }));
  return data;
}
const compacted = (data: string) => {
  for (const event of ["SessionStart", "PostCompact"]) appendFileSync(join(data, "compaction-events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event, agentId: AGENT, trigger: "manual" })}\n`);
};
const tick = async (world: World) => (await import("./server/compaction-tick.ts")).flush(world.io);
const rows = async () => (await import("./server/compaction-queue.ts")).queue.list();
/** A person's message arrives between the tick reading the agent idle and its /compact reaching Paseo. */
function racing(world: World, text: string) {
  const send = world.io.sendToAgent;
  world.io.sendToAgent = async (...args) => { world.io.sendToAgent = send; world.person(text); return send(...args); };
}
const QUEUED = queuedResumeInstructions({ statePath: STATE });
const isCompact = (text: string | null) => text?.startsWith("/compact ") === true;

test.beforeEach(async () => (await import("./server/compaction-tick.ts")).resetTick());

test("a /compact queued behind a turn a person starts meanwhile leaves their message whole", async () => {
  home([{}]);
  const world = paseo();
  racing(world, "Please check the invoices");
  await tick(world);
  assert.equal(world.turn(), "Please check the invoices");
  assert.deepEqual(world.lost, []);
  assert.equal(world.waiting.length, 2, "the /compact and its continuation wait");

  // The next tick takes both back, so nothing old can run later; the request waits for the idle moment.
  await tick(world);
  assert.deepEqual(world.waiting, []);
  assert.equal((await rows())[0]!.state, "pending");
  assert.equal((await rows())[0]!.resumedVia, null);

  world.end();
  await tick(world);
  assert.ok(isCompact(world.turn()), "it arrives as its own command");
  world.end();
  assert.equal(world.turn(), QUEUED);
  world.end();
  assert.equal(world.finished.length, 3, "the message, the /compact and one continuation");
  assert.deepEqual(world.lost, []);
});

test("the /compact that ran at once is never taken back or sent twice", async () => {
  const data = home([{}]);
  const world = paseo();
  await tick(world);
  await tick(world);
  assert.ok(isCompact(world.turn()));
  assert.deepEqual(world.waiting.map((item) => item.text), [QUEUED]);
  compacted(data); world.tokens(40_000); world.end();
  await tick(world); world.end();
  await tick(world); await tick(world);
  assert.equal(world.finished.length, 2);
  assert.ok((await rows())[0]!.confirmedAt !== null);
});

test("a /compact that waited in the queue is dropped when the session was compacted meanwhile", async () => {
  const data = home([{}]);
  const world = paseo();
  racing(world, "Please check the invoices");
  await tick(world);
  compacted(data); world.tokens(40_000);
  await tick(world);
  world.end();
  await tick(world);
  await tick(world);
  assert.ok(!world.finished.some(isCompact) && !isCompact(world.turn()), "no second compaction");
  const [row] = await rows();
  assert.equal(row!.state, "sent");
  assert.ok(row!.confirmedAt !== null);
  // The agent asked to carry on after compacting, and it has compacted: that message still comes, once.
  assert.equal(world.turn(), resumeInstructions({ statePath: STATE }));
  world.end(); await tick(world); await tick(world);
  assert.equal(world.turn(), null);
});

test("a /compact Paseo never starts is given up, not sent for ever", async () => {
  home([{}]);
  const world = paseo();
  world.io.sendToAgent = async (_c, _a, text, options) => { world.waiting.push({ id: options!.messageId!, text }); return true; };
  for (let i = 0; i < 20; i++) await tick(world);
  assert.equal((await rows())[0]!.state, "failed");
  assert.deepEqual(world.waiting, []);
});

test("before Paseo 0.18.2 the /compact goes out as it did, once", async () => {
  home([{}]);
  const world = paseo({ queues: false });
  await tick(world);
  assert.ok(isCompact(world.turn()));
  assert.deepEqual(world.behaviors, [undefined]);
});

test("bug reports and Session Guard's messages wait for the turn", async () => {
  const world = paseo();
  world.person("Please check the invoices");
  const api = { agents: { list: async () => ({ entries: [{ agent: { id: AGENT, provider: "claude", status: "running" } }] }), ref: () => ({ send: (text: string, o?: Options) => world.client.sendMessage(AGENT, text, o as { messageId: OwnMessageId }) }) }, workspaces: { list: async () => ({ entries: [] }) } } as unknown as ReportPaseo;
  await sendReport(api, { kind: "bug", text: "The ring is empty", agentId: AGENT });
  await guardSend(world.client as unknown as GuardClient, AGENT, "Continue the unfinished task.", "g1");
  assert.deepEqual(world.lost, []);
  world.end(); world.end();
  assert.equal(world.turn(), "Continue the unfinished task.");
  assert.match(String(world.finished[1]), /The ring is empty/);
});

test("only an older host's refusal is sent again; any other failure may have arrived", async () => {
  const tried: unknown[] = [];
  assert.equal(await sendQueued(async (how) => { tried.push(how); if (how === "queue") throw new Error(NO_SENDER); }, "steer"), false);
  assert.deepEqual([...tried], ["queue", "steer"]);
  tried.length = 0;
  await assert.rejects(sendQueued(async (how) => { tried.push(how); throw new Error("Timed out waiting for the daemon"); }, "steer"));
  assert.deepEqual([...tried], ["queue"]);
  assert.ok(refusesQueue(new Error('activeTurnBehavior "queue" needs an agent sender (sourceAgentId).')));
  // The oldest supported client checks the message itself.
  const { SessionInboundMessageSchema } = await import("@getpaseo/protocol/messages");
  const parsed = SessionInboundMessageSchema.safeParse({ type: "send_agent_message_request", requestId: "r", agentId: AGENT, text: "x", activeTurnBehavior: "queue" });
  assert.equal(parsed.success, false);
  assert.ok(refusesQueue(parsed.error));
});

test("every send in server/ goes through sendQueued", () => {
  // publish-as talks only to the helper it just created, whose first turn is its own.
  // report-host only passes on what report-send's sendQueued asks for.
  const passes = ["server/publish-as.ts", "server/report-host.ts"];
  const allowed = new Set([...passes, "server/daemon.ts", "server/report-send.ts", "server/guard/client.ts", "server/full.ts"]);
  const files = (readdirSync("server", { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => `server/${file}`);
  const direct = files.filter((file) => /\.send(Agent)?Message\(|\.ref\([^)]*\)\.send\(/.test(readFileSync(file, "utf8")));
  assert.deepEqual(direct.filter((file) => !allowed.has(file)), []);
  for (const file of allowed) if (!passes.includes(file)) assert.match(readFileSync(file, "utf8"), /sendQueued\(/, file);
});

/**
 * `own-ids-say-so`: another plugin must be able to tell from a message's id alone that Smart Session wrote it, not a
 * person. The clients' types take no other id; these are the same promise at run time.
 */
const allOwn = (ids: readonly (string | undefined)[], count: number) => {
  assert.equal(ids.length, count);
  assert.equal(new Set(ids).size, count, "each message has its own id");
  for (const id of ids) assert.match(String(id), /^smart-session-./);
};

test("own-ids-say-so: the /compact, its queued continuation and a later one carry our id", async () => {
  const data = home([{}]);
  const world = paseo();
  racing(world, "Please check the invoices");
  await tick(world);
  allOwn(world.ids, 2);
  compacted(data); world.tokens(40_000);
  await tick(world); world.end(); await tick(world); await tick(world);
  assert.equal(world.turn(), resumeInstructions({ statePath: STATE }), "the continuation sent later, not queued");
  allOwn(world.ids, 3);
});

test("own-ids-say-so: every other sender's message carries our id, with or without one of its own", async () => {
  const world = paseo();
  const client = world.client as unknown as DaemonClient;
  await sendToAgent(client, AGENT, "one");
  await sendToAgent(client, AGENT, "two", { steer: true, messageId: "silent-jobs:agent-one:1" });
  await guardSend(world.client as unknown as GuardClient, AGENT, "three", "g1");
  const api = { agents: { list: async () => ({ entries: [{ agent: { id: AGENT, provider: "claude", status: "running" } }] }), ref: () => ({ send: (text: string, o?: Options) => world.client.sendMessage(AGENT, text, o as { messageId: OwnMessageId }) }) }, workspaces: { list: async () => ({ entries: [] }) } } as unknown as ReportPaseo;
  await sendReport(api, { kind: "bug", text: "The ring is empty", agentId: AGENT });
  allOwn(world.ids, 4);
  assert.equal(world.ids[1], "smart-session-silent-jobs:agent-one:1");
  assert.equal(world.ids[2], "smart-session-g1");
});

test("own-ids-say-so: a message sent again keeps its form, so its first id can still be read", () => {
  const again = "smart-session-resend-843e6ad6-17d0-4753-8bb6-52b2dde72219-1f0c";
  assert.equal(ownMessageId(again), again);
  assert.match(readFileSync("server/full.ts", "utf8"), /messageId: `smart-session-resend-\$\{row\.id\}-\$\{message\.id\}`/);
});

test("own-ids-say-so: no send in server/ gets round the typed id", () => {
  const files = (readdirSync("server", { recursive: true }) as string[]).filter((file) => file.endsWith(".ts")).map((file) => `server/${file}`);
  for (const file of files) {
    const code = readFileSync(file, "utf8");
    // Declarations and `report-host`'s pass-through take the typed id; every call names one.
    for (const [call] of code.matchAll(/(?:client\.send(?:Agent)?Message|\.ref\([^)]*\)\.send)\([^;]*;/g)) assert.match(call, /messageId|, options\)/, `${file}: ${call}`);
    if (/initialPrompt: prompt/.test(code)) assert.match(code, /initialPrompt: prompt, clientMessageId: ownMessageId\(\)/, file);
    if (file !== "server/message-id.ts") assert.doesNotMatch(code, /as OwnMessageId/, file);
  }
});
