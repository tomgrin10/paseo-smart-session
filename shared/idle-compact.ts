/**
 * Compact before the prompt cache expires: the rules, with no I/O.
 *
 * Anthropic's prompt cache keeps a session's context for 5 minutes (or 1 hour) after its last request. A large
 * session left idle past that pays to write its whole context into the cache again on the next message. Compacting it
 * a little before then reads the context while it is still cached, and the next message writes only the summary.
 *
 * Off unless the person turns it on (Settings → Smart Compact). It is the one compaction Smart Compact starts without
 * the agent asking, and only because the person chose it; see the invariant in `AGENTS.md`.
 *
 * The idle spell is measured from the session's last turn end, which the `Stop` hook records with the cache lifetime
 * it read from the transcript (`server/hooklib/turn-end.mjs`). Both live on disk, so a plugin reload re-derives the
 * moment instead of restarting a timer, and a compaction already delivered after that turn end (in the queue, on
 * disk) means this spell is done.
 */

import type { CompactionRequest } from "./governor.ts";
import { formatCompactTokens } from "./format.ts";

export type CacheLifetime = "auto" | "5m" | "1h";

export interface IdleCompactSettings {
  /** Off by default: it compacts a session that did not ask. */
  readonly enabled: boolean;
  /** "auto" reads it from the session (5 minutes when it can't); otherwise the person's choice. */
  readonly cacheLifetime: CacheLifetime;
  /** Sessions smaller than this are left alone: compacting costs more than re-writing a small context. */
  readonly minTokens: number;
}

/**
 * 100k tokens. Re-writing a context into a 5-minute cache costs 1.25x its input price; compacting it while warm costs a
 * cache read (0.1x), a summary of a few thousand output tokens and writing that summary. That breaks even near 40k;
 * 100k leaves room for the summary's loss of detail and for the person who never comes back, and is a tenth of a 1M
 * window, where Smart Compact's own lines start at 30%.
 */
export const DEFAULT_IDLE_MIN_TOKENS = 100_000;
export const IDLE_MIN_TOKEN_CHOICES = [50_000, 100_000, 200_000, 400_000] as const;

export const DEFAULT_IDLE_COMPACT: IdleCompactSettings = { enabled: false, cacheLifetime: "auto", minTokens: DEFAULT_IDLE_MIN_TOKENS };

export function normalizeIdleCompact(raw: unknown): IdleCompactSettings {
  const value = (raw !== null && typeof raw === "object" ? raw : {}) as Partial<IdleCompactSettings>;
  const lifetime = value.cacheLifetime === "5m" || value.cacheLifetime === "1h" ? value.cacheLifetime : "auto";
  const min = typeof value.minTokens === "number" && Number.isFinite(value.minTokens) ? Math.min(2_000_000, Math.max(10_000, Math.round(value.minTokens))) : DEFAULT_IDLE_MIN_TOKENS;
  return { enabled: value.enabled === true, cacheLifetime: lifetime, minTokens: min };
}

export const LIFETIME_MS = { "5m": 5 * 60_000, "1h": 60 * 60_000 } as const;

/** Compact no earlier than this before the cache expires. Three governor ticks (15 s) fit in the window. */
export const IDLE_MARGIN_MS = 60_000;
/** ...and no later than this: the `/compact` has to reach the API while the cache is still warm. */
export const IDLE_LAST_CHANCE_MS = 15_000;

/** The `Stop` hook's record of a session's last turn end (`server/hooklib/turn-end.mjs`). */
export interface TurnEnd {
  readonly at: string;
  /** What the last request wrote its cache with, or null when it wrote none (then the previous one is kept). */
  readonly cacheTtl: "5m" | "1h" | null;
  /** The turn ended waiting on background work: not idle, whatever the status says. */
  readonly background: boolean;
  readonly tokens: number | null;
}

/** What the rule needs to know about one agent. Everything is read before the call. */
export interface IdleCandidate {
  readonly agent: {
    readonly id: string;
    readonly provider: string;
    readonly status: string;
    readonly usedTokens: number | null;
    readonly labels?: Readonly<Record<string, string>>;
    readonly lastUserMessageAt?: string | null;
    readonly archivedAt?: string | null;
  };
  readonly turnEnd: TurnEnd | null;
  /** This agent's rows in `compactions.json`. */
  readonly requests: readonly Pick<CompactionRequest, "state" | "settledAt" | "createdAt">[];
  /** A `/compact` this governor delivered has neither landed nor been settled. */
  readonly grading: boolean;
  /** Session Guard holds it at the usage limit. */
  readonly held: boolean;
  readonly enrolled: boolean;
  /** When its task state was last written, or null. */
  readonly stateWrittenAt: string | null;
  readonly freshStateMinutes: number;
}

export type IdleVerdict =
  | { readonly fire: true; readonly lifetimeMs: number; readonly idleMs: number; readonly tokens: number }
  | { readonly fire: false; readonly why: string };

const HELPER_LABEL_KEY = "smart-session.helper";

/** The cache lifetime that applies to this session. */
export function lifetimeMs(setting: CacheLifetime, turnEnd: Pick<TurnEnd, "cacheTtl"> | null): number {
  if (setting !== "auto") return LIFETIME_MS[setting];
  return LIFETIME_MS[turnEnd?.cacheTtl ?? "5m"];
}

/**
 * Whether to compact this agent now. Fires once per idle spell, between `IDLE_MARGIN_MS` and `IDLE_LAST_CHANCE_MS`
 * before its cache expires. Never a running, held, background-waiting or archived session, a publish helper, one with a
 * compaction queued or in flight, or one compacted since its last turn end.
 */
export function idleVerdict(settings: IdleCompactSettings, candidate: IdleCandidate, now: number): IdleVerdict {
  const { agent, turnEnd } = candidate;
  if (!settings.enabled) return { fire: false, why: "off" };
  if (agent.provider !== "claude") return { fire: false, why: "not a Claude session" };
  if (agent.status !== "idle") return { fire: false, why: "not idle" };
  if (agent.labels?.[HELPER_LABEL_KEY] !== undefined) return { fire: false, why: "publish helper" };
  if (agent.archivedAt) return { fire: false, why: "archived" };
  if (!candidate.enrolled) return { fire: false, why: "not enrolled" };
  if (candidate.held) return { fire: false, why: "held" };
  if (turnEnd === null) return { fire: false, why: "no turn end recorded" };
  if (turnEnd.background) return { fire: false, why: "waiting on background work" };
  const ended = Date.parse(turnEnd.at);
  if (!Number.isFinite(ended)) return { fire: false, why: "no turn end recorded" };
  // A message since the turn ended starts another turn: whatever the snapshot says, this spell is over.
  if (agent.lastUserMessageAt && Date.parse(agent.lastUserMessageAt) > ended) return { fire: false, why: "a message arrived" };

  const lifetime = lifetimeMs(settings.cacheLifetime, turnEnd);
  const idle = now - ended;
  if (idle < lifetime - IDLE_MARGIN_MS) return { fire: false, why: "not yet" };
  if (idle > lifetime - IDLE_LAST_CHANCE_MS) return { fire: false, why: "cache already expired" };

  const tokens = agent.usedTokens ?? turnEnd.tokens;
  if (tokens === null || tokens < settings.minTokens) return { fire: false, why: "below the minimum size" };

  if (candidate.grading) return { fire: false, why: "a compaction is in flight" };
  if (candidate.requests.some((row) => row.state === "pending" || row.state === "sending")) return { fire: false, why: "a compaction is queued" };
  // Once per idle spell: a /compact delivered since the turn ended (this one's, the agent's, a retry) settles it.
  if (candidate.requests.some((row) => row.state === "sent" && row.settledAt !== null && Date.parse(row.settledAt) >= ended)) {
    return { fire: false, why: "already compacted this idle spell" };
  }

  // The same rule request_compaction keeps, measured at the turn end: the state on disk describes the work it ended.
  if (candidate.stateWrittenAt === null) return { fire: false, why: "no task state" };
  if (ended - Date.parse(candidate.stateWrittenAt) > candidate.freshStateMinutes * 60_000) return { fire: false, why: "task state is stale" };

  return { fire: true, lifetimeMs: lifetime, idleMs: idle, tokens };
}

/** The reason that goes into the `/compact`, which the summarizer and the timeline card read. */
export function idleReason(verdict: { lifetimeMs: number; idleMs: number; tokens: number }): string {
  const lifetime = verdict.lifetimeMs >= LIFETIME_MS["1h"] ? "1 hour" : "5 minutes";
  const idle = Math.max(1, Math.round(verdict.idleMs / 60_000));
  return `${IDLE_REASON_PREFIX} idle ${idle} min at ${formatCompactTokens(verdict.tokens)} tokens, and the prompt cache lasts ${lifetime}. Compacting now reads the context while it is cached, so the next message re-reads a short summary instead. The session was idle; nothing is continued afterwards.`;
}

export const IDLE_REASON_PREFIX = "Before the prompt cache expires:";

/** What an idle-cache row says when it was never sent: the session got busy, or the cache's moment passed. */
export const IDLE_SKIPPED = "Not sent: the session was no longer idle, or its prompt cache had expired by then.";
