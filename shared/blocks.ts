/**
 * Turning a stream of samples into the thing you actually want to look at:
 * one record per limit window occurrence — a "block".
 */

import { effectiveAt, type UsageSample, type WindowSample } from "./usage.ts";

/**
 * How far two reported resets may differ and still be the same window.
 *
 * The provider re-derives the reset instant on every read, so the same window
 * comes back as "…:59.873850" then "…:00.309167". Compared exactly, every refresh
 * looks like a rollover. (Learned the hard way in paseo-defer; see its
 * `paseo-defer/server/engine.ts`.)
 */
const SAME_WINDOW_TOLERANCE_MS = 120_000;

/** Nominal lengths, used only to place a block's start on a timeline. */
const WINDOW_DURATION_MS: Readonly<Record<string, number>> = {
  five_hour: 5 * 60 * 60 * 1000,
  seven_day: 7 * 24 * 60 * 60 * 1000,
};

/** A stretch with no samples, long enough that a chart must not draw across it. */
export interface Gap {
  readonly from: string;
  readonly to: string;
}

export interface BlockPoint {
  readonly t: string;
  readonly pct: number;
}

export interface Block {
  readonly windowId: string;
  /** The window's rollover instant, as last reported. */
  readonly resetsAt: string | null;
  /** resetsAt minus the window's nominal length; null when the length is unknown. */
  readonly startAt: string | null;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly peakPct: number;
  readonly finalPct: number;
  readonly points: readonly BlockPoint[];
  readonly gaps: readonly Gap[];
  readonly scope?: string;
}

/**
 * `Date.parse`, remembered for one segmentation. A history repeats the same reset
 * instant across thousands of readings, and parsing each again (in the sort's
 * comparator, too) was most of the plugin's idle CPU (2026-12).
 */
type ParseMs = (value: string) => number;

function parseCache(): ParseMs {
  const seen = new Map<string, number>();
  return (value) => {
    let ms = seen.get(value);
    if (ms === undefined) {
      ms = Date.parse(value);
      seen.set(value, ms);
    }
    return ms;
  };
}

/**
 * Each reading's instant, parsed and spelled once per reading object. The server's store
 * hands back the same row objects on every read, so a view rebuilt every few seconds
 * parses only the readings that are new. Readings are never changed after they are made.
 */
const instants = new WeakMap<UsageSample, { readonly ms: number; readonly t: string | null }>();

function instantOf(sample: UsageSample): { readonly ms: number; readonly t: string | null } {
  let known = instants.get(sample);
  if (known === undefined) {
    const ms = Date.parse(effectiveAt(sample));
    // An unparseable instant throws where it is used, as `toISOString` always did.
    known = { ms, t: Number.isNaN(ms) ? null : new Date(ms).toISOString() };
    instants.set(sample, known);
  }
  return known;
}

/**
 * A window's reported reset, parsed and put in one instant format (whatever spelling the
 * source used) once per window object, like `instantOf`.
 */
interface Reset { readonly ms: number; readonly iso: string | null }
const resets = new WeakMap<WindowSample, Reset>();

function resetOf(window: WindowSample): Reset | null {
  if (window.resetsAt === null) return null;
  let known = resets.get(window);
  if (known === undefined) {
    const ms = Date.parse(window.resetsAt);
    known = { ms, iso: Number.isNaN(ms) ? null : new Date(ms).toISOString() };
    resets.set(window, known);
  }
  return known;
}

/** Whether a held reset (`a`, already normalized) and a reported one (`b`) are the same window. */
function sameWindow(a: string | null, b: WindowSample, parse: ParseMs): boolean {
  const reported = resetOf(b);
  if (a === null || reported === null) return a === b.resetsAt;
  return Math.abs(parse(a) - reported.ms) <= SAME_WINDOW_TOLERANCE_MS;
}

/**
 * Whether `next` is a genuinely later window than `current`.
 *
 * A new window always ends later than the one it replaced. An *earlier* reported
 * reset is the provider revising the window we are already in, never a rollover —
 * treating it as one attributes the rest of the block to the wrong occurrence.
 */
function isRollover(current: string | null, next: WindowSample, parse: ParseMs): boolean {
  const reported = resetOf(next);
  if (reported === null) return false;
  if (current === null) return true;
  return reported.ms - parse(current) > SAME_WINDOW_TOLERANCE_MS;
}

interface OpenBlock {
  windowId: string;
  resetsAt: string | null;
  /** Opened by a reading after the last window reset, with no new window begun yet. */
  notStarted?: boolean;
  scope?: string;
  points: BlockPoint[];
  /** The last point's instant, already parsed. */
  lastMs: number;
  gaps: Gap[];
}

function seal(open: OpenBlock): Block {
  const points = open.points;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const duration = WINDOW_DURATION_MS[open.windowId.split(":")[0]!];
  return {
    windowId: open.windowId,
    resetsAt: open.resetsAt,
    startAt:
      open.resetsAt !== null && duration !== undefined
        ? new Date(Date.parse(open.resetsAt) - duration).toISOString()
        : null,
    firstSeenAt: first.t,
    lastSeenAt: last.t,
    peakPct: points.reduce((peak, point) => Math.max(peak, point.pct), 0),
    finalPct: last.pct,
    points,
    gaps: open.gaps,
    ...(open.scope !== undefined ? { scope: open.scope } : {}),
  };
}

/**
 * Segment samples into blocks, newest last.
 *
 * `gapMs` should exceed the recorder's heartbeat: anything longer than that means
 * nobody was watching, which is a fact about the recorder and must stay visible in
 * the output rather than being smoothed over.
 */
/**
 * One window's finished blocks, oldest first. A block replaced before its reset with nothing used was never a window: an
 * idle Codex login reports a reset that slides with the clock, one new instant a reading (2,391 of them in 14 days,
 * 2026-12-23, against about 27 real windows).
 */
export function finishedWindows(blocks: readonly Block[], windowId: string): Pick<Block, "startAt" | "resetsAt" | "firstSeenAt" | "peakPct">[] {
  const own = blocks.filter((block) => block.windowId === windowId);
  return own.slice(0, -1).filter((block, i) => block.peakPct > 0 || block.resetsAt === null
    || Date.parse(own[i + 1]!.firstSeenAt) >= Date.parse(block.resetsAt) - 60_000)
    .map(({ startAt, resetsAt, firstSeenAt, peakPct }) => ({ startAt, resetsAt, firstSeenAt, peakPct }));
}

export function segmentBlocks(
  samples: readonly UsageSample[],
  options: { readonly gapMs?: number } = {},
): Block[] {
  const gapMs = options.gapMs ?? 15 * 60 * 1000;
  const parse = parseCache();
  // Each reading's instant parsed once, not on every comparison; the same comparator, so the same order.
  const ordered = samples
    .map((sample) => ({ sample, instant: instantOf(sample) }))
    .sort((a, b) => a.instant.ms - b.instant.ms);

  const open = new Map<string, OpenBlock>();
  const sealed: Block[] = [];

  for (const { sample, instant } of ordered) {
    const { ms } = instant;
    // One instant format in, whatever the source spelled it as.
    const t = instant.t ?? new Date(ms).toISOString();
    for (const [windowId, window] of Object.entries(sample.windows)) {
      const current = open.get(windowId);
      if (current === undefined) {
        open.set(windowId, startBlock(windowId, window, t, ms));
        continue;
      }

      if (isRollover(current.resetsAt, window, parse)) {
        // A stretch with no window open gives way to the window that starts; it held nothing.
        if (!(current.notStarted && current.points.every((p) => p.pct === 0))) sealed.push(seal(current));
        open.set(windowId, startBlock(windowId, window, t, ms));
        continue;
      }

      // No reset reported after the held window's reset passed: that window is over and no new one
      // has started (the provider says 0% with no reset until the next use). Keeping the reading in
      // the old block showed a fresh reading as "reset · was Wed 3:59 PM".
      if (window.resetsAt === null && current.resetsAt !== null && ms >= parse(current.resetsAt)) {
        sealed.push(seal(current));
        open.set(windowId, { ...startBlock(windowId, window, t, ms), notStarted: true });
        continue;
      }

      // Not a rollover: adopt a reset instant we did not have, keep the one we did.
      if (current.resetsAt === null && window.resetsAt !== null) current.resetsAt = resetOf(window)!.iso;
      else if (!sameWindow(current.resetsAt, window, parse) && window.resetsAt !== null) {
        // Reported earlier than what we hold — a revision. Keep the block, take the value.
        current.resetsAt = resetOf(window)!.iso;
      }

      const previous = current.points[current.points.length - 1]!;
      if (ms - current.lastMs > gapMs) {
        current.gaps.push({ from: previous.t, to: t });
      }
      current.points.push({ t, pct: window.pct });
      current.lastMs = ms;
    }
  }

  for (const current of open.values()) sealed.push(seal(current));
  return sealed.sort((a, b) => parse(a.firstSeenAt) - parse(b.firstSeenAt));
}

function startBlock(windowId: string, window: WindowSample, t: string, ms: number): OpenBlock {
  return {
    windowId,
    resetsAt: resetOf(window)?.iso ?? null,
    ...(window.scope !== undefined ? { scope: window.scope } : {}),
    points: [{ t, pct: window.pct }],
    lastMs: ms,
    gaps: [],
  };
}

/** The shortest stretch a rate is measured over: one whole percent in less reads as a sprint. */
export const MIN_RATE_SPAN_MS = 10 * 60 * 1000;

/**
 * Burn rate in percentage points per hour over *at least* the block's most recent
 * `spanMs`.
 *
 * The anchor is the last point at or before the cutoff, not the first one after
 * it. Samples are only written when something changes, so a quiet stretch may hold
 * a single point inside any given span — anchoring inside the window would make
 * the span zero and the rate unreportable exactly when the answer is "flat".
 */
export function burnRatePctPerHour(block: Block, spanMs = 30 * 60 * 1000): number | null {
  // A window is at 0% when it opens: when the first reading came later, the opening is a reading
  // too. Without it a window minutes old was measured over one integer step (0% then 1% a minute
  // apart read as 60%/h, and the overview said an account at 1% would run out within the hour).
  const opened = block.startAt !== null && Date.parse(block.startAt) < Date.parse(block.points[0]!.t)
    ? [{ t: block.startAt, pct: 0 }] : [];
  const points = [...opened, ...block.points];
  if (points.length < 2) return null;
  const last = points[points.length - 1]!;
  const cutoff = Date.parse(last.t) - spanMs;

  let index = points.findIndex((point) => Date.parse(point.t) >= cutoff);
  if (index === -1) index = points.length - 1;
  if (index > 0) index -= 1;

  const first = points[index]!;
  const hours = (Date.parse(last.t) - Date.parse(first.t)) / 3_600_000;
  // Whole percents over a few minutes are noise, not a pace.
  if (hours < MIN_RATE_SPAN_MS / 3_600_000) return null;
  return (last.pct - first.pct) / hours;
}

/**
 * When this block reaches 100% at the current burn rate.
 *
 * Null when it is not burning, or when it would exhaust after the window rolls
 * over anyway — in which case there is nothing to warn about.
 */
export function projectedExhaustion(block: Block, now = new Date()): string | null {
  const rate = burnRatePctPerHour(block);
  if (rate === null || rate <= 0) return null;
  const last = block.points[block.points.length - 1]!;
  const hoursLeft = (100 - last.pct) / rate;
  if (!Number.isFinite(hoursLeft) || hoursLeft < 0) return null;
  const at = Date.parse(last.t) + hoursLeft * 3_600_000;
  if (at < now.getTime()) return null;
  if (block.resetsAt !== null && at > Date.parse(block.resetsAt)) return null;
  return new Date(at).toISOString();
}

/**
 * At most `max` points from a block, for a chart.
 *
 * Keeps the first and last points and every turn of the curve a chart can show; drops
 * the rest evenly. The percentage only climbs within one window, so an even stride
 * loses nothing a 96-column chart could draw.
 */
export function thinPoints(points: readonly BlockPoint[], max: number): BlockPoint[] {
  if (points.length <= max || max < 2) return [...points];
  const stride = (points.length - 1) / (max - 1);
  const out: BlockPoint[] = [];
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * stride)]!);
  return out;
}
