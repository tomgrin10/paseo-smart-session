import { randomUUID } from "node:crypto";
import { guardSend, type Connect, type GuardClient } from "./client.ts";
import type { Store } from "./store.ts";
import type { ProcessControl } from "./processes.ts";
import type { PublishTimeline } from "./timeline.ts";

/**
 * How one tick reads provider usage. Defaults to Paseo's own report; the plugin
 * passes one that also consults Smart Session's recorder (see `./usage.ts`).
 */
export type ReadUsage = (client: GuardClient) => Promise<Usage>;
/**
 * Which account each agent runs on, when an account switcher (ZeroSub) is enabled;
 * null otherwise. See `shared/guard/zerosub.ts`.
 */
export type ReadAccounts = (usage: Usage, policy: Policy) => Promise<AccountView | null>;
import type { AccountView } from "../../shared/guard/zerosub.ts";
import { QUOTA_FAILURE } from "../../shared/guard/transient.ts";
import { BackgroundRestart } from "./background-restart.ts";
import {
  isPending, protects, resetReady, sessionWindow, timestamp, usedPct,
  type Agent, type Pause, type Policy, type State, type Usage,
} from "../../shared/guard/policy.ts";
import { continuationText, continuesAtReset, ENDED_MOVED, ENDED_ROOM, freezes, heldUntil, holdEndedLine, holdKind, waitsOnBackground, type MoveNowResult, messageArrived, messageWaiting, moveWaitPlan, ZEROSUB_MOVE_GRACE_MS, zerosubCanMove, ZeroSubMoves } from "../../shared/guard/hold.ts";
import type { BackgroundJob, MoveWait } from "../../shared/guard/policy.ts";

import { ASK_AGAIN_MS, moveAskDue, moveTrace, readMoveReply, type MoveAnswer, type MoveAsk } from "../../shared/guard/move-reply.ts";

/** The first 8 characters of a pause id: enough to find it in state.json. */
const short = (id: string) => id.slice(0, 8);
/** A session's protection override, as the trace says it. */
const protectionWord = (override: boolean | undefined) => (override === undefined ? "default" : override ? "on" : "off");

/** Shown while a session is held in the foreground because its provider process couldn't be confirmed as its own. */
/**
 * What a pass lists (`pass-costs-the-open-agents`): the agents that are open. A closed one can't run a turn, so a pass
 * needs only those a hold is about, and reads them by id. Root cause (2026-12-25): every 15 s it listed every agent there
 * ever was, megabytes on a host with many closed ones, for a handful of open ones.
 */
const OPEN_STATUSES: readonly Agent["status"][] = ["initializing", "idle", "running", "error"];
/** Paseo's idle runtime collector unloads a session after this long without activity (fixed in 0.18). */
const IDLE_RUNTIME_COLLECT_MS = 60 * 60_000;
/**
 * `a-guard-hold-always-hands-back`: how long a held session ZeroSub moved may show closed while it reopens on the new
 * account. Past it the session stays closed (a person closed it, or the reopen failed) and the hold ends as a stop
 * Needs you shows; the guard never opens a closed session itself.
 */
export const MOVED_REOPEN_MS = 10 * 60_000;
/** How long an unattended stop stays in Needs you when nothing else clears it (`unattended`). */
export const UNATTENDED_SHOWN_MS = 24 * 60 * 60_000;
/**
 * Hold endings no person chose that leave a stopped turn with nothing sent (`unattended`): a moved session that never
 * reopened, and workers that exited outside the guard. A person's choice, an archive, a person's message, ZeroSub
 * continuing it, or an idle hold never count.
 */
const UNATTENDED = new Set(["closed-after-move", "released-outside"]);
const FALLBACK_ERROR = process.platform === "linux"
  ? "Native worker protection could not confirm ownership of a provider process, so that session is held in the foreground (its native subagents are not frozen)."
  : "Native worker protection requires Linux, so sessions are held in the foreground. Turn it off to stop this notice.";

const AGENT_GONE = "The session was archived or deleted, so its hold ended.";
export class Engine {
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private nextResumeAt = 0;
  private quotaFailures = new Map<string, { at: string; turnId: string | null }>();
  /** Pauses held in the foreground because native ownership couldn't be confirmed; their error stays up while they wait. */
  private fallbacks = new Set<string>();
  /** Sessions ZeroSub can move to an account with room, and since when (`shared/guard/hold.ts`). */
  private zerosubMoves = new ZeroSubMoves();
  /**
   * Foreground pauses of running turns ZeroSub is moving, and since when: ZeroSub reopens the
   * session to move it, so a session that shows closed meanwhile is not a person closing it.
   */
  private moving = new Map<string, number>();
  /** Held sessions ZeroSub moved that show closed while it reopens them, and since when (`MOVED_REOPEN_MS`). */
  private reopening = new Map<string, number>();
  /** `handBackAfterMove` from the last pass, for `cancel`. */
  private handBack = true;
  /**
   * Pauses a person chose Resume now on while ZeroSub could move the session to an account
   * with room, and since when: it moves there first and continues there; if ZeroSub hasn't
   * moved it within the grace, it resumes in place as Resume now always did.
   */
  private resumeOnMove = new Map<string, number>();
  /**
   * Where the trace goes: one line per hold, release, resume and protection change, in the
   * daemon's plugin output. Ids, kinds and times only; never a title, a prompt or an email.
   * 2026-11-12 (audit B): a session held again 9 s after Resume now left no trail of why.
   */
  log: (line: string) => void = (line) => console.log(line);
  /**
   * ZeroSub's install id, so the guard can ask it to move a session (`askMove`). Null without
   * ZeroSub; the host sets it.
   */
  zerosubPluginId: () => Promise<string | null> = async () => null;
  /**
   * The `Stop` hook's record that the session's last turn ended with background tasks still running
   * (`server/hooklib/turn-end.mjs`): the fallback `waitsOnBackground` reads on a daemon whose listing
   * has no `backgroundWork`. The host sets it.
   */
  endedWithTasks: (agentId: string) => boolean = () => false;
  /**
   * The guard's last question to ZeroSub about each agent's move and its answer (`moveAskDue`): it asks
   * again when that answer says it can work later, bounded so it never spins (`move-contract`).
   */
  private readonly askedMove = new Map<string, MoveAsk>();
  /** Records what followed a hold's end (`hold-ends-accounted`). */
  private settle(pause: Pause, outcome: NonNullable<Pause["followUp"]>["outcome"], reason: string) {
    // Traced by the line that ends the hold (`cancel`, `resumed`, `resume-now`), which names the reason.
    pause.followUp = { outcome, reason, at: new Date(this.now()).toISOString() };
  }
  /** Each agent's status from the last pass: a turn ZeroSub waited for has ended once it isn't running. */
  private statuses = new Map<string, string>();
  /**
   * Whether the installed ZeroSub says why a move waits and can stop background work to move
   * (`stopBackgroundWork`), learned from its replies: null until one came. Feature-detected, never
   * by version: an older ZeroSub's reply has no `waitingFor`.
   */
  zerosubStopsWork: boolean | null = null;
  /**
   * Seam C. The guard stops a session at its own threshold, below ZeroSub's 100%, where ZeroSub sees
   * no limit and would never move it: so it asks ZeroSub to (`zerosub.agents.move_before_limit`),
   * to the account `moveTarget` names. Invariant: the guard never holds a session at its threshold
   * while ZeroSub could move it. A ZeroSub that can't be asked (older than 1.5.1-pace.13) leaves the
   * grace and the hold as they were. `stop` asks ZeroSub to stop the session's background work and
   * move it now (`held-background-work`); only `moveHeld` and Move now pass it.
   */
  private async askMove(client: GuardClient, agentId: string, provider: string, options: { stop?: boolean } = {}): Promise<MoveAnswer | null> {
    const accounts = this.accounts;
    if (!accounts || !client.invokePluginRpc || !zerosubCanMove(provider)) return null;
    // A person's Move now (`stop`) asks even while ZeroSub has recorded the limit on the own account: its
    // own mover waits for background work, and stopping that work is the move it doesn't make by itself.
    const target = options.stop ? accounts.roomTarget(agentId, provider) : accounts.moveTarget(agentId, provider);
    if (!target) return null;
    // ZeroSub 1.31+ queues nothing on `waiting`: the guard asks again when the turn or the work ends,
    // by `moveAskDue`. An older ZeroSub keeps today's cadence; asking it again is the same move.
    const legacyEvery = this.zerosubStopsWork ? ASK_AGAIN_MS : ZEROSUB_MOVE_GRACE_MS;
    const due = moveAskDue(this.askedMove.get(agentId), { now: this.now(), target, turnRunning: this.statuses.get(agentId) === "running", legacyEvery });
    if (!options.stop && !due) return null;
    const pluginId = await this.zerosubPluginId().catch(() => null);
    if (!pluginId) return null;
    const ask: MoveAsk = { at: this.now(), target, answer: null };
    this.askedMove.set(agentId, ask);
    try {
      const input = options.stop ? { agentId, accountId: target, stopBackgroundWork: true } : { agentId, accountId: target };
      const answer = readMoveReply(await client.invokePluginRpc(pluginId, "zerosub.agents.move_before_limit", input), target);
      if (answer) this.zerosubStopsWork = answer.waitingFor !== undefined;
      ask.answer = answer;
      this.trace(`ask-move ${agentId} -> ${target}${options.stop ? " stop-work" : ""}: ${answer ? moveTrace(answer) : "?"}`);
      return answer;
    } catch (error) {
      this.trace(`ask-move ${agentId} -> ${target}: failed (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  }
  /**
   * What the guard does about a held session whose move waits for background work
   * (`moveWaitPlan`), from what it knows now: never stops work for a session pinned to its account,
   * one whose protection a person set by hand, or a ZeroSub that can't stop work.
   */
  private planMoveWait(pause: Pause, state: State, policy: Policy, since: number, jobs: BackgroundJob[]): MoveWait {
    const blocked: MoveWait["why"] | null = this.accounts?.pinned(pause.agentId) ? "pinned"
      : state.overrides[pause.agentId] !== undefined ? "override"
        : this.zerosubStopsWork !== true ? "unsupported" : null;
    const plan = moveWaitPlan({ since, now: this.now(), afterMinutes: policy.stopBackgroundWorkAfterMinutes, resetsAt: timestamp(pause.anchorResetsAt), jobs, blocked });
    return { since: new Date(since).toISOString(), jobs, plan: plan.plan, at: plan.at, ...(plan.why ? { why: plan.why } : {}) };
  }
  /** Writes ZeroSub's reply onto the hold: why its move waits, or the jobs stopped to move it. True when the hold changed. */
  private noteMoveReply(pause: Pause, reply: MoveAnswer | null, state: State, policy: Policy): boolean {
    if (!reply) return false;
    const before = JSON.stringify([pause.moveWait, pause.stoppedJobs]);
    // ZeroSub 1.31+ lists the jobs a call stopped on every outcome; they stay stopped, so the
    // continuation names them whichever way the move went.
    if (reply.stopped.length) pause.stoppedJobs = reply.stopped;
    if (reply.outcome === "waiting" && (reply.waitingFor === "background" || reply.waitingFor === undefined)) {
      const since = timestamp(pause.moveWait?.since) ?? this.now();
      pause.moveWait = this.planMoveWait(pause, state, policy, since, reply.backgroundWork ?? pause.moveWait?.jobs ?? []);
    } else if (reply.outcome === "pending") {
      // The reload goes on past the answer: in flight, so a session that reads closed meanwhile is
      // ZeroSub reopening it. ZeroSub's state says where it lands (`movedSince` on a later pass).
      if (!this.moving.has(pause.id)) this.moving.set(pause.id, this.now());
      delete pause.moveWait;
    } else if (reply.outcome !== "waiting") delete pause.moveWait;
    return JSON.stringify([pause.moveWait, pause.stoppedJobs]) !== before;
  }
  private trace(line: string) {
    try { this.log(`[smart-session] guard ${line}`); } catch { /* Tracing never breaks a hold. */ }
  }
  checkedAt: string | null = null;
  error: string | null = null;
  timelineError: string | null = null;
  usage: Usage | null = null;
  /** The account view from the last pass, for the agent-facing status. */
  accounts: AccountView | null = null;
  /** Each agent's provider from the last pass. */
  providers = new Map<string, string>();
  private store: Store;
  private policy: () => Promise<Policy>;
  private connect: Connect;
  private now: () => number;
  private processes?: ProcessControl;
  private publish?: PublishTimeline;
  private publishing: Promise<void> | null = null;
  private readUsage: ReadUsage;
  private readAccounts: ReadAccounts;
  constructor(store: Store, policy: () => Promise<Policy>, connect: Connect, now: () => number = Date.now, processes?: ProcessControl, publish?: PublishTimeline,
    readUsage: ReadUsage = client => client.listProviderUsage(), readAccounts: ReadAccounts = async () => null) {
    this.store = store; this.policy = policy; this.connect = connect; this.now = now;
    this.processes = processes;
    this.publish = publish;
    this.readUsage = readUsage;
    this.readAccounts = readAccounts;
    this.backgroundRestart = new BackgroundRestart(store.directory, now, line => this.trace(line));
  }
  private readonly backgroundRestart: BackgroundRestart;

  private async save(state: State) {
    // The quota action is durable first. A timeline failure must never undo it
    // or stop other sessions from being protected.
    await this.store.write(state);
    if (!this.publish) return;
    try {
      const policy = await this.policy();
      for (const pause of state.pauses) {
        const event = pause.phase === "waiting" ? pause.restartRecovery ? "recovery" : "paused" : pause.phase === "resumed" ? "resumed"
          : pause.phase === "cancelled" ? "released" : pause.phase === "attention" ? "attention" : null;
        if (!event || (["released", "resumed"].includes(event) && !pause.notifications?.length)) continue;
        // An idle hold says nothing in the chat until a person's message waits in it.
        if (pause.idle && (event === "paused" || event === "recovery")) continue;
        pause.notifications ??= [];
        if (pause.notifications.some(n => n.data.event === event)) continue;
        const native = event === "resumed" ? !!pause.resumedInPlace : event === "recovery" ? false
          : !!pause.suspension || !!pause.resumedInPlace || pause.notifications.some(n => n.data.native);
        // The agent's own account: under ZeroSub that is not the CLI login Paseo measures.
        const usage = this.usage && (this.accounts?.usageFor(pause.agentId, pause.provider) ?? this.usage);
        const window = usage?.providers.find(p => p.providerId === pause.provider)?.windows.find(w => w.id === pause.windowId);
        pause.notifications.push({ id: `session-guard:${pause.id}:${event}`, delivery: "pending", data: {
          // A card for a message held in an idle hold is written when the message arrives, and says so.
          pauseId: pause.id, event, at: event === "paused" ? (messageWaiting(pause) ? pause.lastUserMessageAt! : pause.pausedAt) : pause.settledAt ?? new Date(this.now()).toISOString(),
          provider: pause.provider, native, autoResume: !pause.demo && policy.autoResume && policy.enabled,
          resetAt: heldUntil(pause), ...(pause.resetAccount ? { resetAccount: pause.resetAccount, ...(pause.nextRoomAt ? { moves: true } : {}) } : {}), usedPct: window ? usedPct(window) : null, note: pause.note,
          ...(pause.manualResume ? { manualResume: true } : {}), ...(pause.demo ? { demo: true } : {}), ...(pause.dismissed ? { dismissed: true } : {}),
        } });
      }
      await this.store.write(state);
    } catch {
      this.timelineError = "Session Guard could not update the timeline yet. Pauses remain protected; delivery will retry.";
    }
  }

  /** Whether Paseo says the agent is archived or deleted (it answers null for one it doesn't know). Not being able to ask is no. */
  private async gone(agentId: string): Promise<boolean> {
    try { const agent = (await this.connect(client => client.fetchAgent(agentId)))?.agent; return !agent || !!agent.archivedAt; }
    catch { return false; }
  }
  /** Timeline I/O runs outside quota actions, so a slow append cannot prevent
   * another session from pausing or block the person's release action. */
  deliverTimeline(): Promise<void> {
    if (!this.publish || this.stopped) return Promise.resolve();
    if (this.publishing) return this.publishing;
    this.publishing = (async () => {
      const failed = new Set<string>();
      try {
        for (let batch = 0; batch < 20 && !this.stopped; batch++) {
          const next = await this.exclusive(async () => {
            const state = await this.store.read();
            for (const pause of state.pauses) {
              if (failed.has(pause.id)) continue;
              const notification = pause.notifications?.find(n => n.delivery !== "sent");
              if (!notification) continue;
              const reconcile = notification.delivery === "sending";
              notification.delivery = "sending"; await this.store.write(state);
              return { agentId: pause.agentId, notification: structuredClone(notification), reconcile };
            }
            return null;
          });
          if (!next) { if (!failed.size) this.timelineError = null; return; }
          try {
            // Nothing can be added to an archived or deleted agent's chat: the row is settled, not tried for ever.
            if (await this.gone(next.agentId)) this.trace(`chat-row ${next.agentId} pause ${short(next.notification.data.pauseId)} ${next.notification.data.event} dropped: the agent is archived or deleted`);
            else await this.publish!(next.agentId, next.notification, next.reconcile);
          }
          catch {
            this.timelineError = "Some Session Guard timeline entries are awaiting delivery. Pauses remain protected; delivery will retry.";
            failed.add(next.notification.data.pauseId);
            continue; // Keep this pause's events in order, while delivering other sessions.
          }
          await this.exclusive(async () => {
            const state = await this.store.read();
            const notification = state.pauses.flatMap(p => p.notifications ?? []).find(n => n.id === next.notification.id);
            if (notification) { notification.delivery = "sent"; await this.store.write(state); }
          });
          if (!failed.size) this.timelineError = null;
        }
      } catch { this.timelineError = "Session Guard could not update the timeline yet. Delivery will retry."; }
    })().finally(() => { this.publishing = null; });
    return this.publishing;
  }

  /** Serialize whole actions, so an opt-out cannot race a scheduled send. */
  exclusive<T>(action: () => Promise<T>): Promise<T> {
    const next = this.chain.then(action);
    this.chain = next.catch(() => undefined);
    return next;
  }
  async stop() {
    this.stopped = true; await this.chain;
    // Disabling/unloading a plugin must not strand stopped OS processes.
    try { await this.releaseWorkers(); }
    finally { await this.publishing; }
  }
  /**
   * Releases every suspended worker, keeping confirmed waits on disk.
   *
   * Used on unload and when handing the host to another governor. Each pause is
   * released on its own: one failed SIGCONT must not leave the sessions after it
   * frozen, nor lose what was already released. Failures are rethrown together once
   * the state is saved.
   */
  releaseWorkers(): Promise<void> {
    if (!this.processes) return Promise.resolve();
    return this.exclusive(async () => {
      const state = await this.store.read();
      let failed = 0;
      for (const pause of state.pauses.filter(p => isPending(p) && p.suspension)) {
        try {
          if (["waiting", "resuming"].includes(pause.phase) && !pause.demo && !pause.manualResume) {
            // Unload must release OS workers, but the confirmed schedule remains
            // durable in case the daemon now exits and those workers disappear.
            await this.processes!.resume(pause.suspension!);
            pause.releasedForUnload = true;
          } else await this.cancel(pause, "Suspended workers released because Session Guard stopped.", "plugin-stopped");
        } catch { failed++; }
      }
      await this.save(state);
      if (failed) throw new Error(`${failed} suspended ${failed === 1 ? "session" : "sessions"} could not be released.`);
    });
  }
  quotaFailure(agentId: string, message: string, turnId: string | null = null) {
    // Provider rejection can win the race against the usage polling interval.
    // Only rate/quota failures qualify; ordinary errors must never restart work.
    if (QUOTA_FAILURE.test(message)) {
      this.quotaFailures.set(agentId, { at: new Date(this.now()).toISOString(), turnId });
    }
  }
  /**
   * The agent's finished turn ended on the CLI's limit notice (`shared/guard/limit-notice.ts`).
   * Claude completes such a turn rather than failing it, so this is how a pause is recorded
   * when the CLI reaches the limit before the guard's reading does. Only reported while
   * ZeroSub is enabled, whose own detection this mirrors.
   */
  limitReached(agentId: string, turnId: string | null) {
    this.quotaFailures.set(agentId, { at: new Date(this.now()).toISOString(), turnId });
  }
  private async leftDaemon(suspension: NonNullable<Pause["suspension"]>) {
    return !!this.processes && ((this.processes.alive && !await this.processes.alive(suspension)) ||
      (this.processes.owned && !await this.processes.owned(suspension))) === true;
  }
  private async recoverActions(state: Awaited<ReturnType<Store["read"]>>) {
      let changed = false;
      for (const pause of state.pauses) {
        if (pause.phase === "resuming" || pause.phase === "pausing") {
          if (pause.suspension && this.processes) {
            const workerEnded = await this.leftDaemon(pause.suspension);
            await this.processes.resume(pause.suspension);
            delete pause.suspension;
            if (pause.phase === "resuming" && workerEnded) {
              // A crash after journaling SIGCONT must not mark a dead worker as
              // resumed and drop the original confirmed wait.
              pause.phase = pause.manualResume || pause.demo ? "attention" : "waiting";
              pause.restartRecovery = pause.phase === "waiting";
              pause.settledAt = null;
              pause.note = pause.phase === "waiting" ? "Paseo's original workers ended during release. This conversation will continue after the quota resets."
                : "The worker ended during manual release. Check the session before continuing.";
              changed = true; continue;
            }
            if (pause.phase === "resuming") {
              pause.phase = pause.wasQuotaFailure && !pause.manualResume ? "waiting" : "resumed";
              pause.resumedInPlace = pause.phase === "resumed";
              pause.settledAt = pause.phase === "waiting" ? null : new Date(this.now()).toISOString(); pause.note = null;
              if (pause.phase === "resumed") this.settle(pause, "continued", "thawed");
              changed = true; continue;
            }
          }
          pause.phase = "attention";
          pause.note = "A reload interrupted an action before it was confirmed. Check the session before continuing manually.";
          changed = true;
        }
      }
      if (changed) await this.save(state);
  }
  async recover() {
    return this.exclusive(async () => {
      await this.recoverActions(await this.store.read());
    });
  }
  async setProtection(agentId: string, enabled: boolean | null, source = "unknown") {
    return this.exclusive(async () => {
      const state = await this.store.read();
      this.trace(`protection ${agentId} ${protectionWord(state.overrides[agentId])} -> ${protectionWord(enabled ?? undefined)} (${source})`);
      if (enabled === null) delete state.overrides[agentId];
      else state.overrides[agentId] = enabled;
      const policy = await this.policy();
      if (!protects(policy, state.overrides, agentId)) {
        for (const pause of state.pauses.filter(p => p.agentId === agentId && isPending(p))) await this.cancel(pause, "Protection turned off for this session.", "opted-out");
      }
      await this.save(state);
    });
  }
  async cancelResume(agentId: string) {
    return this.exclusive(async () => {
      const state = await this.store.read();
      for (const pause of state.pauses.filter(p => p.agentId === agentId && isPending(p))) {
        // Releasing a hold opts out, so the next pass does not hold it again while the
        // account is still at the limit: frozen workers resume, a foreground hold lets go.
        state.overrides[agentId] = false;
        this.trace(`release ${agentId} pause ${short(pause.id)} protection=off`);
        await this.cancel(pause, pause.suspension ? "Workers resumed immediately and this session was excluded from Session Guard."
          : "Released; this session no longer pauses at the limit. Continue it when ready.", "released-by-person");
      }
      await this.save(state);
    });
  }
  /** Dismiss this exact pause without creating a message or restarting a turn. */
  async dismissPause(agentId: string, pauseId: string) {
    return this.exclusive(async () => {
      const state = await this.store.read();
      const pause = state.pauses.find(p => p.id === pauseId && p.agentId === agentId);
      if (pause?.phase === "cancelled" && pause.dismissed) return;
      if (!pause || !(pause.phase === "waiting" || (pause.phase === "attention" && pause.dismissed))) throw new Error("This pause is no longer available to dismiss.");
      state.overrides[agentId] = false;
      pause.dismissed = true;
      this.trace(`dismiss ${agentId} pause ${short(pause.id)} protection=off`);
      // Journal cancellation intent before SIGCONT: a crash or partial release
      // must never revive its scheduled continuation on the next boot.
      await this.store.write(state);
      try {
        await this.cancel(pause, "Released without sending a message. Protection is off for this session.", "dismissed");
      } catch {
        pause.phase = "attention";
        pause.note = "Release could not be completed. Protection is off; worker release will retry without sending a message.";
        await this.save(state);
        throw new Error(pause.note);
      }
      await this.save(state);
    });
  }
  /** Explicitly resumes this exact pause, even before the provider resets. */
  async resumeNow(agentId: string, pauseId: string) {
    return this.exclusive(async () => {
      const state = await this.store.read();
      const pause = state.pauses.find(p => p.id === pauseId && p.agentId === agentId);
      if (!pause || !isPending(pause)) return;
      if (pause.phase !== "waiting") throw new Error("Check this session before resuming it.");
      await this.connect(async client => {
        const latest = (await client.fetchAgent(agentId))?.agent;
        // A message sent since the last check is part of the hold, not a change: adopt it,
        // as the next check would.
        if (latest && messageArrived(pause, latest) && latest.status !== "closed") {
          pause.lastUserMessageAt = latest.lastUserMessageAt ?? null; delete pause.idle;
          if (pause.suspension && latest.activeTurn) pause.turnId = latest.activeTurn.turnId;
        }
        // Its turn may already be running, not yet interrupted: resuming just lets it run.
        const running = !pause.suspension && latest?.status === "running" && !!latest.activeTurn && latest.activeTurn.turnId !== pause.turnId;
        if (!latest || latest.archivedAt || (latest.status === "closed" && !pause.closedOnRestart) || latest.provider !== pause.provider ||
          (latest.lastUserMessageAt ?? null) !== pause.lastUserMessageAt ||
          (pause.suspension ? (latest.activeTurn?.turnId ?? null) !== pause.turnId
            : !running && (!(latest.status === "idle" || (pause.closedOnRestart && latest.status === "closed") || (pause.wasQuotaFailure && latest.status === "error")) || !!latest.pendingPermissions?.length))) {
          throw new Error("The session changed. Check it before continuing.");
        }
        if (pause.suspension && !this.processes) throw new Error("Native worker protection is unavailable.");
        // Prefer an account with room: stop the session in the foreground so ZeroSub can move it
        // there, and continue it there (`flush`). Running it here would run it on the full account.
        const accounts = this.accounts;
        if (accounts && zerosubCanMove(pause.provider) && !pause.wasQuotaFailure && accounts.failsOver(agentId, pause.provider) &&
          !accounts.movedSince(agentId, pause.provider, timestamp(pause.pausedAt)!)) { // Already moved: it continues there.
          if (pause.suspension) { await this.processes!.resume(pause.suspension); delete pause.suspension; }
          if (latest.status === "running") {
            try { await client.cancelAgent(agentId); }
            catch { throw new Error("Could not stop the session to move it. Try again."); }
          }
          pause.note = "Moving to an account with room; it continues there.";
          this.trace(`resume-now ${agentId} pause ${short(pause.id)} moving`);
          this.moving.set(pause.id, this.now()); this.resumeOnMove.set(pause.id, this.now());
          await this.save(state);
          await this.askMove(client, agentId, pause.provider);
          return;
        }
        await this.resumeInPlace(client, state, pause, latest, running);
      });
    });
  }
  /**
   * Invariant (`held-background-work`): a held session whose move to an account with room waits for
   * its background work waits only while that is short. The guard learns from ZeroSub why the move
   * waits (asking again each `ASK_AGAIN_MS`), keeps the plan on the hold (`moveWait`, which the label,
   * the page and the chat show), and when the plan's time comes asks ZeroSub to stop the work and move
   * it (`stopBackgroundWork`); the continuation then names each stopped job. Never for a frozen, idle,
   * closed or archived session (nothing is woken), a session pinned to its account, one whose
   * protection was set by hand, with the setting at 0, or a ZeroSub without the option (it then waits,
   * and says so). True when the hold changed.
   */
  private async moveHeld(client: GuardClient, state: State, policy: Policy, pause: Pause, agent: Agent, isReady: boolean): Promise<boolean> {
    const accounts = this.accounts;
    if (!accounts || pause.phase !== "waiting" || pause.suspension || pause.idle || pause.demo || pause.manualResume || pause.wasQuotaFailure ||
      pause.stoppedByUser || isReady || !zerosubCanMove(pause.provider) || !accounts.failsOver(pause.agentId, pause.provider) ||
      agent.status === "closed" || agent.archivedAt) {
      if (!pause.moveWait) return false;
      delete pause.moveWait; return true;
    }
    let changed = false;
    // Ask again while it waits, to learn why and which jobs (a turn that was just stopped may still
    // read as running the first time). A ZeroSub that doesn't say why is asked once per grace, as before.
    // ZeroSub 1.31+ queues nothing while it waits, so the guard keeps asking during a `move` plan too:
    // a job that ends before the plan's time moves the session then, as the line promises.
    const queues = this.askedMove.get(pause.agentId)?.answer?.reasons !== true;
    if (this.zerosubStopsWork !== false && (!pause.moveWait || pause.moveWait.plan !== "move" || !queues)) {
      changed = this.noteMoveReply(pause, await this.askMove(client, pause.agentId, pause.provider), state, policy) || changed;
    }
    const wait = pause.moveWait;
    if (!wait) return changed;
    // Settings, overrides, pins and the reset move: the plan is read again each pass.
    const replanned = this.planMoveWait(pause, state, policy, timestamp(wait.since) ?? this.now(), wait.jobs);
    if (JSON.stringify(replanned) !== JSON.stringify(wait)) { pause.moveWait = replanned; changed = true; }
    if (replanned.plan !== "move" || replanned.at === null || this.now() < Date.parse(replanned.at)) return changed;
    // The grace ran out with the reset still further away: stop the work and move it now.
    const latest = (await client.fetchAgent(pause.agentId))?.agent;
    if (!latest || latest.status !== "idle" || latest.archivedAt || (latest.lastUserMessageAt ?? null) !== pause.lastUserMessageAt) return changed;
    this.trace(`move-held ${pause.agentId} pause ${short(pause.id)} stopping ${wait.jobs.length} job(s) after ${policy.stopBackgroundWorkAfterMinutes}m`);
    if (!this.moving.has(pause.id)) this.moving.set(pause.id, this.now());
    this.noteMoveReply(pause, await this.askMove(client, pause.agentId, pause.provider, { stop: true }), state, policy);
    return true;
  }
  /**
   * Move now, from the page or an agent: stop the held session's background work and move it to an
   * account with room at once, where it continues (`held-background-work`). It says what actually
   * happened (`move-now-says-what-happened`): moved, moving, still held and why (thawed or not), or that
   * the hold already ended and how. Never throws for an answer it can give.
   */
  async moveNow(agentId: string, pauseId: string, moment: (iso: string) => string = (iso) => iso): Promise<MoveNowResult> {
    return this.exclusive(async () => {
      const state = await this.store.read();
      const policy = await this.policy();
      const pause = state.pauses.find(p => p.id === pauseId && p.agentId === agentId)
        ?? [...state.pauses].reverse().find(p => p.agentId === agentId) ?? null;
      if (!pause || !isPending(pause)) {
        const ended = pause && !isPending(pause) ? pause : null;
        const pending = state.pauses.find(p => p.agentId === agentId && isPending(p));
        if (pending) return { outcome: "held", detail: "That hold ended, but a newer one holds the session now. Try Move now again." };
        return { outcome: "not-held", detail: holdEndedLine(ended, moment) };
      }
      const until = heldUntil(pause);
      const holdLine = until ? `It stays held until ${moment(until)}, or until an account has room.` : "It stays held until an account has room.";
      if (pause.phase !== "waiting") return { outcome: "held", detail: "It changed while held. Check the session before moving it." };
      const accounts = this.accounts;
      if (!accounts || !zerosubCanMove(pause.provider) || !accounts.failsOver(agentId, pause.provider)) {
        return { outcome: "held", detail: `Not moved: no other account has room for it now. ${holdLine}` };
      }
      if (accounts.movedSince(agentId, pause.provider, timestamp(pause.pausedAt)!)) {
        return { outcome: "already", detail: "It already runs on an account with room; it continues there." };
      }
      if (this.zerosubStopsWork === false) {
        return { outcome: "held", detail: `Not moved: the installed ZeroSub can't stop background work to move a session. Update ZeroSub, or wait for the work to end. ${holdLine}` };
      }
      return this.connect(async client => {
        const latest = (await client.fetchAgent(agentId))?.agent;
        if (!latest || latest.archivedAt || latest.status === "closed" || latest.provider !== pause.provider) {
          return { outcome: "held" as const, detail: "Not moved: the session changed. Check it before moving it." };
        }
        let thawed = false;
        if (pause.suspension) {
          // A frozen process can't be reopened elsewhere: thaw it and stop its turn first, as Resume now does.
          await this.processes!.resume(pause.suspension); delete pause.suspension; thawed = true;
          if (latest.status === "running") {
            try { await client.cancelAgent(agentId); }
            catch {
              await this.save(state);
              return { outcome: "held" as const, detail: "Not moved: Session Guard unfroze it but couldn't stop its turn. Try Move now again." };
            }
          }
        }
        this.trace(`move-now ${agentId} pause ${short(pause.id)}${thawed ? " thawed" : ""}`);
        this.moving.set(pause.id, this.now());
        const reply = await this.askMove(client, agentId, pause.provider, { stop: true });
        this.noteMoveReply(pause, reply, state, policy);
        await this.save(state);
        const thawLine = thawed ? " Session Guard unfroze it, so its background jobs run again and only its next turn is held." : "";
        if (!reply) return { outcome: "held" as const, detail: `Not moved: ZeroSub didn't answer.${thawLine} ZeroSub moves it on its own once it can; Move now again to retry.` };
        if (reply.outcome === "moved") return { outcome: "moved" as const, detail: "Moved to an account with room; its background jobs were stopped and it is told which, and it continues there." };
        if (reply.outcome === "already") return { outcome: "already" as const, detail: "It already runs on an account with room; it continues there." };
        if (reply.outcome === "pending") return { outcome: "pending" as const, detail: "It's moving to an account with room now. Its chat says when it lands." };
        if (reply.reason === "landed_elsewhere") return { outcome: "held" as const, detail: "ZeroSub reopened it, but on another account than the one with room. Check the session." };
        if (reply.outcome === "waiting" && reply.waitingFor === undefined) {
          return { outcome: "held" as const, detail: `Not moved: the installed ZeroSub can't stop background work to move a session. Update ZeroSub, or wait for the work to end.${thawLine} ${holdLine}` };
        }
        return { outcome: "held" as const, detail: `Not moved: ${reply.detail ?? "ZeroSub couldn't move it now."}${thawLine} ${holdLine}` };
      });
    });
  }
  /** Resume now, where the session is: SIGCONT, and the continuation message a foreground hold needs. */
  private async resumeInPlace(client: GuardClient, state: State, pause: Pause, latest: Agent, running: boolean) {
        const agentId = pause.agentId;
        this.trace(`resume-now ${agentId} pause ${short(pause.id)} in-place protection=off`);
        state.overrides[agentId] = false; pause.manualResume = true; pause.phase = "resuming";
        await this.save(state);
        const needsMessage = (!pause.suspension && !running && continuesAtReset(pause)) || (pause.wasQuotaFailure && ["idle", "error"].includes(latest.status) && !latest.pendingPermissions?.length);
        if (pause.suspension) {
          // Identity-safe SIGCONT can be retried after a partial release.
          await this.processes!.resume(pause.suspension);
          delete pause.suspension; pause.resumedInPlace = true;
        }
        if (needsMessage) {
          try {
            await guardSend(client, agentId, "You explicitly chose Resume now while Session Guard was waiting for the provider's session quota to reset. Continue the unfinished task in this conversation. Inspect interrupted operations before retrying. The provider may still reject requests until the quota resets. If the task is already complete, do not repeat it.", pause.id);
          } catch {
            pause.phase = "attention";
            pause.note = "Manual continuation could not be confirmed. Check the session before sending another message.";
            await this.save(state);
            throw new Error(pause.note);
          }
        }
        pause.phase = "resumed"; pause.settledAt = new Date(this.now()).toISOString();
        pause.note = "Resumed manually; protection is off for this session.";
        this.settle(pause, needsMessage ? "sent" : "continued", "resume-now");
        await this.save(state);
  }
  /** Only an explicitly labelled, empty disposable demo session may use this. */
  async pauseDemo(agentId: string) {
    return this.exclusive(async () => {
      const state = await this.store.read();
      if (state.pauses.some(p => p.agentId === agentId && isPending(p))) return;
      await this.connect(async client => {
        const agent = (await client.fetchAgent(agentId))?.agent;
        if (!agent || agent.labels?.session_guard_demo !== "true" || agent.status !== "idle" || agent.archivedAt ||
          agent.lastUserMessageAt || agent.activeTurn || agent.pendingPermissions?.length || !this.processes || !client.getDaemonStatus) {
          throw new Error("Only an empty Session Guard demo session can be paused for testing.");
        }
        const suspension = await this.processes.discover(agent, (await client.getDaemonStatus()).pid);
        if (!suspension) throw new Error("The demo provider process is unavailable.");
        const pause: Pause = { id: randomUUID(), agentId, workspaceId: agent.workspaceId, provider: agent.provider, title: agent.title ?? "Session Guard demo",
          windowId: "demo", anchorResetsAt: null, pausedAt: new Date(this.now()).toISOString(),
          lastUserMessageAt: null, turnId: null, phase: "pausing", note: "Test pause · waiting for your Resume now action.",
          settledAt: null, wasQuotaFailure: false, demo: true, suspension, daemonIdentity: await this.processes.daemonIdentity?.() };
        state.overrides[agentId] = true; state.pauses.push(pause); await this.save(state);
        try { await this.processes.freeze(suspension, () => this.store.write(state)); pause.phase = "waiting"; }
        catch { await this.processes.resume(suspension); delete pause.suspension; pause.phase = "attention"; pause.note = "The demo pause could not be confirmed."; }
        await this.save(state);
      });
    });
  }
  /**
   * Ends a hold without continuing it. Invariant (`hold-ends-accounted`): `why` is recorded on the pause
   * (`followUp`), or `nothing-running` for a hold that stopped no work. Every caller is a person's choice (opt-out,
   * Release, Dismiss, Stop), a change outside the guard (closed, archived, workers released), ZeroSub continuing it,
   * or an idle hold let go to a move: a hold that stopped work and ends by a move or a reset is continued, not
   * cancelled, because only the turn the hold's own interrupt raced can count as finished (`turnEnded`).
   */
  private async cancel(pause: Pause, note: string, why: string) {
    if (pause.suspension) {
      if (!this.processes) throw new Error("Suspended workers require a process controller.");
      await this.processes.resume(pause.suspension);
      delete pause.suspension;
    }
    pause.phase = "cancelled"; pause.note = note; pause.settledAt = new Date(this.now()).toISOString();
    const stoppedWork = !(pause.idle && !pause.heldMessages);
    this.settle(pause, "skipped", stoppedWork ? why : "nothing-running");
    // `a-guard-hold-always-hands-back`: a stopped turn left with nothing sent, by no one's choice, goes to Needs you.
    if (this.handBack && stoppedWork && UNATTENDED.has(why) && !pause.demo) pause.unattended = true;
    this.trace(`cancel ${pause.agentId} pause ${short(pause.id)} (${pause.followUp!.reason}): ${note}`);
  }
  /** A normally completed turn racing cancel must never become a continuation. */
  async turnEnded(agentId: string, turnId: string | null, outcome: string, endedOnLimit = false) {
    return this.exclusive(async () => {
      if (!["completed", "canceled"].includes(outcome)) return;
      const state = await this.store.read();
      let changed = false;
      for (const pause of state.pauses.filter(p => p.agentId === agentId && isPending(p))) {
        if (pause.suspension) {
          if (outcome === "canceled" && turnId === pause.turnId) {
            pause.stoppedByUser = true;
            await this.cancel(pause, "The suspended turn was stopped by the user.", "stopped-by-person"); changed = true;
          }
          continue; // A completed foreground can still own background workers.
        }
        if (outcome !== "completed") continue;
        if (turnId !== null && pause.turnId === turnId) {
          if (endedOnLimit) {
            // It completed on the limit notice, not with the work done: the same pause
            // stands, now as the quota stop it is, rather than a release and a second pause.
            if (!pause.wasQuotaFailure) { pause.wasQuotaFailure = true; changed = true; }
            continue;
          }
          // Invariant (`hold-ends-accounted`): `completed` never makes a hold idle. Paseo reports a Claude turn
          // the guard interrupted as `completed` too (an autonomous turn's interrupted result), so it can't tell
          // finished work from stopped work; the 2026-12-16 wave flipped 21 interrupted holds to idle and they
          // ended with no continuation. A turn that really finished first gets one continuation, which says
          // not to repeat finished work.
        }
      }
      if (changed) await this.save(state);
    });
  }
  tick(): Promise<void> {
    return this.exclusive(async () => {
      if (this.stopped) return;
      try { this.error = null; await this.flush(); }
      catch { this.error = "Session Guard could not check the daemon or saved state. It will retry automatically."; }
    });
  }
  private async flush() {
    const policy = await this.policy();
    if (this.stopped) return;
    this.handBack = policy.handBackAfterMove;
    const state = await this.store.read();
    // Also backfill confirmed pauses created before timeline support was installed.
    if (this.publish) await this.save(state);
    // Process release is safely retryable after a partial signal failure.
    if (state.pauses.some(p => p.suspension && ["pausing", "resuming"].includes(p.phase))) await this.recoverActions(state);
    // Legacy continuations can wait while disabled; native OS workers must be
    // released when their protection is disabled, even if the daemon is offline.
    let released = false;
    for (const pause of state.pauses.filter(p => isPending(p) && p.suspension)) {
      if (!policy.enabled || !policy.includeNativeSubagents || !protects(policy, state.overrides, pause.agentId) ||
        (policy.providerIds.length > 0 && !policy.providerIds.includes(pause.provider))) {
        await this.cancel(pause, "Native worker protection turned off; workers released.", "opted-out"); released = true;
      }
    }
    // An idle hold has nothing to continue, so turning the guard off simply ends it.
    if (!policy.enabled) {
      for (const pause of state.pauses.filter(p => p.phase === "waiting" && p.idle && !p.suspension)) {
        await this.cancel(pause, "Session Guard turned off; the hold ended.", "guard-off"); released = true;
      }
      // The others wait for the guard to be on again, but not for an agent that is gone (`gone-agents-are-left-alone`).
      for (const pause of state.pauses.filter(p => isPending(p) && !p.suspension)) {
        if (await this.gone(pause.agentId)) { await this.cancel(pause, AGENT_GONE, "archived"); released = true; }
      }
    }
    if (released) await this.save(state);
    if (!policy.enabled) return;
    await this.connect(async client => {
      const agents: Agent[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.fetchAgents({ filter: { statuses: OPEN_STATUSES }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        agents.push(...page.entries.map(e => e.agent));
        if (!page.pageInfo?.hasMore) break;
        const next = page.pageInfo.nextCursor;
        if (!next || next === cursor) throw new Error("Agent pagination did not advance.");
        cursor = next;
      } while (!this.stopped);
      // The closed ones a hold or an unattended stop is about, one by one. One that can't be read now is left as it is
      // until the next pass: not being able to ask is never "gone".
      const unread = new Set<string>();
      const listed = new Set(agents.map(a => a.id));
      for (const id of new Set(state.pauses.filter(p => isPending(p) || p.unattended).map(p => p.agentId))) {
        if (listed.has(id) || this.stopped) continue;
        try { const agent = (await client.fetchAgent(id))?.agent; if (agent && !agent.archivedAt) agents.push(agent); }
        catch { unread.add(id); }
      }
      if (this.stopped) return;
      // New usage is always read through the daemon, never provider credentials.
      const usage = await this.readUsage(client);
      this.usage = usage;
      this.checkedAt = new Date(this.now()).toISOString();
      // With ZeroSub, each agent is measured on its own account, and an agent it can
      // move to an account with room is left to it: pausing first would stop the CLI
      // from reporting the limit ZeroSub fails over on. A failed read is "no ZeroSub".
      const accounts = await this.readAccounts(usage, policy).catch(() => null);
      this.accounts = accounts;
      const usageOf = (agentId: string, provider: string) => accounts?.usageFor(agentId, provider) ?? usage;
      // A hold ends when its own account has room again: the account it was paused on
      // resetting, or — with ZeroSub — the account ZeroSub has since moved it to, shown by
      // a reading newer than the pause. Room on some *other* account does not end it: a
      // turn sent then meets the limit on this account, and with Extra usage on the CLI
      // never reports that limit, so ZeroSub never moves it and the turn runs on paid
      // credits (the 2026-11-11 case).
      const ready = (pause: Pause) => resetReady(pause, usageOf(pause.agentId, pause.provider), policy, this.now()) ||
        (!!accounts && accounts.roomSince(pause.agentId, pause.provider, timestamp(pause.pausedAt)!) === "own") ||
        // ZeroSub reopened it on an account with room since the pause: it was moved there.
        (!!accounts && accounts.movedSince(pause.agentId, pause.provider, timestamp(pause.pausedAt)!)) ||
        reopensWithRoom(pause);
      // Invariant (`closed-hold-reopens-with-room`): a held session Paseo closed (a restart, the idle collector)
      // has no live session for ZeroSub to move, and ZeroSub has no record of it, so it reads as on Main. Its
      // continuation reopens it, and ZeroSub opens a resumed Claude session on an account with room (`chooseAccount`
      // swaps an exhausted one). So another account with room ends the hold as its own reset would. Root cause
      // (2026-12-16 to 12-20): a subagent closed by a restart sat held 3.5 days, "reset due", while two accounts had room.
      const reopensWithRoom = (pause: Pause) => !!accounts && !!pause.closedOnRestart && !pause.idle && !pause.suspension &&
        !pause.stoppedByUser && zerosubCanMove(pause.provider) && this.statuses.get(pause.agentId) === "closed" &&
        !accounts.pinned(pause.agentId) && accounts.roomSince(pause.agentId, pause.provider, timestamp(pause.pausedAt)!) === "elsewhere";
      // Switch first, hold as the fallback: while ZeroSub can move a Claude session to an
      // account with room, it gets a short grace to do so before the session is held.
      this.zerosubMoves.begin();
      const zerosubMoves = (agentId: string, provider: string) =>
        !!accounts && zerosubCanMove(provider) && accounts.failsOver(agentId, provider) && this.zerosubMoves.moves(agentId, this.now());
      // What a hold shows: when the session has room again soonest and where — its own account's
      // reset (the anchor, which only `resetReady` reads) or, when ZeroSub can move it, another
      // account's sooner one, which is where it then moves (`zerosubMoves`). Display only.
      const showNextRoom = (pause: Pause, view: AccountView) => {
        const next = zerosubCanMove(pause.provider) ? view.nextRoom(pause.agentId, pause.provider, timestamp(pause.anchorResetsAt)) : null;
        const own = timestamp(pause.anchorResetsAt);
        const at = next && next.at !== null && next.at !== own ? new Date(next.at).toISOString() : undefined;
        const name = next?.name;
        if (pause.nextRoomAt === at && pause.resetAccount === name) return false;
        if (at === undefined) delete pause.nextRoomAt; else pause.nextRoomAt = at;
        if (name === undefined) delete pause.resetAccount; else pause.resetAccount = name;
        return true;
      };
      const MOVING_CLOSED_MS = 5 * 60_000;
      const movingClosed = (pause: Pause, agent: Agent) => agent.status === "closed" && !agent.archivedAt &&
        this.now() - (this.moving.get(pause.id) ?? -Infinity) < MOVING_CLOSED_MS;
      const byId = new Map(agents.map(a => [a.id, a]));
      this.providers = new Map(agents.map(a => [a.id, a.provider]));
      this.statuses = new Map(agents.map(a => [a.id, a.status]));
      const currentDaemon = await this.processes?.daemonIdentity?.();
      let daemonPid: number | null = null;
      const nativeRunning = async (id: string) => client.listProviderSubagents
        ? (await client.listProviderSubagents(id)).subagents.some(s => s.status === "running") : false;
      let changed = false;
      // `background-restart`: an idle session whose background agents a daemon restart stopped.
      if (policy.retryTransientErrors) {
        try { await this.backgroundRestart.pass(client, agents, currentDaemon, id => state.pauses.some(p => p.agentId === id && isPending(p))); }
        catch { /* Never let it stop a guard pass. */ }
      }
      // A quota response already in flight at SIGSTOP can arrive after SIGCONT.
      // Recover only that same failed native turn, once, using its original
      // reset anchor; unrelated errors and newer user work remain untouched.
      for (const pause of state.pauses.filter(p => p.phase === "resumed" && p.resumedInPlace && !p.wasQuotaFailure && !p.manualResume)) {
        const agent = byId.get(pause.agentId);
        const failure = this.quotaFailures.get(pause.agentId);
        if (agent && ["idle", "error"].includes(agent.status) && failure && failure.turnId === pause.turnId &&
          timestamp(failure.at)! >= timestamp(pause.settledAt)! && (agent.lastUserMessageAt ?? null) === pause.lastUserMessageAt) {
          pause.wasQuotaFailure = true; pause.phase = "waiting"; pause.settledAt = null; delete pause.followUp; changed = true;
        }
      }
      for (const pause of state.pauses.filter(p => p.unattended && !unread.has(p.agentId))) {
        // An unattended stop leaves Needs you once its session runs again (a person or another agent picked it up),
        // is archived or gone, after `UNATTENDED_SHOWN_MS`, or with the setting off.
        const agent = byId.get(pause.agentId);
        if (!policy.handBackAfterMove || !agent || agent.archivedAt || agent.status === "running" ||
          (agent.lastUserMessageAt ?? null) !== pause.lastUserMessageAt ||
          this.now() - (timestamp(pause.settledAt) ?? 0) > UNATTENDED_SHOWN_MS) { delete pause.unattended; changed = true; }
      }
      for (const pause of state.pauses.filter(p => isPending(p) && !unread.has(p.agentId))) {
        const agent = byId.get(pause.agentId);
        // Ambiguous manual sends remain for inspection, never a blind retry; with the agent gone there is nothing to inspect.
        if (pause.manualResume && pause.phase === "attention") {
          if ((!agent || agent.archivedAt) && await this.gone(pause.agentId)) { await this.cancel(pause, AGENT_GONE, "archived"); changed = true; }
          continue;
        }
        const restarted = !!currentDaemon && !!pause.daemonIdentity && currentDaemon !== pause.daemonIdentity;
        // Paseo unloads a runtime that has been idle for an hour, in this same daemon, and a
        // wait for the reset usually outlasts that. Its close looks like a person's, so it is
        // told apart by the idle collector's own rule: no activity for its whole idle period.
        const idleCollected = !restarted && !pause.closedOnRestart && !pause.suspension && pause.phase === "waiting" &&
          agent?.status === "closed" && this.now() - (timestamp(agent.updatedAt) ?? Infinity) >= IDLE_RUNTIME_COLLECT_MS;
        if ((restarted || idleCollected) && agent?.status === "closed" && !agent.archivedAt && !pause.demo && !pause.stoppedByUser &&
          !pause.manualResume && agent.provider === pause.provider && (agent.lastUserMessageAt ?? null) === pause.lastUserMessageAt &&
          protects(policy, state.overrides, pause.agentId)) {
          // Graceful shutdown persists closed snapshots. Only a changed daemon identity, or
          // the idle collector, permits reopening one; a user close in this daemon cancels.
          if (pause.suspension) { await this.processes!.resume(pause.suspension); delete pause.suspension; }
          pause.closedOnRestart = true; pause.phase = "waiting"; pause.settledAt = null;
          if (restarted) {
            pause.restartRecovery = true;
            pause.note = "Paseo closed its workers during restart. This conversation will reopen after the quota resets.";
          } else {
            this.trace(`idle-collected ${pause.agentId} pause ${short(pause.id)} kept`);
            pause.note = "Paseo unloaded this idle session. This conversation will reopen after the quota resets.";
          }
          changed = true;
        }
        if (currentDaemon && pause.daemonIdentity !== currentDaemon) { pause.daemonIdentity = currentDaemon; changed = true; }
        // A person's message joins a waiting hold rather than ending it (below). Anything
        // not yet confirmed as waiting still gives way to it, and the next pass holds anew.
        if (agent && movingClosed(pause, agent)) continue;
        if (agent && policy.handBackAfterMove && !pause.closedOnRestart && agent.status === "closed" && !agent.archivedAt &&
          !(pause.idle && !pause.heldMessages) && !!accounts && accounts.movedSince(pause.agentId, pause.provider, timestamp(pause.pausedAt)!)) {
          // `a-guard-hold-always-hands-back`: ZeroSub reopened it on an account with room (its own mover, or a move that
          // landed after `MOVING_CLOSED_MS`), and Paseo lists it closed meanwhile. Not a person's close: the hold waits
          // for it to be idle there and sends the moved continuation (`ready`, moved). One that stays closed is a stop.
          const since = this.reopening.get(pause.id) ?? this.now();
          if (!this.reopening.has(pause.id)) { this.reopening.set(pause.id, since); this.trace(`reopening ${pause.agentId} pause ${short(pause.id)}: moved, waiting for it to reopen`); }
          if (this.now() - since < MOVED_REOPEN_MS) continue;
          this.reopening.delete(pause.id);
          await this.cancel(pause, "ZeroSub moved this session, but it stayed closed, so Session Guard couldn't continue it.", "closed-after-move"); changed = true; continue;
        }
        this.reopening.delete(pause.id);
        if (!agent || (agent.status === "closed" && !pause.closedOnRestart) || agent.archivedAt || agent.provider !== pause.provider ||
          (pause.phase !== "waiting" && messageArrived(pause, agent)) ||
          !protects(policy, state.overrides, pause.agentId) ||
          (policy.providerIds.length > 0 && !policy.providerIds.includes(pause.provider))) {
          const why = !agent || agent.archivedAt ? "archived" : agent.status === "closed" && !pause.closedOnRestart ? "closed"
            : agent.provider !== pause.provider ? "provider-changed" : pause.phase !== "waiting" && messageArrived(pause, agent) ? "message-arrived" : "opted-out";
          await this.cancel(pause, "Session changed, was closed, or protection was turned off.", why); changed = true; continue;
        }
        if (pause.phase !== "waiting") continue;
        if (messageArrived(pause, agent)) {
          if (pause.closedOnRestart && agent.status !== "closed") delete pause.closedOnRestart;
          // The message waits in the hold and runs after the reset: in a frozen process it
          // sits in the provider's input until SIGCONT (RESEARCH.md, "Messages to a stopped
          // provider"); in the foreground its turn is interrupted just below.
          pause.lastUserMessageAt = agent.lastUserMessageAt ?? null;
          if (pause.suspension && agent.activeTurn) pause.turnId = agent.activeTurn.turnId;
          delete pause.idle; pause.note = null;
          await this.save(state);
        }
        if (pause.suspension && !pause.demo && waitsOnBackground(agent, this.endedWithTasks(agent.id)) && !await nativeRunning(agent.id)) {
          // Invariant (`idle-jobs-run`): a frozen session found waiting on background work (a hold from
          // before this rule, or work the listing reported late) is thawed and held in the foreground: its
          // jobs run on, a turn in it is stopped, and ZeroSub can move it once they end.
          await this.processes!.resume(pause.suspension); delete pause.suspension; pause.jobsRun = true;
          if (agent.status === "running") {
            try { await client.cancelAgent(pause.agentId); }
            catch { this.error = "Session Guard could not stop a turn in a held session. It will retry automatically."; }
          }
          this.trace(`thawed ${pause.agentId} pause ${short(pause.id)}: waiting on background work, held in the foreground`);
          await this.save(state);
        }
        const manualMove = this.resumeOnMove.get(pause.id);
        if (manualMove !== undefined && !ready(pause) && this.now() - manualMove >= ZEROSUB_MOVE_GRACE_MS) {
          // ZeroSub didn't move it: Resume now, where it is, as it always did.
          this.resumeOnMove.delete(pause.id);
          const latest = (await client.fetchAgent(pause.agentId))?.agent;
          if (!latest || latest.status === "closed" || latest.archivedAt) continue;
          const running = latest.status === "running" && !!latest.activeTurn && latest.activeTurn.turnId !== pause.turnId;
          try { await this.resumeInPlace(client, state, pause, latest, running); } catch { /* Recorded on the pause as needing attention. */ }
          continue;
        }
        // Readings change which account is back soonest: the hold says so as they come in.
        if (!pause.demo && !pause.manualResume && !pause.wasQuotaFailure && accounts && showNextRoom(pause, accounts)) changed = true;
        // Whether Move now has somewhere to go: the page and `guard_move_now` offer it then.
        const room = !!accounts && zerosubCanMove(pause.provider) && accounts.failsOver(pause.agentId, pause.provider);
        if (!!pause.roomElsewhere !== room) { if (room) pause.roomElsewhere = true; else delete pause.roomElsewhere; changed = true; }
        if (!pause.demo && !pause.manualResume && manualMove === undefined && accounts) {
          if (pause.wasQuotaFailure && !pause.suspension && accounts.continuedElsewhere(pause.agentId)) {
            // ZeroSub carried this Codex task on in another tab; continuing here too would run it twice.
            await this.cancel(pause, "ZeroSub continued this task on another account, so Session Guard will not continue it here.", "continued-elsewhere"); changed = true; continue;
          }
          // `one-move-per-hold`: a hold that can end where the session is now (ZeroSub just moved it, or its own
          // account has room) ends below. Another account with room is then no reason to move it on.
          const ends = ready(pause);
          if (!ends && !pause.wasQuotaFailure && !pause.stoppedByUser && zerosubMoves(pause.agentId, pause.provider)) {
            // Another account has room now: let ZeroSub move the session instead of holding it.
            if (pause.idle) {
              const answer = await this.askMove(client, pause.agentId, pause.provider);
              // ZeroSub 1.31+ says when it isn't moving it (`waiting` queues nothing, `refused`): the
              // hold stays then, and the guard asks again. An older ZeroSub's `waiting` queued the move.
              if (!answer?.reasons || ["moved", "already", "pending"].includes(answer.outcome)) {
                await this.cancel(pause, "ZeroSub is moving this session to an account with room, so it isn't held.", "moved"); changed = true; continue;
              }
              if (this.noteMoveReply(pause, answer, state, policy)) changed = true;
            }
            if (pause.suspension) {
              // A frozen turn: thaw it and stop it in the foreground, so ZeroSub can reopen the
              // session on the other account; it continues there (`ready`, moved).
              await this.processes!.resume(pause.suspension);
              delete pause.suspension;
              try { await client.cancelAgent(pause.agentId); }
              catch { this.error = "Session Guard could not stop a turn in a held session. It will retry automatically."; }
              pause.note = "ZeroSub is moving this session to an account with room; it continues there.";
              await this.save(state);
            }
            if (!this.moving.has(pause.id)) this.moving.set(pause.id, this.now());
            if (this.noteMoveReply(pause, await this.askMove(client, pause.agentId, pause.provider), state, policy)) changed = true;
          } else if (!ends && pause.jobsRun && pause.idle && !pause.suspension && !pause.wasQuotaFailure && !pause.stoppedByUser && room) {
            // `idle-jobs-run`: its jobs run on, so it moves when they end. Ask again as `moveAskDue` paces it
            // (each minute while ZeroSub waits for background work); never with work stopped.
            const answer = await this.askMove(client, pause.agentId, pause.provider);
            if (answer && ["moved", "already", "pending"].includes(answer.outcome)) {
              await this.cancel(pause, "ZeroSub is moving this session to an account with room, so it isn't held.", "moved"); changed = true; continue;
            }
          }
          if (await this.moveHeld(client, state, policy, pause, agent, ends)) changed = true;
        }
        if (pause.suspension) {
          if (!this.processes) throw new Error("Native worker protection is unavailable.");
          const workerEnded = await this.leftDaemon(pause.suspension);
          if (workerEnded || !await this.processes.stopped(pause.suspension)) {
            if (!pause.demo && workerEnded && agent.status === "idle" && !pause.stoppedByUser) {
              // The old PID is gone (or reused). Release only matching orphan
              // identities, then keep the original reset anchor and conversation.
              await this.processes.resume(pause.suspension);
              delete pause.suspension; delete pause.releasedForUnload;
              pause.restartRecovery = true;
              pause.note = "Paseo's original workers ended. This conversation will continue after the quota resets.";
              await this.save(state); continue;
            }
            await this.cancel(pause, "Provider workers exited or were released outside Session Guard.", "released-outside"); changed = true; continue;
          }
          if ((agent.activeTurn?.turnId ?? null) !== pause.turnId && !await nativeRunning(agent.id)) {
            await this.cancel(pause, "The suspended turn was stopped or changed outside Session Guard.", "turn-changed"); changed = true; continue;
          }
          if (pause.demo || (!policy.autoResume && !pause.idle) || this.now() < this.nextResumeAt || !ready(pause)) continue;
          const latest = (await client.fetchAgent(pause.agentId))?.agent;
          if (!latest || latest.archivedAt || latest.status === "closed" || latest.provider !== pause.provider ||
            (latest.lastUserMessageAt ?? null) !== pause.lastUserMessageAt ||
            (latest.activeTurn?.turnId ?? null) !== (agent.activeTurn?.turnId ?? null)) continue;
          if (this.stopped) return;
          pause.phase = "resuming"; await this.save(state);
          // SIGCONT is identity-checked and idempotent; it resumes the existing
          // parent + nested workers without injecting a new turn/message.
          await this.processes.resume(pause.suspension);
          delete pause.suspension;
          if (pause.wasQuotaFailure) {
            pause.phase = "waiting"; await this.save(state); continue;
          }
          pause.phase = "resumed"; pause.settledAt = new Date(this.now()).toISOString(); pause.note = null;
          pause.resumedInPlace = true;
          this.settle(pause, "continued", "thawed");
          this.trace(`resumed ${pause.agentId} pause ${short(pause.id)} thawed at the reset`);
          this.nextResumeAt = this.now() + policy.resumeSpacingSeconds * 1000;
          await this.save(state); continue;
        }
        if (agent.status === "running" && agent.activeTurn && agent.activeTurn.turnId !== pause.turnId) {
          // A turn started in a held session (a person's message, or another agent's): stop
          // it at once and keep holding. Its message stays in the conversation, and the
          // continuation after the reset carries it on.
          const latest = (await client.fetchAgent(pause.agentId))?.agent;
          if (!latest || latest.status !== "running" || !latest.activeTurn || latest.activeTurn.turnId === pause.turnId) continue;
          if (this.stopped) return;
          try { await client.cancelAgent(pause.agentId); }
          catch { this.error = "Session Guard could not stop a turn in a held session. It will retry automatically."; continue; }
          pause.turnId = latest.activeTurn.turnId; pause.lastUserMessageAt = latest.lastUserMessageAt ?? null;
          // Its message (a person's, an agent's, a job's notification) stays in the conversation; the one
          // continue after the hold names it, so it is acted on rather than lost (`hold-ends-accounted`).
          pause.heldMessages = (pause.heldMessages ?? 0) + 1;
          this.trace(`held-message ${pause.agentId} pause ${short(pause.id)} turn stopped (${pause.heldMessages})`);
          delete pause.idle; pause.note = null;
          await this.save(state); continue;
        }
        if (pause.idle) {
          // Nothing was interrupted, so the reset just lets go, with no message, whatever
          // automatic continuation says.
          if (!ready(pause)) continue;
          pause.phase = "resumed"; pause.settledAt = new Date(this.now()).toISOString();
          pause.note = accounts && accounts.movedSince(pause.agentId, pause.provider, timestamp(pause.pausedAt)!) ? ENDED_MOVED : ENDED_ROOM;
          if (manualMove !== undefined) { state.overrides[pause.agentId] = false; pause.manualResume = true; }
          this.settle(pause, "skipped", "nothing-running");
          this.trace(`resumed ${pause.agentId} pause ${short(pause.id)} idle hold let go${manualMove !== undefined ? " after Resume now" : ""}`);
          await this.save(state); continue;
        }
        const canContinue = (candidate: Agent) => candidate.status === "idle" || (pause.closedOnRestart && candidate.status === "closed") || (pause.wasQuotaFailure && candidate.status === "error");
        if (!canContinue(agent) || agent.pendingPermissions?.length || (!policy.autoResume && manualMove === undefined) ||
          this.now() < this.nextResumeAt || !ready(pause)) continue;
        // Re-read just before sending: a person may have continued while usage was fetched.
        const latest = (await client.fetchAgent(pause.agentId))?.agent;
        if (!latest || !canContinue(latest) || latest.archivedAt || latest.pendingPermissions?.length ||
          latest.provider !== pause.provider || (latest.lastUserMessageAt ?? null) !== pause.lastUserMessageAt) continue;
        if (this.stopped) return;
        pause.phase = "resuming";
        await this.save(state);
        try {
          // Say what ended the hold: a move to another account, or the reset (seam D).
          const now = accounts?.accountId(pause.agentId, pause.provider) ?? null;
          const moved = !!pause.accountId && now !== null && now !== pause.accountId;
          await guardSend(client, pause.agentId, continuationText(policy, moved, moved ? pause.stoppedJobs ?? [] : [], pause.heldMessages ?? 0), pause.id);
          pause.phase = "resumed"; pause.settledAt = new Date(this.now()).toISOString(); pause.note = null;
          this.settle(pause, "sent", moved ? "moved" : "reset");
          this.nextResumeAt = this.now() + policy.resumeSpacingSeconds * 1000;
          this.trace(`resumed ${pause.agentId} pause ${short(pause.id)} continuation sent${moved ? " (moved)" : ""}${manualMove !== undefined ? " after Resume now" : ""}`);
          if (manualMove !== undefined) {
            // A person chose Resume now: it stops pausing at the limit, as Resume now always does.
            state.overrides[pause.agentId] = false; pause.manualResume = true;
            pause.note = "Resumed manually; protection is off for this session.";
          }
        } catch {
          // Acceptance may have happened even if the socket dropped. No blind retry.
          pause.phase = "attention";
          pause.note = "Continuation could not be confirmed. Check the session and continue manually if needed.";
          this.settle(pause, "unconfirmed", "send-failed");
        }
        await this.save(state);
      }
      if (changed) await this.save(state);
      for (const id of this.fallbacks) if (!state.pauses.some(p => p.agentId === id && isPending(p) && !p.suspension)) this.fallbacks.delete(id);
      if (this.fallbacks.size) this.error = FALLBACK_ERROR;
      for (const agent of agents) {
        if (this.stopped) return;
        if (state.pauses.some(p => p.agentId === agent.id && p.stoppedByUser &&
          p.lastUserMessageAt === (agent.lastUserMessageAt ?? null) &&
          (!agent.activeTurn || agent.activeTurn.turnId === p.turnId))) continue;
        const failureAt = this.quotaFailures.get(agent.id)?.at;
        if (failureAt && (timestamp(agent.lastUserMessageAt) ?? 0) > timestamp(failureAt)!) this.quotaFailures.delete(agent.id);
        const quotaFailed = (agent.status === "error" || agent.status === "idle") && (
          this.quotaFailures.has(agent.id) || (agent.lastError !== undefined && QUOTA_FAILURE.test(agent.lastError)));
        if (quotaFailed && state.pauses.some(p => p.agentId === agent.id && p.wasQuotaFailure && p.lastUserMessageAt === (agent.lastUserMessageAt ?? null))) continue;
        const nativeEnabled = !!this.processes && policy.includeNativeSubagents && ["claude", "codex"].includes(agent.provider);
        if (agent.archivedAt || agent.status === "closed" || (!nativeEnabled && agent.pendingPermissions?.length) ||
          agent.labels?.internal === "true" || !protects(policy, state.overrides, agent.id) ||
          (policy.providerIds.length > 0 && !policy.providerIds.includes(agent.provider)) ||
          state.pauses.some(p => p.agentId === agent.id && isPending(p))) continue;
        const own = usageOf(agent.id, agent.provider);
        const provider = own.providers.find(p => p.providerId === agent.provider);
        const window = sessionWindow(provider, policy, quotaFailed ? this.now() : undefined);
        if (!window || (usedPct(window) ?? -1) < policy.thresholdPct) continue;
        // Past the limit notice it is ZeroSub that switches, by its own rule: leave it be
        // while that rule has an account to move to.
        if (quotaFailed && accounts?.switchesAtLimit(agent.id, agent.provider)) continue;
        const fetchedAt = timestamp(provider?.fetchedAt ?? own.fetchedAt);
        const windowEnd = timestamp(window.resetsAt);
        if (windowEnd !== null && windowEnd <= this.now() && (fetchedAt === null || fetchedAt <= windowEnd)) continue;
        // Invariant (`idle-jobs-run`): background work the session waits on is never frozen.
        const jobs = waitsOnBackground(agent, this.endedWithTasks(agent.id));
        const subagents = nativeEnabled && (agent.status !== "running" || jobs) && await nativeRunning(agent.id);
        const hasBackground = agent.status !== "running" && subagents;
        // Idle sessions are held too: a message sent into one must wait for the reset.
        const kind = holdKind(agent, quotaFailed, hasBackground);
        if (kind === null) continue;
        const idle = kind === "idle";
        // ZeroSub can move it to an account with room: an idle session is left for ZeroSub to
        // move; a running turn is stopped in the foreground (a frozen process can't be reopened)
        // and continues on the new account. Native background work stays held as before.
        const moving = (kind === "idle" || kind === "interrupt") && zerosubMoves(agent.id, agent.provider);
        if (moving && idle) { await this.askMove(client, agent.id, agent.provider); continue; }
        // Do not stop a new turn based on a snapshot from before the upstream read.
        const latest = (await client.fetchAgent(agent.id))?.agent;
        if (!latest || latest.status !== agent.status || latest.provider !== agent.provider || latest.archivedAt ||
          (!nativeEnabled && latest.pendingPermissions?.length) || (latest.lastUserMessageAt ?? null) !== (agent.lastUserMessageAt ?? null) ||
          latest.activeTurn?.turnId !== agent.activeTurn?.turnId) continue;
        if (this.stopped) return;
        let suspension: Pause["suspension"];
        const freeze = freezes({ provider: agent.provider, kind, jobs, nativeBackground: subagents });
        if (!moving && nativeEnabled && (!quotaFailed || hasBackground) && freeze) {
          if (!client.getDaemonStatus) throw new Error("Daemon process identity is unavailable.");
          daemonPid ??= (await client.getDaemonStatus()).pid;
          suspension = await this.processes!.discover(latest, daemonPid) ?? undefined;
          if (!suspension && !idle) this.fallbacks.add(agent.id);
          if (!suspension && !idle) {
            // Fall back to the foreground rather than skip the session: never pretend the
            // interrupt also covers native children, but never let the turn run on either.
            this.error = FALLBACK_ERROR;
          }
        }
        const reset = timestamp(window.resetsAt);
        const pause: Pause = {
          id: randomUUID(), agentId: agent.id, workspaceId: agent.workspaceId, provider: agent.provider, title: agent.title ?? null,
          windowId: window.id, anchorResetsAt: reset === null ? null : new Date(reset).toISOString(),
          pausedAt: new Date(this.now()).toISOString(), lastUserMessageAt: agent.lastUserMessageAt ?? null,
          turnId: agent.activeTurn?.turnId ?? null, phase: (quotaFailed || idle) && !suspension ? "waiting" : "pausing",
          note: moving ? "ZeroSub is moving this session to an account with room; it continues there." : null, settledAt: null,
          wasQuotaFailure: quotaFailed, daemonIdentity: currentDaemon, ...(idle ? { idle: true } : {}),
          ...(accounts?.accountId(agent.id, agent.provider) ? { accountId: accounts.accountId(agent.id, agent.provider)! } : {}),
          ...(suspension ? { suspension } : {}),
          ...(jobs && !suspension ? { jobsRun: true } : {}),
        };
        const limitWindow = accounts?.limitWindow(agent.id, agent.provider);
        if (limitWindow && limitWindow !== window.id) pause.limitWindow = limitWindow;
        if (accounts && !quotaFailed) showNextRoom(pause, accounts);
        if (accounts && zerosubCanMove(agent.provider) && accounts.failsOver(agent.id, agent.provider)) pause.roomElsewhere = true;
        state.pauses.push(pause);
        this.trace(`hold ${agent.id} pause ${short(pause.id)} kind=${kind} frozen=${suspension ? "yes" : "no"}${jobs ? " jobs=run" : ""}${pause.limitWindow ? ` limit=${pause.limitWindow}` : ""} override=${protectionWord(state.overrides[agent.id])} ${usedPct(window) ?? "?"}% resets ${pause.anchorResetsAt ?? "unknown"}${moving ? " zerosub=moving" : ""}${pause.nextRoomAt ? ` shows ${pause.nextRoomAt} (${pause.resetAccount})` : ""}`);
        if (moving) this.moving.set(pause.id, this.now());
        await this.save(state);
        if (quotaFailed) this.quotaFailures.delete(agent.id);
        if ((quotaFailed || idle) && !suspension) continue;
        try {
          if (pause.suspension) await this.processes!.freeze(pause.suspension, () => this.store.write(state));
          else await client.cancelAgent(agent.id);
          pause.phase = "waiting";
          if (moving) this.noteMoveReply(pause, await this.askMove(client, agent.id, agent.provider), state, policy);
        } catch {
          if (pause.suspension) {
            // Release partial suspensions before asking for manual inspection.
            await this.processes!.resume(pause.suspension);
            delete pause.suspension;
          }
          pause.phase = "attention";
          pause.note = "The pause could not be confirmed. Check the session before continuing manually.";
        }
        await this.save(state);
      }
      this.zerosubMoves.end();
      for (const id of [...this.moving.keys()]) if (!state.pauses.some(p => p.id === id && isPending(p))) this.moving.delete(id);
      for (const id of [...this.resumeOnMove.keys()]) if (!state.pauses.some(p => p.id === id && isPending(p))) this.resumeOnMove.delete(id);
    });
  }
}
