/**
 * The Governor: letting an agent compact itself.
 *
 * An agent cannot run `/compact` — it is a client command, not something the model
 * can invoke. But Paseo parses slash commands out of any message sent to an agent
 * and honours the root-only set, `compact` included, so a request routed through
 * the daemon becomes a real compaction with real custom instructions. Verified end
 * to end: 39,325 -> 6,160 tokens with instructions honoured (RESEARCH.md §7.1).
 */

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { formatCompactTokens, formatRelative } from "./format.ts";
import { ThresholdsSchema } from "./smart-session.ts";

export const CompactionStateSchema = z.enum(["pending", "sending", "sent", "failed", "cancelled"]);

export const CompactionRequestSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  /** Why the agent asked, in its own words. Goes into the compaction instructions. */
  reason: z.string(),
  /** A file the agent considers authoritative, re-read after compaction. */
  statePath: z.string().nullable(),
  /** Whether to start another model turn after the compaction lands. */
  continueAfterCompaction: z.boolean(),
  /** Exact follow-up chosen by the agent, or null for the state-aware default. */
  continuationMessage: z.string().nullable(),
  createdAt: z.string(),
  state: CompactionStateSchema,
  /** When the request settled: for `sent`, when `/compact` was delivered, which is not when it compacted. */
  settledAt: z.string().nullable(),
  /**
   * When the compaction is known to have happened: the context shrank after delivery. Null until
   * then, and for good when it never did (cancelled or failed; `error` then says so). See
   * `confirmation`.
   */
  confirmedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Context occupancy either side of the compaction, for grading the policy. */
  preTokens: z.number().nullable(),
  postTokens: z.number().nullable(),
  /**
   * When the requested continuation message was sent.
   *
   * Nothing in Claude Code restarts a task after a manual `/compact` — verified
   * across 190 real compactions, 163 of which stopped dead waiting for a person
   * (`RESEARCH.md` §3.4). When the agent wants to keep working, the governor says
   * the default or agent-supplied follow-up once and records that it did.
   */
  resumedAt: z.string().nullable(),
  /**
   * How the continuation went: `sent` by the governor at an idle moment, `queued` sent right behind the `/compact` on a
   * daemon that holds it until the compaction ends (`queuesContinuation`), `prompt` added to the next message that
   * reached the session (`hooks/continuation.mjs`), `stale` dropped because the session stayed busy past
   * `CONTINUATION_CAP_MS` after the compaction. Null while it waits, when none was asked for, and on older rows.
   */
  resumedVia: z.enum(["sent", "queued", "prompt", "stale"]).nullable(),
  /** 0 for a request an agent or person made; n for the governor's nth retry of a cancelled one. */
  attempt: z.number(),
  /** The cancelled request this one retries, or null. */
  retryOf: z.string().nullable(),
  /** The retry queued for this one after it was cancelled, or null. */
  retriedBy: z.string().nullable(),
  /** When Claude Code cancelled this delivered `/compact` ("Compaction canceled."), or null. */
  cancelledAt: z.string().nullable(),
  /** What cancelled it: a message that replaced the turn, or a Stop with nothing after it. */
  cancelCause: z.enum(["replaced", "stopped"]).nullable(),
  /**
   * Who started it: absent for an agent's own request (and every row from before this field); `idle-cache` for
   * "Compact before the prompt cache expires", which the person turned on (`shared/idle-compact.ts`). Never retried
   * after a cancel and never followed by a continuation. `last-resort` when the session passed the last-resort line
   * (`lastResortLine`) with no compaction of its own: Smart Session's own, with the state file and a continuation,
   * retried like the agent's own. `full` when a turn failed because the conversation is full (`server/full.ts`).
   */
  origin: z.enum(["idle-cache", "last-resort", "full"]).optional(),
  /** `last-resort`: the line it passed, in percent. Raised above the session since, it is dropped (`LINE_MOVED`). */
  line: z.number().optional(),
  /** `full` only: the ids of the messages it refused, which Smart Session sends again after the compaction. */
  resend: z.array(z.string()).optional(),
  /** When those went out. */
  resentAt: z.string().optional(),
  /** When startup re-queued it after a restart lost it (`queue.recoverLost`); absent otherwise. */
  recoveredAt: z.string().optional(),
});
export type CompactionRequest = z.infer<typeof CompactionRequestSchema>;

/** What a queued request fails with when its session was archived, or never came back within `LOST_CAP_MS`. */
export const GONE = "The session was archived, or did not come back within 6 hours.";

/** What versions before 3.9.7 wrote for a session that was only closed or not yet listed after a restart. */
export const LEGACY_GONE = "The target session is gone.";

/**
 * How long a queued compaction waits for its session to come back after a restart, and how far back startup looks for
 * one a restart lost. A restart lists every session closed until it reopens; that is not gone.
 */
export const LOST_CAP_MS = 6 * 60 * 60_000;

/** The last resort never queues within this long of the session's previous compaction request. */
/** On a last-resort row that was dropped because a person raised the session's lines before it went out. */
export const LINE_MOVED = "Its compact lines were raised first.";
export const LAST_RESORT_COOLDOWN_MS = 10 * 60_000;

/** Whether the context emptied the way a compaction empties it, not by a few tokens. */
export function landed(preTokens: number | null, usedTokens: number): boolean {
  return preTokens !== null && preTokens > 0 && usedTokens < preTokens * COMPACTED_FRACTION;
}

/** A compaction leaves well under this share of the context it started with (300k becomes 20-60k). */
const COMPACTED_FRACTION = 0.6;

/** What the governor writes when a delivered `/compact` never compacted. */
export const NOT_COMPACTED = "The /compact was delivered but no compaction followed (cancelled or failed), so it does not count.";

/** The session hook's record of a delivered `/compact` that Claude Code cancelled (`hooks/cancelled.mjs`). */
export const CANCEL_EVENT = "CompactCanceled";

/** Retries per agent per hour. A session that keeps getting messages mid-compaction gets this many, then a report. */
export const RETRY_LIMIT = 2;
export const RETRY_WINDOW_MS = 60 * 60_000;

export type CancelCause = "replaced" | "stopped";
export interface Cancellation {
  at: string;
  cause: CancelCause;
}

/**
 * Whether the session recorded that this delivered `/compact` was cancelled, and by what.
 *
 * Paseo 0.16 cannot steer a message into a slash-command turn, so a message that reaches an agent
 * while its `/compact` runs replaces the turn and Claude Code cancels the compaction ("replaced").
 * A Stop leaves the same line with no message after it ("stopped"). The hook ties its record to
 * the request it found delivered, so a record never applies to a different request.
 */
export function cancellation(
  item: Pick<CompactionRequest, "id" | "agentId" | "state" | "settledAt">,
  events: readonly { agentId?: unknown; event?: unknown; at?: unknown; requestId?: unknown; cause?: unknown }[],
): Cancellation | null {
  if (item.state !== "sent" || item.settledAt === null) return null;
  const record = events.find((event) => event.event === CANCEL_EVENT && event.agentId === item.agentId && event.requestId === item.id && typeof event.at === "string");
  if (record === undefined) return null;
  return { at: record.at as string, cause: record.cause === "stopped" ? "stopped" : "replaced" };
}

/**
 * What happens to a cancelled `/compact`: retried, or reported with the reason it was not.
 *
 * A Stop is a person's decision and is never retried. A replaced one is, at the next idle moment,
 * unless another request for the agent is already waiting (that one lands instead) or the agent
 * already had `RETRY_LIMIT` retries this hour. Mirrored by `retryVerdict` in `hooks/cancelled.mjs`.
 */
export type RetryVerdict = "retry" | "stopped" | "queued" | "limit" | "idle";

export function retryVerdict(
  items: readonly Pick<CompactionRequest, "id" | "agentId" | "state" | "createdAt" | "retryOf">[],
  item: Pick<CompactionRequest, "id" | "agentId" | "origin">,
  cause: CancelCause,
  now: number,
): RetryVerdict {
  if (cause === "stopped") return "stopped";
  // Compacting an idle session before its cache expired: a message that replaced it found the cache warm and the
  // session busy, which is what the compaction was saving for. Nothing to retry.
  if (item.origin === "idle-cache") return "idle";
  const mine = items.filter((other) => other.agentId === item.agentId && other.id !== item.id);
  if (mine.some((other) => other.state === "pending" || other.state === "sending")) return "queued";
  const recent = mine.filter((other) => other.retryOf !== null && other.retryOf !== undefined && now - Date.parse(other.createdAt) < RETRY_WINDOW_MS);
  return recent.length >= RETRY_LIMIT ? "limit" : "retry";
}

/** What the governor writes on a cancelled `/compact`, per verdict. Says what happened and what happens next. */
export function cancelledError(verdict: RetryVerdict): string {
  switch (verdict) {
    case "retry": return "Cancelled while it ran: a message reached the agent mid-compaction and replaced the turn. Retried once the agent is idle.";
    case "queued": return "Cancelled while it ran: a message reached the agent mid-compaction and replaced the turn. Not retried: another compaction is already queued.";
    case "limit": return `Cancelled while it ran: a message reached the agent mid-compaction and replaced the turn. Not retried: ${RETRY_LIMIT} retries already this hour.`;
    case "stopped": return "Stopped while it ran, with no message after it. Not retried: a Stop is deliberate.";
    case "idle": return "Cancelled while it ran: a message reached the idle session first. Not retried: it was compacting only before the prompt cache expired.";
  }
}

/**
 * What the last compaction did, in one line (the popover's "Last compaction").
 *
 * Invariant: a requested compaction either lands, or is retried and visibly reported; never silently
 * dropped. Every way a request can end has its own line here, and `compaction.test.ts` walks them.
 */
export function compactionLine(item: CompactionRequest | undefined, now: number): string {
  if (item === undefined) return "None yet";
  if ((item.state === "pending" || item.state === "sending") && item.origin === "idle-cache") return "Queued · before the prompt cache expires";
  if ((item.state === "pending" || item.state === "sending") && item.origin === "last-resort") return "Queued · past the last-resort line, sent when this turn ends";
  if ((item.state === "pending" || item.state === "sending") && item.origin === "full") return "Conversation full · compacting it now";
  if (item.state === "pending" || item.state === "sending") return item.attempt > 0 ? `Interrupted · retry ${item.attempt} sent when idle` : "Queued · sent when this turn ends";
  if (item.state === "failed") return `Failed ${formatRelative(item.settledAt ?? item.createdAt, now)}`;
  if (item.state === "cancelled" && item.origin === "idle-cache") return `Skipped · busy or too late · ${formatRelative(item.settledAt ?? item.createdAt, now)}`;
  if (item.state === "cancelled" && item.error === LINE_MOVED) return `Dropped · its lines were raised · ${formatRelative(item.settledAt ?? item.createdAt, now)}`;
  if (item.state === "cancelled") return `Cancelled ${formatRelative(item.settledAt ?? item.createdAt, now)}`;
  // Delivered is not compacted: a /compact can be cancelled or fail (`confirmation`).
  const confirmed = confirmation(item);
  if (confirmed === null) {
    const sent = formatRelative(item.settledAt ?? item.createdAt, now);
    if (item.cancelCause === "stopped") return `Stopped · not retried · ${sent}`;
    if (item.cancelCause === "replaced") {
      if (item.origin === "idle-cache") return `Interrupted · a message came first · ${sent}`;
      if (item.retriedBy !== null) return `Interrupted · retry ${item.attempt + 1} sent when idle`;
      return item.error === cancelledError("limit") ? "Interrupted · retry limit reached" : "Interrupted · newer one queued";
    }
    return `${item.error !== null ? "Didn't compact" : "Not confirmed"} · sent ${sent}`;
  }
  const when = formatRelative(confirmed, now);
  const sizes = item.preTokens !== null && item.postTokens !== null ? ` · ${formatCompactTokens(item.preTokens)} → ${formatCompactTokens(item.postTokens)}` : "";
  const continued = continuationNote(item, Date.parse(confirmed), now);
  const why = item.origin === "idle-cache" ? " · before the prompt cache expired" : item.origin === "last-resort" ? " · at the last-resort line" : item.origin === "full" ? " · the conversation was full" : "";
  return `${when}${sizes}${why}${item.attempt > 0 ? ` · on retry ${item.attempt}` : ""}${continued === null ? "" : ` · ${continued}`}`;
}

/** How the continuation of a confirmed compaction went, in the popover's words, or null when none was asked for. */
export function continuationNote(item: Pick<CompactionRequest, "continueAfterCompaction" | "resumedVia" | "resumedAt">, confirmedMs: number, now: number): string | null {
  if (!item.continueAfterCompaction) return null;
  switch (item.resumedVia) {
    case "sent": return "continuation sent";
    case "queued": return "continuation queued behind it";
    case "prompt": return "continuation added to the next message";
    case "stale": return "continuation dropped as stale";
  }
  // Rows from before `resumedVia` say only `resumedAt`; one older than the cap with neither is history nobody can
  // tell apart, so it says nothing rather than promise a send.
  if (item.resumedAt !== null) return "continuation sent";
  return now - confirmedMs <= CONTINUATION_CAP_MS ? "continuation sent when idle" : null;
}

/**
 * How long after a confirmed compaction its continuation may still go out. A session busy or idle for longer than this
 * gets no task restart from hours ago; the governor logs and drops it (`resumedVia: "stale"`). Mirrored in
 * `hooks/continuation.mjs` (tested).
 */
export const CONTINUATION_CAP_MS = 2 * 60 * 60_000;

/**
 * When the compaction whose continuation is still owed was confirmed, or null when nothing is owed.
 *
 * Invariant: a confirmed compaction's continuation is never silently dropped. It is owed from the moment the
 * compaction is confirmed (whatever the agent is doing) until the governor sends it at an idle moment, the next
 * prompt carries it (`hooks/continuation.mjs`), or `CONTINUATION_CAP_MS` passes. Only queue rows owe one, so a
 * `/compact` a person typed is never followed by anything. Mirrored by `owedSince` in `hooks/continuation.mjs`.
 */
export function continuationOwed(
  item: CompactionRequest,
  events: readonly { agentId?: unknown; event?: unknown; at?: unknown }[] = [],
): string | null {
  if (!item.continueAfterCompaction || item.resumedAt !== null || item.resumedVia !== null) return null;
  if (item.cancelledAt !== null || item.retriedBy !== null || item.error !== null) return null;
  const confirmed = confirmation(item, events);
  // Recorded by the governor, or read from the hook's record of a compaction soon after delivery: a person's own
  // `/compact` hours after a delivery whose watch a reload lost is not this request landing.
  if (confirmed === null || item.confirmedAt !== null || item.postTokens !== null) return confirmed;
  return Date.parse(confirmed) - Date.parse(item.settledAt ?? "") <= LANDS_WITHIN_MS ? confirmed : null;
}

/** A hook record this long after delivery isn't taken as the request landing, when the governor didn't see it land. */
export const LANDS_WITHIN_MS = 15 * 60_000;

/**
 * What the next prompt is told when it arrives before the continuation went out. The continuation rides that turn
 * instead of a second message. Mirrored in `hooks/continuation.mjs` (tested).
 */
export function promptContinuation(continuation: string): string {
  return `Smart Compact: before compacting you asked to carry on with: ${continuation} Answer this message first, then carry on with that if it still applies.`;
}

/** The retry of a cancelled request: the same ask, queued again. */
export function retryRequest(item: CompactionRequest, id: string, createdAt: string): CompactionRequest {
  return {
    id,
    agentId: item.agentId,
    reason: item.reason,
    statePath: item.statePath,
    // A continuation already queued behind the cancelled /compact stays the only one: the retry sends none.
    continueAfterCompaction: item.continueAfterCompaction && item.resumedVia !== "queued",
    continuationMessage: item.continuationMessage,
    createdAt,
    state: "pending",
    settledAt: null,
    confirmedAt: null,
    error: null,
    preTokens: null,
    postTokens: null,
    resumedAt: null,
    resumedVia: null,
    attempt: item.attempt + 1,
    retryOf: item.id,
    retriedBy: null,
    cancelledAt: null,
    cancelCause: null,
    // A last-resort retry is still the last resort: its card and Last compaction say so.
    ...(item.origin === "last-resort" ? { origin: "last-resort" as const, ...(item.line === undefined ? {} : { line: item.line }) } : {}),
    ...(item.origin === "full" ? { origin: "full" as const, resend: item.resend ?? [] } : {}),
  };
}

/**
 * When a queued compaction is known to have happened, or null.
 *
 * Invariant: a compaction counts only once it is confirmed. A request, a delivery and a
 * cancelled or failed `/compact` never count: the person or the client can cancel a delivered
 * `/compact` ("Compaction canceled."), which leaves the request `sent`. Confirmed means the
 * context shrank after delivery (`confirmedAt`, or `postTokens` on rows from before that field), or
 * the session's PostCompact or SessionStart:compact hook recorded a compaction after delivery
 * (`events`, the hook's `compaction-events.jsonl`). `hooks/ask.mjs` mirrors this as `confirmedAt`.
 */
export function confirmation(
  item: Pick<CompactionRequest, "agentId" | "state" | "settledAt" | "confirmedAt" | "postTokens">,
  events: readonly { agentId?: unknown; event?: unknown; at?: unknown }[] = [],
): string | null {
  if (item.state !== "sent" || item.settledAt === null) return null;
  if (item.confirmedAt) return item.confirmedAt;
  if (typeof item.postTokens === "number") return item.settledAt;
  const delivered = Date.parse(item.settledAt);
  const record = events.find((event) => event.agentId === item.agentId
    && (event.event === "PostCompact" || event.event === "SessionStart")
    && typeof event.at === "string" && Date.parse(event.at) >= delivered);
  return record === undefined ? null : (record.at as string);
}

/**
 * Queues a compaction for an agent, delivered once that agent is idle.
 *
 * Never delivered mid-turn: a message arriving during a turn steers it instead of
 * arriving as its own instruction, and a compaction that interrupts a half-finished
 * tool sequence loses exactly the state the agent had not written down yet.
 */
export const requestCompaction = defineRpc({
  name: "smart-session.compact.request",
  input: z.object({
    agentId: z.string(),
    reason: z.string(),
    statePath: z.string().nullable().optional(),
    continueAfterCompaction: z.boolean().optional(),
    continuationMessage: z.string().min(1).nullable().optional(),
  }),
  // `joined`: the agent already had a request waiting (a retry, or its own earlier ask), which now carries this one.
  // `unmapped`: the last summary's pending items that map to no state-file line or Follow-up task, each listed once
  // (`no-pending-item-lives-only-in-a-summary`).
  output: z.object({
    request: CompactionRequestSchema,
    joined: z.boolean().optional(),
    unmapped: z.array(z.object({ text: z.string(), group: z.string().nullable() })).optional(),
    // `undisposed`: developer turns Follow-up has no task for yet, each named once (`open-tasks-survive-compaction`).
    undisposed: z.array(z.object({ turn: z.string(), at: z.string(), words: z.string() })).optional(),
  }),
});

export const listCompactions = defineRpc({
  name: "smart-session.compact.list",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({ items: z.array(CompactionRequestSchema) }),
});

export const cancelCompaction = defineRpc({
  name: "smart-session.compact.cancel",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const OwnLinesSchema = z.object({ compact: z.number(), now: z.number().nullable() });

export const AgentEnrolmentSchema = z.object({
  agentId: z.string(),
  enrolled: z.boolean(),
  /** True when a person said so, false when it was inferred from a state file. */
  explicit: z.boolean(),
});

/**
 * Everything the composer pill draws itself from, in one round trip.
 *
 * `enabled` rides along because it decides whether there is a pill at all: with the
 * feature switched off there is nothing for one to say, and a pill that read
 * "paused" would just be a second way of spelling off.
 */
export const EnrolmentStateSchema = z.object({
  showPill: z.boolean(),
  enabled: z.boolean(),
  /** Only agents with a state file or an explicit answer. Anyone absent is off. Empty in an answer to `since`. */
  agents: z.array(AgentEnrolmentSchema),
  /** In an answer to `since`: the enrolled agents' keys (`enrolmentKey`), absent when they are the ones the caller has. */
  enrolled: z.array(z.string()).optional(),
  version: z.string().optional(),
  /** The compact bands, so a pill can mark where its session will be asked. Optional for older daemons. */
  thresholds: ThresholdsSchema.optional(),
  hardLimitPct: z.number().optional(),
  /** Sessions with lines of their own, by `enrolmentKey`. Sent with the enrolled list, and only then. */
  lines: z.record(z.string(), OwnLinesSchema).optional(),
});
export type EnrolmentState = z.infer<typeof EnrolmentStateSchema>;

/** An agent in the enrolled list: a UUID's first 13 characters tell agents apart at under half the size. */
export const enrolmentKey = (agentId: string): string => (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(agentId) ? agentId.slice(0, 13) : agentId);

export const enrolmentState = defineRpc({
  name: "smart-session.enrolment.state",
  /** `since`: the version the caller has ("" for none); unchanged enrolment then isn't sent again (`small-replies`). */
  input: z.object({ since: z.string().optional() }),
  output: EnrolmentStateSchema,
});

export const setEnrolment = defineRpc({
  name: "smart-session.enrolment.set",
  input: z.object({ agentId: z.string(), enrolled: z.boolean() }),
  output: z.object({ agent: AgentEnrolmentSchema }),
});

/** One session's own compact lines, in percent; `compact` null goes back to the defaults, `now` null follows `compact`. */
export const setSessionLines = defineRpc({
  name: "smart-session.lines.set",
  input: z.object({ agentId: z.string(), compact: z.number().nullable(), now: z.number().nullable().optional() }),
  output: z.object({ own: OwnLinesSchema.nullable() }),
});

/**
 * The instructions sent with `/compact`.
 *
 * Two jobs. It tells the summarizer what this particular task cannot afford to
 * lose, and — when the agent named a state file — it points the continuation at the
 * one thing on disk that is authoritative, so the quality of the summary stops
 * being load-bearing.
 */
export function compactionInstructions(request: {
  reason: string;
  statePath: string | null;
  attempt?: number;
}): string {
  const parts = [
    "/compact",
    `Preserve: the current goal, the step in progress and its exact next action, decisions already made and why, and every approach already tried and rejected.`,
    `Keep verbatim, character for character: every exact command the task relies on, including the Commands section of the state file.`,
    `Discard: file contents already read, superseded plans, and tool output that has been acted on.`,
    `Reason for compacting now: ${request.reason}`,
  ];
  if (request.statePath !== null && request.statePath !== "") {
    parts.push(
      `Authoritative state lives at ${request.statePath}. Re-read that file before acting; where it disagrees with this summary, the file wins.`,
    );
  }
  if (request.attempt !== undefined && request.attempt > 0) parts.push(retryLine(request.attempt));
  return parts.join(" ");
}

/** The last sentence of a retried `/compact`, which the timeline card reads back (`promptCard`). */
export function retryLine(attempt: number): string {
  return `Retry ${attempt}: the previous /compact was cancelled because a message reached the agent while it ran.`;
}

/**
 * What the continuation is told, once the compaction has landed.
 *
 * This is the second and last message Paseo sends, and it exists because no hook
 * can do it. `PostCompact` cannot inject at all; `SessionStart:compact` injects
 * context but starts no turn — its `initialUserMessage` field is only ever read at
 * process startup; and `Stop` does not fire for a `/compact`, because a command
 * runs no model turn. All three were tested against 2.1.263 (`RESEARCH.md` §3.4).
 *
 * Deliberately short. The state file holds the task and the summary holds the
 * conversation, so restating either here would only give the continuation a third
 * account to reconcile.
 */
export function resumeInstructions(request: { statePath: string | null }): string {
  if (request.statePath === null || request.statePath === "") {
    return (
      "That compaction was the one you asked for. Pick the task back up from the summary above and carry on from the next action it describes — " +
      "and write your task state to disk with the checkpoint tool now, so the next one costs nothing."
    );
  }
  return (
    `That compaction was the one you asked for. Re-read ${request.statePath} and continue from its "Current step" section. ` +
    "Where the file disagrees with the summary above, the file is correct — it was written deliberately; the summary was compressed automatically. " +
    "Carry on from there without asking what to do next."
  );
}

/**
 * Resolves the optional second message after a queued compaction lands.
 *
 * Continuing remains the default for requests made by older plugin versions, but
 * the requesting agent can suppress the turn when its task is already complete or
 * replace the state-aware default with the exact next instruction it needs.
 */
export function continuationInstructions(request: {
  continueAfterCompaction: boolean;
  continuationMessage: string | null;
  statePath: string | null;
}): string | null {
  if (!request.continueAfterCompaction) return null;
  return request.continuationMessage ?? resumeInstructions({ statePath: request.statePath });
}

/** The first Paseo whose Claude session takes a steered message during a compaction and holds it until it ends. */
export const QUEUED_CONTINUATION_SINCE = [0, 17, 0] as const;

/**
 * Whether a daemon of this version holds a steered message until a running `/compact` finishes, from
 * `server_info.version` ("0.17.4"). Paseo 0.17.0 (getpaseo/paseo#10028) made `steerActiveTurn` accept a steer while
 * Claude compacts; before it the steer was refused, the turn replaced, and the compaction cancelled. Unknown,
 * unreadable or a prerelease of 0.17.0: no, so the continuation waits for the compaction as before.
 */
export function queuesContinuation(version: string | null | undefined): boolean {
  const match = typeof version === "string" ? /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?/.exec(version.trim()) : null;
  if (!match) return false;
  const have = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) if (have[i] !== QUEUED_CONTINUATION_SINCE[i]) return have[i]! > QUEUED_CONTINUATION_SINCE[i]!;
  return match[4] === undefined;
}

/** How the default queued continuation starts; the chat card reads it back (`promptCard`). */
export const QUEUED_PREFIX = "Smart Compact queued this behind the /compact you asked for, to run once it finishes.";

/**
 * The default continuation sent right behind the `/compact` (`queuesContinuation`). It is written before anyone knows
 * whether the compaction lands, so it reads right either way: a compaction cancelled or failed leaves no summary.
 */
export function queuedResumeInstructions(request: { statePath: string | null }): string {
  if (request.statePath === null || request.statePath === "") {
    return (
      `${QUEUED_PREFIX} Pick the task back up from the compaction summary above (or from where you were, if no compaction ran) and carry on from its next action — ` +
      "and write your task state to disk with the checkpoint tool now, so the next one costs nothing."
    );
  }
  return (
    `${QUEUED_PREFIX} Re-read ${request.statePath} and continue from its "Current step" section. ` +
    "Where the file disagrees with the compaction summary, the file is correct — it was written deliberately; the summary was compressed automatically. " +
    "Carry on from there without asking what to do next."
  );
}

/** The continuation to queue behind the `/compact`, or null when none was asked for. The agent's own text is sent as is. */
export function queuedContinuationInstructions(request: {
  continueAfterCompaction: boolean;
  continuationMessage: string | null;
  statePath: string | null;
}): string | null {
  if (!request.continueAfterCompaction) return null;
  return request.continuationMessage ?? queuedResumeInstructions({ statePath: request.statePath });
}
