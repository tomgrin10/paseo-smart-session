/**
 * `window-usage.json`: what the main account's open 5-hour window has cost at API prices, so
 * another plugin (Follow-up's usage page) can say what part of that window its own calls took.
 *
 * The window's percentage says how full it is, not what filled it. Each Paseo agent's
 * `lastUsage.totalCostUsd` is its lifetime cost at API prices (the provider's own figure, the same
 * one a plugin's model calls report), so the window's cost is the sum of every increase seen
 * while that agent ran on the main account. The recorder already lists the agents once a
 * minute; this adds no read or call of its own. Pure rules; `server/window-usage.ts` writes.
 *
 * Ids and numbers only: agent ids, a ZeroSub account id, times, dollars.
 */

export const WINDOW_USAGE_FILE = "window-usage.json";
export const FIVE_HOUR_MS = 5 * 60 * 60_000;
/** Two readings of one window can disagree on its reset by a few seconds; a new window moves it by hours. */
const SAME_RESET_MS = 10 * 60_000;

export interface WindowUsage {
  readonly v: 1;
  /** When this was last brought up to date. */
  readonly at: string;
  /** ZeroSub's id for the main Claude account, else `claude-cli` (the CLI's own login). */
  readonly account: string;
  /** The window's percentage and reset as the recorder last read them; null before the window starts. */
  readonly pct: number | null;
  readonly resetsAt: string | null;
  /** When counting started for this window: its start, or later when the counting began mid-window. */
  readonly since: string;
  /** API-priced cost of every agent turn on the main account since `since`, in dollars. */
  readonly costUsd: number;
  /** agentId → the lifetime cost last seen, so the next minute adds only what is new. */
  readonly seen: Readonly<Record<string, number>>;
}

export interface CostedAgent {
  readonly id: string;
  /** The agent's lifetime cost at API prices; null when the listing doesn't carry it this minute. */
  readonly costUsd: number | null;
  /** The account it runs on (`placementKey`); null for a provider without one. */
  readonly account: string | null;
  /** When the agent was created (ISO); null when the listing doesn't say. */
  readonly createdAt: string | null;
}

export interface WindowReading {
  readonly pct: number;
  readonly resetsAt: string | null;
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

/**
 * The next state, one recorder minute on. `previous` is the file as last written (null when there
 * is none or it doesn't parse); `reading` the main account's 5-hour window, null when unknown.
 *
 * - The first state ever only takes each agent's cost as its starting point: nothing before it is
 *   known to be in the window, so it counts nothing (`since` is now).
 * - A known agent adds its increase; a cost that went down started over, so all of it is new.
 * - An agent not in `seen` adds its whole cost only when it was created at or after `since`. Otherwise its cost is
 *   only its starting point: the listing is paged (200 rows) and leaves archived agents out, so an old agent that
 *   comes back into it was missing from the listing, not new, and its lifetime cost is not this window's.
 * - Only agents on `account` add to the cost; every agent's figure is kept, so one that moves
 *   accounts adds only what it spent after the move.
 * - A new window (its reset moved by more than a few minutes, or the old reset passed) starts again at 0.
 */
export function advanceWindowUsage(
  previous: WindowUsage | null,
  input: { readonly now: number; readonly account: string; readonly reading: WindowReading | null; readonly agents: readonly CostedAgent[] },
): WindowUsage {
  const { now, account, reading, agents } = input;
  const at = new Date(now).toISOString();
  // A reset already behind us is a reading of a window that has ended: the next one starts at first use.
  const resetsAt = reading !== null && reading.resetsAt !== null && ms(reading.resetsAt) > now ? reading.resetsAt : null;
  const fresh = previous === null || previous.account !== account;

  let since = fresh ? at : previous.since;
  let costUsd = fresh ? 0 : previous.costUsd;
  if (!fresh) {
    const oldReset = ms(previous.resetsAt);
    const newReset = ms(resetsAt);
    const passed = Number.isFinite(oldReset) && now >= oldReset;
    const moved = !passed && Number.isFinite(oldReset) && Number.isFinite(newReset) && Math.abs(newReset - oldReset) > SAME_RESET_MS;
    if (passed || moved) {
      // What ran since the old window ended belongs to the new one; the minute it took to notice is close enough.
      since = new Date(Math.min(now, passed ? oldReset : newReset - FIVE_HOUR_MS)).toISOString();
      costUsd = 0;
    }
  }

  const seen: Record<string, number> = {};
  for (const agent of agents) {
    const last = fresh ? undefined : previous.seen[agent.id];
    if (agent.costUsd === null || !Number.isFinite(agent.costUsd) || agent.costUsd < 0) {
      if (last !== undefined) seen[agent.id] = last; // Missing this minute, not gone: keep its figure.
      continue;
    }
    seen[agent.id] = agent.costUsd;
    if (fresh) continue;
    const createdInside = agent.createdAt !== null && ms(agent.createdAt) >= ms(since);
    const added = last === undefined ? (createdInside ? agent.costUsd : 0) : agent.costUsd >= last ? agent.costUsd - last : agent.costUsd;
    if (agent.account === account) costUsd += added;
  }

  return { v: 1, at, account, pct: resetsAt === null ? null : reading!.pct, resetsAt, since, costUsd: round(costUsd), seen };
}

/** The file as written, or null when it is missing, torn or of another shape. */
export function parseWindowUsage(text: string): WindowUsage | null {
  try {
    const raw = JSON.parse(text) as Partial<WindowUsage>;
    if (raw.v !== 1 || typeof raw.account !== "string" || typeof raw.since !== "string" || typeof raw.costUsd !== "number") return null;
    if (typeof raw.seen !== "object" || raw.seen === null) return null;
    const seen: Record<string, number> = {};
    for (const [id, cost] of Object.entries(raw.seen)) if (typeof cost === "number" && Number.isFinite(cost)) seen[id] = cost;
    return {
      v: 1,
      at: typeof raw.at === "string" ? raw.at : raw.since,
      account: raw.account,
      pct: typeof raw.pct === "number" ? raw.pct : null,
      resetsAt: typeof raw.resetsAt === "string" ? raw.resetsAt : null,
      since: raw.since,
      costUsd: raw.costUsd,
      seen,
    };
  } catch {
    return null;
  }
}
