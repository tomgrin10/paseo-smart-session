/**
 * A background job that ends without its result reaching the agent wakes the agent, once
 * (`every-background-job-reports-its-outcome`).
 *
 * Claude Code tells an agent a `run_in_background` shell or a Monitor ended with a task notification, which starts a
 * turn. Some ends never send one: Claude's own background timeout, a process restart or account move that kills the
 * job, a job killed from outside. The agent then waits for a result that will never come, idle, until someone notices.
 *
 * Fed by the recorder's minute listing (Paseo's per-agent `backgroundWork.count`), so it costs no subscription and no
 * daemon read of its own while nothing ends. When an agent's count drops, and the agent has then been idle for
 * `SILENT_IDLE_MS`, the server reads that agent's timeline tail once and counts what accounts for the ends since the
 * reading before the drop: task notifications, and the agent's own stop calls. Ends nothing accounts for get one short
 * message. A notification that arrived counts as delivered, whatever happened to its turn: Session Guard's continuation
 * names a notification it stopped (`hold-ends-accounted`), so nothing here repeats it.
 */

/** How long an agent must be idle after a drop before its timeline is read. A notification starts a turn at once. */
export const SILENT_IDLE_MS = 60_000;
/** A drop not checked within this long (the agent never went idle, or stayed closed) is dropped unchecked. */
export const SILENT_LOOK_BACK_MS = 2 * 60 * 60_000;
/** Timeline entries read per check. */
export const SILENT_TAIL = 80;
/** The agent's own calls that end a job, so the end it caused is never news to it. */
const STOP_CALLS = new Set(["KillShell", "KillBash", "TaskStop", "TaskKill"]);

export interface JobRow {
  readonly id: string;
  readonly provider: string;
  readonly status: string;
  /** Paseo's `backgroundWork.count`; null from a daemon that predates it. */
  readonly backgroundCount: number | null;
  readonly updatedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

/** Ends seen for one agent and not yet checked: `ended` jobs left between `since` (the reading before) and `at`. */
export interface Drop {
  readonly at: number;
  readonly since: number;
  readonly ended: number;
}

/** Per-agent background counts from the minute listing, and the drops waiting for a check. In memory only. */
export class JobWatch {
  private readonly last = new Map<string, { count: number; at: number }>();
  private readonly drops = new Map<string, Drop>();

  /** Takes one listing; returns the agents whose drop is due for a timeline check now. */
  observe(rows: readonly JobRow[], now: number): string[] {
    const seen = new Set<string>();
    const due: string[] = [];
    for (const row of rows) {
      if (row.backgroundCount === null) continue;
      seen.add(row.id);
      const before = this.last.get(row.id);
      this.last.set(row.id, { count: row.backgroundCount, at: now });
      if (before && row.backgroundCount < before.count) {
        const open = this.drops.get(row.id);
        this.drops.set(row.id, { at: now, since: open?.since ?? before.at, ended: (open?.ended ?? 0) + before.count - row.backgroundCount });
      }
      const drop = this.drops.get(row.id);
      if (!drop) continue;
      if (row.archivedAt || now - drop.at > SILENT_LOOK_BACK_MS) { this.drops.delete(row.id); continue; }
      const quietSince = Math.max(drop.at, Date.parse(row.updatedAt ?? "") || 0);
      if (row.status === "idle" && now - quietSince >= SILENT_IDLE_MS) due.push(row.id);
    }
    for (const id of [...this.last.keys()]) if (!seen.has(id)) { this.last.delete(id); this.drops.delete(id); }
    return due;
  }

  /** Hands a due drop over for its one check: it is never checked again, whatever the check decides. */
  take(agentId: string): Drop | undefined {
    const drop = this.drops.get(agentId);
    this.drops.delete(agentId);
    return drop;
  }
}

/** Why an agent with a due drop gets no check, or null. Only Claude reports a job's end in its timeline. */
export function silentJobSkip(row: JobRow, input: { held: boolean; helper: boolean }): string | null {
  if (row.provider !== "claude") return "not Claude";
  if (row.archivedAt) return "archived";
  if (input.helper || row.labels?.internal === "true") return "helper";
  if (input.held) return "held by Session Guard";
  return null;
}

/** How many job ends since `since` the timeline accounts for: task notifications and the agent's own stop calls. */
export function accountedEnds(page: unknown, since: number): number {
  const entries = (page as { entries?: readonly { timestamp?: unknown; item?: Record<string, unknown> }[] } | null)?.entries ?? [];
  let ends = 0;
  for (const entry of entries) {
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (!(at >= since) || entry.item?.type !== "tool_call") continue;
    const name = entry.item.name;
    if (name === "task_notification" || (typeof name === "string" && STOP_CALLS.has(name))) ends++;
  }
  return ends;
}

/** The one message for `count` jobs that ended unheard. Short, and the chat shows it as Smart Session's. */
export function silentJobsText(count: number): string {
  const jobs = count === 1 ? "A background job of yours" : `${count} background jobs of yours`;
  return `${jobs} ended without a result reaching you (timed out, killed, or lost in a restart). ` +
    "Check what you were waiting on, rerun what you still need, or tell whoever waits on it.";
}

/**
 * `a-move-never-drops-work`: a ZeroSub move reopens the session, which cuts off a running turn and ends its background
 * jobs. ZeroSub continues a turn it moved at a limit with its own prompt; any other move leaves the agent idle mid-task.
 */
export interface MovedWork {
  /** When the move was seen, and when ZeroSub reopened the session (`openedAt`, else the sighting). */
  readonly at: number;
  readonly openedAt: number;
  /** The listing before the move: when it was taken, whether a turn ran, and how many jobs were live. */
  readonly since: number;
  readonly wasRunning: boolean;
  readonly jobs: number;
  /** The agent's last message before the move: a new one (ZeroSub's continue, a person) means someone carried on. */
  readonly lastUserMessageAt: string | null;
}

/** What the move cut off, from the agent's timeline tail: the turn (still mid-way at the reopen) and unheard jobs. */
export function movedLoss(page: unknown, move: MovedWork): { turn: boolean; jobs: number } {
  const entries = ((page as { entries?: readonly { timestamp?: unknown; item?: Record<string, unknown> }[] } | null)?.entries ?? [])
    .map((entry) => ({ at: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN, type: entry.item?.type }))
    .filter((entry) => Number.isFinite(entry.at));
  const before = entries.filter((entry) => entry.at <= move.openedAt).at(-1);
  const wentOn = entries.some((entry) => entry.at > move.openedAt && entry.type === "assistant_message");
  const turn = move.wasRunning && !wentOn && before !== undefined && before.type !== "assistant_message";
  return { turn, jobs: Math.max(0, move.jobs - accountedEnds(page, move.since)) };
}

/** The one message after a move that cut work off. */
export function movedText(loss: { turn: boolean; jobs: number }): string {
  const what = [
    loss.turn ? "cut off your turn mid-way" : null,
    loss.jobs > 0 ? `ended ${loss.jobs === 1 ? "a background job" : `${loss.jobs} background jobs`} of yours` : null,
  ].filter(Boolean).join(" and ");
  return `This session was moved to another account, which restarted it and ${what}. ` +
    "Check what was interrupted before retrying it, then continue the task and rerun any job you still need.";
}
