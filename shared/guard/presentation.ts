import { isPending, timestamp, type Pause, type Policy } from "./policy.ts";
import { heldUntil, messageWaiting } from "./hold.ts";
export { heldUntil };

/**
 * What a held session is holding, in the words every view uses: nothing running yet,
 * a message the person sent meanwhile, an interrupted turn, or frozen workers.
 */
export function heldWork(pause: Pause): "idle" | "message" | "frozen" | "interrupted" {
  if (pause.idle) return "idle";
  if (messageWaiting(pause)) return "message";
  return pause.suspension ? "frozen" : "interrupted";
}
/**
 * Which limit holds it, in words: "weekly" or "session", from the window that actually put the account at
 * its limit (`limitWindow`), else the one the hold anchors on. Empty for a limit with no window to name.
 */
export function limitWord(pause: Pick<Pause, "windowId" | "limitWindow">): "weekly" | "session" | "" {
  const id = pause.limitWindow ?? pause.windowId;
  if (id === "weekly" || id === "seven_day" || id.startsWith("weekly")) return "weekly";
  if (id === "five_hour" || id === "session") return "session";
  return "";
}

/**
 * Invariant (`hold-says-why`, Tom 2026-12-16): a hold says plainly what holds it and until when, on the page
 * row and the workspace row, never a silent "idle": "Held until Fri 3:00 AM, account at its weekly limit",
 * then that its background jobs keep running (`jobsRun`) and that another account has room (Move now).
 */
export function heldLine(pause: Pick<Pause, "windowId" | "limitWindow" | "jobsRun" | "roomElsewhere" | "anchorResetsAt" | "nextRoomAt">, moment: (iso: string) => string): string {
  const until = heldUntil(pause);
  const word = limitWord(pause);
  const parts = [`${until ? `Held until ${moment(until)}` : "Held"}, account at its ${word ? `${word} ` : ""}limit`];
  if (pause.jobsRun) parts.push("its background jobs keep running");
  if (pause.roomElsewhere) parts.push("another account has room: Move now moves it there");
  return parts.join(" · ");
}

/** What happens at the reset, after "Held until 5:58 PM ·". */
export const THEN = { idle: "", message: "your message runs then", frozen: "carries on in place then", interrupted: "continues then" } as const;

/**
 * Which account a hold waits for, with ZeroSub: `moves` when that is another account, which
 * ZeroSub moves the session to at that moment. Null without ZeroSub or another account.
 */
export function heldOn(pause: Pick<Pause, "resetAccount" | "nextRoomAt">): { name: string; moves: boolean } | null {
  return pause.resetAccount ? { name: pause.resetAccount, moves: pause.nextRoomAt !== undefined } : null;
}
/** Where a hold ends, after "in 2h ·": "moves to Account 3" or "on Account 2"; null with one account. */
export function heldWhere(pause: Pick<Pause, "resetAccount" | "nextRoomAt">): string | null {
  const on = heldOn(pause);
  return on === null ? null : on.moves ? `moves to ${on.name}` : `on ${on.name}`;
}
/** What happens at the reset once moved, after "moves to Account 3 ·". */
export const THERE = { idle: "", message: "your message runs there", frozen: "carries on there", interrupted: "continues there" } as const;

export function pausedSessions(pauses: readonly Pause[], query = "") {
  const needle = query.trim().toLocaleLowerCase();
  return pauses.filter(isPending).filter(p => !needle ||
    `${p.title ?? "Untitled session"} ${p.provider} ${p.agentId} ${p.suspension ? "native subagents" : "interrupted turn"}`.toLocaleLowerCase().includes(needle))
    .sort((a, b) => {
      if ((a.phase === "attention") !== (b.phase === "attention")) return a.phase === "attention" ? -1 : 1;
      return (timestamp(heldUntil(a)) ?? Infinity) - (timestamp(heldUntil(b)) ?? Infinity) || a.pausedAt.localeCompare(b.pausedAt);
    });
}
export function pausePresentation(pause: Pause, policy: Policy, now = Date.now()) {
  const reset = timestamp(heldUntil(pause));
  const resetLabel = pause.demo ? "Waiting for your test action" : reset === null ? "Reset time unavailable" : reset <= now
    ? "Reset due · waiting for fresh usage"
    : `Reset ${new Date(reset).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}`;
  const state = pause.phase === "attention" ? "Needs attention" : pause.phase === "pausing" ? "Pausing"
    : pause.phase === "resuming" ? "Resuming" : pause.demo ? "Demo · resume when ready" : !policy.enabled ? "Protection off · continuation on hold"
    : !policy.autoResume ? "Automatic resume off" : "Will resume automatically after reset";
  return {
    title: pause.title?.trim() || "Untitled session", state, resetLabel,
    coverage: pause.phase === "attention" ? "Check session state" : pause.idle ? "Nothing running" : messageWaiting(pause) ? "Message waiting"
      : pause.suspension ? "Includes native subagents" : pause.restartRecovery ? "Saved conversation · waiting after restart" : "Interrupted turn",
    actionLabel: "Release and turn off",
    actionHint: pause.suspension ? "Resume these workers now and exclude this session from protection."
      : "Let this session go now and stop it pausing at the limit.",
  };
}

/** The host master switch always outranks a session's saved preference. */
export function callerProtection(enabled: boolean, protectByDefault: boolean, override: boolean | undefined) {
  return { enabled, protected: enabled && (override ?? protectByDefault), override: override ?? null };
}

/**
 * What an agent is told about Session Guard, in the words it reads.
 *
 * Read-only by design: nothing here lets an agent opt itself out or resume a pause,
 * so it says what will happen rather than offering a way round it.
 */
export function agentGuardSummary(status: {
  governor: "off" | "active" | "deferred" | "error";
  protected: boolean; thresholdPct: number; autoResume: boolean;
  pauses: readonly { phase: Pause["phase"]; resetsAt: string | null; movesTo?: string; waits?: string }[];
}): string[] {
  if (status.governor === "deferred") return ["Session Guard: run by another plugin on this host (likely the standalone Session Guard); this session's protection is not visible from here."];
  if (status.governor === "error") return ["Session Guard: status unavailable."];
  if (status.governor === "off" || !status.protected) return ["Session Guard: off for this session. Reaching the session limit will not pause it here; the provider will simply refuse requests until reset."];
  const pending = status.pauses.find(pause => ["pausing", "waiting", "resuming", "attention"].includes(pause.phase));
  if (pending) {
    const when = !pending.resetsAt ? "" : pending.movesTo
      ? `; at ${pending.resetsAt} ZeroSub moves it to another account (${pending.movesTo}) that has room again then, and it runs again there`
      : `; it runs again once the window resets ${pending.resetsAt}`;
    const waits = pending.waits ? ` ${pending.waits}.` : "";
    return [`Session Guard: this session is held at the session limit (${pending.phase})${when}.${waits} Messages sent meanwhile wait for the reset unless a person resumes it.`];
  }
  return [`Session Guard: on. At ${status.thresholdPct}% of the session window Paseo holds this session until the window resets, unless a person resumes it${status.autoResume
    ? ", then continues it in this same conversation — no need to stop early or hand off because of the session limit."
    : "; a person continues it after the reset."}`];
}

type GovernorView = { governor: "off" | "active" | "deferred" | "error"; standalone: boolean | null; error: string | null };

/**
 * Why this plugin is not pausing anything, for the Protection part of each view.
 * Null while it is the host's governor. The standalone plugin keeps its own name:
 * it is a different plugin the person installed, not a part of this one.
 */
export function governorNotice(status: GovernorView): { title: string; hint: string } | null {
  if (status.governor === "active") return null;
  if (status.governor === "off") return { title: "Pause at the limit is off", hint: "Nothing pauses at the session limit. Turn it on in Smart Session settings." };
  if (status.governor === "deferred" && status.standalone !== false) {
    // One calm line; the server's longer story only adds what needs a look.
    const stuck = status.error?.includes("could not be released") ? " Some paused sessions could not be released; check them." : "";
    return { title: "The standalone Session Guard plugin handles pausing here", hint: `Disable or uninstall it to hand back; its per-session choices and waiting pauses carry over.${stuck}` };
  }
  if (status.governor === "deferred") return { title: "Another process handles pausing here", hint: status.error ?? "Nothing is paused from here until it stops." };
  return { title: "Pause at the limit isn't running", hint: status.error ?? "It will retry automatically." };
}

/**
 * Who a pause in the shared state belongs to, when it is not this plugin.
 *
 * Both plugins read one state file, so a list here can show pauses only the other
 * plugin can act on. Null means this plugin governs and can act on them.
 */
export function pauseOwnerNote(status: GovernorView): string | null {
  if (status.governor === "active") return null;
  if (status.governor === "off") return "Saved by the standalone Session Guard plugin. Smart Session takes it over once Pause at the limit is on here and that plugin is disabled or uninstalled.";
  if (status.governor === "deferred" && status.standalone !== false) return "Handled by the standalone Session Guard plugin; change it there.";
  if (status.governor === "deferred") return "Handled by another process on this host; change it there.";
  return "Pause at the limit isn't running here, so this pause can't be changed until it recovers.";
}

/**
 * A paused session's composer pill: the loud state, so the label is the moment it
 * comes back. A clock rather than a countdown, so the label changes once instead of
 * every minute (each change is a registration update).
 */
export function pausePill(pause: Pause, policy: Policy, now = Date.now(), clock: (iso: string) => string = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) {
  const reset = timestamp(heldUntil(pause));
  // The title is also the phone sheet's title, right above the popover's "Held until …"
  // headline: where that headline shows, the title stays neutral so the sheet doesn't say it twice.
  if (pause.phase === "attention") return { label: "Check session", title: "Paused, then something changed · check it", tone: "danger" as const };
  if (pause.phase === "pausing") return { label: "Pausing…", title: "Pausing at the session limit", tone: "warning" as const };
  if (pause.phase === "resuming") return { label: "Resuming…", title: "The window reset · continuing now", tone: "warning" as const };
  if (pause.demo) return { label: "Paused · test", title: "Test pause · waits for you", tone: "warning" as const };
  if (!policy.enabled) return { label: "On hold", title: "On hold while Pause at the limit is off", tone: "warning" as const };
  // The composer cuts a pill label at about 14 characters, and the amber pause glyph already
  // says it is held: the label is the moment, the title says the rest.
  if (reset === null) return { label: "Held", title: "Held at the limit · reset time not reported yet", tone: "warning" as const };
  const at = clock(heldUntil(pause)!);
  if (reset <= now) return { label: "Reset due", title: `Held at the limit · reset was ${at}, waiting for a fresh reading`, tone: "warning" as const };
  const work = heldWork(pause);
  // An idle hold just lets go at the reset, so it reads the same with automatic continuation off.
  const where = heldWhere(pause);
  const then = where === null ? "" : ` · ${heldOn(pause)!.moves ? `${where} then` : `${heldOn(pause)!.name} resets then`}`;
  if (policy.autoResume || work === "idle") {
    return { label: `Until ${at}`, title: `Held at the ${limitWord(pause) || "usage"} limit${then}`, tone: "warning" as const };
  }
  return { label: `Resets ${at}`, title: `Held at the ${limitWord(pause) || "usage"} limit${then} · continue by hand`, tone: "warning" as const };
}

/**
 * The lead for a set of pending pauses: when they come back, or that one needs a
 * look. Null when nothing is paused. `shared` is the one reset they all wait for,
 * when they share it, so rows only repeat a time that differs.
 */
export function pausedLead(pending: readonly Pause[], autoResume: boolean, now: number, clock: (ms: number) => string): { title: string; tone: "warning" | "danger"; shared: number | null; next: number | null } | null {
  if (pending.length === 0) return null;
  const waiting = pending.filter((p) => p.phase !== "attention");
  const stuck = pending.length - waiting.length;
  const resets = waiting.map((p) => timestamp(heldUntil(p))).filter((v): v is number => v !== null && v > now).sort((a, b) => a - b);
  const shared = resets.length === waiting.length && resets.length > 0 && resets[resets.length - 1]! - resets[0]! < 60_000 ? resets[0]! : null;
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const tone = stuck > 0 ? "danger" as const : "warning" as const;
  const next = resets[0] ?? null;
  if (waiting.length === 0) return { title: `${n(stuck, "paused session needs", "paused sessions need")} a look`, tone, shared, next };
  const look = stuck > 0 ? ` · ${stuck} ${stuck === 1 ? "needs" : "need"} a look` : "";
  if (shared !== null) return { title: (autoResume ? `${n(waiting.length, "session", "sessions")} held until ${clock(shared)}` : `${n(waiting.length, "session waits", "sessions wait")} for the ${clock(shared)} reset`) + look, tone, shared, next };
  if (next !== null) return { title: `${n(waiting.length, "session", "sessions")} held · next ${autoResume ? "runs" : "reset"} at ${clock(next)}${look}`, tone, shared, next };
  return { title: `${n(waiting.length, "session waits", "sessions wait")} for a fresh reading${look}`, tone, shared, next };
}

/**
 * The one action set for a waiting pause, wherever it shows: the chat card, the
 * pill's popover and the overview's list. Same words, same order, same hint.
 */
export const PAUSE_ACTIONS = {
  resume: { label: "Resume now", busy: "Resuming…", icon: "Play", hint: "Continues before the reset and stops this session pausing at the limit. The provider may still refuse work until the reset." },
  dismiss: { label: "Release", busy: "Releasing…", hint: "Lets the session go without sending a message and stops it pausing at the limit." },
  moveNow: { label: "Move now", busy: "Moving…", icon: "ArrowLeftRight", hint: "Stops its background jobs and moves it to an account with room, where it continues. It's told which jobs were stopped." },
} as const;

/**
 * The one line under the two actions: what each does to what is held, as the engine
 * does it. A frozen session runs on SIGCONT either way (its message with it); a
 * foreground hold runs again only through Resume now's message.
 */
export function actionNote(pause: Pause): string {
  const off = "both turn off Pause at the limit for this session";
  switch (heldWork(pause)) {
    case "idle": return `Either lets this session run now and turns off Pause at the limit for it`;
    case "message": return pause.suspension ? `Either runs your message now · ${off}` : `Resume now runs your message now · Release drops it · ${off}`;
    case "frozen": return `Either lets it carry on now · ${off}`;
    case "interrupted": return `Resume now continues it now · Release sends nothing · ${off}`;
  }
}
