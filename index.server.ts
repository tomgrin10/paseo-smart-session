import { contributeGuard } from "./server/guard/index.ts";
import { contextUsageSubscription, type ContextUsageEvent } from "./shared/context-push";
import { contextHub } from "./server/context-push";
import { zerosubBudgetAccount } from "./server/guard/zerosub.ts";
import { contributeSessionMcp } from "./server/session-mcp.ts";
import { contributeHistoryShed } from "./server/history-shed-host.ts";
import { contributeUsageSource, usageCards } from "./server/usage-source.ts";
import { LogRing } from "./server/report-issue/diagnostics.ts";
import { smartSessionReporter } from "./server/report-issue-adapter.ts";
import { reportTargets, sendReport, type ReportPaseo } from "./server/report-send.ts";
import { reportIssueRpc, reportLinkRpc, reportSendRpc, reportTargetsRpc } from "./shared/report-issue.ts";
import { budgetPool, shownSubscriptions, subscriptionsView } from "./server/subscriptions.ts";
import { accountsReports, forgetAccountsReport } from "./server/accounts-report.ts";
import { reportLines } from "./shared/accounts-report.ts";
import { displayFeed, displayPreferences } from "./shared/display";
import { ValueFeed, serveFeed } from "./server/feed.ts";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { Invoke } from "./server/native-tools.ts";

import { closeDaemon, readAgent, readAgents, withDaemon } from "./server/daemon.ts";
import { contextGrowth, projectFull } from "./server/growth.ts";
import { install } from "./server/install.ts";
import { describeWait, readRuns, recordCall, startPublish, waitPublish } from "./server/publish-as.ts";
import { summarizeSpend } from "./server/spend.ts";
import { countEnrolled, enrolledSince, listEnrolment, readSettings, setEnrolled, stateWrittenAt, writeSettings } from "./server/settings.ts";
import { dataDir, newestUsage, readUsage } from "./server/store.ts";
import {
  COMPACTION_NOTICE_KIND,
  budgetStatus,
  compactionNoticeRuntime,
  contextStatus,
  getSettings,
  installStatus,
  publishAsRecord,
  publishAsRuns,
  publishAsStart,
  publishAsWait,
  setSettings,
  spendSummary,
  subscriptionsStatus,
  accountsReportStatus,
  usageCardsStatus,
} from "./shared/smart-session.ts";

import {
  cancelCompaction,
  enrolmentState,
  listCompactions,
  requestCompaction,
  setEnrolment,
  setSessionLines,
} from "./shared/governor.ts";
import { burnRatePctPerHour, finishedWindows, projectedExhaustion, segmentBlocks, thinPoints } from "./shared/blocks.ts";
import { lifecycle, runTeardowns } from "./shared/lifecycle.ts";
import { listOwnLines, sessionLines, setOwnLines } from "./server/session-lines.ts";
import { isManaged } from "./server/last-resort.ts";
import { ownLinesIn, ownLinesOf, readLinesFile } from "./server/hooklib/own-lines.mjs";
import { effectiveAt } from "./shared/usage.ts";

// Importing the recorder for its side effect: it starts on load and records
// whether or not anything is looking at it. See server/recorder.ts.
import "./server/recorder.ts";
// Same: the governor owns the compaction queue and its delivery timer.
import { queue, turnEnded } from "./server/governor.ts";
import { chatNotice } from "./server/full.ts";
import { undisposedForRequest, unmappedForRequest } from "./server/unmapped-items.ts";
// Same again: this one registers the plugin's hooks with Claude Code on load. The
// `Stop` hook is what asks a session to compact itself, so an install without it
// reports "on" and does nothing at all.
import "./server/install-on-load.ts";

/**
 * The host's server context, with every RPC handler also recorded by name, so the native agent
 * tools call the same handlers in-process that `mcp.mjs` reaches over the daemon.
 */
function recording(host: PluginServerContext): { server: PluginServerContext; invoke: Invoke } {
  const handlers = new Map<string, (input: unknown, context: PluginHandlerContext) => unknown>();
  const handle: PluginServerContext["handle"] = (contract, handler) => {
    handlers.set(contract.name, (input, context) => handler(contract.input.parse(input), context));
    host.handle(contract, handler);
  };
  const server = new Proxy(host, {
    get(target, key) {
      if (key === "handle") return handle;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const invoke: Invoke = async (method, input, context) => {
    const handler = handlers.get(method);
    if (!handler) throw new Error(`No handler for ${method}`);
    return handler(input, { paseo: context.paseo });
  };
  return { server, invoke };
}

export default function contribute(host: PluginServerContext) {
  const { server, invoke } = recording(host);
  const removeSessionMcp = contributeSessionMcp(server, invoke);
  const display = server.registerSettings(displayPreferences);
  // Paseo 0.17.1+: the display document pushed on every write, so the sidebar row and the pill follow a switch at
  // once with no client poll; an older host refuses the feed and its clients keep polling (`push-before-poll`).
  const displayValues = new ValueFeed({ read: async () => { const state = await display.read(); return state.status === "ready" ? { status: state.status, revision: state.revision, values: state.values } : { status: state.status, revision: state.revision }; } });
  serveFeed(server, displayFeed, displayValues);
  let removeDisplayFeed: () => void = () => {};
  try { const off = display.subscribe(() => void displayValues.changed()); removeDisplayFeed = () => { void off(); }; } catch { /* no settings subscription: the feed sends its first value only */ }
  // Pauses work at a provider's session limit; off until someone turns it on.
  const removeGuard = contributeGuard(server);
  // Moves a Claude transcript's history from before its last compaction into a backup; off unless turned on.
  const removeHistoryShed = contributeHistoryShed(server);
  // Paseo 0.16+: Smart Session's forecast and every ZeroSub account in Paseo's own usage card.
  contributeUsageSource(server);
  const removeReport = contributeReport(server, invoke);
  const removeFull = contributeFull(server);
  server.handle(usageCardsStatus, async () => {
    try {
      return await usageCards();
    } catch {
      return { cards: [] };
    }
  });
  server.handle(budgetStatus, async ({ agentId, brief }) => {
    try {
      const since = Date.now() - 14 * 24 * 60 * 60 * 1000;
      const samples = await readUsage({ sinceMs: since });
      const newest = await newestUsage();

      // One row per window, taken from its currently open block.
      const blocks = segmentBlocks(samples);
      const open = new Map<string, (typeof blocks)[number]>();
      for (const block of blocks) open.set(block.windowId, block);

      const windows = [...open.values()]
        .map((block) => ({
          id: block.windowId,
          pct: block.finalPct,
          resetsAt: block.resetsAt,
          burnPctPerHour: burnRatePctPerHour(block),
          projectedFullAt: projectedExhaustion(block),
          startAt: block.startAt,
          ...(brief === true ? {} : { history: thinPoints(block.points, 96) }),
        }))
        .sort((a, b) => b.pct - a.pct);
      const current = open.get("five_hour");
      const past = finishedWindows(blocks, "five_hour");

      const newestInstant = newest === null ? null : effectiveAt(newest);
      // Under ZeroSub the agent may run on another account than the one recorded.
      const account = agentId === undefined ? null : await zerosubBudgetAccount(agentId).catch(() => null);
      // …and with several subscriptions, how long they last together.
      const pool = agentId === undefined ? null : await budgetPool(agentId).catch(() => null);
      return {
        windows: account?.windows ?? windows,
        ...(account ? { account: account.account } : {}),
        ...(pool ? { pool } : {}),
        past,
        recorder: {
          newestAt: newestInstant,
          ageSeconds:
            newestInstant === null ? null : Math.round((Date.now() - Date.parse(newestInstant)) / 1000),
          source: newest?.src ?? null,
          samplesHeld: samples.length,
          firstSampleAt: samples.length === 0 ? null : effectiveAt(samples[0]!),
          dataDir: dataDir(),
        },
        error: null,
      };
    } catch (error) {
      return {
        windows: [],
        recorder: {
          newestAt: null,
          ageSeconds: null,
          source: null,
          samplesHeld: 0,
          firstSampleAt: null,
          dataDir: dataDir(),
        },
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(subscriptionsStatus, async (input) => {
    try {
      return { ...shownSubscriptions(await subscriptionsView(), input), error: null };
    } catch (error) {
      return { zerosub: false, autoSwitch: false, accounts: [], agents: {}, error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(accountsReportStatus, async () => {
    try {
      const reports = await accountsReports();
      return { reports, lines: reports.flatMap((report, i) => [...(i > 0 ? [""] : []), ...reportLines(report)]), error: null };
    } catch (error) {
      return { reports: [], lines: [], error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Paseo 0.17.1+ (plugin subscriptions): a visible pill's context, pushed from the recorder's minute reading. An older
  // daemon can't serve it, and the pill keeps its mount, turn-end and popover reads (`client/agent-usage.ts`).
  try {
    (server.handle as unknown as (contract: typeof contextUsageSubscription, handler: (input: { agentId: string }, context: { push(event: ContextUsageEvent): Promise<void>; signal: AbortSignal }) => () => void) => void)(
      contextUsageSubscription,
      ({ agentId }, { push }) => contextHub.subscribe(agentId, (event) => void push(event).catch(() => undefined)),
    );
  } catch (error) {
    console.error("[smart-session] context subscription unavailable", String(error));
  }

  server.handle(contextStatus, async ({ agentId }) => {
    try {
      const rows = await withDaemon((client) => readAgents(client));
      const growth = await contextGrowth();
      const settings = await readSettings();
      const own = readLinesFile();
      const agents = rows
        .filter((row) => agentId === undefined || row.id === agentId)
        .filter((row) => row.usedTokens !== null && row.maxTokens !== null && row.maxTokens > 0)
        .map((row) => {
          const lines = sessionLines(row.id, row.maxTokens!, settings, own);
          return {
          agentId: row.id,
          title: row.title,
          provider: row.provider,
          model: row.model,
          status: row.status,
          usedTokens: row.usedTokens!,
          maxTokens: row.maxTokens!,
          usedPct: Math.round((row.usedTokens! / row.maxTokens!) * 1000) / 10,
          costUsd: row.costUsd,
          growthTokensPerHour: growth.get(row.id) ?? null,
          projectedFullAt: projectFull(row.usedTokens!, row.maxTokens!, growth.get(row.id) ?? null, lines.compact),
          compactAtPct: lines.compact,
          compactNowAtPct: lines.now,
          projectedNowAt: projectFull(row.usedTokens!, row.maxTokens!, growth.get(row.id) ?? null, lines.now),
          stateWrittenAt: stateWrittenAt(row.id),
          managed: isManaged(row.id),
          lastResortPct: lines.lastResort,
          hardLimitPct: lines.hard,
          ownLines: ownLinesIn(own, row.id),
          };
        })
        .sort((a, b) => b.usedPct - a.usedPct);
      return { agents, error: null };
    } catch (error) {
      return { agents: [], error: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(spendSummary, async ({ days }) => {
    try {
      return { summary: await summarizeSpend({ days }), error: null };
    } catch (error) {
      return {
        summary: {
          byDay: [], heatmap: [], byProject: [], byModel: [],
          totalTokens: 0, subagentTokens: 0, cacheHitPct: 0,
          firstHour: null, lastHour: null, bucketCount: 0,
        },
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  server.handle(getSettings, async () => ({
    settings: await readSettings(),
    enrolledAgents: await countEnrolled(),
  }));

  server.handle(setSettings, async (patch) => {
    const settings = await writeSettings(patch);
    // New plan sizes or thresholds: the next report is computed with them, not served from cache.
    if (patch.accountsReport !== undefined) forgetAccountsReport();
    // Reconciled here as well as on load, so turning the switch, or a feature that needs hooks, off
    // removes them immediately rather than at the next reload (`managedFor` in server/install.ts).
    if (patch.installHooks !== undefined || patch.enabled !== undefined || patch.publishAsMain !== undefined) {
      void install().catch(() => undefined);
    }
    return { settings };
  });

  server.handle(installStatus, async () => ({ report: await install() }));

  // Publishing an artifact as the main account through a helper agent (`server/publish-as.ts`).
  server.handle(publishAsStart, (request) => startPublish({ ...request, account: request.account ?? null }));
  server.handle(publishAsWait, async ({ jobId, waitMs, native }) => {
    const waited = await waitPublish(jobId, waitMs);
    return waited.done ? { done: true as const, result: waited.result, ...describeWait(waited.result, native === true) } : waited;
  });
  server.handle(publishAsRecord, (request) => recordCall(request));
  server.handle(publishAsRuns, async ({ limit }) => ({ runs: await readRuns(limit ?? 8).catch(() => []) }));

  server.handle(
    requestCompaction,
    async ({ agentId, reason, statePath, continueAfterCompaction, continuationMessage }) => {
      const result = await queue.add({
        agentId,
        reason,
        statePath: statePath ?? null,
        continueAfterCompaction: continueAfterCompaction ?? true,
        continuationMessage: continueAfterCompaction === false ? null : (continuationMessage ?? null),
      });
      // The last summary's pending items with no other home, shown once (`no-pending-item-lives-only-in-a-summary`).
      // Developer turns with no Follow-up task yet, named once, as advice (`open-tasks-survive-compaction`).
      const [unmapped, undisposed] = await Promise.all([unmappedForRequest(agentId, statePath ?? null), undisposedForRequest(agentId)]);
      return { ...result, unmapped, undisposed };
    },
  );

  server.handle(listCompactions, async ({ agentId }) => {
    const items = await queue.list();
    return {
      items: (agentId === undefined ? items : items.filter((item) => item.agentId === agentId)).sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
      ),
    };
  });

  server.handle(cancelCompaction, async ({ id }) => {
    const updated = await queue.update(id, {
      state: "cancelled",
      settledAt: new Date().toISOString(),
    });
    return { ok: updated !== null };
  });

  server.handle(enrolmentState, async ({ since }) => {
    const settings = await readSettings();
    const base = { showPill: settings.showPill, enabled: settings.enabled, thresholds: settings.thresholds, hardLimitPct: settings.hardLimitPct };
    const agents = await listEnrolment();
    const lines = listOwnLines();
    return since === undefined ? { ...base, agents, lines } : { ...base, agents: [], ...enrolledSince(agents, since, lines) };
  });

  server.handle(setEnrolment, async ({ agentId, enrolled }) => ({
    agent: await setEnrolled(agentId, enrolled),
  }));

  server.handle(setSessionLines, async ({ agentId, compact, now }) => {
    const row = await withDaemon((client) => readAgent(client, agentId));
    if (row === null) throw new Error("Paseo doesn't know that session.");
    if (compact !== null && !row.provider.startsWith("claude")) throw new Error("Smart Compact asks Claude sessions only, so there are no lines to change here.");
    await setOwnLines(agentId, compact === null ? null : { compact, now: now ?? null }, row.maxTokens, await readSettings());
    return { own: ownLinesOf(agentId) };
  });

  // The recorder and governor register their timers in this shared lifecycle.
  // Paseo waits for this cleanup before stopping the plugin subprocess.
  // The held daemon connection closes last, after every feature that might still be using it.
  return () => runTeardowns([removeDisplayFeed, removeSessionMcp, removeGuard, removeHistoryShed, removeReport, removeFull, ...lifecycle.teardowns.splice(0), closeDaemon]);
}

/**
 * A full conversation is compacted when its turn fails (`never-stuck-full`), and what a person has to know about a
 * compaction is a row in the chat. Only an RPC handler receives the API that can append one, so the plugin calls itself
 * once to get it.
 */
function contributeFull(server: PluginServerContext): () => void {
  let paseo: PluginHandlerContext["paseo"] | null = null;
  server.handle(compactionNoticeRuntime, (_, context) => { paseo = context.paseo; return { ok: true }; });
  chatNotice.write = async (agentId, id, text) => {
    if (paseo === null) await withDaemon(async (client) => { await client.invokePluginRpc?.("smart-session", compactionNoticeRuntime.name, {}); });
    if (paseo === null) throw new Error("Plugin runtime API is unavailable.");
    await paseo.agents.ref(agentId).timeline.append({ type: "plugin", id, kind: COMPACTION_NOTICE_KIND, version: 1, data: { text, at: new Date().toISOString() } });
  };
  // Never awaited: a compaction sent from here starts a turn of the same agent.
  const removeTurnEnded = server.on("agent.turn_ended", (event) => turnEnded(event.agent.id, event.outcome.kind === "failed" ? event.outcome.error.message : null));
  return () => {
    chatNotice.write = null;
    removeTurnEnded();
  };
}

/**
 * Report a bug (docs/report-issue.md; the module in server/report-issue/ is vendored from paseo-plugin-kit). Reads
 * only while a report is being prepared; the one standing cost is the in-memory ring of recent `[smart-session]`
 * warnings and errors, which teardown takes off `console` again.
 */
function contributeReport(server: PluginServerContext, invoke: Invoke): () => void {
  const logs = new LogRing();
  const restoreConsole = logs.capture("[smart-session]");
  // The host's API from the latest call: the reporter outlives one call (its plans), the handlers' context doesn't.
  let paseo: PluginHandlerContext["paseo"] | null = null;
  const seen = (context: PluginHandlerContext) => { paseo = context.paseo; return context.paseo as unknown as ReportPaseo; };
  const report = smartSessionReporter({
    call: (method, input) => invoke(method, input ?? {}, { paseo } as never),
    directory: async () => {
      if (!paseo) return { workspaces: [], agentTitles: [] };
      const api = paseo as unknown as { workspaces: { list(): Promise<{ entries: { name?: string; title?: string | null; projectDisplayName?: string; projectRootPath?: string }[] }> }; agents: { list(): Promise<{ entries: { agent: { title?: string | null } }[] }> } };
      const [workspaces, agents] = await Promise.all([api.workspaces.list().then((r) => r.entries).catch(() => []), api.agents.list().then((r) => r.entries).catch(() => [])]);
      return { workspaces, agentTitles: agents.map((e) => e.agent.title).filter((t): t is string => !!t) };
    },
    logs,
    startedAt: Date.now(),
  });
  server.handle(reportIssueRpc, async ({ agentId, input }, context) => { seen(context); return report.reporter.run(agentId, input); });
  server.handle(reportTargetsRpc, async (at, context) => reportTargets(seen(context), at));
  server.handle(reportSendRpc, async (input, context) => sendReport(seen(context), input));
  server.handle(reportLinkRpc, async ({ kind, text }) => ({ url: (await report.manualLink(kind, text)).url }));
  return restoreConsole;
}
