// Vendored from paseo-plugin-kit v0.5.1-beta.7 (report-issue/session.ts). Do not edit; change the kit and run `paseo-kit vendor report-issue <dir>`.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ReportOutcome } from "./index.ts";
import type { ReportKind } from "./render.ts";

/**
 * Report sessions: every report the developer sends from the plugin's Report an issue sheet gets a workspace of its own
 * with one agent that does the work. Nobody needs to pick an agent for a report.
 *
 * The workspace is what Paseo's own New workspace creates by default: a `directory` workspace on the root of the
 * project the sheet was opened in, never a new worktree or branch. Several directory workspaces on one root need the
 * host's `features.workspaceMultiplicity`; without it there's no place and the sheet offers Open on GitHub instead.
 * The plugin follows the new workspace at once (`track`), so its agent can ask through the plugin's question tool
 * (`askTool`): the developer isn't watching that chat.
 *
 * The workspace the sheet was opened from is the report's subject (structure only), never its recipient. When the
 * report is filed, cancelled or fails (`end`, from the Reporter's `session.end`), the outcome is kept in the reports
 * file for the developer's toast and the workspace is archived once its agent's turn ends (`turnEnded`), or at the next
 * worker start (`sweep`). A question of the report agent's the developer dismissed counts as Don't file it
 * (`questionsChanged`): cancelled once and archived from here, past Undo's window, without a turn of the agent's.
 * Those and a failed start's rollback are the only archives here.
 *
 * Wire it to the Reporter with `session: { of: c => sessions.sessionOf(c), end: (c, o) => sessions.end(c, o) }`.
 */
export type ReportSendInput = { kind: ReportKind; text: string; error?: string | null; fromWorkspaceId?: string | null; subjectId?: string | null };
export type ReportSendResult = { reportId: string; agentId: string; workspaceId: string; title: string };
type AgentCreate = { config: unknown; title?: string; prompt?: string };
export type ReportPaseo = { workspaces: {
  create(o: { title?: string; source: { kind: "directory"; path: string; projectId?: string } }): Promise<{ id: string; agents: { create(o: AgentCreate): Promise<{ id: string }> } }>;
  archive(id: string): Promise<unknown>;
} };

/** A question in a report workspace, as the plugin keeps it: who asked, whether it's open, and how it closed. */
export type ReportQuestion = { askedBy: string | null; open: boolean; dismissed: boolean; closedAt: string | null };

const STATES = ["open", "filed", "link", "delivered", "cancelled", "failed"] as const;
export const reportRecordSchema = z.object({
  id: z.string(), kind: z.enum(["bug", "feature", "feedback"]), title: z.string(), workspaceId: z.string(), agentId: z.string(),
  subjectId: z.string().nullable(), state: z.enum(STATES), url: z.string().nullable().default(null), issueTitle: z.string().nullable().default(null),
  reason: z.string().nullable().default(null),
  /** A delivered report: the local destination, in the plugin's words. */
  where: z.string().nullable().default(null), startedAt: z.string(), endedAt: z.string().nullable().default(null),
  archivedAt: z.string().nullable().default(null), seenAt: z.string().nullable().default(null),
});
export type ReportRecord = z.infer<typeof reportRecordSchema>;
export const reportsFileSchema = z.object({ reports: z.array(reportRecordSchema) });
export type ReportsFile = z.infer<typeof reportsFileSchema>;
/** Where the records live: the plugin's own JSON store, or the default file store. `mutate` runs one at a time. */
export type ReportStore = { read(): Promise<ReportsFile>; mutate<R>(fn: (file: ReportsFile) => R): Promise<R> };

/** Records kept: the newest 50, none older than 30 days. */
const KEEP = 50;
const KEEP_MS = 30 * 86_400_000;
/** A dismissal counts once the client's Undo toast is gone (6 s), with a margin. */
export const DISMISS_GRACE_MS = 10_000;
/** An outcome toasts while unseen for up to a week. */
const SHOW_MS = 7 * 86_400_000;

export type ReportSessionOptions<Q = ReportQuestion> = {
  /** The plugin's name, as people see it: "Follow-up". Names the report agent and starts its log lines. */
  name: string;
  /** The plugin's data directory: the records go to `<dataDir>/reports.json` unless `store` is given. */
  dataDir: string;
  /** The tool a report agent asks the developer through (the plugin's question card). */
  askTool: string;
  /** The new workspace's title: `reportWorkspaceTitle` from the plugin's copy of `report-issue-sheet`. */
  title: (kind: ReportKind, text: string, error?: string | null) => string;
  /** What a report agent starts with (`reportPrompt` with the plugin's names, `session: true`). */
  prompt: (kind: ReportKind, text: string, error: string | null, subjectId: string | null) => string;
  /** The project the workspace `fromWorkspaceId` belongs to, or null when it has none. */
  project: (fromWorkspaceId: string | null | undefined) => Promise<{ projectId: string; path: string } | null>;
  /** Whether the host can start another directory workspace on the same root (`features.workspaceMultiplicity`). */
  multiplicity: () => Promise<boolean>;
  /** The agent config a report agent starts with. */
  provider: () => Promise<unknown>;
  /** Follow the new workspace (waits for its new agent). */
  track: (workspaceId: string) => Promise<unknown>;
  /** The host's Paseo handle, when one is known. */
  paseo: () => Promise<ReportPaseo | null>;
  /** The plugin's own store for the records (it must validate with `reportsFileSchema`). */
  store?: ReportStore;
  /** Reads one of the plugin's questions (what `questionsChanged` gets) in these terms; default: it already is one. */
  question?: (q: Q) => ReportQuestion;
  now?: () => number;
};

/** The report agent's title: "Report a Follow-up bug", "Follow-up feature request", "Follow-up feedback". */
export const agentTitleFor = (name: string, kind: ReportKind) => kind === "bug" ? `Report a ${name} bug` : kind === "feature" ? `${name} feature request` : `${name} feedback`;

/**
 * What a report agent starts with. The words name the tool so the agent takes it from there. `subject`: the report is
 * about one of the plugin's things (a workspace), passed on every call as `param`. `session`: it runs in a report
 * workspace of its own, where the developer isn't watching, so it asks through `askTool`.
 */
export function reportPrompt(
  o: { name: string; toolName: string; askTool?: string; subject?: { param: string; noun: string } },
  kind: ReportKind, text: string, error?: string | null, subjectId?: string | null, s: { session?: boolean; local?: boolean } = {},
): string {
  const what = kind === "bug" ? "a bug" : kind === "feature" ? "a feature request" : "feedback";
  const about = subjectId && o.subject ? o.subject : null;
  const lines = [
    `Report ${what} about ${o.name} for me: ${text.trim() || "(I'll describe it when you ask.)"}`,
    ...(error ? [``, `The error I saw: ${error.trim()}`] : []),
    ``,
    ...(about ? [`It's about the ${o.name} ${about.noun} ${subjectId}. Pass ${about.param}="${subjectId}" on every ${o.toolName} call: the first reply gives you ${o.name}'s view of it to diagnose with. That view stays local; the public issue gets only its structural rows.`, ``] : []),
    `Use the ${o.toolName} tool (call it with kind="${kind}"${about ? `, ${about.param}="${subjectId}"` : ""} and a one-line summary first; it returns the steps). ${s.local
      ? (s.session
        ? `${o.name} opened this workspace for this one report and I'm not watching this chat: ask me anything with ${o.askTool}. It goes to my own workspace on this machine, not GitHub, so no confirm is needed. Once it's delivered, stop; ${o.name} archives this workspace.`
        : "It goes to my own workspace on this machine, not GitHub. Ask me for anything it needs.")
      : s.session
        ? `${o.name} opened this workspace for this one report and I'm not watching this chat: ask me anything with ${o.askTool}, show me the exact issue the same way, and file it only after my yes. When it's filed or I say no, stop; ${o.name} archives this workspace.`
        : "Ask me for anything it needs, and show me the exact issue before filing it."}`,
  ];
  return lines.join("\n");
}

/** The default store: one JSON file, read on each use, written whole (temp file, then rename). */
export function reportsFileStore(path: string): ReportStore {
  let tail: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<ReportsFile> => {
    try { return reportsFileSchema.parse(JSON.parse(await readFile(path, "utf8"))); } catch { return { reports: [] }; }
  };
  return {
    read: () => tail.then(read, read),
    mutate<R>(fn: (file: ReportsFile) => R): Promise<R> {
      const next = tail.then(async () => {
        const before = await read();
        const draft = structuredClone(before);
        const out = fn(draft);
        if (JSON.stringify(draft) !== JSON.stringify(before)) {
          const value = reportsFileSchema.parse(draft);
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          const temporary = `${path}.${randomUUID()}`;
          try {
            await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
            await rename(temporary, path);
          } finally { await unlink(temporary).catch(() => undefined); }
        }
        return out;
      });
      tail = next.catch(() => undefined);
      return next;
    },
  };
}

export class ReportSessions<Q = ReportQuestion> {
  /** The records (public for tests' cleanup). */
  readonly store: ReportStore;
  private o: ReportSessionOptions<Q>;
  private now: () => number;
  /** Set by the worker: look at the questions again after `ms` (a dismissal still inside Undo's window). */
  later: ((ms: number) => void) | null = null;

  constructor(o: ReportSessionOptions<Q>) {
    this.o = o;
    this.store = o.store ?? reportsFileStore(join(o.dataDir, "reports.json"));
    this.now = o.now ?? Date.now;
  }

  /** Waits for writes in flight (stop, tests). */
  async flush(): Promise<void> { await this.store.mutate(() => undefined); }

  /** Opens the report's workspace and starts its agent; refuses up front when there's no place for it. */
  async start(input: ReportSendInput): Promise<ReportSendResult> {
    const { kind, text, error, fromWorkspaceId, subjectId } = input;
    const project = await this.o.project(fromWorkspaceId);
    if (!project) throw new Error("That workspace has no project to open a report workspace in. Use Open on GitHub instead.");
    if (!await this.o.multiplicity()) throw new Error("This Paseo can't start another workspace in the same project folder. Use Open on GitHub instead.");
    const paseo = await this.o.paseo();
    if (!paseo) throw new Error("Paseo isn't reachable right now. Try again in a moment.");
    const title = this.o.title(kind, text, error);
    const config = await this.o.provider();
    const workspace = await paseo.workspaces.create({ title, source: { kind: "directory", path: project.path, projectId: project.projectId } });
    // An agent that can't start (a disabled provider) or a workspace the plugin can't follow would leave an empty
    // workspace behind, and each retry another: archive it again and show the error, so the sheet keeps the text.
    const undo = async (e: unknown): Promise<never> => { await paseo.workspaces.archive(workspace.id).catch(() => undefined); throw e; };
    const agent = await workspace.agents.create({ config, title: agentTitleFor(this.o.name, kind), prompt: this.o.prompt(kind, text, error ?? null, subjectId ?? null) }).catch(undo);
    await this.o.track(workspace.id).catch(undo);
    const id = randomUUID();
    const at = new Date(this.now()).toISOString();
    await this.store.mutate(f => {
      f.reports = [...f.reports.filter(r => this.now() - Date.parse(r.startedAt) < KEEP_MS).slice(-(KEEP - 1)),
        { id, kind, title, workspaceId: workspace.id, agentId: agent.id, subjectId: subjectId ?? null, state: "open", url: null, issueTitle: null, reason: null, where: null, startedAt: at, endedAt: null, archivedAt: null, seenAt: null }];
    });
    return { reportId: id, agentId: agent.id, workspaceId: workspace.id, title };
  }

  private async open(agentId: string) { return (await this.store.read()).reports.find(r => r.agentId === agentId && r.state === "open") ?? null; }

  /** The Reporter's `session.of`: the agent of an open report asks through the question tool. */
  async sessionOf(agentId: string): Promise<{ askTool: string } | null> {
    return await this.open(agentId) ? { askTool: this.o.askTool } : null;
  }

  /** The Reporter's `session.end`: keeps the outcome; the workspace is archived when the agent's turn ends. */
  async end(agentId: string, outcome: ReportOutcome): Promise<void> {
    const at = new Date(this.now()).toISOString();
    await this.store.mutate(f => {
      const r = f.reports.find(x => x.agentId === agentId && x.state === "open");
      if (!r) return;
      r.state = outcome.state; r.endedAt = at;
      if ("url" in outcome) { r.url = outcome.url; r.issueTitle = outcome.title || null; }
      if (outcome.state === "delivered") { r.where = outcome.where; r.issueTitle = outcome.title || null; }
      if (outcome.state === "failed") r.reason = outcome.reason;
    });
  }

  /** The agent's turn ended: an ended report's workspace is archived now, once. */
  async turnEnded(agentId: string): Promise<void> {
    const r = (await this.store.read()).reports.find(x => x.agentId === agentId && x.state !== "open" && !x.archivedAt);
    if (r) await this.archive(r.id, r.workspaceId);
  }

  /**
   * The plugin's questions changed: an open report whose agent's question the developer dismissed, with none of its
   * questions open again, is "Don't file it": cancelled and archived now; the agent is waiting on that question, so
   * it needs no turn to hear it. Inside Undo's window it looks again once the window has passed (`later`).
   */
  async questionsChanged(workspaces: readonly { id: string; questions?: readonly Q[] }[]): Promise<void> {
    const read = this.o.question ?? ((q: Q) => q as unknown as ReportQuestion);
    const open = (await this.store.read()).reports.filter(r => r.state === "open");
    for (const r of open) {
      const mine = workspaces.find(w => w.id === r.workspaceId)?.questions?.map(read).filter(q => q.askedBy === r.agentId) ?? [];
      if (!mine.length || mine.some(q => q.open)) continue;
      // Only the latest closed question speaks: a dismissed one the developer answered after doesn't cancel.
      const latest = mine.filter(q => q.closedAt).sort((a, b) => Date.parse(a.closedAt!) - Date.parse(b.closedAt!)).at(-1);
      if (!latest || !latest.dismissed) continue;
      const wait = Date.parse(latest.closedAt!) + DISMISS_GRACE_MS - this.now();
      if (wait > 0) { this.later?.(wait); continue; }
      await this.end(r.agentId, { state: "cancelled" });
      await this.turnEnded(r.agentId);
    }
  }

  /** At worker start: archives what a stop between an end and its turn end left. */
  async sweep(): Promise<void> {
    for (const r of (await this.store.read()).reports) if (r.state !== "open" && !r.archivedAt) await this.archive(r.id, r.workspaceId);
  }

  private async archive(id: string, workspaceId: string) {
    const paseo = await this.o.paseo();
    if (!paseo) return;
    // Marked first, so two turn ends never archive twice; a failed archive is logged and left for the developer.
    await this.store.mutate(f => { const r = f.reports.find(x => x.id === id); if (r) r.archivedAt = new Date(this.now()).toISOString(); });
    await paseo.workspaces.archive(workspaceId).catch((e: unknown) => console.warn(`[${this.o.name.toLowerCase()}] report workspace archive failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Outcomes the developer hasn't been shown yet (the sheet's toast), oldest first. */
  async outcomes(): Promise<ReportRecord[]> {
    return (await this.store.read()).reports.filter(r => r.state !== "open" && !r.seenAt && r.endedAt && this.now() - Date.parse(r.endedAt) < SHOW_MS);
  }
  /** Reports still being worked on, for the sheet to know whether to look again. */
  async openCount(): Promise<number> { return (await this.store.read()).reports.filter(r => r.state === "open").length; }

  async seen(ids: readonly string[]): Promise<void> {
    const at = new Date(this.now()).toISOString();
    await this.store.mutate(f => { for (const r of f.reports) if (ids.includes(r.id) && !r.seenAt) r.seenAt = at; });
  }
}
