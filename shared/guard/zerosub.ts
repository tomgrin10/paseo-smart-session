/**
 * Working alongside ZeroSub, which runs Claude and Codex agents on several
 * subscription accounts and moves an agent to another account when the CLI reports a
 * limit.
 *
 * Without this, Session Guard measures only the CLI login's usage (all Paseo and the
 * recorder can read) and applies it to every agent of that provider. Under ZeroSub
 * that pauses agents on accounts with room, and its interrupt or SIGSTOP stops the CLI
 * from ever printing the limit notice ZeroSub fails over on. So, when ZeroSub is
 * enabled, the guard reads each agent's account and that account's usage from
 * ZeroSub's own files, and leaves an agent alone while ZeroSub can move it to another
 * account with room.
 *
 * ZeroSub's files are an internal format, so everything here is parsed defensively:
 * anything unexpected reads as "no ZeroSub view", which is exactly the guard's
 * behaviour without ZeroSub. Only ids, flags, timestamps and percentages are kept —
 * never emails, and never anything from a credential file (none is opened).
 */
import type { ProviderUsage, Usage, UsageWindow } from "./policy.ts";
import { subscriptionName } from "../subscriptions.ts";

export type ZeroSubFamily = "claude" | "codex";

export interface ZeroSubAccount {
  readonly id: string;
  readonly family: ZeroSubFamily;
  readonly kind: "main" | "managed";
  /** A name the person chose, or null when ZeroSub derived it from the email. */
  readonly label: string | null;
  readonly signedIn: boolean;
  readonly disabled: boolean;
  readonly limitedUntil: string | null;
  readonly limitKind: "window" | "budget" | null;
  /** When it was added; ZeroSub's last tie-break between accounts with equal room. */
  readonly createdAt: string | null;
}

export interface ZeroSubWindow {
  readonly id: string;
  readonly usedPct: number;
  readonly resetsAt: string | null;
  readonly minutes: number | null;
}

export interface ZeroSubReading {
  readonly fetchedAt: string;
  readonly cached: boolean;
  readonly windows: readonly ZeroSubWindow[];
  /** Prepaid credits past full windows (ChatGPT credits for Codex), when reported. */
  readonly credits: { readonly balance: number | null; readonly unlimited: boolean } | null;
  /**
   * Claude Extra usage (pay-as-you-go past the plan's limits), when the reading reports it. `spend`
   * and `limit` are in minor units of `currency` (cents for USD); null when not reported.
   */
  readonly extraUsage?: { readonly enabled: boolean; readonly spend: number | null; readonly limit: number | null; readonly currency: string | null } | null;
}

export interface ZeroSubSnapshot {
  readonly accounts: readonly ZeroSubAccount[];
  /** Which account each agent's live session was opened on. */
  readonly sessions: Readonly<Record<string, string>>;
  /** When each agent's live session was opened (ZeroSub reopens a session to move it). */
  readonly openedAt: Readonly<Record<string, string>>;
  /** Agents whose Codex task carries on in another tab (ZeroSub continuation chains). */
  readonly continuedElsewhere: ReadonlySet<string>;
  readonly readings: Readonly<Record<string, ZeroSubReading>>;
  /** ZeroSub's "Automatic switching" preference. */
  readonly autoSwitch: boolean;
  /** The account each family opens new sessions on, when the person chose one. */
  readonly defaults: Readonly<Record<ZeroSubFamily, string | null>>;
  /**
   * Why ZeroSub bound each agent where it did (`bindings` in `state.json`): `source` is
   * `pace`, `auto`, `balance`, `thread`, `user` and so on. Read for the moves log only.
   */
  readonly bindings?: Readonly<Record<string, { readonly accountId: string; readonly source: string; readonly selectionReason: string | null }>>;
}

/** ZeroSub's ids for the CLI's own login (`server/state.ts` `MAIN_ACCOUNT_ID`). */
const MAIN_ACCOUNT: Record<ZeroSubFamily, string> = { claude: "claude-main", codex: "codex-main" };

/** ZeroSub reads usage at least every half hour for an account in use. Older is not "room". */
export const FRESH_READING_MS = 30 * 60_000;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const family = (value: unknown): ZeroSubFamily | null => (value === "claude" || value === "codex" ? value : null);
const time = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

function parseAccount(value: unknown): ZeroSubAccount | null {
  const raw = record(value);
  const id = text(raw?.id);
  const fam = family(raw?.family);
  if (!raw || !id || !fam) return null;
  const label = text(raw.label);
  return {
    id,
    family: fam,
    kind: raw.kind === "managed" ? "managed" : "main",
    // A generated label is the email, or part of it: never repeat it.
    label: raw.autoLabel === false && label !== null && !label.includes("@") ? label : null,
    signedIn: raw.signedIn !== false,
    disabled: raw.disabled === true,
    limitedUntil: text(raw.limitedUntil),
    limitKind: raw.limitKind === "window" || raw.limitKind === "budget" ? raw.limitKind : null,
    createdAt: text(raw.createdAt),
  };
}

function parseReading(value: unknown): ZeroSubReading | null {
  const raw = record(value);
  const fetchedAt = text(raw?.fetchedAt);
  if (!raw || !fetchedAt || time(fetchedAt) === null || !Array.isArray(raw.windows)) return null;
  const windows: ZeroSubWindow[] = [];
  for (const entry of raw.windows) {
    const window = record(entry);
    const id = text(window?.id);
    const usedPct = finite(window?.usedPercent);
    if (!window || !id || usedPct === null) continue;
    windows.push({ id, usedPct, resetsAt: text(window.resetsAt), minutes: finite(window.minutes) });
  }
  const credits = record(raw.credits);
  const extra = record(raw.extraUsage);
  return {
    fetchedAt,
    cached: raw.cached === true,
    windows,
    credits: credits ? { balance: finite(credits.balance), unlimited: credits.unlimited === true } : null,
    extraUsage: extra && typeof extra.enabled === "boolean"
      ? { enabled: extra.enabled, spend: finite(extra.spend), limit: finite(extra.limit), currency: text(extra.currency) }
      : null,
  };
}

/**
 * ZeroSub's registry (`state.json`), usage readings (`usage.json`) and preferences, as
 * read from disk. Null when the registry is unusable; a missing usage file or
 * preferences file only means "no readings" and "defaults".
 */
export function parseZeroSub(state: unknown, usage: unknown, preferences: unknown): ZeroSubSnapshot | null {
  const raw = record(state);
  if (!raw || !Array.isArray(raw.accounts)) return null;
  const accounts = raw.accounts.map(parseAccount).filter((account): account is ZeroSubAccount => account !== null);
  if (accounts.length === 0) return null;

  const sessions: Record<string, string> = {};
  const openedAt: Record<string, string> = {};
  for (const [agentId, entry] of Object.entries(record(raw.sessions) ?? {})) {
    const accountId = text(record(entry)?.accountId);
    if (accountId) sessions[agentId] = accountId;
    const opened = text(record(entry)?.openedAt);
    if (accountId && opened && time(opened) !== null) openedAt[agentId] = opened;
  }

  // A Codex task that moved on to another tab: every member but the active one.
  const continuedElsewhere = new Set<string>();
  for (const entry of Object.values(record(raw.continuations) ?? {})) {
    const chain = record(entry);
    const active = text(chain?.activeAgentId);
    if (!chain || !active) continue;
    for (const member of Object.keys(record(chain.members) ?? {})) if (member !== active) continuedElsewhere.add(member);
  }

  const readings: Record<string, ZeroSubReading> = {};
  for (const [accountId, entry] of Object.entries(record(usage) ?? {})) {
    const reading = parseReading(entry);
    if (reading) readings[accountId] = reading;
  }

  const bindings: Record<string, { accountId: string; source: string; selectionReason: string | null }> = {};
  for (const [agentId, entry] of Object.entries(record(raw.bindings) ?? {})) {
    const binding = record(entry);
    const accountId = text(binding?.accountId);
    const source = text(binding?.source);
    if (accountId && source) bindings[agentId] = { accountId, source, selectionReason: text(binding?.selectionReason) };
  }

  // Paseo stores plugin settings as `{ version, values }`; missing means ZeroSub's default (on).
  const values = record(record(preferences)?.values);
  const chosen = record(raw.defaults);
  const defaults = { claude: text(chosen?.claude), codex: text(chosen?.codex) };
  return { accounts, sessions, openedAt, continuedElsewhere, readings, autoSwitch: values?.autoSwitch !== false, defaults, bindings };
}

/** The ZeroSub family a Paseo provider belongs to, if ZeroSub manages it. */
export function familyOf(provider: string): ZeroSubFamily | null {
  return provider === "claude" || provider === "codex" ? provider : null;
}

/** The account an agent runs on: its live session's, else the CLI login, as ZeroSub decides. */
export function accountOf(snapshot: ZeroSubSnapshot, agentId: string, provider: string): ZeroSubAccount | null {
  const fam = familyOf(provider);
  if (!fam) return null;
  const id = snapshot.sessions[agentId] ?? MAIN_ACCOUNT[fam];
  return snapshot.accounts.find((account) => account.id === id && account.family === fam) ?? null;
}

/**
 * A ZeroSub window under the id Paseo uses for the same window, which is what the
 * guard's `windowIds` and pause anchors name. Codex windows are told apart by length.
 */
export function paseoWindowId(fam: ZeroSubFamily, window: ZeroSubWindow): string {
  if (fam === "claude") return window.id === "seven_day" ? "weekly" : window.id;
  if (window.minutes !== null) return window.minutes <= 24 * 60 ? "session" : "weekly";
  return window.id === "primary" ? "session" : window.id === "secondary" ? "weekly" : window.id;
}

const limited = (account: ZeroSubAccount, now: number) => {
  const until = time(account.limitedUntil);
  return until !== null && until > now;
};

/**
 * One account's usage as a provider row the guard reads, or an unavailable row when
 * there is no trustworthy reading. Whether the account is out is `withOut`'s job.
 */
export function accountUsage(snapshot: ZeroSubSnapshot, account: ZeroSubAccount): ProviderUsage {
  const reading = snapshot.readings[account.id];
  if (!reading || reading.windows.length === 0) return { providerId: account.family, status: "unavailable", fetchedAt: null, windows: [] };
  const windows: UsageWindow[] = reading.windows.map((window) => ({
    id: paseoWindowId(account.family, window),
    usedPct: window.usedPct,
    remainingPct: null,
    resetsAt: window.resetsAt,
  }));
  return { providerId: account.family, status: "available", fetchedAt: reading.fetchedAt, windows };
}

const pctOf = (window: UsageWindow): number | null =>
  typeof window.usedPct === "number" ? window.usedPct : typeof window.remainingPct === "number" ? 100 - window.remainingPct : null;

/**
 * When an account is out, the time it gets room again (ms); null while it has room.
 *
 * Out means ZeroSub recorded a limit on it (the CLI's notice, or a full reading), or a
 * window it reads that has not rolled over yet is full. That includes the weekly
 * window: the session window the guard watches can show room while the account is
 * out for days. A recorded budget limit counts too: the account takes no turn.
 */
export function outUntil(row: ProviderUsage, account: ZeroSubAccount, now: number): number | null {
  const ends: number[] = [];
  const until = time(account.limitedUntil);
  if (until !== null && until > now) ends.push(until);
  for (const window of row.status === "available" ? row.windows : []) {
    const resets = time(window.resetsAt);
    if (resets !== null && resets <= now) continue; // Rolled over since that reading.
    if ((pctOf(window) ?? 0) >= 100) ends.push(resets ?? now);
  }
  return ends.length ? Math.max(...ends) : null;
}

/**
 * An out account's row, with the guard's session windows shown full until it gets room
 * again. The guard pauses and anchors on its session window alone, so this is how an
 * account out on another window, or at a limit no reading shows yet, reads as out; the
 * anchor is when the account as a whole has room again.
 */
function withOut(row: ProviderUsage, account: ZeroSubAccount, now: number, sessionWindowIds: readonly string[]): ProviderUsage {
  const until = outUntil(row, account, now);
  if (until === null || row.status !== "available") return row;
  let changed = false;
  const windows = row.windows.map((window) => {
    const resets = time(window.resetsAt);
    // Already full until the account has room again: the reading says so itself.
    if (!sessionWindowIds.includes(window.id) || ((pctOf(window) ?? 0) >= 100 && resets !== null && resets >= until)) return window;
    changed = true;
    return { ...window, usedPct: Math.max(100, pctOf(window) ?? 100), remainingPct: null, resetsAt: new Date(Math.max(until, resets ?? 0)).toISOString() };
  });
  return changed ? { ...row, windows } : row;
}

/**
 * Whether an account could take an agent right now: usable by ZeroSub's own rules
 * (signed in, not set aside, no recorded limit) and, stricter than ZeroSub, with a
 * fresh reading that shows room in every window. An account with no reading is not
 * counted: deferring to a switch onto an account that may be just as full would only
 * trade a pause for a failed turn.
 */
export function hasRoom(snapshot: ZeroSubSnapshot, account: ZeroSubAccount, thresholdPct: number, sessionWindowIds: readonly string[], now: number): boolean {
  if (!account.signedIn || account.disabled || limited(account, now)) return false;
  const reading = snapshot.readings[account.id];
  const fetched = time(reading?.fetchedAt);
  if (!reading || fetched === null || now - fetched > FRESH_READING_MS || reading.windows.length === 0) return false;
  return reading.windows.every((window) => {
    if (rolledOver(window, now)) return true;
    const limit = sessionWindowIds.includes(paseoWindowId(account.family, window)) ? thresholdPct : 100;
    return window.usedPct < limit;
  });
}

/** A window whose reset has passed since the reading: it starts again empty, whatever the reading said. */
const rolledOver = (window: ZeroSubWindow, now: number) => {
  const resets = time(window.resetsAt);
  return resets !== null && resets <= now;
};

/**
 * When an account has room again by the guard's rule (`hasRoom`): the latest of its
 * recorded limit and the resets of the windows over their limit. `now` while it has room;
 * null when that can't be known (no usable reading, or a full window with no reset time).
 */
export function roomAt(snapshot: ZeroSubSnapshot, account: ZeroSubAccount, thresholdPct: number, sessionWindowIds: readonly string[], now: number): number | null {
  if (!account.signedIn || account.disabled) return null;
  if (hasRoom(snapshot, account, thresholdPct, sessionWindowIds, now)) return now;
  const reading = snapshot.readings[account.id];
  const ends: number[] = [];
  const until = time(account.limitedUntil);
  if (until !== null && until > now) ends.push(until);
  for (const window of reading?.windows ?? []) {
    if (rolledOver(window, now)) continue;
    const limit = sessionWindowIds.includes(paseoWindowId(account.family, window)) ? thresholdPct : 100;
    if (window.usedPct < limit) continue;
    const resets = time(window.resetsAt);
    if (resets === null) return null;
    ends.push(resets);
  }
  // No reading and no recorded limit, or a reading too old to say: unknown.
  return ends.length ? Math.max(...ends) : null;
}

/** Other accounts of the agent's provider that ZeroSub could move it to now. */
export function accountsWithRoom(snapshot: ZeroSubSnapshot, current: ZeroSubAccount, thresholdPct: number, sessionWindowIds: readonly string[], now: number): number {
  return snapshot.accounts.filter((account) =>
    account.family === current.family && account.id !== current.id && hasRoom(snapshot, account, thresholdPct, sessionWindowIds, now)).length;
}

/**
 * Whether ZeroSub would move the agent to another account at the limit, by ZeroSub's
 * own rule (`isUsable` in its routing): automatic switching on and another account of
 * the provider signed in, not set aside and with no recorded limit. Looser than
 * `hasRoom`, deliberately: once the CLI has reported the limit it is ZeroSub that
 * decides, and this is what it decides with.
 */
export function switchesAtLimit(snapshot: ZeroSubSnapshot, current: ZeroSubAccount, now: number): boolean {
  return snapshot.autoSwitch && snapshot.accounts.some((account) =>
    account.family === current.family && account.id !== current.id && account.signedIn && !account.disabled && !limited(account, now));
}

/** The view Session Guard's engine asks, once per pass. */
export interface AccountView {
  /** Usage as the agent's own account sees it, with an out account's session windows shown full. */
  usageFor(agentId: string, provider: string): Usage;
  /**
   * ZeroSub can move this agent to another account with room: automatic switching on, and
   * another account of its provider usable with a fresh reading that shows room.
   */
  failsOver(agentId: string, provider: string): boolean;
  /**
   * ZeroSub reopened this agent's session after `since` (a pause) on an account that has
   * room now, by a fresh reading: it was moved, and can carry on there.
   */
  movedSince(agentId: string, provider: string, since: number): boolean;
  /** After the CLI reported the limit: ZeroSub is moving this agent to another account itself. */
  switchesAtLimit(agentId: string, provider: string): boolean;
  /**
   * Whether an account this agent can use has room, shown by a reading taken after
   * `since` (a pause): its own account, or — when ZeroSub would fail it over there —
   * another one. Null while every account is still out.
   */
  roomSince(agentId: string, provider: string, since: number): "own" | "elsewhere" | null;
  /** ZeroSub already carries this agent's Codex task on in another tab. */
  continuedElsewhere(agentId: string): boolean;
  /**
   * The account to ask ZeroSub to move this agent to before its own is out (`moveBeforeLimit`):
   * the other account of its provider with room by the guard's rule and the lowest usage. Null when
   * automatic switching is off, nothing has room, or ZeroSub has recorded a limit on the agent's
   * own account: ZeroSub then moves it by itself, and asking as well would move it twice.
   */
  moveTarget(agentId: string, provider: string): string | null;
  /**
   * The account a person's Move now asks ZeroSub to move this agent to: `moveTarget`'s pick, but also while
   * ZeroSub has recorded a limit on the agent's own account. ZeroSub's own mover then waits for the agent's
   * background work, and a person asking to stop that work is the one move it doesn't make by itself.
   */
  roomTarget(agentId: string, provider: string): string | null;
  /**
   * The window that has the agent's own account at its limit, by the account's own reading (before the
   * session window is shown full until the limit ends) and the guard's rule (`hasRoom`): of the windows
   * at their limit, the one whose reset comes last, as Paseo
   * names it ("five_hour", "weekly"); "limit" for a limit ZeroSub recorded with no full window to show it;
   * null when the account has room.
   */
  limitWindow(agentId: string, provider: string): string | null;
  /** The account ZeroSub's session record names for this agent, or null. */
  accountId(agentId: string, provider: string): string | null;
  /** The person pinned this agent to its account in ZeroSub (binding source `user`): never move it unasked. */
  pinned(agentId: string): boolean;
  /**
   * Where a held session gets room soonest, when ZeroSub could move it (automatic switching
   * on, and another account of its provider signed in and not set aside): the earliest of
   * `ownAt` (its own account's reset, as the guard anchors it) and each other account's
   * `roomAt`, with that account's name (`subscriptionName`: never the email). Null otherwise,
   * which leaves the hold as it was: its own reset, unnamed.
   */
  nextRoom(agentId: string, provider: string, ownAt: number | null): { at: number | null; accountId: string; name: string } | null;
}

export function accountView(
  snapshot: ZeroSubSnapshot,
  usage: Usage,
  policy: { thresholdPct: number; windowIds: readonly string[] },
  now: number,
): AccountView {
  const roomAfter = (account: ZeroSubAccount, since: number) => {
    const fetched = time(snapshot.readings[account.id]?.fetchedAt);
    return fetched !== null && fetched > since && hasRoom(snapshot, account, policy.thresholdPct, policy.windowIds, now);
  };
  /**
   * Invariant (`newest-reading-decides`): the main account's row is the newer of Paseo's (or the recorder's) and
   * ZeroSub's, because `roomSince` and `movedSince`, which end a hold, read ZeroSub's. Root cause (2026-12-25): a
   * weekly limit was reset early; the hold ended on ZeroSub's new reading, and the same pass held the agent again on
   * Paseo's cached 100%, so it got its continuation twice.
   */
  const rowOf = (account: ZeroSubAccount, provider: string): ProviderUsage | undefined => {
    const read: ProviderUsage = { ...accountUsage(snapshot, account), providerId: provider };
    if (account.kind !== "main") return read;
    const paseo = usage.providers.find((p) => p.providerId === provider);
    if (paseo?.status !== "available" || read.status !== "available") return paseo;
    const [mine, theirs] = [time(read.fetchedAt), time(paseo.fetchedAt ?? usage.fetchedAt)];
    // Only a reading of the windows the guard watches can stand in for Paseo's.
    const watched = read.windows.some((w) => policy.windowIds.includes(w.id));
    return watched && mine !== null && mine <= now && (theirs === null || mine > theirs) ? read : paseo;
  };
  return {
    usageFor(agentId, provider) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account) return usage;
      const own = rowOf(account, provider);
      if (!own) return usage;
      const shown = withOut(own, account, now, policy.windowIds);
      if (usage.providers.includes(shown)) return usage;
      return { ...usage, providers: [...usage.providers.filter((p) => p.providerId !== provider), shown] };
    },
    failsOver(agentId, provider) {
      if (!snapshot.autoSwitch) return false;
      const account = accountOf(snapshot, agentId, provider);
      return account !== null && accountsWithRoom(snapshot, account, policy.thresholdPct, policy.windowIds, now) > 0;
    },
    movedSince(agentId, provider, since) {
      const account = accountOf(snapshot, agentId, provider);
      const opened = time(snapshot.openedAt[agentId]);
      return account !== null && opened !== null && opened > since && hasRoom(snapshot, account, policy.thresholdPct, policy.windowIds, now);
    },
    switchesAtLimit(agentId, provider) {
      const account = accountOf(snapshot, agentId, provider);
      return account !== null && switchesAtLimit(snapshot, account, now);
    },
    roomSince(agentId, provider, since) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account) return null;
      if (roomAfter(account, since)) return "own";
      if (!snapshot.autoSwitch) return null;
      return snapshot.accounts.some((other) => other.family === account.family && other.id !== account.id && roomAfter(other, since)) ? "elsewhere" : null;
    },
    continuedElsewhere: (agentId) => snapshot.continuedElsewhere.has(agentId),
    accountId: (agentId, provider) => accountOf(snapshot, agentId, provider)?.id ?? null,
    pinned: (agentId) => snapshot.bindings?.[agentId]?.source === "user",
    moveTarget(agentId, provider) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account || limited(account, now)) return null;
      return this.roomTarget(agentId, provider);
    },
    limitWindow(agentId, provider) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account) return null;
      const own = rowOf(account, provider);
      let best: { id: string; at: number } | null = null;
      for (const window of own?.status === "available" ? own.windows : []) {
        const resets = time(window.resetsAt) ?? Infinity;
        const limit = policy.windowIds.includes(window.id) ? policy.thresholdPct : 100;
        if (resets <= now || (pctOf(window) ?? 0) < limit) continue;
        if (best === null || resets > best.at) best = { id: window.id, at: resets };
      }
      return best?.id ?? (limited(account, now) ? "limit" : null);
    },
    roomTarget(agentId, provider) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account || !snapshot.autoSwitch) return null;
      const peak = (id: string) => Math.max(0, ...(snapshot.readings[id]?.windows.filter((window) => !rolledOver(window, now)).map((window) => window.usedPct) ?? []));
      const open = snapshot.accounts.filter((other) =>
        other.family === account.family && other.id !== account.id && hasRoom(snapshot, other, policy.thresholdPct, policy.windowIds, now));
      open.sort((a, b) => peak(a.id) - peak(b.id) || (time(a.createdAt) ?? 0) - (time(b.createdAt) ?? 0));
      return open[0]?.id ?? null;
    },
    nextRoom(agentId, provider, ownAt) {
      const account = accountOf(snapshot, agentId, provider);
      if (!account || !snapshot.autoSwitch) return null;
      const others = snapshot.accounts.filter((other) => other.family === account.family && other.id !== account.id && other.signedIn && !other.disabled);
      if (others.length === 0) return null;
      const named = (chosen: ZeroSubAccount) => subscriptionName(chosen, snapshot.accounts).name;
      let best: { at: number | null; account: ZeroSubAccount } = { at: ownAt, account };
      for (const other of others) {
        const at = roomAt(snapshot, other, policy.thresholdPct, policy.windowIds, now);
        // Unknown never wins; a known time beats an unknown own reset. One with room now is
        // ZeroSub's to move it to (`failsOver`), not a reset to wait for.
        if (at !== null && at > now && (best.at === null || at < best.at)) best = { at, account: other };
      }
      return { at: best.at, accountId: best.account.id, name: named(best.account) };
    },
  };
}

/** What `budget_status` says about the account an agent's numbers describe. */
export interface BudgetAccount {
  /** `main` is the CLI's own login, which the recorder measures; `managed` is one ZeroSub added. */
  readonly kind: "main" | "managed";
  readonly label: string | null;
  /** Other accounts of the same provider ZeroSub could move the agent to now. */
  readonly otherAccountsWithRoom: number;
  readonly autoSwitch: boolean;
  /** For a managed account: ZeroSub's reading of it, which replaces the recorder's numbers. */
  readonly reading: { readonly fetchedAt: string; readonly windows: readonly { readonly id: string; readonly pct: number; readonly resetsAt: string | null }[] } | null;
}

/** The Claude account behind an agent's budget, as ZeroSub routes it. */
export function budgetAccount(snapshot: ZeroSubSnapshot, agentId: string, now: number): BudgetAccount | null {
  const account = accountOf(snapshot, agentId, "claude");
  if (!account) return null;
  const reading = account.kind === "managed" ? snapshot.readings[account.id] : undefined;
  return {
    kind: account.kind,
    label: account.label,
    otherAccountsWithRoom: accountsWithRoom(snapshot, account, 100, [], now),
    autoSwitch: snapshot.autoSwitch,
    reading: reading
      ? { fetchedAt: reading.fetchedAt, windows: reading.windows.map((window) => ({ id: window.id, pct: window.usedPct, resetsAt: window.resetsAt })) }
      : null,
  };
}
