/**
 * The pill store: one module-level answer to "is there a pill, who is enrolled, and
 * where are the compact lines", shared by every pill, its popover, the Command
 * Center item and the screens in this client bundle, so a change redraws them all
 * at once instead of waiting out a poll.
 */

import { enrolmentKey, type EnrolmentState } from "../shared/governor.ts";
import { linesFor, type OwnLines, type SessionLines } from "../shared/session-lines.mjs";
import { DEFAULT_THRESHOLDS, type Thresholds } from "../shared/thresholds.ts";

/** Who is enrolled, asked by agent id. */
export interface Enrolled { has(agentId: string): boolean; readonly size: number }

class EnrolledKeys implements Enrolled {
  readonly keys: ReadonlySet<string>;
  constructor(keys: Iterable<string>) { this.keys = new Set(keys); }
  has(agentId: string): boolean { return this.keys.has(enrolmentKey(agentId)); }
  get size(): number { return this.keys.size; }
}

export interface PillState {
  /** Both switches folded into one answer: is Smart Compact's part of the pill wanted. */
  readonly showPill: boolean;
  /** Smart Compact's master switch, on its own. */
  readonly compactOn: boolean;
  /** The "pill on every session" preference, on its own; it also covers protection. */
  readonly pillOn: boolean;
  readonly enrolled: Enrolled;
  /** The compact bands; null until the daemon has answered. */
  readonly thresholds: Thresholds | null;
  readonly hardLimitPct?: number;
  /** Lines a person set for one session, by `enrolmentKey`. */
  readonly own?: Readonly<Record<string, OwnLines>>;
}

/** One session's lines as every view draws them (`one-place-resolves-the-lines`). */
export function linesOf(pills: Pick<PillState, "thresholds" | "hardLimitPct" | "own">, agentId: string, maxTokens: number): SessionLines {
  return linesFor({ thresholds: pills.thresholds ?? DEFAULT_THRESHOLDS, hardLimitPct: pills.hardLimitPct, maxTokens, own: ownOf(pills, agentId) });
}
export const ownOf = (pills: Pick<PillState, "own">, agentId: string): OwnLines | null => pills.own?.[enrolmentKey(agentId)] ?? null;

/**
 * Hidden until the daemon says otherwise.
 *
 * The alternative — assume shown, then retract — flashes a pill at everyone who
 * turned it off, every time the app loads.
 */
let current: PillState = { showPill: false, compactOn: false, pillOn: false, enrolled: new EnrolledKeys([]), thresholds: null };
/** The server's version of `current.enrolled`; "" when it may differ, so the next read gets the whole list. */
let version = "";

/** The current answer, for code outside React. */
export function state(): PillState {
  return current;
}

const listeners = new Set<() => void>();

export function subscribePills(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function pillSnapshot(): PillState {
  return current;
}

function publish(next: PillState): void {
  current = next;
  for (const listener of [...listeners]) listener();
}

/** Marks one agent enrolled or not after a write, without waiting for the next read. */
export function noteEnrolment(agentId: string, enrolled: boolean): void {
  const next = new Set(current.enrolled instanceof EnrolledKeys ? current.enrolled.keys : []);
  if (enrolled) next.add(enrolmentKey(agentId));
  else next.delete(enrolmentKey(agentId));
  version = "";
  publish({ ...current, enrolled: new EnrolledKeys(next) });
}

/** One session's own lines after a write, or null for the defaults, without waiting for the next read. */
export function noteOwnLines(agentId: string, lines: OwnLines | null): void {
  const { [enrolmentKey(agentId)]: _old, ...rest } = current.own ?? {};
  version = "";
  publish({ ...current, own: lines === null ? rest : { ...rest, [enrolmentKey(agentId)]: lines } });
}

/** The answer's enrolled agents; what this bundle has when the server says nothing changed. */
function enrolledIn(next: EnrolmentState): Enrolled {
  if (next.enrolled !== undefined) return new EnrolledKeys(next.enrolled);
  if (next.version !== undefined) return current.enrolled;
  return new EnrolledKeys(next.agents.filter((agent) => agent.enrolled).map((agent) => enrolmentKey(agent.agentId)));
}

/**
 * Re-reads enrolment and redraws every pill.
 *
 * Takes the call rather than making it: the same fetch is reachable from the client
 * entry, a Command Center item and the screens, and each of those holds a different
 * flavour of RPC caller.
 */
export async function refreshPills(fetch: (input: { since: string }) => Promise<EnrolmentState>): Promise<void> {
  const since = version;
  const next = await fetch({ since });
  // A switch flipped during the read: "nothing changed" was said about the list from before it.
  if (next.version !== undefined && next.enrolled === undefined && version !== since) return refreshPills(fetch);
  const enrolled = enrolledIn(next);
  version = next.version ?? "";
  publish({
    showPill: next.enabled && next.showPill,
    compactOn: next.enabled,
    pillOn: next.showPill,
    enrolled,
    thresholds: next.thresholds ?? current.thresholds,
    hardLimitPct: next.hardLimitPct,
    // Sent with the enrolled list; an answer without the list says neither changed.
    own: next.version !== undefined && next.enrolled === undefined ? current.own : next.lines ?? {},
  });
}

