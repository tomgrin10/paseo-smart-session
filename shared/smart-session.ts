/**
 * RPC contracts, shared by both bundles.
 *
 * Zod schemas here are the wire contract: the daemon validates input and output
 * against them, so a shape change that a client has not seen fails loudly at the
 * boundary rather than quietly downstream.
 */

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const WindowStatusSchema = z.object({
  id: z.string(),
  pct: z.number(),
  resetsAt: z.string().nullable(),
  /** Percentage points per hour over the recent past; null when it cannot be measured. */
  burnPctPerHour: z.number().nullable(),
  /** When this window hits 100% at that rate, if that happens before it resets. */
  projectedFullAt: z.string().nullable(),
  /** The window's start, when its length is known. Optional: older daemons omit it. */
  startAt: z.string().nullable().optional(),
  /** The open window's recorded readings, oldest first, thinned to a chart's worth. */
  history: z.array(z.object({ t: z.string(), pct: z.number() })).optional(),
});

/** A finished 5-hour window: how close it came to the limit. */
export const PastWindowSchema = z.object({
  startAt: z.string().nullable(),
  resetsAt: z.string().nullable(),
  firstSeenAt: z.string(),
  peakPct: z.number(),
});

export const RecorderStatusSchema = z.object({
  /** The reading the store considers current, as an instant the provider vouched for. */
  newestAt: z.string().nullable(),
  /** How stale that reading is, in seconds. */
  ageSeconds: z.number().nullable(),
  source: z.string().nullable(),
  samplesHeld: z.number(),
  firstSampleAt: z.string().nullable(),
  dataDir: z.string(),
});

/**
 * Everything an agent or a panel needs to answer "how much budget is left, and how
 * fast am I spending it".
 */
export const budgetStatus = defineRpc({
  name: "smart-session.budget",
  /** The asking agent, so the answer can describe the account it runs on. Optional: panels omit it. */
  input: z.object({ agentId: z.string().min(1).optional(), /** Without the charts' data (`small-replies`). */ brief: z.boolean().optional() }),
  output: z.object({
    windows: z.array(WindowStatusSchema),
    /**
     * Which Claude account `windows` describe, when ZeroSub runs agents on several. Absent
     * without ZeroSub, or without an agent: then it is always the CLI's own login.
     */
    account: z
      .object({
        kind: z.enum(["main", "managed"]),
        label: z.string().nullable(),
        otherAccountsWithRoom: z.number(),
        autoSwitch: z.boolean(),
        /** When ZeroSub took the reading `windows` come from; null when they are the recorder's. */
        readAt: z.string().nullable(),
      })
      .optional(),
    /**
     * All of the agent's provider's ZeroSub subscriptions together, when there are
     * several: how many have room, how long they last at this pace, and which takes
     * over next. Names only, never emails. Absent without ZeroSub.
     */
    pool: z
      .object({
        family: z.enum(["claude", "codex"]),
        accounts: z.number(),
        withRoom: z.number(),
        /** The pool's pace in session-window points per hour; null when nothing is in use. */
        pacePctPerHour: z.number().nullable(),
        /** When no account has room at this pace; null when it lasts the forecast's day. */
        runsOutAt: z.string().nullable(),
        next: z.object({ name: z.string(), at: z.string() }).nullable(),
        /** After it runs dry, the first account back. */
        back: z.object({ name: z.string(), at: z.string() }).nullable(),
        /** Accounts whose reading is over 30 minutes old. */
        staleReadings: z.number(),
      })
      .optional(),
    /** Finished session windows from the last 14 days, oldest first. */
    past: z.array(PastWindowSchema).optional(),
    recorder: RecorderStatusSchema,
    error: z.string().nullable(),
  }),
});

const SubscriptionWindowSchema = z.object({
  id: z.string(),
  pct: z.number(),
  resetsAt: z.string().nullable(),
  burnPctPerHour: z.number().nullable(),
});

/** One ZeroSub account. Names are the person's own or neutral ("Main", "Account 2"); never an email. */
export const SubscriptionSchema = z.object({
  id: z.string(),
  family: z.enum(["claude", "codex"]),
  kind: z.enum(["main", "managed"]),
  name: z.string(),
  named: z.boolean(),
  isDefault: z.boolean(),
  signedIn: z.boolean(),
  disabled: z.boolean(),
  limitedUntil: z.string().nullable(),
  /** When the account has room again (the guard's own rule); null while it has room. */
  outUntil: z.string().nullable().optional(),
  createdAt: z.string().nullable(),
  agents: z.number(),
  readAt: z.string().nullable(),
  windows: z.array(SubscriptionWindowSchema),
  credits: z.object({ balance: z.number().nullable(), unlimited: z.boolean() }).nullable(),
  history: z.array(z.object({ t: z.string(), pct: z.number() })).optional(),
  past: z.array(PastWindowSchema).optional(),
  extraUsage: z.object({ enabled: z.boolean(), spend: z.number().nullable(), limit: z.number().nullable(), currency: z.string().nullable() }).nullable().optional(),
  recorded: z.object({ source: z.enum(["recorder", "zerosub"]), since: z.string().nullable(), readings: z.number() }).optional(),
});

/**
 * Every ZeroSub subscription on this host, with its windows and pace. `zerosub` is
 * false (and the lists empty) when ZeroSub is not enabled: then nothing changes.
 */
export const subscriptionsStatus = defineRpc({
  name: "smart-session.subscriptions",
  /** `brief`: every account without its charts' data; `accountId`: that one account with it (`small-replies`). */
  input: z.object({ brief: z.boolean().optional(), accountId: z.string().optional() }),
  output: z.object({
    zerosub: z.boolean(),
    autoSwitch: z.boolean(),
    accounts: z.array(SubscriptionSchema),
    /** Which account each live session runs on, by agent id. */
    agents: z.record(z.string(), z.string()),
    error: z.string().nullable(),
  }),
});

export const ContextStatusSchema = z.object({
  agentId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  usedTokens: z.number(),
  maxTokens: z.number(),
  usedPct: z.number(),
  costUsd: z.number().nullable(),
  /** Recent context growth, from the recorded history. Null until there is a span to measure. */
  growthTokensPerHour: z.number().nullable(),
  /** When this agent would reach the compact band, at that rate. */
  projectedFullAt: z.string().nullable(),
  /** The percentage at which this window is considered ready to compact. */
  compactAtPct: z.number(),
  /** The upper line: past it, Smart Compact asks mid-turn. Optional for older daemons. */
  compactNowAtPct: z.number().optional(),
  /** When this agent would reach the upper line, at that rate. */
  projectedNowAt: z.string().nullable().optional(),
  /** When this agent's task state file was last written; null when it has none. */
  stateWrittenAt: z.string().nullable().optional(),
  /** Smart Session compacts it itself past `lastResortPct`: it runs without Claude Code's auto-compact. */
  managed: z.boolean().optional(),
  lastResortPct: z.number().optional(),
  hardLimitPct: z.number().optional(),
  /** The lines a person set for this session; null on the defaults. */
  ownLines: z.object({ compact: z.number(), now: z.number().nullable() }).nullable().optional(),
});

/** Context occupancy for one agent, or all of them. */
export const contextStatus = defineRpc({
  name: "smart-session.context",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({
    agents: z.array(ContextStatusSchema),
    error: z.string().nullable(),
  }),
});


const ThresholdProfileSchema = z.object({
  notice: z.number().finite().min(1).max(99),
  closing: z.number().finite().min(1).max(99),
  compact: z.number().finite().min(1).max(99),
  /** The upper line, where Smart Compact asks mid-turn. */
  now: z.number().finite().min(1).max(99),
});

export const ThresholdsSchema = z.object({
  largeWindowFrom: z.number().finite().positive(),
  large: ThresholdProfileSchema,
  small: ThresholdProfileSchema,
});

export const SettingsSchema = z.object({
  /** The master switch: with this off, Smart Compact does nothing at all. */
  enabled: z.boolean(),
  thresholds: ThresholdsSchema,
  /** Past this share of any window a session is compacted when its turn ends, whether or not it agreed. */
  hardLimitPct: z.number(),
  freshStateMinutes: z.number(),
  /** Whether every agent's composer carries the smart-compact pill. */
  showPill: z.boolean(),
  /** Whether checkpointing enrols a session, or enrolment is per-session opt-in. */
  autoEnrol: z.boolean(),
  /** Whether the plugin keeps its own hooks registered in Claude Code. */
  installHooks: z.boolean(),
  /** Publish artifacts from sessions on another Claude account as `publishAsAccount` (ZeroSub). */
  publishAsMain: z.boolean(),
  /** A ZeroSub account id, or null for the main Claude account. */
  publishAsAccount: z.string().nullable(),
  /** "Use the main account's Extra usage when it's out". Off by default: it spends paid credits. */
  publishAsExtraUsage: z.boolean(),
  /** "Move old history aside". Off unless the person turns it on. */
  shedHistory: z.boolean(),
  shedThresholds: z.object({ minMb: z.number(), minCompactions: z.number() }),
  /** The Accounts report's thresholds and per-account plan sizes (`shared/accounts-report.ts`). */
  accountsReport: z.object({
    sizes: z.record(z.string(), z.number()),
    addWaitHoursPerWeek: z.number(),
    addDollarsPerWeek: z.number(),
    dropWaitHoursPerWeek: z.number(),
    dropDollarsPerWeek: z.number(),
    misplacedHoursPerWeek: z.number(),
  }),
  /** "Compact before the prompt cache expires" (`shared/idle-compact.ts`). Off unless the person turns it on. */
  idleCompact: z.object({
    enabled: z.boolean(),
    cacheLifetime: z.enum(["auto", "5m", "1h"]),
    minTokens: z.number(),
  }),
  /** A background job that ended without its result reaching the agent wakes it once (`shared/silent-jobs.ts`). */
  wakeOnSilentJobs: z.boolean(),
  /** A ZeroSub move that cut work off is followed by one moved continuation (`a-move-never-drops-work`). */
  wakeAfterMoves: z.boolean(),
  /** The post-compaction note lists the agent's open Follow-up tasks; request_compaction names requests with no task. */
  compactionTasks: z.boolean(),
});

/**
 * What the plugin did to Claude Code's configuration, and whether it worked.
 *
 * Worth surfacing rather than only logging: an install that silently found no
 * hooks directory looks exactly like a working one from the outside.
 */
export const InstallReportSchema = z.object({
  pluginDir: z.string().nullable(),
  settingsPath: z.string(),
  changed: z.boolean(),
  hooks: z.array(z.string()),
  mcp: z.enum(["present", "added", "updated", "unavailable", "skipped", "session"]),
  error: z.string().nullable(),
  /**
   * ZeroSub account homes whose settings.json isn't a link to the main one, so these hooks don't
   * reach their sessions. Read-only; `line` names the fix. Absent from older plugins.
   */
  homes: z.array(z.object({ accountId: z.string(), problem: z.enum(["copy", "elsewhere", "missing", "stale"]), line: z.string() })).optional(),
});

/** The state of the Claude Code integration, re-reconciled on demand. */
export const installStatus = defineRpc({
  name: "smart-session.install.status",
  input: z.object({}),
  output: z.object({ report: InstallReportSchema }),
});

/** Read the governor's settings, and the count of agents currently enrolled. */
export const getSettings = defineRpc({
  name: "smart-session.settings.get",
  input: z.object({}),
  output: z.object({ settings: SettingsSchema, enrolledAgents: z.number() }),
});

export const setSettings = defineRpc({
  name: "smart-session.settings.set",
  input: SettingsSchema.partial(),
  output: z.object({ settings: SettingsSchema }),
});


export const SpendSummarySchema = z.object({
  byDay: z.array(z.object({ day: z.string(), tokens: z.number(), messages: z.number() })),
  heatmap: z.array(z.object({ weekday: z.number(), hour: z.number(), tokens: z.number() })),
  byProject: z.array(z.object({ name: z.string(), tokens: z.number() })),
  byModel: z.array(z.object({ name: z.string(), tokens: z.number() })),
  totalTokens: z.number(),
  subagentTokens: z.number(),
  cacheHitPct: z.number(),
  firstHour: z.string().nullable(),
  lastHour: z.string().nullable(),
  bucketCount: z.number(),
});

/** Token spend reconstructed from transcripts — the history from before the recorder. */
export const spendSummary = defineRpc({
  name: "smart-session.spend",
  input: z.object({ days: z.number().optional() }),
  output: z.object({ summary: SpendSummarySchema, error: z.string().nullable() }),
});

/**
 * Smart Session's usage cards that may stand in for Paseo's own Claude card right now
 * (Paseo 0.16+): fresh, signed in, and tied to a login by its email's SHA-256, never
 * the email. The web client hides a built-in card only beside one of these.
 */
export const usageCardsStatus = defineRpc({
  name: "smart-session.usage-cards",
  input: z.object({}),
  output: z.object({
    cards: z.array(
      z.object({
        key: z.string(),
        emailHash: z.string(),
        /** Used percentages of the built-in reading the server holds for this login, when ours is at least as new. */
        supersedes: z.array(z.number()).nullable().optional(),
      }),
    ),
  }),
});

export const PublishResultSchema = z.object({
  ok: z.boolean(),
  url: z.string().nullable(),
  /** A readable name for the owning account; never an email. */
  owner: z.string(),
  ownerAccountId: z.string(),
  helperId: z.string().nullable(),
  ms: z.number(),
  outcome: z.enum(["published", "done", "conflict", "not-owner", "auth", "failed", "timeout", "wrong-account", "busy"]),
  error: z.string().nullable(),
  resultText: z.string().nullable(),
  versionId: z.string().nullable().optional(),
  livePath: z.string().nullable().optional(),
  tool: z.string().optional(),
});

/**
 * Publish an artifact as another Claude account through a helper agent (`server/publish-as.ts`).
 * Decides, and when the call is taken over, queues it and returns at once: a publish can outlast one
 * RPC, so callers `wait` for it in steps.
 */
export const publishAsStart = defineRpc({
  name: "smart-session.publish_as.start",
  input: z.object({
    callerAgentId: z.string().min(1).nullable(),
    cwd: z.string().min(1),
    /** The Artifact tool's input, passed on verbatim. */
    input: z.record(z.string(), z.unknown()),
    account: z.string().nullable().optional(),
    via: z.enum(["hook", "tool"]),
    isHelper: z.boolean().optional(),
    /** The tool the hook caught: Artifact, ArtifactData or ArtifactComments. */
    tool: z.string().optional(),
  }),
  output: z.discriminatedUnion("decision", [
    z.object({ decision: z.literal("pass"), why: z.string(), note: z.string().nullable() }),
    z.object({ decision: z.literal("queued"), jobId: z.string(), owner: z.string() }),
    /** The target is out of usage and may not be used: nothing started, `note` says why and the fix. */
    z.object({ decision: z.literal("refused"), why: z.string(), note: z.string() }),
  ]),
});

export const publishAsWait = defineRpc({
  name: "smart-session.publish_as.wait",
  input: z.object({
    jobId: z.string().min(1),
    waitMs: z.number().int().min(0).max(25_000),
    /** Whether the caller has the native `smart_*` tools, for the tool name a failure points at. */
    native: z.boolean().optional(),
  }),
  output: z.discriminatedUnion("done", [
    z.object({ done: z.literal(false) }),
    /**
     * `text` is what the model reads (`describeWait` in `server/publish-as.ts`). `allow`: the owner was
     * a guess that couldn't see the page, so the original call runs after all.
     */
    z.object({ done: z.literal(true), result: PublishResultSchema, text: z.string(), allow: z.boolean().optional() }),
  ]),
});

/**
 * Records which account owns a page a session published or read directly (the `PostToolUse` hook on
 * Artifact), so later calls on it go to that account wherever the session runs by then.
 */
export const publishAsRecord = defineRpc({
  name: "smart-session.publish_as.record",
  input: z.object({
    callerAgentId: z.string().min(1).nullable(),
    tool: z.string().optional(),
    input: z.record(z.string(), z.unknown()),
    response: z.unknown(),
  }),
  output: z.object({ recorded: z.boolean() }),
});

/** The newest publish-as helper runs (`publish-as/runs-YYYY-MM.jsonl`), newest first: for Settings → Artifacts. */
export const publishAsRuns = defineRpc({
  name: "smart-session.publish_as.runs",
  input: z.object({ limit: z.number().int().min(1).max(50).optional() }),
  output: z.object({
    runs: z.array(z.object({
      at: z.string(),
      outcome: z.string(),
      /** `hook` or `tool`. */
      via: z.string().nullable(),
      tool: z.string().nullable(),
      ms: z.number().nullable(),
      /** The ZeroSub account the helper ran on (an id, never an email). */
      account: z.string().nullable(),
    })),
  }),
});

// ---------------------------------------------------------------------------------------------- moving old history aside

/** The chat row that says what became of a compaction, when a person has to know (`never-stuck-full`). */
export const COMPACTION_NOTICE_KIND = "compaction-notice";

export const CompactionNoticeSchema = z.object({ text: z.string(), at: z.string() });

/** Called by the plugin itself, once: only a handler receives the API that appends that row. */
export const compactionNoticeRuntime = defineRpc({
  name: "smart-session.compaction_notice.runtime",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

/** The chat row a shed leaves: "Older history moved to <folder>". */
export const HISTORY_SHED_KIND = "history-shed";

export const HistoryShedNoteSchema = z.object({
  at: z.string(),
  /** Transcript bytes before and after. */
  from: z.number(),
  to: z.number(),
  backupDir: z.string(),
});

/** The plugin calls this one itself, to append the chat row a shed leaves (`server/host-api.ts`). */
export const historyShedRuntime = defineRpc({
  name: "smart-session.history_shed.runtime",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

/** Every agent whose old history Smart Session moved aside, or is ready to. */
export const historyShedStatus = defineRpc({
  name: "smart-session.history_shed.status",
  input: z.object({ agentId: z.string().min(1).optional(), candidates: z.boolean().optional() }),
  output: z.object({
    enabled: z.boolean(),
    /** Plan files that can't be read; those agents are left alone until the file is fixed or removed. */
    unreadable: z.array(z.object({ agentId: z.string(), file: z.string() })),
    /**
     * Second names beside a transcript (`.shed-*.orig` / `.new`, `.restore-*`) a stopped move or a writer still
     * holding a file left. The next load of that agent finishes them; a canary checks this list is empty first.
     */
    leftovers: z.array(z.object({ agentId: z.string().nullable(), planId: z.string(), file: z.string(), size: z.number() })),
    plans: z.array(z.object({
      agentId: z.string(),
      title: z.string().nullable(),
      state: z.enum(["prepared", "committing", "committed", "restoring", "restored", "discarded"]),
      from: z.number(),
      to: z.number(),
      compactions: z.number(),
      backupDir: z.string(),
      preparedAt: z.string(),
      committedAt: z.string().nullable(),
      restoredAt: z.string().nullable(),
      restoreRequested: z.boolean(),
      /** A rollback a kill interrupted, finished at the agent's next load. */
      rollbackPending: z.boolean(),
      /** "requested": asked for with `history_shed.prepare` (commits even with the setting off); "sweep": the setting's own. */
      origin: z.enum(["requested", "sweep"]),
      requestedAt: z.string().nullable(),
    })),
    /** With `candidates`: closed Claude agents with no shed under way, largest first, that a request could move. */
    candidates: z.array(z.object({ agentId: z.string(), title: z.string().nullable(), size: z.number() })).optional(),
    /** Why there are no `candidates`: Paseo's agents couldn't be read. */
    candidatesError: z.string().optional(),
  }),
});

/**
 * Prepares one closed Claude agent's shed now, whatever the setting says: the full backup is written and verified,
 * and its older history moves aside at that agent's next load. The same refusals as the sweep, without its size
 * thresholds. For a canary, or a "Move now" on one agent.
 */
export const historyShedPrepare = defineRpc({
  name: "smart-session.history_shed.prepare",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      note: z.string(),
      plan: z.object({
        agentId: z.string(),
        sessionId: z.string(),
        planId: z.string(),
        /** A plan the sweep had already made, now marked requested; no second backup was written. */
        reused: z.boolean(),
        transcript: z.string(),
        /** Transcript bytes now, and after the move. */
        from: z.number(),
        to: z.number(),
        movedBytes: z.number(),
        movedRecords: z.number(),
        compactions: z.number(),
        /** The last compaction boundary's timestamp: everything before it moves. */
        cutAt: z.string().nullable(),
        backupDir: z.string(),
        backupFile: z.string(),
        /** sha256 of the backup, which is the whole transcript as it is now (verified). */
        backupSha256: z.string(),
        /** sha256 the transcript will have right after the move. */
        afterSha256: z.string(),
        subagentsMoving: z.number(),
        preparedAt: z.string(),
      }),
    }),
    z.object({ ok: z.literal(false), why: z.string(), error: z.string() }),
  ]),
});

/** Puts an agent's full history back at its next load; it is not moved aside again after that. */
export const historyShedRestore = defineRpc({
  name: "smart-session.history_shed.restore",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), note: z.string() }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});

const ReplayResultSchema = z.object({
  accounts: z.number(),
  short: z.object({ used: z.number(), held: z.number(), extra: z.number() }),
  waitingHours: z.number(),
  extraPoints: z.number(),
  extraDollars: z.number().nullable(),
  allOutHours: z.number(),
  expired: z.record(z.string(), z.number()),
});

const ReportWindowSchema = z.object({ from: z.string(), to: z.string(), days: z.number() });

export const AccountSuggestionSchema = z.object({
  kind: z.enum(["add", "drop", "use-better", "keep", "verdict"]),
  title: z.string(),
  reason: z.string(),
  accountId: z.string().nullable(),
  numbers: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
  window: ReportWindowSchema,
});

/** One family's Accounts report (`shared/accounts-report.ts`). */
export const AccountsReportSchema = z.object({
  family: z.enum(["claude", "codex"]),
  generatedAt: z.string(),
  window: ReportWindowSchema,
  readings: z.number(),
  historySince: z.string().nullable(),
  historyDays: z.number(),
  waitingSince: z.string().nullable(),
  accounts: z.array(z.object({
    id: z.string(),
    name: z.string(),
    main: z.boolean(),
    disabled: z.boolean(),
    size: z.number(),
    usedPct: z.number().nullable(),
    closedWindows: z.array(z.object({ resetsAt: z.string(), pct: z.number() })),
    openPct: z.number().nullable(),
    openResetsAt: z.string().nullable(),
    waitingHours: z.number(),
    misplacedHours: z.number(),
    misplacedDollars: z.number(),
    limitWhileRoomHours: z.number(),
    atLimitHours: z.number(),
    extraDollars: z.number(),
    idlePoints: z.number(),
    strip: z.array(z.object({ day: z.string(), usedPct: z.number(), limitHours: z.number(), expiredPct: z.number(), knownHours: z.number() })),
    fullWindows: z.number(),
    verdictAt: z.string().nullable(),
    readings: z.number(),
  })),
  pooled: z.object({
    usedPct: z.number().nullable(),
    waitingHours: z.number(),
    misplacedHours: z.number(),
    misplacedDollars: z.number(),
    allOutHours: z.number(),
    idlePoints: z.number(),
    extraDollars: z.number(),
  }),
  rates: z.object({ sessionRate: z.number(), dollarsPerPoint: z.number().nullable() }),
  replay: z.object({
    policy: z.string(),
    fewer: z.array(ReplayResultSchema.extend({ without: z.string() })),
    same: ReplayResultSchema,
    more: ReplayResultSchema,
    // The accounts as they were (one added mid-window only from its first reading); absent before 3.8.0-beta.13.
    historical: ReplayResultSchema.optional(),
  }),
  suggestions: z.array(AccountSuggestionSchema),
  recommendation: AccountSuggestionSchema.nullable(),
});

/**
 * How well the accounts are used over the last 14 days: per account and pooled metrics, the
 * replay with one account fewer or more, and the suggestions. Read-only; the same numbers
 * `smart_accounts_report` gives an agent.
 */
export const accountsReportStatus = defineRpc({
  name: "smart-session.accounts.report",
  input: z.object({}),
  /** `lines`: the same reports as text (`reportLines`), for agents. */
  output: z.object({ reports: z.array(AccountsReportSchema), lines: z.array(z.string()), error: z.string().nullable() }),
});
