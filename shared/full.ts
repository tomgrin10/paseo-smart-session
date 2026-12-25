/**
 * A full conversation: what it looks like, and what the messages it refused are owed (`never-stuck-full`).
 *
 * Once a conversation has outgrown the model's window every turn fails at once, whatever is sent, until it is
 * compacted. The provider says so in its own words, and Paseo passes those on as the turn's error.
 */

/** Whose full conversations Smart Session compacts itself, by base provider: both take `/compact` through Paseo. */
export const FULL_PROVIDERS: readonly string[] = ["claude", "codex"];
/** A custom provider built on one of them carries its name in front ("claude-acme"). */
export const handlesProvider = (provider: string): boolean => FULL_PROVIDERS.some((base) => provider === base || provider.startsWith(`${base}-`));

/**
 * The providers' own words for a conversation longer than the model can read. Kept word for word the same as
 * Follow-up's `shared/full-words.ts`, with its examples (`full.test.ts`), so both recognise the same turns. A
 * usage limit, a rate limit, and a limit on what one reply may write are other errors.
 */
const FULL: readonly RegExp[] = [
  /\bprompt(?: is|_is)?[ _]too[ _]long\b/i, // Claude ("Prompt is too long", "prompt_too_long"), GitHub Copilot's API
  /\binput is too long(?: for requested model)?\b/i, // Claude on Bedrock
  /\bcontext_length_exceeded\b/i, // OpenAI's code, OpenCode and Pi pass it on
  /\bcontext_?window_?exceeded\b/i, // Codex's codexErrorInfo
  /\bran out of room in the model'?s context window\b/i, // Codex
  /\b(?:input|prompt|request|conversation|messages?)\b[^.\n]{0,60}\bexceeds? (?:the |your )?(?:model'?s )?(?:maximum )?context (?:window|length|limit)\b/i, // OpenAI
  /\bmaximum context length is [\d,]+ tokens\b/i, // OpenAI chat completions, vLLM, OpenRouter
  /\binput token count\b[^.\n]{0,40}\bexceeds the maximum number of tokens\b/i, // Gemini
  /\binput length and `?max_tokens`? exceed context limit\b/i, // Anthropic's API
];
/** Whether a turn's error says the conversation is full. For error text only, never for what an agent wrote. */
export const conversationFull = (message: unknown, code?: unknown): boolean =>
  typeof message === "string" && FULL.some(r => r.test(message.replace(/\s+/g, " "))) || typeof code === "string" && FULL.some(r => r.test(code));

/** One message the full conversation refused. `from` is the agent that wrote it, or null for a person or a plugin. */
export interface Refused {
  readonly id: string;
  readonly text: string;
  readonly from: string | null;
  readonly fromServer: string | null;
  /** Images it carried. They can't be sent again from here, so the message says so. */
  readonly images: number;
}

export interface FullPlan {
  /** The conversation is full now: its last turn failed on it, and nothing has compacted it or asked to since. */
  readonly full: boolean;
  /** Messages since the last turn that did anything, oldest first, each answered by nothing but the error. */
  readonly refused: readonly Refused[];
  /** The turn that filled it was already working, so its task needs carrying on, not its message again. */
  readonly interrupted: boolean;
  /**
   * Refused messages a compaction nobody asked for left behind: Codex, full, compacts itself on the next message and
   * answers only that one.
   */
  readonly left: readonly Refused[];
  /** When the last turn failed on it, or null. */
  readonly at: string | null;
}

/** A timeline entry as Paseo's `fetchAgentTimeline` (canonical) lists it; only what is read here. */
export interface TimelineEntry {
  readonly timestamp?: string;
  readonly item?: {
    readonly type?: string;
    readonly text?: string;
    readonly message?: string;
    readonly status?: string;
    readonly messageId?: string;
    readonly clientMessageId?: string;
    readonly callId?: string;
    readonly images?: readonly unknown[];
    readonly agentMessage?: { readonly event?: string; readonly text?: string; readonly sender?: { readonly id?: string; readonly serverId?: string } };
  };
}

const AGENT_MESSAGE = "paseo-agent-message:";
const ENVELOPE = /\s*<paseo-message(?:\s+[a-z-]+="[^"<>]*")+\/>\s*$/;
/**
 * Messages nobody waits for: Follow-up's Retry, its and our "pick up" after a compaction (the task is carried on
 * instead), and Follow-up's batches, which come back by themselves.
 */
const NOT_OWED = /^(?:Retry the turn that failed\. |The conversation was compacted\. Pick up from the last step|Follow-up batch |That compaction was the one you asked for\. )/;
/** What a message sent again carries in front of its first id (`resend` in server/full.ts). */
const RESENT = /^smart-session-resend-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-/;

function messageOf(item: NonNullable<TimelineEntry["item"]>): Refused | null {
  if (item.type === "user_message") {
    const id = item.clientMessageId ?? item.messageId;
    return id === undefined ? null : { id: id.replace(RESENT, ""), text: (item.text ?? "").replace(ENVELOPE, ""), from: null, fromServer: null, images: item.images?.length ?? 0 };
  }
  const sent = item.agentMessage;
  if (sent === undefined || item.callId?.startsWith(AGENT_MESSAGE) !== true) return null;
  return { id: item.callId.slice(AGENT_MESSAGE.length).replace(RESENT, ""), text: (sent.text ?? "").replace(ENVELOPE, ""), from: sent.sender?.id ?? null, fromServer: sent.sender?.serverId ?? null, images: 0 };
}

/** The same words from the same author: a message typed again, not another one. Two pictures without words are two messages. */
export const sameMessage = (a: Refused, b: Refused): boolean => a.id === b.id || (a.text.trim() !== "" && a.text.trim() === b.text.trim() && a.from === b.from && a.fromServer === b.fromServer);
/** Each message once, in its first place (`a-refused-message-reaches-once`). */
export const eachOnce = (messages: readonly Refused[]): Refused[] => messages.filter((one, i) => messages.findIndex((other) => sameMessage(other, one)) === i);

const isCompact = (text: string) => /^\/compact\b/.test(text.trimStart());

const COMPACT_ANSWER = /^\W*(?:compaction (?:canceled|cancelled|failed|error)|(?:error during )?compaction (?:failed|error)|error during compaction|failed to compact|not enough messages to compact)/i;

/** What a failed turn, or a failed `/compact`, says; null for anything else. */
function wordsOf(item: NonNullable<TimelineEntry["item"]>): string | null {
  return item.type === "assistant_message" ? (item.text ?? "") : item.type === "error" ? (item.message ?? item.text ?? "") : null;
}
const isError = (item: NonNullable<TimelineEntry["item"]>, said: string) => item.type === "error" || /^\s*\[System Error\]/.test(said);

/**
 * What became of a `/compact` sent at `since`, from the timeline. Codex runs one outside any turn and has no hooks, so
 * only these rows tell. A failed one of Codex's also reads "completed", with the error right behind it.
 */
export function compactOutcome(entries: readonly TimelineEntry[], since: number): { at: string } | { failed: string } | null {
  let done: string | null = null;
  for (const { item, timestamp } of entries) {
    if (item === undefined || item.type === "plugin" || timestamp === undefined || Date.parse(timestamp) < since) continue;
    if (item.type === "compaction") {
      if (item.status === "completed") done = timestamp;
      continue;
    }
    const said = wordsOf(item);
    // Claude Code can say an earlier attempt's "Compaction failed" once more behind one that worked: there only an error counts.
    if (said !== null && (isError(item, said) || (done === null && COMPACT_ANSWER.test(said)))) return { failed: said.replace(/^\s*\[System Error\]\s*/, "").split("\n")[0]!.trim().slice(0, 200) };
    if (done !== null) break;
  }
  return done === null ? null : { at: done };
}

/**
 * The compaction that freed a conversation after `since` (someone's own `/compact`, after ours failed), or null. `by` is
 * the `/compact` message's id; `texts` is what was written to it since, so nothing its author said again goes out twice;
 * `refused` is what the conversation had refused by then, also after ours failed.
 */
export interface Freed { readonly at: string; readonly by: string | null; readonly texts: readonly string[]; readonly refused: readonly Refused[] }
export function freedSince(entries: readonly TimelineEntry[], since: number): Freed | null {
  let by: string | null = null;
  let freed: (Freed & { texts: string[] }) | null = null;
  for (const [i, { item, timestamp }] of entries.entries()) {
    if (item === undefined || item.type === "plugin" || timestamp === undefined || Date.parse(timestamp) <= since) continue;
    if (item.type === "compaction") {
      if (item.status === "completed") freed = { at: timestamp, by, texts: [], refused: planFull(entries.slice(0, i)).refused };
      continue;
    }
    const message = messageOf(item);
    if (message !== null) {
      if (isCompact(message.text)) by = message.id;
      else freed?.texts.push(message.text);
      continue;
    }
    const said = wordsOf(item);
    if (said !== null && isError(item, said) && conversationFull(said)) freed = null; // It failed, or filled up again.
  }
  return freed;
}

/** What was written to the agent after `since`. */
export const writtenSince = (entries: readonly TimelineEntry[], since: number): Refused[] => entries.flatMap(({ item, timestamp }) => {
  const message = item === undefined || timestamp === undefined || !(Date.parse(timestamp) > since) ? null : messageOf(item);
  return message === null ? [] : [message];
});

/** Reads what a full conversation owes from the end of its timeline. `since`: messages left behind before it are history. */
export function planFull(entries: readonly TimelineEntry[], since = 0): FullPlan {
  let full = false;
  let interrupted = false;
  let working = false; // Something was done since the last message.
  let waiting: Refused[] = []; // Messages with nothing after them yet.
  let refused: Refused[] = [];
  let left: Refused[] = [];
  let asked = false; // Someone sent a /compact since the last failure.
  let at: string | null = null;
  /** What a compaction that just "completed" cleared: an error right behind it means that it failed. */
  let before: { interrupted: boolean; waiting: Refused[]; refused: Refused[]; left: Refused[] } | null = null;
  for (const { item, timestamp } of entries) {
    if (item === undefined || item.type === "plugin") continue;
    if (item.type === "compaction") {
      if (item.status !== "completed") continue;
      before = { interrupted, waiting, refused, left };
      if (!asked && at !== null && Date.parse(at) >= since) left = [...left, ...refused];
      full = false; interrupted = false; working = false; waiting = []; refused = [];
      continue;
    }
    const message = messageOf(item);
    if (message !== null) {
      // A /compact someone sent: they are on it, unless a later turn fails on the full conversation again.
      if (isCompact(message.text)) { full = false; asked = true; continue; }
      // Sent again since, by us or by whoever wrote it.
      left = left.filter((old) => old.id !== message.id && old.text !== message.text);
      if (NOT_OWED.test(message.text)) continue;
      before = null;
      waiting.push(message);
      working = false;
      continue;
    }
    const said = wordsOf(item);
    // What a failed turn leaves: Paseo's "[System Error] …" row, or the provider's own short reply that it is full.
    if (said !== null && (isError(item, said) || (said.length < 300 && conversationFull(said)))) {
      if (!conversationFull(said)) continue;
      if (before !== null) ({ interrupted, waiting, refused, left } = before);
      before = null;
      full = true;
      asked = false;
      at = timestamp ?? at;
      if (working) interrupted = true;
      refused = eachOnce([...refused, ...waiting]);
      waiting = [];
      working = false;
      continue;
    }
    // What the provider answers a /compact with is not work.
    if (said !== null && COMPACT_ANSWER.test(said)) continue;
    before = null;
    full = false;
    interrupted = false;
    refused = [];
    waiting = [];
    working = true;
  }
  return { full, refused, interrupted, left: full ? [] : left, at };
}

/** How a refused message goes out again: as it was, with a line for what can't be sent again. */
export function resentText(message: Refused): string {
  if (message.images === 0) return message.text;
  return `${message.text}\n\n(${message.images === 1 ? "An image" : `${message.images} images`} came with this message and could not be sent again: the conversation was full when it first arrived.)`;
}

/** Automatic compactions of one agent's full conversation per hour; past it, compacting doesn't help. */
export const FULL_LIMIT = 3;
export const FULL_WINDOW_MS = 60 * 60_000;

export const FULL_REASON = "The conversation is full: the last turn was refused because it no longer fits the model's window.";

/** What the person reads when the conversation could not be freed. */
export function fullFailure(why: string): string {
  return `This conversation is full and could not be compacted (${why.replace(/^\W*compaction failed\s*[·:.-]\s*(?=\S)/i, "").replace(/[.\s]+$/, "")}), so every message to it fails. Try /compact once more: if it works, the messages it refused are sent again. Otherwise start a new chat from here.`;
}

/** What the person reads when it was compacted but its refused messages could not be sent again. */
export function resendFailure(count: number): string {
  return `This conversation was full and has been compacted, but ${count === 1 ? "the message" : `the ${count} messages`} it had refused could not be sent again. Please send ${count === 1 ? "it" : "them"} once more.`;
}

/** What the chat says when a compaction the agent asked for was never sent, because its session stayed away. */
export const DROPPED_NOTICE = "This agent asked to be compacted, but its session did not come back within 6 hours, so the request was dropped. It asks again when it needs to; you can also send /compact.";
