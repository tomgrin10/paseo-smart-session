/**
 * Session Guard's wiring: settings, the governor loop, RPCs and lifecycle hooks.
 *
 * The engine (`./engine.ts`) decides what to pause and when to continue; this file
 * decides whether this process may run it at all. Only one process per host may:
 *
 * - With the feature off, nothing here holds the lock or touches a session.
 * - While the standalone `paseo-session-guard` plugin is configured and enabled, this
 *   one never governs, even if it could take the lock: that plugin's teardown resumes
 *   every suspended session in the shared state whether or not it owns it
 *   (`./standalone.ts`). If it becomes enabled while this one governs, this one
 *   releases its suspended workers, gives the lock back and waits.
 * - Otherwise it takes `governor.lock` in the shared state directory (`./store.ts`).
 *   If another live process holds it, this one defers and retries on every poll.
 * - Turned off again, it stops pausing at once, releases suspended workers on its next
 *   pass, and gives the lock back once no pause is left waiting on it.
 */

import { join } from "node:path";
import { TransientRecovery, type RecoveryOptions } from "./transient.ts";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";

import {
  agentStatusRpc,
  cancelResumeRpc,
  demoPauseRpc,
  dismissPauseRpc,
  guardPreferences,
  resumeNowRpc,
  moveNowRpc,
  runtimeRpc,
  setProtectionRpc,
  statusFeed,
  settledRpc,
  statusRpc,
  type Governor,
} from "../../shared/guard/contracts.ts";
import { appPauses, isPending, PolicySchema, sessionWindow, usedPct, type Policy, type State, type Usage } from "../../shared/guard/policy.ts";
import { agentGuardSummary, callerProtection, heldUntil } from "../../shared/guard/presentation.ts";
import { moveWaitLine } from "../../shared/guard/hold.ts";
import { sharedDaemon } from "../daemon.ts";
import { freshestUsage } from "../store.ts";
import { readTurnEnd } from "../hooklib/turn-end.mjs";
import type { Connect, GuardClient } from "./client.ts";
import { BackgroundRestart } from "./background-restart.ts";
import { RestartWatch } from "./restart-watch.ts";
import { Engine, type ReadAccounts } from "./engine.ts";
import { WorkspaceLabels } from "./labels.ts";
import { LinuxProcessControl, type ProcessControl } from "./processes.ts";
import { standaloneEnabled } from "./standalone.ts";
import { guardDataDir, LockHeldError, Store } from "./store.ts";
import { timelinePublisher } from "./timeline.ts";
import { hostApi } from "../host-api.ts";
import { cliOnlyUsage, withRecordedUsage } from "./usage.ts";
import { cliLoginHash, sha256 } from "../cli-login.ts";
import { logHolds } from "../account-log.ts";
import { readZeroSub, zerosubInstallId } from "./zerosub.ts";
import { accountView } from "../../shared/guard/zerosub.ts";
import { limitNotice, turnRows, type TurnRow } from "../../shared/guard/limit-notice.ts";
import { pluginCaller, PluginUnreachableError, type CallPlugin } from "../call-plugin/index.ts";
import { AttentionReporter } from "../call-plugin/attention.ts";
import { guardAttentionItems } from "../../shared/guard/attention.ts";
import { ValueFeed, serveFeed } from "../feed.ts";
import { Kept } from "./keep.ts";

/** How many timeline rows to read back for a finished turn's limit notice (as ZeroSub). */
const NOTICE_ROWS = 40;

/** Whether a finished turn ended on the CLI's limit notice, read from the agent's timeline tail. */
async function readLimitNotice(context: PluginHookContext, agentId: string, provider: string, turnId: string): Promise<boolean> {
  if (provider !== "claude" && provider !== "codex") return false;
  const page = await context.paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: NOTICE_ROWS });
  const entries = page.entries as unknown as readonly { item: TurnRow; turnId?: string }[];
  return limitNotice(provider, turnRows(entries, turnId)) !== null;
}

/** The install id this plugin's own RPCs are reached through. */
const PLUGIN_ID = "smart-session";

/** How often to retry the lock while another process holds it. */
const DEFERRED_RETRY_SECONDS = 15;

/**
 * How long a governing guard goes by the last plugin list that had no enabled standalone plugin. The two share a lock,
 * so a standalone turned on meanwhile waits for it and pauses nothing. Taking the lock always asks first.
 */
export const STANDALONE_RECHECK_MS = 5 * 60_000;
/** How long a pass goes by the last `provider.usage.list`: Paseo itself keeps each report for five minutes. */
export const USAGE_RECHECK_MS = 60_000;

const STANDALONE_MESSAGE =
  "The standalone Session Guard plugin is enabled on this host, so Smart Session leaves pausing at the limit to it. " +
  "Disable or uninstall Session Guard to hand over; its per-session choices and waiting pauses carry over.";
const HANDED_BACK_MESSAGE =
  "The standalone Session Guard plugin was enabled while Smart Session was pausing at the limit here, so Smart Session released its paused sessions and stopped. " +
  "Disable or uninstall Session Guard to hand back to Smart Session, or reload Session Guard to let it take over.";
const LOCK_HELD_MESSAGE =
  "Another process already pauses sessions at the limit on this host, most likely a second Smart Session install. Nothing is paused from here until it stops.";
const OFF_MESSAGE = "Pause at the limit is off on this host. Turn it on in Smart Session settings.";
const UNCHECKED_MESSAGE = "Smart Session could not check which plugins are installed, so it is not pausing anything yet. It will retry.";

/** The daemon connection and process control, replaceable only by tests. */
export interface GuardDependencies {
  connect?: Connect;
  processes?: ProcessControl;
  readAccounts?: ReadAccounts;
  transient?: Pick<RecoveryOptions, "now" | "schedule" | "log">;
  /** The clock the kept answers go by. */
  now?: () => number;
  restartWatch?: { schedule: (callback: () => void, delay: number) => () => void };
  /** Cross-plugin calls (tests stand in for Follow-up here). */
  callPlugin?: CallPlugin;
}

export function contributeGuard(server: PluginServerContext, options: GuardDependencies = {}): () => Promise<void> {
  const settings = server.registerSettings(guardPreferences);
  let settingsError: string | null = null;
  const readPolicy = async (): Promise<Policy> => {
    const result = await settings.read();
    if (result.status !== "ready") throw new Error("Session Guard settings are invalid.");
    return PolicySchema.parse(result.values);
  };

  // The guard's own held connection (one-held-daemon-connection), opened on its first call
  // for quota protection or transient recovery. Teardown can close it mid-call without
  // touching a delivery the compaction governor has in flight on the shared socket.
  const own = options.connect ? null : sharedDaemon(undefined, { name: "Session Guard" });
  const open = new Set<{ close(): Promise<void> }>();
  let disposed = false;
  const daemon: Connect = options.connect ?? ((work) => own!.run((client) => work(client as unknown as GuardClient)));
  const connect: Connect = (work) => {
    if (disposed) return Promise.reject(new Error("Session Guard is stopping."));
    return daemon(async (client) => {
      const closable = client as unknown as { close(): Promise<void> };
      open.add(closable);
      try {
        // The same Paseo client the recorder uses, read through the guard's typed view.
        return await work(client);
      } finally {
        open.delete(closable);
      }
    });
  };

  // Timeline appends need the host-owned API, which only an RPC handler receives (`server/host-api.ts`).
  const api = hostApi(() => connect(async (client) => {
    if (!client.invokePluginRpc) throw new Error("Plugin runtime API is unavailable.");
    await client.invokePluginRpc(PLUGIN_ID, runtimeRpc.name, {});
  }));
  server.handle(runtimeRpc, api.serve);
  const publish = timelinePublisher(api.run);

  // A hold that needs a person also goes to Follow-up's Needs you when Follow-up is there; without it nothing changes
  // (`attention-works-without-follow-up`). Only the governing process reports: it is the one that writes the state.
  const callPlugin: CallPlugin = options.callPlugin ?? pluginCaller(async (plugin, method, input) => {
    let reached = false;
    try {
      return await connect(async (client) => {
        reached = true;
        if (!client.invokePluginRpc) throw new PluginUnreachableError("Plugin runtime API is unavailable.");
        return client.invokePluginRpc(plugin, method, input);
      });
    } catch (error) {
      // Never reached a connection (stopping, failed open, backoff): couldn't ask, never "nothing there".
      if (!reached) throw new PluginUnreachableError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  });
  const attention = new AttentionReporter({ source: PLUGIN_ID, call: callPlugin });
  // Every hold that starts or ends is logged for account use (`holds-YYYY-MM.jsonl`).
  const store = new Store(guardDataDir(), (previous, next) => { void logHolds(previous, next); void attention.update(guardAttentionItems(next)); });
  // Only the CLI login's Claude report: Paseo 0.16 lists every login's as `claude` (`cliOnlyUsage`).
  // Paseo's list is kept for a minute; the recorder's newer Claude reading is laid over it on every pass.
  const listedUsage = new Kept<Usage>(USAGE_RECHECK_MS, options.now);
  const readUsage = async (client: GuardClient): Promise<Usage> =>
    withRecordedUsage(cliOnlyUsage(await listedUsage.get(() => client.listProviderUsage()), await cliLoginHash().catch(() => null), sha256), await freshestUsage().catch(() => null));
  // With ZeroSub enabled, agents are measured on their own accounts (`shared/guard/zerosub.ts`).
  const readAccounts = options.readAccounts ?? (async (usage: Usage, policy: Policy) => {
    const snapshot = await readZeroSub();
    return snapshot ? accountView(snapshot, usage, policy, Date.now()) : null;
  });
  const processes = options.processes ?? new LinuxProcessControl();
  const engine = new Engine(store, readPolicy, connect, Date.now, processes, publish, readUsage, readAccounts);
  // Seam C: the guard asks ZeroSub to move a session at its threshold (`Engine.askMove`).
  engine.zerosubPluginId = () => zerosubInstallId();
  // `idle-jobs-run` on a daemon whose listing has no `backgroundWork`: the Stop hook's record of the last turn end.
  engine.endedWithTasks = (agentId) => readTurnEnd(agentId)?.background === true;
  const recovery = new TransientRecovery({
    ...options.transient,
    policy: async () => (await readPolicy()).retryTransientErrors,
    connect,
    blocked: async agentId => (await store.read()).pauses.some(p => p.agentId === agentId && isPending(p)),
    // Independent ownership keeps quota pausing off by default, with no idle timer.
    claim: () => new Store(join(store.directory, "transient-recovery")).lock(),
  });
  // `background-restart` while quota pausing is off; with it on, the engine's pass does it.
  const restartWatch = new RestartWatch(
    new BackgroundRestart(store.directory, Date.now, (line) => console.log(`[smart-session] guard ${line}`)), connect, {
      ...options.restartWatch,
      daemonIdentity: async () => processes.daemonIdentity?.(),
      held: async () => { const { pauses } = await store.read(); return (agentId) => pauses.some((p) => p.agentId === agentId && isPending(p)); },
      claim: () => new Store(join(store.directory, "background-restart")).lock(),
    });
  const labels = new WorkspaceLabels(store, (work) => engine.exclusive(work), connect, readPolicy);

  let governor: Governor = "off";
  let lockError: string | null = null;
  let release: (() => Promise<void>) | null = null;

  const claim = async () => {
    try {
      release = await store.lock();
    } catch (error) {
      governor = error instanceof LockHeldError ? "deferred" : "error";
      lockError = governor === "deferred" ? LOCK_HELD_MESSAGE : "Pause at the limit could not take its lock. Check its saved state and try again.";
      return;
    }
    try {
      await engine.recover();
      void store.read().then(state => attention.update(guardAttentionItems(state.pauses)), () => undefined);
      governor = "active";
      lockError = null;
    } catch {
      governor = "error";
      lockError = "Pause at the limit could not read its saved state (session-guard/state.json). Restore it before continuing.";
      const unlock = release;
      release = null;
      await unlock?.();
    }
  };

  /** Gives the lock back, but only with nothing left that needs an owner. */
  const standDown = async () => {
    const idle = await engine.exclusive(async () => !(await store.read()).pauses.some(isPending));
    if (!idle) return;
    await engine.deliverTimeline();
    await labels.refresh();
    await engine.exclusive(async () => {
      if ((await store.read()).pauses.some(isPending)) return;
      governor = "off";
      const unlock = release;
      release = null;
      await unlock?.();
    });
  };

  /** True or false from the daemon's plugin list; null when it could not be read. */
  let standalone: boolean | null = null;
  const listedStandalone = new Kept<boolean>(STANDALONE_RECHECK_MS, options.now);
  const checkStandalone = async () => {
    // Only a governing guard goes by an earlier answer: before taking the lock, and while stepping aside, it asks.
    if (governor !== "active") listedStandalone.forget();
    try {
      standalone = await listedStandalone.get(() => connect(async (client) => (client.listPlugins ? standaloneEnabled(await client.listPlugins()) : false)));
    } catch {
      standalone = null;
    }
  };

  /** Steps aside for an enabled standalone plugin: nothing frozen is left without an owner. */
  const handBack = async () => {
    governor = "deferred"; // Refuse new actions before releasing anything.
    lockError = HANDED_BACK_MESSAGE;
    try {
      await engine.releaseWorkers();
    } catch {
      lockError = `${HANDED_BACK_MESSAGE} Some paused sessions could not be released; check them.`;
    }
    await engine.exclusive(async () => {
      const unlock = release;
      release = null;
      await unlock?.();
    });
  };

  const pass = async (): Promise<Policy | null> => {
    let policy: Policy | null = null;
    try {
      policy = await readPolicy();
      settingsError = null;
    } catch {
      settingsError = "The Pause at the limit settings are invalid. Reset them in Smart Session settings.";
    }
    // Before the engine's pass, which writes the same file.
    if (policy !== null) await restartWatch.set(!stopped && !policy.enabled && policy.retryTransientErrors);
    if (!policy?.enabled && governor !== "active") {
      governor = "off";
      lockError = null;
      return policy;
    }
    await checkStandalone();
    if (governor === "active") {
      if (standalone === true) {
        await handBack();
        return policy;
      }
    } else if (standalone === true) {
      governor = "deferred";
      // Keep the fuller explanation if this process just handed the host back.
      if (!lockError?.startsWith(HANDED_BACK_MESSAGE)) lockError = STANDALONE_MESSAGE;
      return policy;
    } else if (standalone === null) {
      governor = "error";
      lockError = UNCHECKED_MESSAGE;
      return policy;
    } else {
      await claim();
    }
    if (governor !== "active") return policy;
    await engine.tick();
    void engine.deliverTimeline();
    void labels.refresh();
    if (policy !== null && !policy.enabled) await standDown();
    return policy;
  };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let current: Promise<void> | null = null;
  let again = false;
  const refresh = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (current) {
      again = true; // A settings change mid-pass must not wait out a whole interval.
      return current;
    }
    if (timer !== null) clearTimeout(timer);
    timer = null;
    current = (async () => {
      let policy: Policy | null = null;
      try {
        policy = await pass();
      } catch {
        // Each step records its own error for the status RPC; the loop must survive.
      }
      current = null;
      if (stopped) return;
      statusChanged();
      if (again) {
        again = false;
        void refresh();
        return;
      }
      // Off needs no timer: turning it on arrives through the settings subscription.
      if (governor === "active") timer = setTimeout(() => void refresh(), (policy?.pollSeconds ?? 15) * 1000);
      else if (governor !== "off") timer = setTimeout(() => void refresh(), DEFERRED_RETRY_SECONDS * 1000);
    })();
    return current;
  };

  const requireOwner = async () => {
    if (current) await current;
    if (stopped) throw new Error("Session Guard is stopping.");
    if (governor !== "active") throw new Error(lockError ?? OFF_MESSAGE);
  };
  /** Readable whether or not this process governs: the file is replaced atomically. */
  const readState = async (): Promise<State> => (governor === "active" ? engine.exclusive(() => store.read()) : store.read());
  const readPolicyOrDefaults = () => readPolicy().catch(() => PolicySchema.parse({}));
  const emptyState = (): State => ({ version: 1, overrides: {}, pauses: [] });
  const providerRows = (policy: Policy, agentId?: string) =>
    (governor === "active" ? (engine.usage?.providers ?? []) : []).map((listed) => {
      // An agent sees its own account's numbers, which under ZeroSub may not be the CLI login's.
      const provider = (agentId !== undefined && engine.accounts?.usageFor(agentId, listed.providerId).providers.find((p) => p.providerId === listed.providerId)) || listed;
      const window = sessionWindow(provider, policy);
      return { providerId: provider.providerId, usedPct: window ? usedPct(window) : null, resetsAt: window?.resetsAt ?? null };
    });
  const afterAction = () => {
    void engine.deliverTimeline();
    void labels.refresh();
    statusChanged();
  };

  /** `statusRpc`'s whole answer; the app gets `appStatus`. */
  const readStatus = async () => {
    const policy = await readPolicyOrDefaults();
    let state = emptyState();
    let stateError: string | null = null;
    try {
      state = await readState();
    } catch (error) {
      stateError = error instanceof Error ? error.message : String(error);
    }
    const active = governor === "active";
    return {
      governor,
      standalone: governor === "off" ? null : standalone,
      checkedAt: active ? engine.checkedAt : null,
      error: lockError ?? settingsError ?? stateError ?? (active ? (engine.error ?? engine.timelineError ?? labels.error) : null),
      pauses: state.pauses,
      overrides: state.overrides,
      // Keys Follow-up confirmed it shows in Needs you; the workspace badge leaves those to it.
      inbox: active ? [...attention.taken()] : [],
      policy,
      providers: providerRows(policy),
    };
  };
  /** What the app draws, polled or pushed (`small-replies`). */
  const appStatus = async () => { const status = await readStatus(); return { ...status, pauses: appPauses(status.pauses) }; };
  server.handle(statusRpc, async ({ app }) => app === true ? appStatus() : readStatus());
  server.handle(settledRpc, async ({ agentId }) => ({
    pauses: (await readState().catch(emptyState)).pauses.filter((pause) => pause.agentId === agentId && !isPending(pause))
      .map(({ id, phase, settledAt, dismissed, manualResume }) => ({ id, phase, settledAt, dismissed, manualResume })),
  }));
  // Paseo 0.17.1+: the same answer pushed when it changes (after each pass and each action), so the pill, the sidebar
  // row and the chat card follow a pause at once with no client poll (`push-before-poll`). `checkedAt` moves every
  // pass and nothing draws it, so it alone pushes nothing. An older host refuses the feed and its clients keep polling.
  const statusValues = new ValueFeed({ read: appStatus, key: ({ checkedAt: _checkedAt, ...rest }) => JSON.stringify(rest) });
  serveFeed(server, statusFeed, statusValues);
  const statusChanged = () => void statusValues.changed();

  server.handle(agentStatusRpc, async ({ agentId }) => {
    const policy = await readPolicyOrDefaults();
    const state = await readState().catch(emptyState);
    const protection = callerProtection(governor === "active" && policy.enabled, policy.protectByDefault, state.overrides[agentId]);
    const pauses = state.pauses
      .filter((pause) => pause.agentId === agentId)
      .map((pause) => {
        const waits = moveWaitLine(pause, Date.now(), (at) => at);
        return { id: pause.id, phase: pause.phase, provider: pause.provider, resetsAt: heldUntil(pause), ...(pause.nextRoomAt && pause.resetAccount ? { movesTo: pause.resetAccount } : {}), ...(waits ? { waits } : {}) };
      });
    return {
      governor,
      ...protection,
      thresholdPct: policy.thresholdPct,
      autoResume: policy.autoResume,
      retryTransientErrors: policy.retryTransientErrors,
      pauses,
      providers: providerRows(policy, agentId),
      summary: [
        ...agentGuardSummary({ governor, protected: protection.protected, thresholdPct: policy.thresholdPct, autoResume: policy.autoResume, pauses }),
        policy.retryTransientErrors
          ? "Transient API error recovery is on: failed working turns retry after 1, 3 and 10 minutes, at most three times. Idle and closed sessions are never started."
          : "Transient API error recovery is off; failed turns wait for a person.",
      ],
    };
  });

  server.handle(setProtectionRpc, async ({ agentId, enabled, source }) => {
    await requireOwner();
    await engine.setProtection(agentId, enabled, source ?? "rpc");
    afterAction();
    void refresh();
    return { ok: true };
  });
  server.handle(cancelResumeRpc, async ({ agentId }) => {
    await requireOwner();
    await engine.cancelResume(agentId);
    afterAction();
    return { ok: true };
  });
  server.handle(resumeNowRpc, async ({ agentId, pauseId }) => {
    await requireOwner();
    await engine.resumeNow(agentId, pauseId);
    afterAction();
    return { ok: true };
  });
  server.handle(moveNowRpc, async ({ agentId, pauseId }) => {
    await requireOwner();
    // The daemon's clock zone isn't the reader's: times go out in UTC, said so.
    const result = await engine.moveNow(agentId, pauseId, (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`);
    afterAction();
    void refresh();
    return result;
  });
  server.handle(dismissPauseRpc, async ({ agentId, pauseId }) => {
    await requireOwner();
    await engine.dismissPause(agentId, pauseId);
    afterAction();
    return { ok: true };
  });
  server.handle(demoPauseRpc, async ({ agentId }) => {
    await requireOwner();
    await engine.pauseDemo(agentId);
    afterAction();
    return { ok: true };
  });

  const removeSettings = settings.subscribe(() => {
    listedStandalone.forget();
    listedUsage.forget();
    void recovery.settingsChanged().catch(() => undefined);
    void refresh();
  });
  const removeTurnStarted = server.on("agent.turn_started", (event) => {
    if (event.agent?.id) recovery.started(event.agent.id, event.turnId);
    if (governor !== "off") void refresh();
  });
  const removeTurnEnded = server.on("agent.turn_ended", (event, context) => {
    void recovery.ended(event.agent.id, event.turnId, event.outcome).catch(() => undefined);
    if (governor !== "active") return;
    // Never await a governor tick inside a lifecycle hook: cancelAgent itself causes
    // turn_ended, and awaiting both would deadlock.
    if (event.outcome.kind === "failed") {
      listedUsage.forget(); // Perhaps the limit: the pass that follows reads Paseo's list again.
      engine.quotaFailure(event.agent.id, event.outcome.error.message, event.turnId);
    }
    // Claude completes a turn at the limit with a notice instead of failing it. Under
    // ZeroSub, when no account has room, that notice is all there is: read it so the
    // agent is paused and continued after a reset, and so a pause racing it is kept
    // rather than cancelled as finished work. Without ZeroSub nothing changes.
    if (event.outcome.kind === "completed" && event.turnId && engine.accounts && !stopped) {
      const turnId = event.turnId;
      void readLimitNotice(context, event.agent.id, event.agent.provider, turnId).catch(() => false).then(async (found) => {
        if (stopped) return;
        if (found) engine.limitReached(event.agent.id, turnId);
        await engine.turnEnded(event.agent.id, turnId, "completed", found).catch(() => undefined);
        void refresh();
      });
    } else if (!stopped) void engine.turnEnded(event.agent.id, event.turnId, event.outcome.kind).catch(() => undefined);
    void refresh();
  });

  void refresh();

  return async () => {
    stopped = true;
    attention.stop();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    removeSettings();
    removeTurnStarted();
    removeTurnEnded();
    const recoveryStopped = recovery.stop();
    const watchStopped = restartWatch.set(false);
    disposed = true;
    await Promise.allSettled([...open].map((client) => client.close()));
    await recoveryStopped.catch(() => undefined);
    await current?.catch(() => undefined);
    await watchStopped.catch(() => undefined);
    await own?.close();
    try {
      // Only the owner may touch suspended workers: a deferring process must leave the
      // other governor's pauses exactly as they are.
      if (governor === "active") {
        try {
          await engine.stop();
        } finally {
          await labels.stop();
        }
      }
    } finally {
      // Always give the lock back, even when a release failed: this process is exiting,
      // and a held lock would only keep the next governor waiting.
      const unlock = release;
      release = null;
      await unlock?.();
    }
  };
}
