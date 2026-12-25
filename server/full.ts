/**
 * Frees a full conversation, and sends again what it refused.
 *
 * Invariant (`never-stuck-full`): an agent whose turn failed because its conversation is full is compacted at once, by
 * itself, and then hears every message it refused, once each, in order, from whoever wrote it. If it can't be
 * compacted, the person is told once. Root cause (2026-12-23): an agent sat for three hours with every message to it
 * failing on "Prompt is too long", while a plain `/compact` would have freed it in a minute; nothing sent one.
 *
 * It uses the ordinary queue (`compactions.json`, `origin: "full"`), so there is one `/compact` at a time per agent, and
 * Follow-up can read what is going on: `handlesFull` and `handlesFullFor` at the top of that file, the row's `state`,
 * `confirmedAt` and `error`, and `resend`, the ids of the refused messages. Whoever compacts sends them again: when a
 * person or another plugin compacted since the failed turn, Smart Session does neither.
 *
 * Which messages those are comes from the timeline (`planFull`), read again right before the `/compact` goes out, so one
 * that arrived meanwhile is not lost. Their texts wait in `resend/<rowId>.json` until they went, then are deleted.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentRow, DaemonClient } from "./daemon.ts";
import { HELPER_LABEL } from "../shared/publish-as.ts";
import { FULL_LIMIT, FULL_REASON, FULL_WINDOW_MS, fullFailure, conversationFull, compactOutcome, eachOnce, freedSince, handlesProvider, planFull, resendFailure, resentText, sameMessage, writtenSince, type Freed, type FullPlan, type Refused, type TimelineEntry } from "../shared/full.ts";
import { LOST_CAP_MS, type CompactionRequest } from "../shared/governor.ts";
import { queue } from "./compaction-queue.ts";
import { heldAgents } from "./idle-compact.ts";
import { sendQueued } from "./send-queued.ts";
import { readSettings, statePathFor, stateWrittenAt } from "./settings.ts";
import { dataDir } from "./store.ts";
import type { PluginCallResult } from "./call-plugin/index.ts";
import { followUpCaller } from "./unmapped-items.ts";

/** How much of the timeline is read. A full conversation refuses at once, so what it owes is at the very end. */
const TAIL = 200;
/** The minute pass looks only at failures this recent: an old one is history, not somebody waiting. */
const RECENT_MS = 60 * 60_000;
/** One slow agent must not hold up the others' compactions. */
const READ_MS = 15_000;
/** Refused texts nobody could send are not kept longer than this. */
const STASH_MS = 24 * 60 * 60_000;

async function tail(client: DaemonClient, agentId: string): Promise<readonly TimelineEntry[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the timeline took too long to read")), READ_MS); });
  try {
    const answer = (await Promise.race([client.fetchAgentTimeline(agentId, { direction: "tail", limit: TAIL, projection: "canonical" }), late])) as { entries?: readonly TimelineEntry[] };
    return answer.entries ?? [];
  } finally {
    clearTimeout(timer);
  }
}

export const readPlan = async (client: DaemonClient, agentId: string): Promise<FullPlan> => planFull(await tail(client, agentId), Date.now() - RECENT_MS);

export const readCompactOutcome = async (client: DaemonClient, agentId: string, since: number) => compactOutcome(await tail(client, agentId), since);

export const readFreed = async (client: DaemonClient, agentId: string, since: number) => freedSince(await tail(client, agentId), since);

const stashPath = (rowId: string) => join(dataDir(), "resend", `${rowId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

function stash(rowId: string, messages: readonly Refused[]): void {
  if (messages.length === 0) return rmSync(stashPath(rowId), { force: true });
  mkdirSync(join(dataDir(), "resend"), { recursive: true });
  writeFileSync(stashPath(rowId), JSON.stringify(messages), { encoding: "utf8", mode: 0o600 });
}

function stashed(rowId: string): Refused[] {
  try {
    const kept = JSON.parse(readFileSync(stashPath(rowId), "utf8")) as Refused[];
    return Array.isArray(kept) ? kept : [];
  } catch {
    return [];
  }
}

/** Deletes texts left behind by a row that never came to sending them. */
function sweepStashes(now: number): void {
  let names: string[] = [];
  try { names = readdirSync(join(dataDir(), "resend")); } catch { return; }
  for (const name of names) {
    const path = join(dataDir(), "resend", name);
    try { if (now - statSync(path).mtimeMs > STASH_MS) rmSync(path, { force: true }); } catch { /* gone meanwhile */ }
  }
}

export const dropStash = (rowId: string): void => stash(rowId, []);

/** The conversation is not full any more: the row is over, with only what a compaction of the provider's own left behind. */
export async function settleFreed(row: CompactionRequest, plan: FullPlan): Promise<void> {
  stash(row.id, plan.left);
  // Over, not failed: nothing is wrong any more, so it reads as done.
  const at = new Date().toISOString();
  await queue.update(row.id, { state: "sent", settledAt: at, confirmedAt: at, resend: plan.left.map((message) => message.id), continueAfterCompaction: false });
}

/** Puts on the row what the plan says it owes: the refused messages, and whether the task needs carrying on. */
export async function writePlan(row: CompactionRequest, plan: FullPlan): Promise<void> {
  stash(row.id, plan.refused);
  await queue.update(row.id, { resend: plan.refused.map((message) => message.id), continueAfterCompaction: plan.interrupted || plan.refused.length === 0 || row.continuationMessage !== null && row.continueAfterCompaction });
}

const working = new Set<string>();

/**
 * Queues the compaction of an agent whose turn just failed on a full conversation. Returns the row, or null when there
 * is nothing to do. Never two at once for one agent.
 */
export async function recoverFull(client: DaemonClient, agent: AgentRow, now = Date.now()): Promise<CompactionRequest | null> {
  if (!handlesProvider(agent.provider) || agent.archivedAt || agent.labels?.[HELPER_LABEL.key] !== undefined || working.has(agent.id)) return null;
  working.add(agent.id);
  try {
    if (!(await readSettings()).enabled) return null;
    // A held session runs nothing now; the minute pass finds it again when the hold ends.
    const held = await heldAgents();
    if (held === "all" || held.has(agent.id)) return null;
    const mine = (await queue.list()).filter((row) => row.agentId === agent.id);
    // One is on its way. Its messages are read again before it goes out, or before its retry does.
    if (mine.some((row) => row.origin === "full" && (row.state === "pending" || row.state === "sending"))) return null;
    if (mine.some((row) => row.state === "sent" && row.confirmedAt === null && row.error === null && row.cancelledAt === null && now - Date.parse(row.settledAt ?? row.createdAt) < 5 * 60_000)) return null;
    const plan = await readPlan(client, agent.id);
    if (!plan.full && plan.left.length === 0) return null;
    // It failed to compact and nobody has written since: trying again on its own would only fail again.
    const last = mine.filter((row) => row.origin === "full").at(-1);
    if (last?.state === "failed" && plan.at !== null && Date.parse(plan.at) <= Date.parse(last.settledAt ?? last.createdAt)) return null;
    const owed = plan.full ? plan.refused : plan.left;

    const tries = mine.filter((row) => row.origin === "full" && now - Date.parse(row.createdAt) < FULL_WINDOW_MS);
    if (tries.length >= FULL_LIMIT) {
      // Already said so: once is enough.
      if (tries.at(-1)?.state === "failed") return null;
      const { request } = await queue.add({ agentId: agent.id, reason: FULL_REASON, statePath: null, continueAfterCompaction: false, continuationMessage: null, origin: "full", resend: owed.map((message) => message.id) });
      stash(request.id, owed);
      return await failFull(request, `it filled up again after ${tries.length} compactions in an hour`);
    }
    const { request } = await queue.add({
      agentId: agent.id,
      reason: FULL_REASON,
      statePath: stateWrittenAt(agent.id) === null ? null : statePathFor(agent.id),
      continueAfterCompaction: plan.full && (plan.interrupted || owed.length === 0),
      continuationMessage: null,
      origin: "full",
      resend: owed.map((message) => message.id),
    });
    stash(request.id, owed);
    console.log(`[smart-session] ${agent.id.slice(0, 8)}'s conversation ${plan.full ? "is full: compacting it now" : "was full and compacted itself"}, ${owed.length} refused message(s) to send again`);
    return request;
  } finally {
    working.delete(agent.id);
  }
}

/** The minute pass: a failed turn whose event was missed (a reload, a hold that ended since). */
export async function observeFull(client: DaemonClient, agents: readonly AgentRow[], now = Date.now()): Promise<number> {
  let found = 0;
  sweepStashes(now);
  for (const agent of agents) {
    if (agent.status !== "error" || !conversationFull(agent.lastError) || now - Date.parse(agent.updatedAt ?? "") > RECENT_MS) continue;
    try {
      if (await recoverFull(client, agent, now) !== null) found += 1;
    } catch (error) {
      console.error(`[smart-session] could not look at ${agent.id.slice(0, 8)}'s full conversation; trying again in a minute`, String(error));
    }
  }
  return found;
}

/** Puts a line in the agent's chat for the person. Set by `index.server.ts`, which has the host's timeline. */
export const chatNotice: { write: ((agentId: string, id: string, text: string) => Promise<void>) | null } = { write: null };

/** Says something in the chat, once per id. Never throws: a notice is not worth a tick. */
export async function sayInChat(agentId: string, id: string, text: string): Promise<void> {
  await chatNotice.write?.(agentId, id, text).catch((error: unknown) => console.error("[smart-session] could not write a notice in the chat", String(error)));
}

/**
 * A full conversation that could not be freed. A Follow-up that has a card for it shows the row's error there; anywhere
 * else the chat says it, so the person hears it once. The refused messages are kept: a later `/compact` may work.
 */
export async function failFull(row: CompactionRequest, why: string): Promise<CompactionRequest | null> {
  const text = fullFailure(why);
  const told = (await queue.list()).some((other) => other.id !== row.id && other.agentId === row.agentId && other.origin === "full" && other.state === "failed" && Date.now() - Date.parse(other.settledAt ?? other.createdAt) < FULL_WINDOW_MS);
  const failed = await queue.update(row.id, { state: "failed", error: text, settledAt: new Date().toISOString() });
  console.log(`[smart-session] ${row.agentId.slice(0, 8)}'s full conversation could not be compacted: ${why}`);
  if (!told) await sayUnlessFollowUp(row, text);
  return failed;
}

/** How Follow-up is asked; a test's stand-in. */
export const followUp: { ask: (agentId: string) => Promise<PluginCallResult> } = { ask: (agentId) => followUpCaller("follow-up", "follow.full-conversation", { agentId }) };

/**
 * What Follow-up says about this agent's full conversation, or null when it can't be asked. `card`: it shows a failed row.
 * `compactIds`: the `/compact` messages it sent itself, on its disk before each went out. No Follow-up, or one from before
 * the call, has neither.
 */
async function followUpFull(agentId: string): Promise<{ card: boolean; compactIds: readonly string[] } | null> {
  const answer = await followUp.ask(agentId).catch(() => null);
  if (answer === null || answer.status === "unknown") return null;
  const says = answer.status === "ok" ? (answer.value as { card?: unknown; compactIds?: unknown } | null) : null;
  return { card: says?.card === true, compactIds: Array.isArray(says?.compactIds) ? says.compactIds.filter((id): id is string => typeof id === "string") : [] };
}

async function sayUnlessFollowUp(row: CompactionRequest, text: string): Promise<void> {
  if ((await followUpFull(row.agentId))?.card !== true) await sayInChat(row.agentId, `smart-session-full-${row.id}`, text);
}

/** How long a Follow-up that can't be asked is asked again, before the person is told that the messages did not go out. */
const ASK_MS = 60 * 60_000;

/** A failed row that may still owe refused messages, kept or in the chat: the agent's newest, for as long as a dropped request would wait. */
export const failedOwing = (rows: readonly CompactionRequest[], now = Date.now()): CompactionRequest[] => rows.filter((row, i) =>
  row.origin === "full" && row.state === "failed" && row.confirmedAt === null && row.resentAt === undefined
  && now - Date.parse(row.settledAt ?? row.createdAt) < LOST_CAP_MS && !rows.slice(i + 1).some((later) => later.agentId === row.agentId && later.origin === "full"));

/**
 * After ours failed, somebody's `/compact` worked: the messages it had refused go out now, like after ours. Not when
 * Follow-up sent that `/compact`, since it sends them itself. True when the row is settled.
 */
export async function settleFailed(row: CompactionRequest, freed: Freed): Promise<boolean> {
  // The chat also has what was refused after ours went out; the kept file, what is too far up in it by now.
  const kept = stashed(row.id);
  const all = [...kept, ...freed.refused.filter((message) => !kept.some((old) => old.id === message.id))];
  const once = eachOnce(all);
  const says = await followUpFull(row.agentId);
  if (says === null && (all.length > 0 || (row.resend?.length ?? 0) > 0)) {
    // Whose /compact it was can't be known: sending them could send them twice.
    if (Date.now() - Date.parse(freed.at) < ASK_MS) return false;
    await queue.update(row.id, { confirmedAt: freed.at });
    await failResend(row, Math.max(once.length, row.resend?.length ?? 0));
    return true;
  }
  const theirs = freed.by !== null && says?.compactIds.includes(freed.by) === true;
  const owed = theirs ? [] : once.filter((message) => !freed.texts.includes(message.text));
  // Without its text a message's id stays on the row, and `resend` says that it could not go out.
  const lost = theirs ? [] : (row.resend ?? []).filter((id) => !all.some((message) => message.id === id));
  stash(row.id, owed);
  await queue.update(row.id, { state: "sent", error: null, confirmedAt: freed.at, continueAfterCompaction: false, resend: [...owed.map((message) => message.id), ...lost] });
  return true;
}

/** Compacted, but the refused messages could not be sent again for hours: said, never silently lost. */
export async function failResend(row: CompactionRequest, count = row.resend?.length ?? 0): Promise<void> {
  const text = resendFailure(count);
  stash(row.id, []);
  await queue.update(row.id, { state: "failed", error: text });
  console.warn(`[smart-session] ${row.agentId.slice(0, 8)} was compacted, but the messages it had refused could not be sent again`);
  // Always in the chat: to Follow-up a confirmed compaction is over, so its card would not show this.
  await sayInChat(row.agentId, `smart-session-full-${row.id}`, text);
}

/** Whether a compacted full conversation still has refused messages to hear. */
export const owesResend = (row: CompactionRequest): boolean => row.origin === "full" && row.state === "sent" && row.confirmedAt !== null && (row.resend?.length ?? 0) > 0 && row.resentAt === undefined;

/**
 * Sends the refused messages again, in order. Each has a fixed id per row, and Paseo delivers one id once, so a crash
 * between two sends repeats none and loses none.
 */
export async function resend(client: DaemonClient, row: CompactionRequest): Promise<void> {
  const messages = stashed(row.id);
  // Typed again since the compaction (`a-refused-message-reaches-once`): the agent has it.
  const reached = messages.length === 0 ? [] : writtenSince(await tail(client, row.agentId), Date.parse(row.confirmedAt ?? ""));
  for (const message of eachOnce(messages)) {
    if (reached.some((other) => sameMessage(other, message))) continue;
    await sendQueued((activeTurnBehavior) => client.sendMessage(row.agentId, resentText(message), {
      messageId: `smart-session-resend-${row.id}-${message.id}`,
      ...(activeTurnBehavior === undefined ? {} : { activeTurnBehavior }),
      ...(message.from === null ? {} : { sourceAgentId: message.from }),
      ...(message.fromServer === null ? {} : { sourceAgentServerId: message.fromServer }),
    }), "steer");
  }
  // A lost or damaged file is not "sent": what is missing is said.
  const missing = (row.resend?.length ?? 0) - messages.length;
  if (missing > 0) return await failResend(row, missing);
  await queue.update(row.id, { resentAt: new Date().toISOString() });
  stash(row.id, []);
  console.log(`[smart-session] sent ${row.agentId.slice(0, 8)} the ${row.resend?.length ?? 0} message(s) its full conversation had refused`);
}
