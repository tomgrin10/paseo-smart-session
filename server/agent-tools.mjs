/**
 * Smart Session's agent tools, independent of how they reach the agent.
 *
 * Two transports share this: Paseo 0.15+ serves them natively through each agent's own Paseo
 * MCP (server/native-tools.ts, calls run in the plugin process and the caller's id comes from the
 * daemon), and `mcp.mjs` is the per-launch stdio fallback (identity from `PASEO_AGENT_ID`).
 * `context.call` reaches the plugin's RPCs: in-process for the first, over the daemon for the second.
 *
 * Dependency-free, like the hooks: `mcp.mjs` runs it from a checkout with no node_modules.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { named, readSettings } from "./hooklib/context.mjs";
export { named };
import { defer, readLedger } from "./hooklib/asks.mjs";
import { undisposedLines } from "./hooklib/open-work.mjs";
import { LARGE_FILE_BYTES, appendArchive, applyCheckpoint, archivePath, byteLength, parseState, renderState } from "./hooklib/state.mjs";

/** The tools that act on the calling session and need its agent id. */
export const AGENT_SCOPED = new Set(["context_status", "checkpoint", "request_compaction", "defer_compaction", "publish_as", "publish_as_settings", "report_issue", "report_send"]);

/**
 * `report_issue`'s one-line description: the only standing context reporting costs (docs/report-issue.md). The same
 * words as the kit module's `reportToolDescription("Smart Session")`; `report-issue.test.ts` keeps them equal.
 */
export const REPORT_DESCRIPTION = "Report a bug, feature request or feedback about Smart Session. Call with kind+summary first; the reply has the procedure and where it goes.";

/** `accounts_report`'s one line (at most 150 characters; `accounts-report.test.ts` holds it). */
export const ACCOUNTS_REPORT_DESCRIPTION = "How your Claude and Codex accounts were used over 14 days: waiting, limits, a replay with one account fewer or more, and whether to add or drop one.";

/** `guard_move_now`'s one line (at most 150 characters; `guard-zerosub-limits.test.ts` holds it). */
export const MOVE_NOW_DESCRIPTION = "Move a session Session Guard holds at the limit to an account with room now, stopping its background jobs. Only when the user asks.";

/**
 * @param {{ agentId: string | null, call: (method: string, input: unknown) => Promise<any>, home?: string, stateFile?: string, native?: boolean }} context
 */
export function agentTools(context) {
  const AGENT_ID = context.agentId;
  const callPlugin = context.call;
  function requireAgent() {
    if (AGENT_ID === null) {
      throw new Error(
        "PASEO_AGENT_ID is not set, so this tool cannot tell which session it belongs to. It only works inside a Paseo agent.",
      );
    }
    return AGENT_ID;
  }

  const HOURS = (ms) => ms / 3_600_000;

  /**
   * Where this session's durable task state lives.
   *
   * Outside the working tree on purpose: a state file inside the repo gets committed
   * by accident, or vanishes with the worktree it was describing. Keyed by agent id,
   * so it survives compaction, `/clear`, and the model forgetting the path.
   */
  function statePath() {
    const override = context.stateFile ?? process.env.SMART_SESSION_STATE_FILE;
    if (override !== undefined && override !== "") return override;
    const home = context.home ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo");
    return join(home, "plugin-data", "smart-session", "state", `${requireAgent()}.md`);
  }

  /** A deferral is an answer with a deadline, not an escape hatch; hence the cap. */
  const DEFAULT_DEFER_MINUTES = 20;
  const MAX_DEFER_MINUTES = 60;

  function writeAtomic(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, text, "utf8");
    renameSync(temp, path);
  }

  function stateAgeSeconds(path) {
    try {
      return Math.round((Date.now() - statSync(path).mtimeMs) / 1000);
    } catch {
      return null;
    }
  }

  function describeRelative(iso) {
    if (iso === null || iso === undefined) return "unknown";
    const ms = Date.parse(iso) - Date.now();
    if (Number.isNaN(ms)) return "unknown";
    const minutes = Math.round(Math.abs(ms) / 60_000);
    const text = minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    return ms >= 0 ? `in ${text}` : `${text} ago`;
  }

  /**
   * Which account `budget_status` describes, when ZeroSub runs agents on several.
   *
   * Without ZeroSub the RPC sends no `account`, and nothing changes. A label is shown
   * only when the person chose it; ZeroSub's generated labels come from the email.
   */
  function accountLines(account) {
    if (account === undefined || account === null) return { head: [], tail: [], fromRecorder: true };
    const name = account.label === null ? "" : ` "${account.label}"`;
    const head = [
      account.kind === "main"
        ? `Account: the CLI's own Claude login${name} (ZeroSub routes this session there).`
        : `Account: a Claude account ZeroSub added${name}, not the CLI login. These numbers are ZeroSub's reading of it${
            account.readAt === null ? " (none yet)" : `, taken ${describeRelative(account.readAt)}`
          }; there is no pace history for it.`,
    ];
    const tail = [];
    const others = account.otherAccountsWithRoom;
    if (account.autoSwitch && others > 0) {
      tail.push(
        `ZeroSub has ${others} other Claude account${others === 1 ? "" : "s"} with room and moves this session to one when this account hits a limit, so a full window here is not a reason to stop early.`,
      );
    }
    return { head, tail, fromRecorder: account.kind === "main" };
  }

  /**
   * All of this provider's ZeroSub subscriptions together, when there are several:
   * how long they last at this pace and which takes over next. Names are the person's
   * own or neutral ("CLI login", "Account 2"); the RPC never carries an email.
   */
  function poolLines(pool) {
    if (pool === undefined || pool === null) return [];
    const fam = pool.family === "codex" ? "Codex" : "Claude";
    const stale = pool.staleReadings > 0 ? ` (${pool.staleReadings} reading${pool.staleReadings === 1 ? " is" : "s are"} over 30 min old, so this is rough)` : "";
    const head = `All ${pool.accounts} ${fam} subscriptions: ${pool.withRoom} with room now`;
    if (pool.runsOutAt !== null && Date.parse(pool.runsOutAt) <= Date.now()) {
      return [`${head}. Every one is at a limit${pool.back ? `; ${pool.back.name} is back ${describeRelative(pool.back.at)}` : ""}${stale}.`];
    }
    const next = pool.next ? ` ${pool.next.name} takes over ${describeRelative(pool.next.at)}.` : "";
    if (pool.runsOutAt !== null) {
      return [`${head}. At the current pace (${pool.pacePctPerHour}%/h of a session window) they run out ${describeRelative(pool.runsOutAt)}${pool.back ? `, and ${pool.back.name} is back ${describeRelative(pool.back.at)}` : ""}.${next}${stale}`];
    }
    if (pool.pacePctPerHour !== null) return [`${head}. At the current pace they last the next 24 hours.${next}${stale}`];
    return [`${head}${stale}.`];
  }

  /**
   * Session Guard's word on this session, for `budget_status`.
   *
   * Read-only, and only for the session asking: the plugin resolves it from
   * `PASEO_AGENT_ID`, never from anything the model passes. A failure here costs the
   * extra line, not the budget answer.
   */
  async function guardSummary() {
    if (AGENT_ID === null) return [];
    try {
      const result = await callPlugin("smart-session.guard.agent", { agentId: AGENT_ID });
      return Array.isArray(result?.summary) ? result.summary.filter((line) => typeof line === "string") : [];
    } catch {
      return [];
    }
  }

  const TOOLS = {
    context_status: {
      description:
        "How full this session's context window is right now, how fast it is filling, and when it will reach the point where quality starts to suffer. Call this when you are deep into a long task, before starting a large new step, or whenever you are deciding whether to keep going or checkpoint. With compact_at it first changes where one session is asked to compact: only when the user asks.",
      inputSchema: {
        type: "object",
        properties: {
          compact_at: { type: "number", description: "Percent of the window for the end-of-turn line; 0 goes back to the default." },
          mid_turn_at: { type: "number", description: "Percent for the mid-turn line. Omit: it keeps its distance above compact_at." },
          agent_id: { type: "string", description: "Another session, when the user means that one." },
        },
        additionalProperties: false,
      },
      async run(args = {}) {
        const agentId = typeof args.agent_id === "string" && args.agent_id.trim() !== "" ? args.agent_id.trim() : requireAgent();
        const other = agentId !== AGENT_ID;
        let saved = "";
        if (args.compact_at !== undefined) {
          try {
            const { own } = await callPlugin("smart-session.lines.set", { agentId, compact: args.compact_at === 0 ? null : args.compact_at, now: args.mid_turn_at ?? null });
            saved = own === null ? "Saved: back on the default lines.\n" : "Saved for that one session, until it is changed back.\n";
          } catch (error) {
            return `Not changed: ${error instanceof Error ? error.message : String(error)}`;
          }
        } else if (args.mid_turn_at !== undefined) return "Not changed: give compact_at too.";
        const result = await callPlugin("smart-session.context", { agentId });
        const mine = result.agents?.[0];
        if (mine === undefined) {
          return `${saved}No context reading for this session yet — it reports one after its first completed turn.`;
        }
        const lines = [
          `${saved}Context holds ${mine.usedTokens.toLocaleString()} tokens (${mine.usedPct}% of a ${mine.maxTokens.toLocaleString()}-token window). Worth compacting from ${mine.compactAtPct}% (${Math.round(
            (mine.compactAtPct / 100) * mine.maxTokens,
          ).toLocaleString()} tokens).`,
        ];
        if (mine.growthTokensPerHour !== null) {
          lines.push(`Filling at roughly ${Math.round(mine.growthTokensPerHour).toLocaleString()} tokens/hour.`);
        }
        const upper = typeof mine.compactNowAtPct === "number" ? mine.compactNowAtPct : null;
        if (upper !== null) {
          lines.push(
            // Another session's lines are news for the person, not something this one should act on.
            other ? `Its upper line is ${upper}%: past that it is asked mid-turn.` : `Its upper line is ${upper}% (${Math.round((upper / 100) * mine.maxTokens).toLocaleString()} tokens): past that, Smart Compact asks right away, mid-turn, and you should not start new work before compacting.`,
          );
        }
        if (other) return lines.join("\n");
        if (upper !== null && mine.usedPct >= upper) {
          lines.push(
            "You are past the upper line. Finish only the step you are on, call checkpoint, call request_compaction with continue_after_compaction true, and end your turn.",
          );
        } else if (mine.usedPct >= mine.compactAtPct) {
          // Already past it: a projection of when it will arrive reads as nonsense.
          lines.push(
            "You are already past that point. Check your task state is on disk and current, then compact at the next clean boundary — call request_compaction when the step you are on is finished.",
          );
        } else if (mine.projectedFullAt !== null) {
          lines.push(
            `At that rate you reach it ${describeRelative(mine.projectedFullAt)}. On a large window that arrives long before the ceiling does: what costs you is the prefix re-read on every turn, not running out of room.`,
          );
        }
        if (mine.costUsd !== null) lines.push(`Session cost so far: $${mine.costUsd.toFixed(2)}.`);

        const path = statePath();
        const age = stateAgeSeconds(path);
        if (age === null) {
          lines.push(
            `No durable task state on disk yet. Call checkpoint before you need it — compacting without it is what loses work.`,
          );
        } else {
          lines.push(`Task state last written ${Math.round(age / 60)}m ago (${path}).`);
        }
        return lines.join("\n");
      },
    },

    budget_status: {
      description:
        "How much of the Claude plan's rolling 5-hour and weekly limits is already consumed, how fast, and when each window resets — and, inside Paseo, whether Session Guard will pause this session at the session limit and continue it after the reset. Call this before spawning several subagents, before a long autonomous run, or when deciding whether to use a more expensive model.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const result = await callPlugin("smart-session.budget", AGENT_ID === null ? {} : { agentId: AGENT_ID });
        if (result.error) return `Could not read plan usage: ${result.error}`;
        const guard = await guardSummary();
        const account = accountLines(result.account);
        account.tail.push(...poolLines(result.pool));
        const interesting = (result.windows ?? []).filter(
          (window) => window.id === "five_hour" || window.id === "seven_day" || window.pct > 0,
        );
        if (interesting.length === 0) return [...account.head, "No plan-usage reading recorded yet.", ...account.tail, ...guard].join("\n");

        const lines = interesting.map((window) => {
          const name = window.id === "five_hour" ? "Session (5h)" : window.id === "seven_day" ? "Week" : window.id;
          const parts = [`${name}: ${Math.round(window.pct)}% used`];
          if (window.resetsAt !== null) parts.push(`resets ${describeRelative(window.resetsAt)}`);
          if (window.burnPctPerHour !== null && window.burnPctPerHour > 0) {
            parts.push(`burning ${window.burnPctPerHour.toFixed(1)}%/h`);
          }
          if (window.projectedFullAt !== null) parts.push(`would hit 100% ${describeRelative(window.projectedFullAt)}`);
          return `- ${parts.join(", ")}`;
        });

        lines.unshift(...account.head);
        lines.push(...account.tail);
        const recorder = result.recorder;
        if (account.fromRecorder && recorder?.ageSeconds !== null && recorder?.ageSeconds !== undefined && recorder.ageSeconds > 900) {
          lines.push(
            `(Newest reading is ${Math.round(HOURS(recorder.ageSeconds * 1000) * 10) / 10}h old — treat these as a floor, not a current number.)`,
          );
        }
        lines.push(...guard);
        return lines.join("\n");
      },
    },

    accounts_report: {
      description: ACCOUNTS_REPORT_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async run() {
        const result = await callPlugin("smart-session.accounts.report", {});
        if (result?.error) return `Could not build the accounts report: ${result.error}`;
        const lines = Array.isArray(result?.lines) ? result.lines.filter((line) => typeof line === "string") : [];
        const body = lines.length > 0 ? lines.join("\n") : "No account readings recorded yet, so there is nothing to report.";
        return body;
      },
    },

    guard_move_now: {
      description: MOVE_NOW_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: { agent_id: { type: "string", description: "The held session's agent id." } },
        required: ["agent_id"],
        additionalProperties: false,
      },
      async run(args) {
        const agentId = typeof args?.agent_id === "string" ? args.agent_id.trim() : "";
        if (!agentId) return "Give the held session's agent_id.";
        const status = await callPlugin("smart-session.guard.status", {});
        const pauses = (status?.pauses ?? []).filter((p) => p.agentId === agentId);
        // The waiting hold, else the latest one: the guard then says how that hold ended
        // (`move-now-says-what-happened`), never a bare "isn't holding".
        const pause = pauses.find((p) => p.phase === "waiting") ?? pauses.at(-1);
        if (!pause) return "Session Guard hasn't held that session, so there is nothing to move.";
        try {
          const result = await callPlugin("smart-session.guard.move-now", { agentId, pauseId: pause.id });
          if (typeof result?.detail === "string" && result.detail) return result.detail;
          return result?.outcome === "already" ? "It already runs on an account with room; it continues there." : "Moved to an account with room; it continues there.";
        } catch (error) {
          return `Not moved: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
    },

    checkpoint: {
      description:
        "Write this session's durable task state to disk, so that compaction — or a crash, or a handoff — costs nothing. Call it after finishing a plan step, after a subagent returns, and whenever you learn something you would hate to rediscover. Record POINTERS, not payloads: 'src/foo.ts:120 is where the retry lives', never the file's contents. Keep the file small: it is injected after a compaction and must be readable whole. On a long task send current_step with current_step_mode 'append' (newest first; only the newest 5 stay, older ones move to a sibling .archive.md) instead of editing the file by hand. Retire a decision a newer practice replaced with supersedes. Put every exact command you rely on in commands, by name: replaced in place, shown verbatim after each compaction. Goal and plan are replaced; decisions, dead ends and key facts accumulate.",
      inputSchema: {
        type: "object",
        properties: {
          goal: { type: "string", description: "The task's objective. Set once; only change it if the task itself changed." },
          plan: { type: "string", description: "The steps, with their status. Replaces the previous plan." },
          current_step: {
            type: "string",
            description: "What you are doing right now AND the exact next action, so a fresh reader could continue without guessing.",
          },
          current_step_mode: {
            type: "string",
            enum: ["replace", "append"],
            description:
              "'replace' (default) overwrites Current step. 'append' adds current_step as a new dated entry on top and keeps the newest 5; older entries move to the sibling .archive.md.",
          },
          decisions: {
            type: "array",
            items: { type: "string" },
            description: "Decisions made and WHY. Appended, dated. The reason matters more than the decision.",
          },
          supersedes: {
            type: "array",
            items: { type: "string" },
            description:
              "Words from each existing decision a newer one replaces (case-insensitive). A match that hits exactly one decision moves it to the archive; none or several retires nothing and says so. Applied before decisions are added.",
          },
          dead_ends: {
            type: "array",
            items: { type: "string" },
            description:
              "Approaches tried that did not work, and why. Appended, dated. This is the highest-value section: without it a compacted agent confidently redoes failed work.",
          },
          key_facts: {
            type: "array",
            items: { type: "string" },
            description: "Pointers worth keeping: file:line locations, gotchas. Appended. Pointers, not contents. Exact commands go in commands.",
          },
          commands: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "A short stable name, e.g. 'push'. The same name replaces the earlier command." },
                command: { type: "string", description: "The exact command, as it must be typed. Empty removes the named command." },
              },
              required: ["name", "command"],
              additionalProperties: false,
            },
            description:
              "Exact commands the task relies on (a push that needs a particular credential form, a test invocation), keyed by name and replaced in place, never appended. Shown verbatim after every compaction.",
          },
        },
        additionalProperties: false,
      },
      async run(args) {
        const path = statePath();
        const sections = parseState(existsSync(path) ? readFileSync(path, "utf8") : "");
        const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");

        const { added, archived, notes } = applyCheckpoint(sections, args, stamp);
        // The archive first: a crash in between duplicates an entry there rather than losing it.
        appendArchive(archivePath(path), archived);
        const text = renderState(sections);
        writeAtomic(path, text);

        const missing = ["Goal", "Current step"].filter((name) => (sections.get(name) ?? []).length === 0);
        const lines = [`Task state written to ${path} (${added} new entr${added === 1 ? "y" : "ies"}).`, ...notes];
        if (missing.length > 0) {
          lines.push(
            `Still empty: ${missing.join(" and ")}. A state file without those cannot be continued from — fill them on your next checkpoint.`,
          );
        }
        const size = byteLength(text);
        if (size > LARGE_FILE_BYTES) {
          lines.push(
            `The file is ${Math.round(size / 1024)} KB, too big to re-read after a compaction. Shrink it: append Current step entries (current_step_mode 'append') so old ones move to the archive, and retire stale decisions with supersedes.`,
          );
        }
        return lines.join(" ");
      },
    },

    request_compaction: {
      description:
        "Ask for this session to be compacted. Nothing compacts a session that has not asked, so this is the only way it happens. The request is delivered as a real /compact once this session goes idle — never mid-turn — with instructions steering what the summary must keep. Choose whether Paseo should start another turn afterwards: continue when work remains, or do not continue when the task is finished. Write your durable task state with checkpoint FIRST: this refuses to queue anything while the state on disk is missing or older than the work it describes.",
      inputSchema: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Why compacting now is the right call, in one sentence. This is quoted into the instructions.",
          },
          state_path: {
            type: "string",
            description:
              "Absolute path to the file holding this task's durable state (goal, current step, decisions, dead ends). Strongly recommended.",
          },
          continue_after_compaction: {
            type: "boolean",
            description:
              "Whether Paseo should send a follow-up that starts another model turn after compaction. Defaults to true for compatibility. Set false when the task is finished.",
          },
          continue_message: {
            type: "string",
            description:
              "Exact follow-up message to send after compaction when continuing. Omit to use the default instruction to re-read the state file and carry on.",
          },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      async run(args) {
        const agentId = requireAgent();
        const settings = readSettings();
        if (!settings.enabled) {
          return "Smart Compact is switched off for this Paseo install, so nothing would deliver this request. Compact by hand if you need to, or ask the user to turn Smart Compact on in the Smart Session screen or Settings → Plugins → Smart Session.";
        }

        // Default to this session's own state file: the whole point is that the
        // continuation has something authoritative to read, and the agent should not
        // have to remember a path to get that.
        const path = args.state_path === undefined ? statePath() : String(args.state_path);

        // Persist, then compact. The other order is how you lose the work — so this
        // refuses rather than queueing, because refusing costs one tool call and the
        // agent can fix it in the same turn, where the old design spent a whole extra
        // turn on the plugin asking for the same thing.
        const age = stateAgeSeconds(path);
        if (age === null) {
          return [
            `Not queued: there is no task state at ${path}, and compacting without it is exactly how a task gets lost.`,
            "Call checkpoint first — goal, the step in progress and its exact next action, decisions and why, and every approach already tried and rejected — then call request_compaction again.",
          ].join(" ");
        }
        if (age > settings.freshStateMinutes * 60) {
          return [
            `Not queued: ${path} was last written ${Math.round(age / 60)} minutes ago, so it probably predates the work you are about to discard.`,
            "Call checkpoint to bring it up to date, then call request_compaction again.",
          ].join(" ");
        }

        const continueAfterCompaction = args.continue_after_compaction !== false;
        const continueMessage = typeof args.continue_message === "string" ? args.continue_message : "";
        const result = await callPlugin("smart-session.compact.request", {
          agentId,
          reason: String(args.reason ?? "no reason given"),
          statePath: path,
          continueAfterCompaction,
          continuationMessage: continueAfterCompaction && continueMessage.trim() !== "" ? continueMessage : null,
        });
        const queued = result.request;
        // One /compact per agent: a request that was already waiting (a retry after a cancel, or an earlier ask) now
        // carries this one, so nothing is delivered twice (`queue.add`).
        const lines = [
          result.joined === true
            ? `Joined the compaction already queued for this session (${queued.id.slice(0, 8)}${queued.retryOf !== null && queued.retryOf !== undefined ? `, retry ${queued.attempt}` : ""}): one /compact will be delivered, with this request's reason, state file and continuation. It goes out as soon as this session is idle — so finish the turn you are in and stop.`
            : `Compaction queued (${queued.id.slice(0, 8)}). It will be delivered as soon as this session is idle — so finish the turn you are in and stop.`,
        ];
        if (!queued.continueAfterCompaction) {
          lines.push("No follow-up will be sent after the compaction lands.");
        } else if (queued.continuationMessage !== null) {
          lines.push("After it lands, the continuation message you supplied will start the next turn.");
        } else {
          lines.push(
            `The continuation will be told to re-read ${queued.statePath} and to trust it over the summary, and to carry on from its "Current step" section.`,
          );
        }
        lines.push(...unmappedLines(result.unmapped));
        lines.push(...undisposedLines(result.undisposed));
        return lines.join("\n");
      },
    },

    defer_compaction: {
      description:
        "Decline to compact for now, and say why. Use this when Smart Compact has asked and this is the wrong moment — a refactor half applied, a tool sequence not finished, an answer the user is waiting on. You will not be asked again until the deferral runs out. This is a real answer, not a way of ignoring the question: the context keeps growing while it is in force.",
      inputSchema: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Why now is the wrong moment, in one sentence. Recorded as your answer.",
          },
          minutes: {
            type: "number",
            description: `How long to hold off, in minutes. Capped at ${MAX_DEFER_MINUTES}; defaults to ${DEFAULT_DEFER_MINUTES}.`,
          },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      async run(args) {
        requireAgent();
        const asked = Number(args.minutes);
        const minutes = Math.min(
          MAX_DEFER_MINUTES,
          Math.max(1, Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_DEFER_MINUTES),
        );
        const reason = String(args.reason ?? "no reason given");
        const until = defer(null, minutes, reason, AGENT_ID);
        const ledger = readLedger(null, AGENT_ID);
        return [
          `Deferred for ${minutes} minutes (until ${until}). You will not be asked again before then.`,
          ledger.askCount >= 2
            ? "This is not the first time this session has put it off, and the window has kept filling the whole while. If the moment does not arrive soon, checkpoint and compact anyway — the alternative is Claude Code's own auto-compact firing with no instructions and no pointer to your state file."
            : "When the step you are on is finished, call checkpoint and then request_compaction.",
        ].join("\n");
      },
    },

    publish_as: {
      description:
        "Publish an HTML file as an artifact on another Claude account, by default the user's main one, so the user owns the page and can open, share and edit it. Under ZeroSub this session may run on a different (seat) account, and a page published from here would belong to that account. A Smart Session hook already does this for a plain Artifact publish, so call this only when that hook told you to, or to choose another account. A short-lived helper agent on that account publishes the file and is archived afterwards; it takes 10-30 seconds. Pass a url to update an existing page.",
      inputSchema: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Absolute path to the page (.html) to publish." },
          title: { type: "string", description: "Fallback title when the page has no <title>." },
          description: { type: "string", description: "One sentence for the gallery card." },
          icon: { type: "string", description: "One short generic word for the tab icon, e.g. chart or doc." },
          url: { type: "string", description: "Update this page in place. Smart Session sends it to the account that owns the page; if the page changed since this session last saw it, you get the live copy to merge instead." },
          account: { type: "string", description: 'The account to publish as: "main" (the default), a ZeroSub account id, or a name the user gave an account.' },
        },
        required: ["file_path"],
        additionalProperties: false,
      },
      async run(args) {
        const agentId = requireAgent();
        const filePath = String(args.file_path ?? "");
        if (!filePath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(filePath)) return "file_path must be an absolute path. Nothing was published.";
        const input = { action: "publish", file_path: filePath };
        for (const key of ["title", "description", "icon", "url"]) if (typeof args[key] === "string" && args[key] !== "") input[key] = args[key];
        const started = await callPlugin("smart-session.publish_as.start", {
          callerAgentId: agentId, cwd: dirname(filePath), input, via: "tool",
          account: typeof args.account === "string" && args.account !== "" ? args.account : null,
        });
        if (started.decision !== "queued") return started.note ?? "Nothing was published.";
        for (;;) {
          const waited = await callPlugin("smart-session.publish_as.wait", { jobId: started.jobId, waitMs: 25_000, native: false });
          if (waited.done) return waited.text;
        }
      },
    },

    publish_as_settings: {
      description:
        "Read or change Smart Session's \"Publish artifacts as the main account\" setting: whether an artifact published from a session on another Claude account (under ZeroSub) is published on the main account instead, which account that is, and whether a publish may spend that account's Extra usage (billed) while it is out of usage. Call with no arguments to read it. Change it only when the user asks.",
      inputSchema: {
        type: "object",
        properties: {
          enabled: { type: "boolean", description: "Turn publishing as the main account on or off." },
          account: { type: "string", description: 'Which Claude account to publish as: "main", or an account id or name from Smart Session\'s subscriptions.' },
          extra_usage: { type: "boolean", description: "Use the account's Extra usage (paid credits) to publish while it is out of usage. Off by default. Turn on only when the user asks." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const patch = {};
        if (typeof args.enabled === "boolean") patch.publishAsMain = args.enabled;
        if (typeof args.extra_usage === "boolean") patch.publishAsExtraUsage = args.extra_usage;
        const subscriptions = await callPlugin("smart-session.subscriptions", {}).catch(() => null);
        const claude = (subscriptions?.accounts ?? []).filter((account) => account.family === "claude");
        if (typeof args.account === "string" && args.account.trim() !== "") {
          const wanted = args.account.trim().toLowerCase();
          if (wanted === "main") patch.publishAsAccount = null;
          else {
            const match = claude.find((account) => account.id.toLowerCase() === wanted || account.name.toLowerCase() === wanted);
            if (!match) return `No Claude account matches "${args.account}". Accounts: ${claude.map((account) => `${account.name} (${account.id})`).join(", ") || "none (ZeroSub isn't enabled)"}. Nothing was changed.`;
            patch.publishAsAccount = match.kind === "main" ? null : match.id;
          }
        }
        const changed = Object.keys(patch).length > 0;
        const { settings } = changed ? await callPlugin("smart-session.settings.set", patch) : await callPlugin("smart-session.settings.get", {});
        const target = settings.publishAsAccount === null
          ? "Main (the main Claude account)"
          : (claude.find((account) => account.id === settings.publishAsAccount)?.name ?? settings.publishAsAccount);
        const lines = [
          `${changed ? "Saved. " : ""}Publish artifacts as the main account: ${settings.publishAsMain ? "on" : "off"}. Target: ${target}.`,
          settings.publishAsExtraUsage
            ? "Use the main account's Extra usage when it's out: on. While the target is out of usage, a publish runs on its Extra usage (billed) if that is on and has credits left."
            : "Use the main account's Extra usage when it's out: off. While the target is out of usage, a publish is refused with the reason.",
          claude.length < 2 ? "ZeroSub has fewer than two Claude accounts here, so this changes nothing yet." : `Claude accounts: ${claude.map((account) => account.name).join(", ")}.`,
        ];
        // The same status and recent runs Settings → Artifacts shows.
        const targetAccount = settings.publishAsAccount === null ? claude.find((account) => account.kind === "main") : claude.find((account) => account.id === settings.publishAsAccount);
        if (targetAccount && claude.length > 1) {
          const until = targetAccount.outUntil ?? targetAccount.limitedUntil;
          const state = !targetAccount.signedIn ? "signed out in ZeroSub; publishing is refused until it signs in"
            : targetAccount.disabled ? "set aside in ZeroSub; publishing is refused until it is back"
              : until && Date.parse(until) > Date.now() ? `out of usage until ${until}` : "ready";
          const extra = targetAccount.extraUsage;
          const money = (minor) => `$${(minor / 100).toFixed(2)}`;
          const extraLine = extra ? (extra.enabled ? `Extra usage on${extra.limit !== null ? `, ${money(extra.spend ?? 0)} of ${money(extra.limit)} spent this month` : ""}` : "Extra usage off") : null;
          lines.push(`Target status: ${state}.${extraLine ? ` ${extraLine}.` : ""}`);
        }
        const runs = (await callPlugin("smart-session.publish_as.runs", { limit: 5 }).catch(() => null))?.runs ?? [];
        if (runs.length > 0) lines.push(`Recent publishes (newest first): ${runs.map((run) => `${run.at} ${run.outcome}${run.ms !== null ? ` in ${Math.round(run.ms / 1000)}s` : ""}`).join("; ")}.`);
        // The publishing hook only reaches a seat session whose ZeroSub home links the main settings.
        const install = await callPlugin("smart-session.install.status", {}).catch(() => null);
        for (const home of install?.report?.homes ?? []) lines.push(home.line);
        return lines.join("\n");
      },
    },

    // Report a bug (docs/report-issue.md). The procedure, template and consent steps come back in the first call's
    // reply, so they cost context only while someone is reporting; nothing else mentions reporting.
    report_issue: {
      description: REPORT_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["bug", "feature", "feedback"] },
          summary: { type: "string" },
          fields: { type: "object" },
          planId: { type: "string" },
          confirm: { type: "boolean" },
          screenshot_consent: { type: "boolean" },
        },
        additionalProperties: false,
      },
      async run(args) {
        const result = await callPlugin("smart-session.report.issue", { agentId: requireAgent(), input: args ?? {} });
        const text = JSON.stringify(result, null, 2);
        // The stdio fallback serves the tool without the native `smart_` prefix.
        return context.native === true ? text : text.replaceAll("smart_report_issue", "report_issue");
      },
    },

    // The sheet's Send, for agents (agent parity): hand a person's report to another agent, or to a new agent in a
    // workspace. With no target it only lists where it could go.
    report_send: {
      description: "Hand a person's Smart Session bug report, idea or feedback to another agent (or a new one) to file. Call with no target to list targets.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["bug", "feature", "feedback"], description: "Defaults to bug." },
          text: { type: "string", description: "The person's own words." },
          agentId: { type: "string", description: "An agent from the list to send it to." },
          newAgentWorkspaceId: { type: "string", description: "A workspace to start a new agent in instead." },
        },
        additionalProperties: false,
      },
      async run(args) {
        const self = requireAgent();
        const kind = ["bug", "feature", "feedback"].includes(args.kind) ? args.kind : "bug";
        const text = typeof args.text === "string" ? args.text : "";
        const agentId = typeof args.agentId === "string" && args.agentId !== "" ? args.agentId : undefined;
        const newAgentWorkspaceId = typeof args.newAgentWorkspaceId === "string" && args.newAgentWorkspaceId !== "" ? args.newAgentWorkspaceId : undefined;
        if (agentId === self) return "That's you: file it yourself with report_issue instead. Nothing was sent.";
        if (!agentId && !newAgentWorkspaceId) {
          const targets = await callPlugin("smart-session.report.targets", { agentId: self });
          const lines = (targets.agents ?? []).filter((a) => a.id !== self).map((a) => `- agentId ${a.id}: ${a.workspaceTitle ? `${a.workspaceTitle} · ` : ""}${a.title} (${a.provider}, ${a.status})`);
          if (targets.newAgentWorkspace) lines.push(`- newAgentWorkspaceId ${targets.newAgentWorkspace.id}: a new agent in ${targets.newAgentWorkspace.title}`);
          return lines.length ? `Where it can go (pass one, with the person's words in text):\n${lines.join("\n")}\nNothing was sent.` : "No agent or workspace to send it to. Nothing was sent.";
        }
        if (agentId && newAgentWorkspaceId) return "Give one target: agentId or newAgentWorkspaceId. Nothing was sent.";
        if (!text.trim()) return "Put the person's words in text. Nothing was sent.";
        const sent = await callPlugin("smart-session.report.send", { kind, text, ...(agentId ? { agentId } : { newAgentWorkspaceId }) });
        return sent.started ? `Started ${sent.title} (agent ${sent.agentId}) with the report. It files it after the person's OK.` : `Sent to ${sent.title} (agent ${sent.agentId}). It files it after the person's OK.`;
      },
    },
  };

  return TOOLS;
}

/**
 * Why these arguments don't fit the tool's schema, or null. Every schema here says `additionalProperties: false`, and
 * some defaults make an ignored key dangerous: `request_compaction` with `{"continue": false}` (meaning
 * `continue_after_compaction`) would compact and then start another turn. The native tools are checked by Paseo
 * against the same schema; `mcp.mjs` (stdio and the bridge's `call`) checks here.
 */
export function argumentProblem(name, tool, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return `${name} takes one JSON object of arguments.`;
  const properties = Object.keys(tool.inputSchema?.properties ?? {});
  const valid = properties.length > 0 ? `Valid: ${properties.join(", ")}.` : "It takes none.";
  const unknown = Object.keys(args).filter((key) => !properties.includes(key));
  if (unknown.length > 0) return `${name} has no argument ${unknown.join(", ")}. ${valid}`;
  const missing = (tool.inputSchema?.required ?? []).filter((key) => args[key] === undefined);
  if (missing.length > 0) return `${name} needs ${missing.join(", ")}. ${valid}`;
  return null;
}

/** Name, description and JSON Schema of each tool, for listing. */
export const TOOL_SHAPES = Object.entries(agentTools({ agentId: null, call: async () => ({}) }))
  .map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.inputSchema }));

/**
 * `no-pending-item-lives-only-in-a-summary`: the last summary's pending items that map to no state-file line and no
 * Follow-up task, listed once (the server marks them shown), with how to record each before the turn ends.
 */
export function unmappedLines(unmapped) {
  if (!Array.isArray(unmapped) || unmapped.length === 0) return [];
  return [
    "",
    `Your last summary lists ${unmapped.length === 1 ? "this pending item" : `these ${unmapped.length} pending items`}, and nothing else records ${unmapped.length === 1 ? "it" : "them"}: no state-file line and no Follow-up task. A summary fades over a few compactions, so before this turn ends record each one: a Follow-up task (update_obligation) when one is installed, or a line in the state file (checkpoint), or drop it there with "Dropped: <item>: <reason>". The compaction still goes out when the turn ends, and these are not listed again.`,
    ...unmapped.map((item) => `- ${item.group ? `${item.group}: ` : ""}${item.text}`),
  ];
}
