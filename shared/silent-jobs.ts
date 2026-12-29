/**
 * A background job that ends without its result reaching the agent wakes the agent, once
 * (`every-background-job-reports-its-outcome`).
 *
 * Claude Code tells an agent a `run_in_background` shell or a Monitor ended with a task notification, which starts a
 * turn. Some ends never send one: Claude's own background timeout, a process restart or account move that kills the
 * job, a job killed from outside. The agent then waits for a result that will never come, idle, until someone notices.
 *
 * Fed by the recorder's minute listing: an agent whose row changed while Paseo counts background work for it has its
 * job list read once, so every job is known by its id, name and start. When a known job is gone, and the agent has then
 * been idle for `SILENT_IDLE_MS`, the server reads that agent's timeline back to when the job was last seen. A task
 * notification or a stop call with that id accounts for it; the rest get one short message that names them. A
 * notification that arrived counts as delivered, whatever happened to its turn: Session Guard's continuation names a
 * notification it stopped (`hold-ends-accounted`), so nothing here repeats it.
 *
 * Root cause of false messages (2026-12-28): the counts were compared, not the jobs. Paseo counts its
 * own items too (a watch on a pull request, a heartbeat), which end without a notification; and only the last 80
 * timeline entries were read, so a busy agent's notification could lie further back.
 */

/** How long an agent must be idle after a drop before its timeline is read. A notification starts a turn at once. */
export const SILENT_IDLE_MS = 60_000;
/** A drop not checked within this long (the agent never went idle, or stayed closed) is dropped unchecked. */
export const SILENT_LOOK_BACK_MS = 2 * 60 * 60_000;
/** Timeline entries per page, and the most pages one check reads. */
export const SILENT_PAGE = 200;
export const SILENT_PAGES = 10;
/** The agent's own calls that end a job, so the end it caused is never news to it. */
const STOP_CALLS = new Set(["KillShell", "KillBash", "TaskStop", "TaskKill"]);

/** Ids of background work the daemon runs itself (a heartbeat, a pull request watch), not the session's process. */
export const PASEO_OWN = /^(heartbeat|daemon):/;

/** One live job as Paseo lists it; `name` is `jobName`'s, never with a secret's value. */
export interface LiveJob {
  readonly id: string;
  readonly name: string;
  readonly startedAt: string | null;
}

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

/** Jobs of one agent that are gone and not yet checked: last seen at `since` (the oldest of them), missed at `at`. */
export interface Drop {
  readonly at: number;
  readonly since: number;
  readonly jobs: readonly LiveJob[];
}

interface Known { readonly stamp: string; readonly at: number; readonly jobs: readonly LiveJob[] }
const stampOf = (row: JobRow) => `${row.backgroundCount}|${row.status}|${row.updatedAt ?? ""}`;

/** Per-agent live jobs from the minute listing, and the drops waiting for a check. In memory only. */
export class JobWatch {
  private readonly last = new Map<string, Known>();
  private readonly drops = new Map<string, Drop>();

  /** The agents whose job list has to be read for this listing: something changed, and there are or were jobs. */
  stale(rows: readonly JobRow[]): string[] {
    return rows.filter((row) => {
      if (row.backgroundCount === null || row.archivedAt || row.provider !== "claude") return false;
      const known = this.last.get(row.id);
      return known?.stamp !== stampOf(row) && (row.backgroundCount > 0 || (known?.jobs.length ?? 0) > 0);
    }).map((row) => row.id);
  }

  /** The jobs an agent had at the last listing. */
  jobs(agentId: string): readonly LiveJob[] {
    return this.last.get(agentId)?.jobs ?? [];
  }

  /**
   * Takes one listing with the job lists read for `stale`; returns the agents whose drop is due for a timeline check
   * now. An agent whose list could not be read is absent from `lists` and keeps what was known, for the next listing.
   */
  observe(rows: readonly JobRow[], now: number, lists: ReadonlyMap<string, readonly LiveJob[]>): string[] {
    const stale = new Set(this.stale(rows));
    const seen = new Set<string>();
    const due: string[] = [];
    for (const row of rows) {
      if (row.backgroundCount === null) continue;
      seen.add(row.id);
      const before = this.last.get(row.id);
      const jobs = stale.has(row.id) ? lists.get(row.id) : before?.jobs ?? [];
      if (jobs) {
        const ended = before?.jobs.filter((job) => !jobs.some((live) => live.id === job.id)) ?? [];
        this.last.set(row.id, { stamp: stampOf(row), at: now, jobs });
        if (before && ended.length > 0) {
          const open = this.drops.get(row.id);
          this.drops.set(row.id, { at: now, since: open?.since ?? before.at, jobs: [...open?.jobs ?? [], ...ended] });
        }
      }
      const drop = this.drops.get(row.id);
      if (!drop) continue;
      if (row.archivedAt || now - drop.at > SILENT_LOOK_BACK_MS) { this.drops.delete(row.id); continue; }
      const quietSince = Math.max(drop.at, Date.parse(row.updatedAt ?? "") || 0);
      if (row.status === "idle" && now - quietSince >= SILENT_IDLE_MS) due.push(row.id);
    }
    for (const id of [...this.last.keys(), ...this.drops.keys()]) if (!seen.has(id)) { this.last.delete(id); this.drops.delete(id); }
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

type Entries = readonly { timestamp?: unknown; item?: Record<string, unknown> }[];
const entriesOf = (page: unknown): Entries => (page as { entries?: Entries } | null)?.entries ?? [];

/** The jobs nothing in the timeline accounts for: no task notification and no stop call of the agent carries their id. */
export function unheardJobs(page: unknown, jobs: readonly LiveJob[]): LiveJob[] {
  const accounts = entriesOf(page)
    .filter(({ item }) => item?.type === "tool_call" && typeof item.name === "string" && (item.name === "task_notification" || STOP_CALLS.has(item.name)))
    .map(({ item }) => JSON.stringify(item));
  return jobs.filter((job) => !accounts.some((text) => text.includes(`"${job.id}"`)));
}

const NAMED = 5;
/** `"Run the tests" (started 2026-12-28 13:02 UTC)`, for up to `NAMED` jobs. */
function namesOf(jobs: readonly LiveJob[]): string {
  const more = jobs.length - NAMED;
  return jobs.slice(0, NAMED).map((job) => {
    const started = Date.parse(job.startedAt ?? "");
    return Number.isFinite(started) ? `${job.name} (started ${new Date(started).toISOString().slice(0, 16).replace("T", " ")} UTC)` : job.name;
  }).join("; ") + (more > 0 ? `; and ${more} more` : "");
}

/** The one message for jobs that ended unheard. Short, and the chat shows it as Smart Session's. */
export function silentJobsText(jobs: readonly LiveJob[]): string {
  const lead = jobs.length === 1 ? "A background job of yours" : `${jobs.length} background jobs of yours`;
  return `${lead} ended without a result reaching you (timed out, killed, or lost in a restart): ${namesOf(jobs)}. ` +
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
  /** The listing before the move: when it was taken, whether a turn ran, and which jobs were live. */
  readonly since: number;
  readonly wasRunning: boolean;
  readonly jobs: readonly LiveJob[];
  /** The agent's last message before the move: a new one (ZeroSub's continue, a person) means someone carried on. */
  readonly lastUserMessageAt: string | null;
}

/** What the move cut off, from the agent's timeline tail: the turn (still mid-way at the reopen) and unheard jobs. */
export function movedLoss(page: unknown, move: MovedWork): { turn: boolean; jobs: LiveJob[] } {
  const entries = entriesOf(page)
    .map((entry) => ({ at: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN, type: entry.item?.type }))
    .filter((entry) => Number.isFinite(entry.at));
  const before = entries.filter((entry) => entry.at <= move.openedAt).at(-1);
  const wentOn = entries.some((entry) => entry.at > move.openedAt && entry.type === "assistant_message");
  const turn = move.wasRunning && !wentOn && before !== undefined && before.type !== "assistant_message";
  return { turn, jobs: unheardJobs(page, move.jobs) };
}

/** The one message after a move that cut work off. */
export function movedText(loss: { turn: boolean; jobs: readonly LiveJob[] }): string {
  const what = [
    loss.turn ? "cut off your turn mid-way" : null,
    loss.jobs.length > 0 ? `ended ${loss.jobs.length === 1 ? "a background job" : `${loss.jobs.length} background jobs`} of yours: ${namesOf(loss.jobs)}` : null,
  ].filter(Boolean).join(" and ");
  return `This session was moved to another account, which restarted it and ${what}. ` +
    "Check what was interrupted before retrying it, then continue the task and rerun any job you still need.";
}
