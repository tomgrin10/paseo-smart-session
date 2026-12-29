/**
 * Protection status for this client bundle: one reading of `smart-session.guard.status` that the composer pill, its
 * popover, the sidebar row, the row badges and the chat's pause cards all read. Pushed by the server on Paseo 0.17.1+
 * (`smart-session.guard.status-feed`); polled only while there is no push (`push-before-poll`).
 *
 * Module-level for the same reason as the pill store: everything that shows or
 * changes protection lives in this one bundle, so a change made from the popover
 * redraws the pill at once instead of waiting out the next read.
 */
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { z } from "zod";

import { statusFeed, statusRpc, type SettledPause } from "../../shared/guard/contracts.ts";
import { openFeed } from "../feed.ts";
import { isPending, protects, timestamp, type Pause } from "../../shared/guard/policy.ts";
import { heldUntil } from "../../shared/guard/hold.ts";
import { badgePauses } from "../../shared/guard/attention.ts";
import type { Live } from "../live.ts";

export type GuardStatus = z.infer<(typeof statusRpc)["output"]>;

/** How often status is re-read while protection runs here, and while it is off. */
const ACTIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 60_000;

let current: GuardStatus | null = null;
/** True while the last read failed and no reading has arrived since (the chat card says it is retrying). */
let failing = false;
const listeners = new Set<() => void>();
const wakers = new Set<() => void>();

export function guardSnapshot(): GuardStatus | null {
  return current;
}

export function guardFailing(): boolean {
  return failing;
}

export function subscribeGuard(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Publishes a reading. Exported for the screens that read status themselves, and for tests. */
export function publishGuard(next: GuardStatus | null): void {
  current = next;
  failing = false;
  for (const listener of [...listeners]) listener();
}

/**
 * Re-reads status now. Settings and the overview call it when the protection
 * document changes (their `useSettings` hears every client), so the pill follows a
 * switch without polling hard while the feature is off.
 */
export function refreshGuard(): void {
  for (const wake of [...wakers]) wake();
}

/** How finished holds ended, by pause id: null for one the server no longer keeps. A finished hold never changes. */
const settled = new Map<string, SettledPause | null>();
const settling = new Map<string, Promise<void>>();

export function settledPause(pauseId: string): SettledPause | null | undefined {
  return settled.get(pauseId);
}

/** Reads how one session's holds ended, once for all its cards; `pauseId` is the hold a card on screen asks about. */
export function readSettled(agentId: string, pauseId: string, read: (input: { agentId: string }) => Promise<{ pauses: SettledPause[] }>): Promise<void> {
  if (settled.has(pauseId)) return Promise.resolve();
  const running = settling.get(agentId);
  if (running) return running.then(() => readSettled(agentId, pauseId, read));
  const reading = read({ agentId }).then(({ pauses }) => {
    for (const pause of pauses) settled.set(pause.id, pause);
    if (!settled.has(pauseId)) settled.set(pauseId, null);
    for (const listener of [...listeners]) listener();
  }).finally(() => { settling.delete(agentId); });
  settling.set(agentId, reading);
  return reading;
}

/** The pending pause this process can act on for one session, if any. */
export function governedPause(status: GuardStatus | null, agentId: string): Pause | undefined {
  if (status === null || status.governor !== "active") return undefined;
  return status.pauses.find((pause) => pause.agentId === agentId && isPending(pause));
}

/**
 * The pause the composer pill shows: an `attention` hold Follow-up has taken into Needs you is left to it, so the pill
 * goes back to its context ring. Without Follow-up `inbox` is empty and this is `governedPause`.
 */
export function pillPause(status: GuardStatus | null, agentId: string): Pause | undefined {
  if (status === null) return undefined;
  const shown = badgePauses(status.pauses, new Set(status.inbox ?? []));
  return governedPause({ ...status, pauses: shown }, agentId);
}

/** The sidebar row's held counts: pending pauses governed here, less the `attention` holds Follow-up shows. */
export function heldCounts(status: GuardStatus): { waiting: number; attention: number } {
  const pending = status.governor === "active" ? badgePauses(status.pauses, new Set(status.inbox ?? [])).filter(isPending) : [];
  return { waiting: pending.filter((p) => p.phase !== "attention").length, attention: pending.filter((p) => p.phase === "attention").length };
}

/** What protection means for one session, in the words the pill and popover use. */
export function sessionProtection(status: GuardStatus | null, agentId: string) {
  if (status === null) return { kind: "unknown" as const };
  if (status.governor === "deferred") return { kind: "elsewhere" as const, standalone: status.standalone !== false };
  if (status.governor === "error") return { kind: "error" as const, error: status.error };
  if (status.governor === "off" || !status.policy.enabled) return { kind: "off" as const };
  const override = agentId in status.overrides ? status.overrides[agentId]! : null;
  return {
    kind: "on" as const,
    protected: protects(status.policy, status.overrides, agentId),
    byDefault: status.policy.protectByDefault,
    override,
    thresholdPct: status.policy.thresholdPct,
    autoResume: status.policy.autoResume,
  };
}

/** The moment a pause comes back, or null when the provider has not said. */
export function resumeMoment(pause: Pause): number | null {
  return timestamp(heldUntil(pause));
}

/**
 * Starts the one reading for this bundle and feeds the sidebar row's paused count: the server's pushes while its feed
 * is open, else a poll (5 s while protection runs, 60 s while it is off here).
 */
export function watchGuard(client: PluginClientContext, live?: Live): () => void {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const receive = (next: GuardStatus) => {
    publishGuard(next);
    // The sidebar row counts pauses only this process can act on (`heldCounts`).
    live?.setPaused(heldCounts(next));
  };
  const feed = openFeed(client, statusFeed, {
    event: (next) => { if (!stopped) receive(next); },
    up: () => { if (timer !== null) clearTimeout(timer); timer = null; },
    down: () => void refresh(),
  });
  const refresh = async () => {
    if (stopped || running) return;
    running = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    try {
      const next = await client.rpc(statusRpc, { app: true });
      if (!stopped) receive(next);
    } catch {
      // Keep the last confirmed reading across a brief disconnect.
      if (!stopped && !failing) { failing = true; for (const listener of [...listeners]) listener(); }
    } finally {
      running = false;
      // Off here and nobody governing from here: nothing to draw, so check rarely. Pushed: no timer at all.
      const idle = current !== null && !current.policy.enabled && current.governor === "off";
      if (!stopped && !feed?.live) timer = setTimeout(() => void refresh(), idle ? IDLE_POLL_MS : ACTIVE_POLL_MS);
    }
  };
  const wake = () => void refresh();
  wakers.add(wake);
  if (feed === null) void refresh();
  return () => {
    stopped = true;
    feed?.stop();
    wakers.delete(wake);
    if (timer !== null) clearTimeout(timer);
  };
}
