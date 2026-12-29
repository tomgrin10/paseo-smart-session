/**
 * One governor tick: land what was delivered, continue what landed, deliver what is queued.
 *
 * Kept apart from `governor.ts`, which starts its timer on import, so a test can drive ticks against real files with
 * a fake daemon (`continuation.test.ts`). `io` is the daemon: `governor.ts` passes the real one.
 */

import type { AgentRow } from "./daemon.ts";
import {
  LINE_MOVED,
  cancellation,
  compactionInstructions,
  confirmation,
  CONTINUATION_CAP_MS,
  continuationInstructions,
  continuationOwed,
  landed,
  GONE,
  LOST_CAP_MS,
  LANDS_WITHIN_MS,
  NOT_COMPACTED,
  queuedContinuationInstructions,
  queuesContinuation,
  type CompactionRequest,
} from "../shared/governor.ts";
import { claimContinuation, readClaim, releaseClaim } from "./hooklib/continuation.mjs";
import { compactedAfter, queue } from "./compaction-queue.ts";
import { ownMessageId } from "./message-id.ts";
import { readCompactionEvents, type CompactionEvent } from "./compaction-events.ts";
import { sessionLines } from "./session-lines.ts";
import { readSettings } from "./settings.ts";
import { dueTurnEnds, queueIdleCompactions } from "./idle-compact.ts";
import { IDLE_MARGIN_MS, IDLE_SKIPPED } from "../shared/idle-compact.ts";
import { conversationFull, DROPPED_NOTICE, type Freed, type FullPlan } from "../shared/full.ts";
import { dropStash, failedOwing, failFull, failResend, owesResend, sayInChat, settleFailed, settleFreed, writePlan } from "./full.ts";

/** The daemon, as the tick uses it. The two `sendToAgent` calls below are Smart Compact's only messages. */
export interface TickIo<C> {
  withDaemon<T>(work: (client: C) => Promise<T>): Promise<T>;
  readAgents(client: C): Promise<AgentRow[]>;
  /** Resolves true when the message was queued (Paseo 0.18.2+), so it may still be waiting behind a turn. */
  sendToAgent(client: C, agentId: string, text: string, options?: { steer?: boolean; messageId?: string }): Promise<boolean | void>;
  /** Takes a queued message back; true only when it was still waiting, so the agent never got it. */
  withdraw?(client: C, agentId: string, messageId: string): Promise<boolean>;
  /** The daemon's `server_info.version`, or null; decides whether the continuation can go right behind the /compact. */
  daemonVersion?(client: C): string | null;
  /** What a full conversation owes, from its timeline (`never-stuck-full`). */
  readPlan?(client: C, agentId: string): Promise<FullPlan>;
  /** What the timeline says became of a `/compact` sent at `since`, or null while it says nothing. */
  readCompactOutcome?(client: C, agentId: string, since: number): Promise<{ at: string } | { failed: string } | null>;
  /** The compaction that freed the conversation after `since`, or null. */
  readFreed?(client: C, agentId: string, since: number): Promise<Freed | null>;
  /** Sends a compacted full conversation the messages it had refused. */
  resend?(client: C, row: CompactionRequest): Promise<void>;
}

/** A full conversation is the largest there is, so its compaction gets longer than the usual watch. */
const FULL_WATCH_MS = 15 * 60_000;
/** How long after its `/compact` went out a session at rest, with nothing compacted, has failed. */
const FULL_SETTLE_MS = 60_000;
/** How long one agent's timeline may fail to be read before its full conversation is given up. */
const UNREAD_MS = 5 * 60_000;
/** Since when, by row. */
const unread = new Map<string, number>();

/**
 * One agent's timeline, read for one row. A read that fails is that agent's trouble alone (`never-stuck-full`): it is
 * logged, the other agents' rows go on, and past `UNREAD_MS` the row is failed and said. Root cause this guards
 * against (review, 2026-12-23): it threw out of the tick, at the same row every tick, so nobody after it was compacted.
 */
async function reading<T>(row: { id: string; agentId: string }, read: () => Promise<T>): Promise<{ value: T } | null> {
  try {
    const value = await read();
    unread.delete(row.id);
    return { value };
  } catch (error) {
    const since = unread.get(row.id) ?? Date.now();
    unread.set(row.id, since);
    console.error(`[smart-session] could not read ${row.agentId.slice(0, 8)}'s timeline for its full conversation`, String(error));
    if (Date.now() - since > UNREAD_MS) {
      unread.delete(row.id);
      grading.delete(row.agentId);
      await failUnlanded(row.id, "its chat could not be read");
    }
    return null;
  }
}

/** The state of a failed full conversation's agent when it was last looked at: only a change is worth another read. */
const lookedAt = new Map<string, string>();

/**
 * How long to keep watching an agent after a compaction, to record what it
 * achieved and to hand it back its state file, once it is at rest.
 *
 * Invariant (`a-running-compaction-is-waited-for`): a session that is still busy is watched for `LANDS_WITHIN_MS`, as
 * long as its hook's record may confirm it. Root cause (2026-12-29): a conversation of 600k tokens takes five to six
 * minutes to compact, so its watch ran out just before it landed. The row said it never compacted, and a
 * continuation it still owed was dropped with it (`mayOwe`).
 */
const GRADE_WINDOW_MS = 5 * 60_000;

/**
 * Agents whose compaction we are still waiting to land.
 *
 * When it does, the post-compaction size is recorded, so the policy can be graded, and the request is confirmed.
 * Its continuation is then owed, read from the queue (`continueOwed`), so a reload or a long turn doesn't lose it.
 */
const grading = new Map<
  string,
  {
    requestId: string;
    deliveredAt: string;
    preTokens: number | null;
    until: number;
    /** A full conversation's, with when its `/compact` left: whether it worked is decided sooner, and said. */
    full?: number;
    /** Set when Paseo queued it: a person's turn may have started first, and it waits behind that one. */
    queued?: { compactId: string; continuationId: string };
  }
>();

/**
 * How often one request may be taken back from Paseo's queue. A `/compact` waits there only when a turn started in the
 * moment before it, or when Paseo couldn't start it; the second would otherwise go round for ever.
 */
const TAKE_BACK_LIMIT = 5;
const takenBack = new Map<string, number>();
const NEVER_STARTED = "Paseo never started the /compact.";

export async function flush<C>(io: TickIo<C>): Promise<void> {
  const settings = await readSettings();
  // The master switch. Off means a queued request waits rather than failing: the
  // agent asked for it, and turning the feature back on should honour that.
  if (!settings.enabled) return;

  const listed = await queue.list();
  const pending = listed.filter((item) => item.state === "pending");
  const owing = listed.some(mayOwe);
  // "Compact before the prompt cache expires": sessions whose last turn ended about a cache lifetime ago, read from
  // the Stop hook's records on disk, so a reload re-arms it (`server/idle-compact.ts`).
  const due = await dueTurnEnds(settings.idleCompact);
  // No queued work, nothing to land, nothing owed and nobody due means no reason to open a connection.
  if (pending.length === 0 && grading.size === 0 && !owing && due.size === 0 && !listed.some(resendDue) && failedOwing(listed).length === 0) return;

  await io.withDaemon(async (client) => {
    const agents = new Map<string, AgentRow>();
    for (const agent of await io.readAgents(client)) agents.set(agent.id, agent);

    // Land compactions that have already happened. Read the hook's records only while one is out or owed.
    const events = grading.size > 0 || owing ? await compactionEvents() : [];
    for (const [agentId, watch] of [...grading]) {
      const agent = agents.get(agentId);
      const busyUntil = Date.parse(watch.deliveredAt) + LANDS_WITHIN_MS;
      if (Date.now() > (agent?.status === "running" ? Math.max(watch.until, busyUntil) : watch.until) || agent === undefined) {
        // Delivered, but the context never shrank: the /compact was cancelled or failed, unless the
        // session's own PostCompact hook says otherwise. Either way this decides it for good.
        grading.delete(agentId);
        await settleUnlanded(watch.requestId);
        if (watch.full) await failUnlanded(watch.requestId);
        continue;
      }
      // Still waiting in Paseo's queue a tick later: it goes back to ours, which checks again before it sends.
      if (watch.queued !== undefined && await takeBack(io, client, agentId, watch.requestId, watch.queued)) {
        grading.delete(agentId);
        continue;
      }
      // Claude Code cancelled it: a message replaced the /compact turn, or a Stop. The session's hook says so
      // (`hooks/cancelled.mjs`); settle now so a retry goes out at the next idle moment, not after the watch.
      const cancelled = await settleIfCancelled(watch.requestId, events);
      if (cancelled) {
        grading.delete(agentId);
        continue;
      }
      // The session's PostCompact/SessionStart:compact hook recorded it after delivery: confirmed now, whatever the
      // agent is doing. A person's message right after the compaction keeps it busy past any watch (2026-11-23).
      let recorded = confirmation({ agentId, state: "sent", settledAt: watch.deliveredAt, confirmedAt: null, postTokens: null }, events);
      const rested = agent.status === "idle" || agent.status === "error";
      if (watch.full && recorded === null && rested) {
        const since = watch.full;
        const read = await reading({ id: watch.requestId, agentId }, async () => await io.readCompactOutcome?.(client, agentId, since) ?? null);
        if (read === null) continue;
        const outcome = read.value;
        if (outcome !== null && "at" in outcome) recorded = outcome.at;
        // Codex compacts outside any turn, so a session at rest without an answer may still be at it: only its own words,
        // or a Claude session at rest for a while, say that it failed.
        else if (outcome !== null || (agent.provider.startsWith("claude") && Date.now() - Date.parse(watch.deliveredAt) > FULL_SETTLE_MS)) {
          grading.delete(agentId);
          await failUnlanded(watch.requestId, outcome === null ? undefined : outcome.failed);
          continue;
        }
      }
      const idle = agent.status === "idle" && agent.usedTokens !== null;
      if (recorded === null) {
        if (watch.full) continue; // Its size is no evidence: a refused turn may report none.
        // Landed means the context really emptied. A wobble of a few tokens, or an idle session with no reading
        // from before, proves nothing: a cancelled /compact leaves the session idle at the same size.
        if (!idle || !landed(watch.preTokens, agent.usedTokens as number)) continue;
      }
      // The size after it, for grading, only while the session sits at it: a turn since has grown it again.
      await queue.update(watch.requestId, { postTokens: idle ? agent.usedTokens : null, confirmedAt: recorded ?? new Date().toISOString() });
      grading.delete(agentId);
    }

    // Continue what landed: at the next idle moment, unless a prompt that came first already carried it.
    const sentTo = await continueOwed(io, client, agents, events);

    // Ours failed, and somebody's own /compact worked since: what it had refused is still owed.
    for (const row of failedOwing(listed)) {
      const agent = agents.get(row.agentId);
      if (agent === undefined || (agent.status !== "idle" && agent.status !== "error")) continue;
      const state = `${agent.status} ${agent.updatedAt ?? Date.now()}`;
      if (lookedAt.get(row.id) === state) continue;
      try {
        const freed = await io.readFreed?.(client, row.agentId, Date.parse(row.settledAt ?? row.createdAt)) ?? null;
        if (freed === null || await settleFailed(row, freed)) lookedAt.set(row.id, state);
      } catch (error) {
        console.error(`[smart-session] could not see whether ${row.agentId.slice(0, 8)} was compacted since`, String(error));
      }
    }

    // Then what a full conversation had refused, behind its continuation.
    for (const row of (await queue.list()).filter(resendDue)) {
      // Longer than its continuation's own cap, so one that is dropped doesn't take the messages with it. Past this it is
      // said, not forgotten.
      if (Date.now() - Date.parse(row.confirmedAt as string) > LOST_CAP_MS) {
        await failResend(row);
        continue;
      }
      if (row.continueAfterCompaction && row.resumedVia === null) continue;
      // Archived (Paseo doesn't list it then), or not back yet after a restart: a message would unarchive and wake it
      // (`gone-agents-are-left-alone`). Still owed if it comes back in time.
      const agent = agents.get(row.agentId);
      if (agent === undefined || agent.archivedAt) continue;
      sentTo.add(row.agentId);
      try {
        await io.resend?.(client, row);
      } catch (error) {
        console.error(`[smart-session] could not send ${row.agentId.slice(0, 8)} its refused messages again; trying once more`, String(error));
      }
    }

    // Queued here, delivered below in this same pass: the cache won't wait another tick.
    if (due.size > 0) {
      pending.push(...await queueIdleCompactions({
        settings: settings.idleCompact,
        freshStateMinutes: settings.freshStateMinutes,
        agents,
        requests: await queue.list(),
        grading: new Set(grading.keys()),
        due,
      }));
    }
    // A daemon that holds a steered message until a running /compact finishes gets the continuation right behind it.
    const queues = queuesContinuation(io.daemonVersion?.(client));

    for (const item of pending) {
      const agent = agents.get(item.agentId);
      // A restart lists every session closed (or not at all) until it reopens: that is not gone, and the request waits
      // for it (`smart-session-owns-compaction`). Only an archived session, or one that never came back, fails it.
      // Root cause (2026-12-16): a VM reset failed a queued compaction this way, and Claude Code's auto-compact took
      // the session 26 minutes later.
      if (agent?.archivedAt || ((agent === undefined || agent.status === "closed") && Date.now() - Date.parse(item.createdAt) > LOST_CAP_MS)) {
        await queue.update(item.id, { state: "failed", error: GONE, settledAt: new Date().toISOString() });
        // Never silently (2026-12-23: three requests of one agent ended here and nobody knew).
        console.warn(`[smart-session] ${item.agentId.slice(0, 8)}'s compaction request was dropped: ${agent === undefined ? "Paseo doesn't list the session" : agent.archivedAt ? "archived" : "closed"}`);
        if (!agent?.archivedAt) await sayInChat(item.agentId, `smart-session-dropped-${item.id}`, DROPPED_NOTICE);
        continue;
      }
      if (agent === undefined || agent.status === "closed") continue;
      // Sending into a live turn steers it instead of arriving as its own
      // instruction, and compacting mid-turn discards exactly the working state the
      // agent has not written down yet. Wait for the next tick instead.
      // An idle-cache compaction is worth sending only while the session still sits idle with a warm cache. Busy, or
      // left over from a tick that couldn't send it (a reload, Smart Compact switched off), it is dropped, not kept for
      // the next idle moment.
      if (item.origin === "idle-cache" && (agent.status !== "idle" || Date.now() - Date.parse(item.createdAt) > IDLE_MARGIN_MS)) {
        await queue.update(item.id, { state: "cancelled", error: IDLE_SKIPPED, settledAt: new Date().toISOString() });
        continue;
      }
      // A person raised this session's lines above where it is before its last-resort compaction went out: it was for the
      // old line. One the agent or a person asked for has no such origin (`queue.add`) and still goes.
      if (item.origin === "last-resort" && item.line !== undefined && agent.usedTokens !== null && agent.maxTokens) {
        const { lastResort } = sessionLines(item.agentId, agent.maxTokens, settings);
        if (lastResort > item.line && (agent.usedTokens / agent.maxTokens) * 100 < lastResort) {
          await queue.update(item.id, { state: "cancelled", error: LINE_MOVED, settledAt: new Date().toISOString() });
          continue;
        }
      }
      // A full conversation rests on its error, and only a compaction gets it off it.
      if (agent.status !== "idle" && !(agent.status === "error" && (item.origin === "full" || conversationFull(agent.lastError)))) continue;
      // Its continuation or a /compact just went out this tick: the agent is busy now, whatever the snapshot says.
      if (sentTo.has(item.agentId)) continue;
      // A /compact delivered earlier has neither landed nor been settled as cancelled: it may still be running, and a
      // second one would cancel it. Root cause (2026-11-12): two queued rows of one agent went out 0.8 s apart in one
      // tick, and the second replaced the first.
      if (grading.has(item.agentId)) continue;

      // Re-queued after a restart cut its send off: if that /compact ran after all, it is settled, never sent again.
      if (item.recoveredAt !== undefined) {
        const ran = compactedAfter(events.length > 0 ? events : await compactionEvents(), item.agentId, Date.parse(item.createdAt));
        if (ran !== null || (agent.usedTokens !== null && landed(item.preTokens, agent.usedTokens))) {
          const at = ran ?? new Date().toISOString();
          await queue.update(item.id, { state: "sent", settledAt: at, confirmedAt: at, postTokens: agent.usedTokens });
          console.log(`[smart-session] ${item.agentId.slice(0, 8)} has compacted since it asked; its /compact is not sent again`);
          continue;
        }
      }
      if (item.origin === "full" && io.readPlan !== undefined) {
        // Someone else compacted it, or it answered after all: whoever did that also has its messages.
        const readPlan = io.readPlan;
        const read = await reading(item, async () => {
          const plan = await readPlan(client, item.agentId);
          await (plan.full ? writePlan(item, plan) : settleFreed(item, plan));
          return plan.full;
        });
        if (read === null || !read.value) continue;
      }
      // Claim before sending, so a crash cannot produce a second /compact.
      const claimed = await queue.update(item.id, { state: "sending", preTokens: agent.usedTokens });
      // Before the send: one that throws may still have arrived.
      sentTo.add(item.agentId);
      try {
        const queued = { compactId: ownMessageId(), continuationId: ownMessageId() };
        const leftAt = Date.now(); // Before the send: what it did may be in the timeline by the time Paseo answers.
        const waits = await io.sendToAgent(client, item.agentId, compactionInstructions(claimed ?? item), { messageId: queued.compactId }) === true;
        const deliveredAt = new Date().toISOString();
        const sent = await queue.update(item.id, { state: "sent", settledAt: deliveredAt });
        grading.set(item.agentId, {
          requestId: item.id,
          deliveredAt,
          preTokens: agent.usedTokens,
          until: Date.now() + (item.origin === "full" ? FULL_WATCH_MS : GRADE_WINDOW_MS),
          ...(item.origin === "full" ? { full: leftAt } : {}),
          ...(waits ? { queued } : {}),
        });
        console.log(`[smart-session] compacted ${item.agentId.slice(0, 8)} (${item.reason})`);
        // Behind a full conversation's /compact nothing is queued: if that fails, it would only be refused too.
        if (item.origin !== "full" && (queues || waits)) await queueContinuation(io, client, sent ?? item, queued.continuationId);
      } catch (error) {
        if (item.origin === "full") {
          await failFull(item, error instanceof Error ? error.message : String(error));
          continue;
        }
        await queue.update(item.id, {
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
          settledAt: new Date().toISOString(),
        });
      }
    }
  });
}

/** A compacted full conversation that has yet to hear what it refused. */
const resendDue = owesResend;

/** A full conversation's `/compact` that ran out without compacting: failed, and the person is told. */
async function failUnlanded(requestId: string, why = "its /compact ended without compacting"): Promise<void> {
  const item = (await queue.list()).find((candidate) => candidate.id === requestId);
  if (item === undefined || item.confirmedAt !== null || item.cancelledAt !== null) return;
  await failFull(item, why);
}

/**
 * A row that may owe a continuation, before the hook's records are read: it asked for one, none went out yet, and
 * it was delivered recently enough to still be confirmed and within `CONTINUATION_CAP_MS` of it.
 */
function mayOwe(item: CompactionRequest): boolean {
  if (item.state !== "sent" || item.settledAt === null || !item.continueAfterCompaction) return false;
  if (item.resumedAt !== null || item.resumedVia !== null || item.cancelledAt !== null || item.retriedBy !== null || item.error !== null) return false;
  return Date.now() - Date.parse(item.settledAt) < CONTINUATION_CAP_MS + LANDS_WITHIN_MS + OWED_SLACK_MS;
}

/**
 * The agent's newer delivered compaction request, or null. Only the newest compaction's continuation can be owed.
 * Mirrored in `hooks/continuation.mjs` (tested).
 */
export function supersededBy(item: CompactionRequest, all: readonly CompactionRequest[]): CompactionRequest | null {
  return all.find((other) => other.id !== item.id && other.agentId === item.agentId && other.state === "sent" && other.settledAt !== null
    && item.settledAt !== null && Date.parse(other.settledAt) > Date.parse(item.settledAt)) ?? null;
}

/** A compaction itself can take minutes; a row this far past its cap is never owed anything. */
const OWED_SLACK_MS = 60 * 60_000;

/** Requests whose continuation send failed in this process: never retried, though the next prompt may still carry it. */
const sendFailed = new Set<string>();

/**
 * Sends each owed continuation (`continuationOwed`) at the agent's next idle moment, exactly once.
 *
 * Invariant: a confirmed compaction's continuation is never silently dropped. The claim file
 * (`server/hooklib/continuation.mjs`) decides who delivers it: the governor here, or `hooks/continuation.mjs` on a
 * prompt that reached the session first; the queue records which (`resumedVia`). Past `CONTINUATION_CAP_MS` after
 * the compaction it is dropped, logged, and the popover says so. Returns the agents sent to.
 */
async function continueOwed<C>(io: TickIo<C>, client: C, agents: Map<string, AgentRow>, events: readonly CompactionEvent[]): Promise<Set<string>> {
  const sentTo = new Set<string>();
  const all = await queue.list();
  for (const item of all.filter(mayOwe)) {
    const confirmed = continuationOwed(item, events);
    if (confirmed === null) continue;
    const who = item.agentId.slice(0, 8);

    // A newer compaction of the same agent supersedes this one: its continuation (or its choice of none) is the
    // current one. Root cause (2026-11-23, beta.19): an agent with two owed rows was sent the older one too.
    if (supersededBy(item, all) !== null) {
      if (readClaim(item.id) === null && claimContinuation(item.id, "stale")) {
        console.log(`[smart-session] dropped ${who}'s older continuation: a newer compaction supersedes it`);
      }
      await queue.update(item.id, { resumedVia: "stale" });
      continue;
    }
    if (item.confirmedAt === null) await queue.update(item.id, { confirmedAt: confirmed });

    // Someone already has it: record who, and never deliver it again.
    const claim = readClaim(item.id);
    if (claim !== null) {
      const via = claim.by === "prompt" ? "prompt" : claim.by === "stale" ? "stale" : claim.by === "queued" ? "queued" : "sent";
      await queue.update(item.id, { resumedVia: via, resumedAt: via === "stale" ? null : (claim.at ?? new Date().toISOString()) });
      if (via === "prompt") console.log(`[smart-session] ${who}'s continuation rode the next message after compacting`);
      continue;
    }

    if (Date.now() - Date.parse(confirmed) > CONTINUATION_CAP_MS) {
      if (claimContinuation(item.id, "stale")) {
        await queue.update(item.id, { resumedVia: "stale" });
        console.log(`[smart-session] dropped ${who}'s continuation: still not idle ${Math.round(CONTINUATION_CAP_MS / 60_000)} min after compacting`);
      }
      continue;
    }

    const agent = agents.get(item.agentId);
    // Codex compacts outside any turn, so its session still rests on the failed one's error.
    const rests = agent?.status === "idle" || (item.origin === "full" && agent?.status === "error");
    if (agent === undefined || !rests || sentTo.has(item.agentId) || sendFailed.has(item.id)) continue;
    const continuation = continuationInstructions(item);
    if (continuation === null || !claimContinuation(item.id, "governor")) continue;

    // A manual /compact leaves the session idle with the task abandoned: no hook fires afterwards that can start a
    // turn. Send one only when the requesting agent explicitly or implicitly chose to continue.
    sentTo.add(item.agentId);
    await sendContinuation(io, client, item, continuation, "sent");
  }
  return sentTo;
}

/**
 * Sends the continuation right behind a delivered `/compact`, on a daemon that holds a steered message until the
 * compaction finishes (`queuesContinuation`, Paseo 0.17.0+). Claimed first (`queued`), so neither the idle route
 * above nor the prompt hook can deliver it too, and a retry of this request sends none (`retryRequest`). The text
 * reads right whether or not the compaction lands (`queuedResumeInstructions`). Only queue rows reach here, so a
 * `/compact` a person typed is still followed by nothing.
 */
async function queueContinuation<C>(io: TickIo<C>, client: C, item: CompactionRequest, messageId: string): Promise<void> {
  const continuation = queuedContinuationInstructions(item);
  if (continuation === null || !claimContinuation(item.id, "queued")) return;
  await sendContinuation(io, client, item, continuation, "queued", messageId);
}

/**
 * Invariant (`queued-compact-taken-back`): a `/compact` never waits in Paseo's queue, where nothing checks it again.
 * It is queued so it can't replace a turn (`sends-never-replace`); when a person's turn got there first, the next tick
 * takes it and its continuation back and the request is pending again, so it goes out at the next idle moment, or not
 * at all when the session was compacted meanwhile. Withdrawn first and its continuation after: once the `/compact` is
 * starting, neither moves. True when it was taken back.
 */
async function takeBack<C>(io: TickIo<C>, client: C, agentId: string, requestId: string, queued: { compactId: string; continuationId: string }): Promise<boolean> {
  const withdraw = async (messageId: string) => await io.withdraw?.(client, agentId, messageId) === true;
  if (!await withdraw(queued.compactId)) return false;
  const times = (takenBack.get(requestId) ?? 0) + 1;
  takenBack.set(requestId, times);
  const item = (await queue.list()).find((candidate) => candidate.id === requestId);
  if (item === undefined) return true;
  // One that already left is the agent's: it stays recorded as queued, and no second one follows.
  const alone = item.resumedVia !== "queued" || await withdraw(queued.continuationId);
  if (alone && item.resumedVia === "queued") releaseClaim(requestId);
  if (times > TAKE_BACK_LIMIT) {
    await queue.update(requestId, { state: "failed", error: NEVER_STARTED, settledAt: new Date().toISOString() });
    console.log(`[smart-session] ${agentId.slice(0, 8)}'s /compact never started; given up after ${TAKE_BACK_LIMIT} tries`);
    return true;
  }
  await queue.update(requestId, { state: "pending", settledAt: null, recoveredAt: new Date().toISOString(), ...(alone ? { resumedAt: null, resumedVia: null } : {}) });
  console.log(`[smart-session] ${agentId.slice(0, 8)}'s /compact was still waiting behind a turn; taken back until that ends`);
  return true;
}

/** The continuation's one send, for both routes. A failed send is never retried from here; the next prompt may carry it. */
async function sendContinuation<C>(io: TickIo<C>, client: C, item: CompactionRequest, text: string, via: "sent" | "queued", messageId?: string): Promise<void> {
  const who = item.agentId.slice(0, 8);
  try {
    await io.sendToAgent(client, item.agentId, text, via === "queued" ? { steer: true, messageId } : undefined);
    await queue.update(item.id, { resumedAt: new Date().toISOString(), resumedVia: via });
    console.log(via === "queued" ? `[smart-session] queued ${who}'s continuation behind its /compact` : `[smart-session] sent ${who} its continuation after compacting`);
  } catch (error) {
    // Not sent again from here (it may have arrived), but the next prompt may still carry it, so the claim goes back.
    sendFailed.add(item.id);
    releaseClaim(item.id);
    console.error(`[smart-session] could not continue ${who}`, String(error));
  }
}

async function compactionEvents(): Promise<CompactionEvent[]> {
  return readCompactionEvents();
}

/**
 * Settles a delivered compaction the session recorded as cancelled, unless a compaction is confirmed after all.
 * True when it was settled (or already was).
 */
async function settleIfCancelled(requestId: string, events: readonly CompactionEvent[]): Promise<boolean> {
  const item = (await queue.list()).find((candidate) => candidate.id === requestId);
  if (item === undefined) return true;
  if (item.cancelledAt !== null) return true;
  if (confirmation(item, events) !== null) return false;
  const cancel = cancellation(item, events);
  if (cancel === null) return false;
  const settled = await queue.settleCancelled(requestId, cancel);
  if (settled !== null) {
    if (item.origin === "full") dropStash(requestId); // The retry reads its messages afresh.
    const who = item.agentId.slice(0, 8);
    console.log(settled.retry !== null
      ? `[smart-session] ${who}'s /compact was cancelled (${cancel.cause}); retry ${settled.retry.attempt} queued`
      : `[smart-session] ${who}'s /compact was cancelled (${cancel.cause}); not retried (${settled.verdict})`);
  }
  return true;
}

/** A delivered compaction whose watch ran out: confirmed by the hook's record, settled as cancelled, or marked as never compacted. */
async function settleUnlanded(requestId: string): Promise<void> {
  const item = (await queue.list()).find((candidate) => candidate.id === requestId);
  if (item === undefined || confirmation(item) !== null || item.cancelledAt !== null) return;
  const events = await compactionEvents();
  if (await settleIfCancelled(requestId, events)) return;
  const at = confirmation(item, events);
  await queue.update(requestId, at !== null ? { confirmedAt: at } : { error: NOT_COMPACTED });
  if (at === null) console.log(`[smart-session] ${item.agentId.slice(0, 8)}'s /compact was delivered but never compacted`);
}


/** Forgets what this process watched, on teardown (and between tests). */
export function resetTick(): void {
  grading.clear();
  takenBack.clear();
  sendFailed.clear();
  unread.clear();
  lookedAt.clear();
}
