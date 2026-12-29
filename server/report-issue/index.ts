// Vendored from paseo-plugin-kit v0.5.1-beta.7 (report-issue/index.ts). Do not edit; change the kit and run `paseo-kit vendor report-issue <dir>`.
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { extname } from "node:path";
import { z } from "zod";
import { Redactor, looksSecret, type RedactionContext, type Replacement } from "./redact.ts";
import { FIELD_HELP, RECOMMENDED, REPORT_KINDS, REQUIRED, labelsFor, missingFields, newIssueUrl, plainTitle, renderBody, renderDiagnostics, slug, type Diagnostics, type DiagnosticsSection, type ReportFields, type ReportKind } from "./render.ts";
import { ASSETS_REPO, ReportAuthError, ReportRefusedError, addComment, assetPaths, createIssue, existingIssue, findDuplicates, ownRecentComments, ownRecentIssues, publicRepos, reportMarker, uploadAssets, whoAmI, type Duplicate, type Filed, type ReportGithub } from "./github.ts";

/**
 * Report an issue: a plugin-agnostic module that lets an agent file a bug, feature request or feedback about a plugin
 * in the plugin's GitHub repository, carefully: interview, inspect, dry-run, show the exact issue, file only after the
 * developer's yes. Nothing here imports the host plugin; everything comes through `ReportPluginConfig`, so the folder
 * can move into its own package unchanged.
 *
 * Context cost (invariant `report-issue-costs-no-standing-context`): the tool's description is one short line. The
 * procedure, template, redaction notes and screenshot-consent steps come back in the first call's reply, so they cost
 * context only while someone is reporting. Nothing is added to hooks, instructions or session start.
 *
 * Calls:
 *   1. { kind, summary }                -> the procedure and the fields this kind needs.
 *   2. { kind, title, ...fields }         -> missing fields (refused), or the dry run: the exact issue, likely
 *                                          duplicates, what was redacted, screenshot consent, and a planId.
 *   3. { confirm: true, planId, screenshot_consent } -> files it (or comments on comment_on) and returns the link;
 *                                          without GitHub auth, a prefilled new-issue link and the markdown to paste.
 */
export type ReportPluginConfig = {
  /** Shown in the issue and the procedure: "Follow-up". */
  name: string;
  /** Where issues go: "owner/repo". */
  repo: string;
  /** The tool's full name agents see (e.g. "follow_report_issue"), for the procedure's wording. */
  toolName: string;
  /** Folder in the reporter's assets repository: "follow-up". */
  assetsFolder: string;
  /** The reporter's GitHub, with their own auth. */
  github: ReportGithub;
  /** The plugin's diagnostics (versions, settings, counts, health), already free of tokens. Redacted again here. */
  diagnostics: () => Promise<Diagnostics>;
  /**
   * What to redact: repository names and titles the plugin knows. Hostname and home are added here. Throw when they
   * can't be read: then nothing is planned, filed or linked (invariant `no-report-without-the-names-to-hide`).
   */
  redaction?: () => Promise<RedactionContext>;
  /**
   * Optional: what the report is about (a workspace, a document), passed by the agent as `param` (e.g. "workspace_id").
   * `read(id)`: `local` goes only to the reporting agent, to diagnose with; `section` (structural rows: states, counts,
   * timings, codes) is the only part that reaches the issue, redacted again; `privateTitles` join this report's
   * redaction list. Null: no such subject.
   */
  subject?: { param: string; read: (id: string) => Promise<{ local: Record<string, unknown>; section: DiagnosticsSection; privateTitles?: readonly string[] } | null> };
  /**
   * Optional: callers that report from a place of their own, opened for this one report (Follow-up: a report
   * workspace). The developer isn't watching that chat, so `of(caller)` names the tool that reaches them (a question
   * card) and the procedure asks only through it; `end(caller, outcome)` runs once the report is filed, cancelled or
   * failed, so the plugin can show the outcome and close the place. Null: an ordinary caller, nothing changes.
   */
  session?: { of: (caller: string) => Promise<{ askTool: string } | null>; end: (caller: string, outcome: ReportOutcome) => Promise<void> };
  /**
   * Optional: a destination on this machine instead of GitHub (Follow-up: one of the developer's workspaces). `target()`
   * names it, read on every call (null: GitHub as usual). With one set, a report keeps its interview but skips what
   * exists only because GitHub is public (redaction, the dry run, confirm, screenshot consent): once the required
   * fields are in, `deliver` gets the full local record and the reply says where it went. The plugin does the
   * delivering and decides what a repeat is (`fingerprint`: the same kind and title). `destination: "github"` on the
   * call still files on GitHub. Nothing about workspaces is known here.
   */
  local?: { target: () => Promise<{ label: string } | null>; deliver: (report: LocalReport) => Promise<LocalDelivery> };
  /** Reads a screenshot (tests inject one). */
  readFile?: (path: string) => Promise<Buffer>;
  now?: () => number;
};

/** How a report session ended: filed (the issue or comment's link; a prefilled link when there was no GitHub sign-in), delivered to the local destination, cancelled or failed. */
export type ReportOutcome = { state: "filed"; url: string; title: string } | { state: "link"; url: string; title: string } | { state: "delivered"; where: string; title: string } | { state: "cancelled" } | { state: "failed"; reason: string };

/**
 * What a local destination receives: everything the report knows, unredacted, since it never leaves the machine.
 * `fingerprint` is the same for the same kind and title (case and spacing aside), so a repeat can add an occurrence.
 */
export type LocalReport = {
  caller: string; kind: ReportKind; title: string; fields: ReportFields; fingerprint: string;
  diagnostics: Diagnostics;
  subject: { id: string; local: Record<string, unknown>; section: DiagnosticsSection } | null;
  screenshots: { path: string; description: string }[];
};
/** Where a local report went: the destination's words, the plugin's id for it, and whether it was a repeat. */
export type LocalDelivery = { where: string; id: string; repeat: boolean; occurrences?: number };

export const MAX_DESCRIPTION = 150;
/** The tool's one-line description: the only standing context this feature costs. */
export const reportToolDescription = (plugin: string) => `Report a bug, feature request or feedback about ${plugin}. Call with kind+summary first; the reply has the procedure and where it goes.`;

const kind = z.enum(REPORT_KINDS);
const text = (max: number) => z.string().trim().max(max);
/** Everything the issue says. One object in the tool's schema, so the schema stays small; the first reply lists the keys. */
export const reportFieldsSchema = z.strictObject({
  title: text(120).optional(),
  what_happened: text(4000).optional(),
  steps: z.union([z.array(text(500)).max(30), text(6000)]).optional(),
  expected: text(2000).optional(),
  actual: text(4000).optional(),
  problem: text(4000).optional(),
  proposal: text(4000).optional(),
  alternatives: text(2000).optional(),
  feedback: text(4000).optional(),
  context: text(2000).optional(),
  workaround: text(2000).optional(),
  findings: text(6000).optional(),
  screenshots: z.array(z.strictObject({ path: z.string().trim().min(1).max(1000), description: text(300).min(1) })).max(6).optional(),
  comment_on: z.number().int().positive().optional(),
  allow_names: z.array(text(200).min(1)).max(20).optional(),
});
export const reportInputSchema = z.strictObject({
  kind: kind.optional(),
  summary: text(500).optional(),
  fields: reportFieldsSchema.optional(),
  planId: z.string().trim().min(1).max(200).optional(),
  confirm: z.boolean().optional(),
  screenshot_consent: z.boolean().optional(),
  /** A report session only: the developer said not to file it, or it can't be filed. */
  end: z.enum(["cancelled", "failed"]).optional(),
  reason: text(500).optional(),
  /** Where it goes when the plugin has a local destination set: there (the default) or GitHub, only when the developer asks. */
  destination: z.enum(["local", "github"]).optional(),
});
const subjectId = z.string().trim().min(1).max(200);
export type ReportInput = z.infer<typeof reportInputSchema>;

/** The tool's JSON schema, for MCP registration (kept beside the zod one; a test checks they agree). */
export const reportToolProperties = {
  kind: { type: "string", enum: [...REPORT_KINDS] },
  summary: { type: "string" },
  fields: { type: "object" },
  planId: { type: "string" },
  confirm: { type: "boolean" },
  screenshot_consent: { type: "boolean" },
  end: { type: "string", enum: ["cancelled", "failed"] },
  reason: { type: "string" },
  destination: { type: "string", enum: ["local", "github"] },
} as const;
/** The tool's properties with the subject's parameter, for a plugin that has one. */
export const reportToolPropertiesFor = (subjectParam?: string) => subjectParam ? { ...reportToolProperties, [subjectParam]: { type: "string" } } : reportToolProperties;

const IMAGE = new Map([[".png", "png"], [".jpg", "jpg"], [".jpeg", "jpg"], [".gif", "gif"], [".webp", "webp"]]);
const MAX_IMAGE = 10 * 1024 * 1024;
const PLAN_TTL = 20 * 60_000;
/** How far back the same report counts as already filed (invariant `a-report-files-once`). */
const RECENT = 24 * 3_600_000;
const FIELDS: (keyof ReportFields)[] = ["title", "what_happened", "steps", "expected", "actual", "problem", "proposal", "alternatives", "feedback", "context", "workaround", "findings"];

type Subject = { id: string; local: Record<string, unknown>; section: DiagnosticsSection; privateTitles?: readonly string[] };

type Plan = {
  id: string; caller: string; expiresAt: number;
  kind: ReportKind; title: string; labels: string[]; fields: ReportFields; diagnostics: string;
  screenshots: { path: string; description: string; ext: string }[];
  comment: { number: number; url: string } | null;
  assetFolder: string;
  assetPaths: string[];
  /** Same kind, title, fields and target -> same fingerprint, across dry runs. Ends the filed body as a hidden marker. */
  fingerprint: string;
};

/** What the same report already filed is checked against: the worker's own record, then GitHub's REST list. */
type Seen = { found: Filed | null; known: boolean };
const recordKey = (p: { title: string; fingerprint: string; comment: { number: number } | null }) => p.comment ? `comment:${p.comment.number}:${p.fingerprint}` : `issue:${p.title.trim().toLowerCase()}`;
const withMarker = (body: string, fingerprint: string) => `${body}\n${reportMarker(fingerprint)}\n`;

/** Why a read failed, in one line without its full stop. */
const reason = (error: unknown) => String(error instanceof Error ? error.message : error ?? "").replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 300) || "no answer";
/** The names to hide. No hook: the plugin has none. A hook that fails or answers nothing: no report, since nobody knows what to hide. */
async function namesToHide(c: Pick<ReportPluginConfig, "name" | "redaction">): Promise<RedactionContext> {
  if (!c.redaction) return {};
  let why = "no answer";
  try { const names = await c.redaction(); if (names) return names; } catch (error) { why = reason(error); }
  throw new Error(`${c.name} couldn't read which names to hide, so nothing was filed: ${why}`);
}

export class Reporter {
  private plans = new Map<string, Plan>();
  /** What this worker filed, by `recordKey`: a repeat is caught even before GitHub lists it. */
  private filed = new Map<string, Filed>();
  /** Reports whose last post failed with no answer and no way to check: never posted again until GitHub can be read. */
  private uncertain = new Set<string>();
  private visibility = new Map<string, { public: boolean; at: number }>();
  private now: () => number;
  private c: ReportPluginConfig;
  constructor(c: ReportPluginConfig) { this.c = c; this.now = c.now ?? Date.now; }

  /** One tool call. `caller` is the agent, from the host (never an argument): a plan runs only for the agent that made it. */
  async run(caller: string, raw: unknown): Promise<Record<string, unknown>> {
    const param = this.c.subject?.param;
    const { [param ?? "\0"]: rawSubject, ...rest } = (raw ?? {}) as Record<string, unknown>;
    const parsed = reportInputSchema.safeParse(param ? rest : raw ?? {});
    if (!parsed.success) throw new Error(`${this.c.toolName}: ${parsed.error.issues.map(i => `${i.path.join(".") || "arguments"} ${i.message}`).join("; ")}`);
    const a = parsed.data;
    const sid = param && rawSubject !== undefined ? subjectId.safeParse(rawSubject) : null;
    if (sid && !sid.success) throw new Error(`${this.c.toolName}: ${param} must be an id.`);
    if (a.end) return this.end(caller, a.end, a.reason);
    if (a.confirm) return this.withEnd(caller, await this.confirm(caller, a));
    if (!a.kind) throw new Error(`${this.c.toolName}: give kind (bug, feature or feedback) and a one-line summary first.`);
    const local = await this.localTarget(a.destination);
    const about = sid?.success ? await this.subject(sid.data) : null;
    const session = await this.c.session?.of(caller) ?? null;
    if (!a.fields || !Object.keys(a.fields).length) return local ? this.localProcedure(local, a.kind, a.summary, about, session) : this.procedure(a.kind, a.summary, about, session);
    if (local) return this.deliver(caller, local, a.kind, a.fields, about, session);
    return this.dryRun(caller, a.kind, a.fields, about, session);
  }

  /** The local destination this call goes to, or null for GitHub (none set, or destination="github"). */
  private async localTarget(destination?: "local" | "github") {
    if (destination === "github") return null;
    const target = await this.c.local?.target() ?? null;
    if (!target && destination === "local") throw new Error(`${this.c.toolName}: ${this.c.name} has no local destination set, so reports go to GitHub. Leave destination out.`);
    return target;
  }

  /** Call 1 with a local destination: the interview, then one call that delivers. No GitHub, no redaction, no confirm. */
  private localProcedure(target: { label: string }, k: ReportKind, summary?: string, about: Subject | null = null, session: { askTool: string } | null = null) {
    const t = this.c.toolName;
    const ask = session?.askTool;
    const fields = (list: readonly (keyof ReportFields)[]) => Object.fromEntries(list.map(f => [f, FIELD_HELP[f]]));
    const sub = about ? `, ${this.c.subject!.param}="${about.id}"` : "";
    return {
      stage: "procedure", destination: "local", deliversTo: target.label,
      plugin: this.c.name, kind: k, ...(summary ? { summary } : {}),
      howToCall: `${t}({ kind: "${k}"${sub}, fields: { ${REQUIRED[k].join(", ")}, … } }); the keys below go inside fields.`,
      required: fields(REQUIRED[k]),
      recommended: fields(RECOMMENDED[k]),
      optional: { screenshots: "[{path, description}]: local image files, passed on as paths" },
      procedure: [
        `This report goes to ${target.label} on this machine, not to GitHub: nothing leaves the machine, so there is nothing to redact and no confirm step.`,
        ask
          ? `1. The developer isn't watching this chat. Ask with ${ask} (one question each) for anything required above that you don't already know; use their words.`
          : `1. Get anything required above that you don't already know (from the developer, in one short message, if you must); use their words, don't invent steps or results.`,
        `2. Inspect or reproduce it yourself where you can (${this.c.name}'s read tools, its state and logs) and put what you found in findings.`,
        `3. Call ${t} with kind and fields: { …every key above }. It is delivered at once with ${this.c.name}'s full local record (versions, state, logs${about ? ", this subject" : ""}); the reply says where.`,
        ask ? `4. Then stop: ${this.c.name} tells the developer and archives this workspace.` : `4. Tell the developer it was delivered, in one line.`,
        `Only if the developer asks for GitHub: add destination="github" to every call; that path redacts and asks before filing.`,
      ],
      ...(about ? { subject: { id: about.id, local: about.local, note: `Pass ${this.c.subject!.param}="${about.id}" on every call; its local view travels with the report.` } } : {}),
      next: `${ask ? `Ask the developer with ${ask} for what's missing` : "Get what's missing"}, then call ${t} with kind="${k}"${sub} and fields.`,
    };
  }

  /** Call 2 with a local destination: refuse with what's missing, or hand the plugin the full record. */
  private async deliver(caller: string, target: { label: string }, k: ReportKind, a: z.infer<typeof reportFieldsSchema>, about: Subject | null, session: { askTool: string } | null) {
    const t = this.c.toolName;
    const fields: ReportFields = Object.fromEntries(FIELDS.filter(f => a[f] !== undefined).map(f => [f, a[f]]));
    const missing = missingFields(k, fields);
    if (missing.required.length) {
      return { stage: "missing", kind: k, missing: missing.required, help: Object.fromEntries(missing.required.map(f => [f, FIELD_HELP[f]])), next: `Get ${missing.required.join(", ")}, then call ${t} again with kind and every field in fields. Nothing was delivered.` };
    }
    const title = String(fields.title).trim().slice(0, 120);
    const diagnostics = await this.c.diagnostics().catch((error: unknown): Diagnostics => ({ sections: [{ title: "Diagnostics", level: "versions", rows: [["Error", `couldn't collect: ${error instanceof Error ? error.message : String(error)}`]] }] }));
    const fingerprint = localFingerprint(k, title);
    let got: LocalDelivery;
    try {
      got = await this.c.local!.deliver({
        caller, kind: k, title, fields: { ...fields, title }, fingerprint, diagnostics,
        subject: about ? { id: about.id, local: about.local, section: about.section } : null,
        screenshots: (a.screenshots ?? []).map(s => ({ path: s.path, description: s.description })),
      });
    } catch (error) {
      throw new Error(`${t}: couldn't deliver it to ${target.label}: ${error instanceof Error ? error.message : String(error)}. Nothing was delivered; try again, or, if the developer wants it there, use destination="github".`);
    }
    const out = {
      delivered: true, destination: "local", where: got.where, id: got.id, title, repeat: got.repeat, ...(got.occurrences ? { occurrences: got.occurrences } : {}),
      next: got.repeat ? `It was already there: added as another occurrence (${got.occurrences ?? "another"}) to ${got.where}. Tell the developer in one line.` : `Delivered to ${got.where}. Tell the developer in one line.`,
    };
    if (!session) return out;
    await this.c.session!.end(caller, { state: "delivered", where: got.where, title });
    return { ...out, next: `${this.c.name} tells the developer and archives this workspace. Stop here; say nothing more.` };
  }

  /** A report session's way out without filing: the developer said no, or it can't be filed. Posts nothing. */
  private async end(caller: string, how: "cancelled" | "failed", reason?: string) {
    const t = this.c.toolName;
    if (!await this.c.session?.of(caller)) throw new Error(`${t}: end is only for a report agent in a workspace ${this.c.name} opened for the report. Just tell the developer.`);
    await this.c.session!.end(caller, how === "failed" ? { state: "failed", reason: reason?.trim() || "The report couldn't be filed." } : { state: "cancelled" });
    return { ended: how, next: `Nothing was filed. ${this.c.name} tells the developer and archives this workspace; stop here.` };
  }

  /** After a confirm in a report session: the plugin learns the outcome once, and the agent stops. */
  private async withEnd(caller: string, out: Record<string, unknown>) {
    const session = await this.c.session?.of(caller);
    if (!session || typeof out.url !== "string") return out;
    const title = typeof out.title === "string" ? out.title : "";
    await this.c.session!.end(caller, out.filed === false && !out.alreadyFiled ? { state: "link", url: out.url, title } : { state: "filed", url: out.url, title });
    return { ...out, next: `${this.c.name} shows the developer the link and archives this workspace. Stop here; say nothing more.` };
  }

  private async subject(id: string) {
    const got = await this.c.subject!.read(id).catch((error: unknown) => { throw new Error(`${this.c.toolName}: couldn't read ${this.c.subject!.param}=${id}, so nothing was filed: ${reason(error)}`); });
    if (!got) throw new Error(`${this.c.toolName}: ${this.c.name} knows nothing as ${this.c.subject!.param}=${id}. Check the id, or leave ${this.c.subject!.param} out to report without it.`);
    return { id, ...got };
  }

  /** Call 1: the whole procedure, only now that someone is reporting. */
  procedure(k: ReportKind, summary?: string, about: Subject | null = null, session: { askTool: string } | null = null) {
    const t = this.c.toolName;
    const ask = session?.askTool;
    const fields = (list: readonly (keyof ReportFields)[]) => Object.fromEntries(list.map(f => [f, FIELD_HELP[f]]));
    return {
      stage: "procedure",
      plugin: this.c.name, repo: this.c.repo, kind: k, ...(summary ? { summary } : {}),
      howToCall: `${this.c.toolName}({ kind: "${k}", fields: { ${REQUIRED[k].join(", ")}, … } }); the keys below go inside fields.`,
      required: fields(REQUIRED[k]),
      recommended: fields(RECOMMENDED[k]),
      optional: { screenshots: "[{path, description}]: local image files the developer gives you (png, jpg, gif, webp; up to 6). describe each in words: the words go in the issue either way", comment_on: "an existing issue number from the duplicates, to add these details there instead", allow_names: "names the developer chose to keep (a repository, a title) that would otherwise be replaced" },
      procedure: ask ? [
        `The developer isn't watching this chat: ${this.c.name} opened this workspace for this one report. Ask them anything only with ${ask} (one question each, lettered options when you can, a recommendation); its answer comes back as a message. Never wait for a reply in the chat.`,
        `1. Ask with ${ask} for anything required above that you don't already know. Use their words; don't invent steps or results.`,
        `2. Inspect or reproduce it yourself where you can (${this.c.name}'s read tools, its state and logs) and put what you found in findings.`,
        `3. Call ${t} again with kind and fields: { …every key above }. The reply is a dry run with the exact issue and an \`ask\`: pass it to ${ask} as it is.`,
        `4. File it: call ${t} with confirm=true and the planId. Change it: apply their words and dry-run again (a new ask). Don't file it: call ${t} with end="cancelled".`,
        `5. If it can't be filed (GitHub keeps refusing, you can't get what's required), call ${t} with end="failed" and a one-line reason.`,
        `6. After filing or ending, stop: ${this.c.name} shows the developer the outcome and archives this workspace.`,
      ] : [
        `1. Interview the developer for anything required above that you don't already know, in one short message. Use their words; don't invent steps or results.`,
        `2. Inspect or reproduce it yourself where you can (${this.c.name}'s read tools, its state and logs, trying the steps) and put what you found in findings.`,
        `3. Screenshots: ask if they have any. Take local paths, describe each one, and look at each image yourself: point out anything that looks private (repository or company names, hostnames, Slack or email text, people) before going on.`,
        `4. Call ${t} again with kind and fields: { …every key above }. The reply is a dry run: the exact title, labels and body, likely duplicates, what was redacted, and a planId. ${this.c.name} adds versions, environment and recent errors itself and removes tokens, emails, hostnames, home paths and private repository names and PR titles.`,
        `5. Show the developer the title, labels and body exactly as returned, the duplicates and the redaction summary. If a duplicate matches, offer to add these details to it instead (comment_on). Fix anything they want changed and dry-run again.`,
        `6. Screenshots become public: tell them exactly which files and where (the dry run says), ask them to check the images for private information, and ask yes or no for this report.`,
        `7. Only after an explicit yes to filing: call ${t} with confirm=true, the planId, and screenshot_consent=true or false. Never file without that yes; ${this.c.repo} is public.`,
        `8. Give them the link. If the images weren't uploaded, ask them to drag them into the issue at that link.`,
      ],
      ...(about ? { subject: {
        id: about.id,
        local: about.local,
        issueGets: about.section.rows,
        note: `local is for you to diagnose with and stays on this machine. ${this.c.repo} is public: never copy names, titles or text from local into the fields. The issue gets only the issueGets rows (for a bug), added and redacted by ${t}. Pass ${this.c.subject!.param}="${about.id}" on every call.`,
      } } : {}),
      next: `${ask ? `Ask the developer with ${ask} for what's missing` : "Interview the developer"}, then call ${t} with kind="${k}"${about ? `, ${this.c.subject!.param}="${about.id}"` : ""} and fields.`,
    };
  }

  /** The same report filed recently: this worker's record first, then the reporter's own issues or comments (REST). */
  private async seen(p: { title: string; fingerprint: string; comment: { number: number } | null }, login: string | null): Promise<Seen> {
    const since = new Date(this.now() - RECENT).toISOString();
    for (const [key, f] of this.filed) if (Date.parse(f.at) < Date.parse(since)) this.filed.delete(key);
    const mine = this.filed.get(recordKey(p));
    if (mine) return { found: mine, known: true };
    if (!login) return { found: null, known: false };
    const list = p.comment
      ? await ownRecentComments(this.c.github, this.c.repo, p.comment.number, login, since, p.fingerprint)
      : await ownRecentIssues(this.c.github, this.c.repo, login, since, { title: p.title, fingerprint: p.fingerprint });
    return list ? { found: list[0] ?? null, known: true } : { found: null, known: false };
  }

  private async redactor(allow: string[], extraTitles: readonly string[] = []): Promise<Redactor> {
    const base = await namesToHide(this.c);
    const candidates = [...new Set([...(base.privateRepos ?? []), ...(base.publicRepos ?? [])])].filter(r => r.toLowerCase() !== this.c.repo.toLowerCase());
    const pub = await publicRepos(this.c.github, candidates, this.visibility, this.now()).catch(() => new Set<string>());
    const host = hostname();
    return new Redactor({
      ...base,
      privateTitles: [...(base.privateTitles ?? []), ...extraTitles],
      hostnames: [...(base.hostnames ?? []), host],
      home: base.home ?? homedir(),
      privateRepos: candidates.filter(r => !pub.has(r.toLowerCase())),
      publicRepos: [this.c.repo, ...candidates.filter(r => pub.has(r.toLowerCase()))],
      allow: [...(base.allow ?? []), ...allow],
    });
  }

  private async diagnostics(k: ReportKind, r: Redactor, extra: DiagnosticsSection | null = null): Promise<string> {
    const got = await this.c.diagnostics().catch((error: unknown): Diagnostics => ({ sections: [{ title: "Diagnostics", level: "versions", rows: [["Error", `couldn't collect: ${error instanceof Error ? error.message : String(error)}`]] }] }));
    const d: Diagnostics = extra ? { ...got, sections: [...got.sections, extra] } : got;
    const clean: Diagnostics = { sections: d.sections.map(s => ({ ...s, title: r.text(s.title), rows: s.rows.map(([a, b]) => [r.text(a), r.text(b)] as [string, string]) })), logs: d.logs?.map(l => r.text(l)) };
    return renderDiagnostics(k, clean, { plugin: this.c.name });
  }

  private async screenshots(list: { path: string; description: string }[]) {
    const out: Plan["screenshots"] = [];
    const problems: string[] = [];
    for (const s of list) {
      const ext = IMAGE.get(extname(s.path).toLowerCase());
      if (!ext) { problems.push(`${s.path}: not an image (png, jpg, gif or webp)`); continue; }
      const info = await stat(s.path).catch(() => null);
      if (!this.c.readFile && !info?.isFile()) { problems.push(`${s.path}: no such file`); continue; }
      if (info && info.size > MAX_IMAGE) { problems.push(`${s.path}: larger than 10 MB`); continue; }
      out.push({ path: s.path, description: s.description, ext });
    }
    return { out, problems };
  }

  /** Call 2: refuse with what's missing, or plan the issue. Reads only (invariant `report-issue-files-only-after-confirm`). */
  private async dryRun(caller: string, k: ReportKind, a: z.infer<typeof reportFieldsSchema>, about: Subject | null = null, session: { askTool: string } | null = null) {
    const fields: ReportFields = Object.fromEntries(FIELDS.filter(f => a[f] !== undefined).map(f => [f, a[f]]));
    const missing = missingFields(k, fields);
    if (missing.required.length) {
      return { stage: "missing", kind: k, missing: missing.required, help: Object.fromEntries(missing.required.map(f => [f, FIELD_HELP[f]])), next: `Ask the developer for ${missing.required.join(", ")}, then call ${this.c.toolName} again with kind and every field in fields. Nothing was filed.` };
    }
    const r = await this.redactor(a.allow_names ?? [], about?.privateTitles ?? []);
    const clean = r.deep(fields);
    const title = r.text(fields.title).slice(0, 120);
    const shots = await this.screenshots(a.screenshots ?? []);
    if (shots.problems.length) throw new Error(`${this.c.toolName}: ${shots.problems.join("; ")}. Fix the paths or leave those screenshots out.`);
    const descriptions = shots.out.map(s => ({ ...s, description: r.text(s.description) }));
    const block = await this.diagnostics(k, r, about?.section ?? null);
    const comment = a.comment_on ? await existingIssue(this.c.github, this.c.repo, a.comment_on).catch((e: unknown) => { throw new Error(`${this.c.toolName}: ${e instanceof Error ? e.message : String(e)}`); }) : null;
    const duplicates: Duplicate[] = comment ? [] : await findDuplicates(this.c.github, this.c.repo, title).catch(() => []);
    const date = new Date(this.now()).toISOString().slice(0, 10);
    const paths = assetPaths(this.c.assetsFolder, date, slug(title), shots.out);
    const folder = `${this.c.assetsFolder}/${date}-${slug(title)}`;
    const labels = labelsFor(k);
    const fingerprint = createHash("sha256").update(JSON.stringify([k, title.toLowerCase(), clean, comment?.number ?? null])).digest("hex").slice(0, 12);
    const target = { title, fingerprint, comment };
    const earlier = (await this.seen(target, await whoAmI(this.c.github))).found;
    const body = withMarker(renderBody(k, clean, { plugin: this.c.name, diagnostics: block, screenshots: descriptions.map((s, i) => ({ description: s.description, url: `https://raw.githubusercontent.com/<you>/${ASSETS_REPO}/main/${paths[i]}` })), comment: !!comment }), fingerprint);
    if (looksSecret(body) || looksSecret(title)) throw new Error(`${this.c.toolName}: the issue still looks like it carries a secret after redaction. Remove it from the fields and try again.`);
    for (const [key, p] of this.plans) if (p.expiresAt <= this.now()) this.plans.delete(key);
    const plan: Plan = { id: randomUUID(), caller, expiresAt: this.now() + PLAN_TTL, kind: k, title, labels, fields: clean, diagnostics: block, screenshots: descriptions, comment: comment ? { number: comment.number, url: comment.url } : null, assetFolder: folder, assetPaths: paths, fingerprint };
    this.plans.set(plan.id, plan);
    const redacted = describe(r.summary());
    return {
      stage: "dry_run", dryRun: true, planId: plan.id, repo: this.c.repo,
      action: comment ? `comment on #${comment.number} (${comment.title})` : "create a new issue",
      title: comment ? null : title, labels: comment ? [] : labels, body,
      ...(missing.recommended.length ? { recommendedMissing: missing.recommended } : {}),
      ...(earlier ? { alreadyFiled: `${comment ? `This comment is already on #${comment.number}` : `You already filed this as #${earlier.number}`} (${earlier.at}): ${earlier.url}` } : {}),
      duplicates: duplicates.map(d => `#${d.number} "${d.title}" · ${d.state}${d.stateReason ? ` (${d.stateReason})` : ""} · ${d.comments} comment${d.comments === 1 ? "" : "s"} · ${d.url}`),
      redacted: redacted || "nothing",
      ...(descriptions.length ? { screenshots: {
        consent: "required",
        files: descriptions.map((s, i) => `${s.path} → ${paths[i]}`),
        where: `public repository <your GitHub login>/${ASSETS_REPO} (created with a short README if missing), folder ${folder}`,
        ask: "These images become public and can't be redacted like the text. Ask the developer to check them for repository or company names, hostnames, Slack or email text, or people, and to say yes or no to uploading them for this report.",
      } } : {}),
      ...(session && !earlier ? { ask: reportAsk(k, comment ? `a comment on #${comment.number}` : title, body, duplicates.length) } : {}),
      next: earlier ? `Don't file this again: it's already on GitHub (${earlier.url}). Give the developer that link${comment ? "" : `; to add new details, call ${this.c.toolName} again with comment_on=${earlier.number}`}.` : session ? `Ask the developer with ${session.askTool}, passing ask as it is${descriptions.length ? " (add to its background which images become public)" : ""}. A = confirm=true, planId=${plan.id}${descriptions.length ? ", screenshot_consent" : ""}; B = apply their note and dry-run again; C = end="cancelled". Within 20 minutes.` : `Show the developer the ${comment ? "comment" : "title, labels and body"} above exactly${duplicates.length ? ", the possible duplicates (offer comment_on)" : ""} and what was redacted. File only after an explicit yes: ${this.c.toolName} with confirm=true, planId=${plan.id}${descriptions.length ? ", screenshot_consent=true or false" : ""}, within 20 minutes.`,
    };
  }

  /** Call 3: file it. Screenshots upload only with screenshot_consent=true for this plan. */
  private async confirm(caller: string, a: ReportInput) {
    const t = this.c.toolName;
    if (!a.planId) throw new Error(`${t}: confirm needs the planId from the dry run. Call ${t} without confirm first.`);
    const plan = this.plans.get(a.planId);
    if (!plan || plan.expiresAt <= this.now()) throw new Error(`${t}: this plan expired or was already used. Run the dry run again.`);
    if (plan.caller !== caller) throw new Error(`${t}: this plan belongs to another agent. Run the dry run again.`);
    if (plan.screenshots.length && a.screenshot_consent === undefined) throw new Error(`${t}: this report has ${plan.screenshots.length} screenshot(s). Ask the developer whether they may become public, then confirm again with screenshot_consent=true or false.`);
    this.plans.delete(plan.id);
    const login = await whoAmI(this.c.github);
    if (!login) return this.fallback(plan, "No GitHub sign-in was found for this machine (gh auth login).");
    const key = recordKey(plan);
    const before = await this.seen(plan, login);
    if (before.found) return this.already(plan, before.found);
    if (!before.known && this.uncertain.has(key)) throw new Error(`${t}: an earlier try at this report got no answer from GitHub, and GitHub can't be read right now to check whether it went through. Nothing was posted now. Run the dry run again in a minute; it shows the ${plan.comment ? "comment" : "issue"} if it's there.`);
    this.uncertain.delete(key);
    let urls: (string | null)[] = plan.screenshots.map(() => null);
    let images: Record<string, unknown> | null = null;
    if (plan.screenshots.length) {
      if (!a.screenshot_consent) images = { uploaded: 0, reason: "The developer said no to uploading them." };
      else {
        try {
          const read = this.c.readFile ?? ((p: string) => readFile(p));
          const files = await Promise.all(plan.screenshots.map(async (s, i) => ({ path: plan.assetPaths[i], content: await read(s.path) })));
          const up = await uploadAssets(this.c.github, login, files, `${this.c.name}: screenshots for "${plan.title}"`);
          urls = up.urls;
          images = { uploaded: up.urls.length, folder: up.folderUrl, ...(up.created ? { createdRepository: `${login}/${ASSETS_REPO}` } : {}) };
        } catch (error) {
          images = { uploaded: 0, reason: `Upload failed: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
    }
    const body = withMarker(renderBody(plan.kind, plan.fields, { plugin: this.c.name, diagnostics: plan.diagnostics, screenshots: plan.screenshots.map((s, i) => ({ description: s.description, url: urls[i] })), comment: !!plan.comment }), plan.fingerprint);
    const done = (out: { number: number; url: string }, lost?: string) => {
      this.filed.set(key, { number: out.number, url: out.url, at: new Date(this.now()).toISOString() });
      const dragIn = plan.screenshots.length && !urls.every(Boolean);
      return {
        filed: true, action: plan.comment ? "commented" : "created", url: out.url, number: out.number, title: plan.title,
        ...(lost ? { note: `GitHub's answer was lost (${lost}), but the ${plan.comment ? "comment" : "issue"} is there.` } : {}),
        ...(images ? { screenshots: images } : {}),
        next: dragIn ? `Give the developer ${out.url} and ask them to drag the ${plan.screenshots.length} screenshot(s) into ${plan.comment ? "a comment there" : "the issue"} (the body describes each one).` : `Give the developer the link: ${out.url}`,
      };
    };
    try {
      return done(plan.comment ? await addComment(this.c.github, this.c.repo, plan.comment.number, body) : await createIssue(this.c.github, this.c.repo, { title: plan.title, body, labels: plan.labels }));
    } catch (error) {
      if (error instanceof ReportAuthError) return this.fallback(plan, error.message);
      const why = error instanceof Error ? error.message : String(error);
      // Only a refusal GitHub stated means nothing was posted. Anything else may have posted it: look before answering.
      if (error instanceof ReportRefusedError) throw new Error(`${t}: ${why} Nothing was filed; the dry run can be run again.`);
      const after = await this.seen(plan, login);
      if (after.found) return done(after.found, why);
      if (after.known) throw new Error(`${t}: ${why} GitHub lists no such ${plan.comment ? "comment" : "issue"} from you, so nothing was filed; the dry run can be run again.`);
      this.uncertain.add(key);
      throw new Error(`${t}: ${why} It isn't known whether it was filed, and GitHub can't be read to check. Don't file it again yet: run the dry run again in a minute; it shows the ${plan.comment ? "comment" : "issue"} if it went through.`);
    }
  }

  /** A confirm of a report already on GitHub: the link, never a second post. */
  private already(plan: Plan, f: Filed) {
    return {
      filed: false, alreadyFiled: true, title: plan.title, action: plan.comment ? "already commented" : "already created", url: f.url, number: f.number, at: f.at,
      next: plan.comment
        ? `Nothing was posted: this comment is already on #${f.number}. Give the developer ${f.url}.`
        : `Nothing was posted: the developer already filed this as #${f.number} (${f.url}). Give them that link; to add new details, call ${this.c.toolName} again with comment_on=${f.number}.`,
    };
  }

  /** Without GitHub auth: the prefilled new-issue link and the full markdown to paste. */
  private fallback(plan: Plan, why: string) {
    const body = renderBody(plan.kind, plan.fields, { plugin: this.c.name, diagnostics: plan.diagnostics, screenshots: plan.screenshots.map(s => ({ description: s.description })), comment: !!plan.comment });
    const target = plan.comment ? { url: plan.comment.url, trimmed: false } : newIssueUrl(this.c.repo, plan.title, body, plan.labels);
    return {
      filed: false, reason: why, title: plan.title, url: target.url, ...(target.trimmed ? { trimmed: true } : {}),
      markdown: plan.comment ? body : `# ${plan.title}\n\n${body}`,
      next: plan.comment
        ? `Nothing was posted. Give the developer ${plan.comment.url} and the markdown above to paste as a comment${plan.screenshots.length ? ", then drag the screenshots in" : ""}.`
        : `Nothing was posted. Give the developer the link (it opens a prefilled issue on GitHub)${target.trimmed ? " and the full markdown, since the link's body was cut" : ""}${plan.screenshots.length ? "; they drag the screenshots in before submitting" : ""}.`,
    };
  }
}

/** The same kind and title, case and spacing aside: what a local destination counts as the same report. */
export const localFingerprint = (k: ReportKind, title: string) => createHash("sha256").update(JSON.stringify([k, title.trim().replace(/\s+/g, " ").toLowerCase()])).digest("hex").slice(0, 12);

const KIND_NAME: Record<ReportKind, string> = { bug: "bug report", feature: "feature request", feedback: "feedback" };
/** The question a report session asks before filing: the issue in one line, the body to read, File it / Change it / Don't file it. */
export function reportAsk(k: ReportKind, what: string, body: string, duplicates: number) {
  return {
    title: `File this ${KIND_NAME[k]}?`,
    question: `File "${what}" on GitHub? It's public; read it first.${duplicates ? ` ${duplicates} similar issue${duplicates === 1 ? "" : "s"} exist; Change it can add these details to one instead.` : ""}`,
    options: [
      { letter: "A", label: "File it", consequence: "Posted as shown, then this workspace is archived." },
      { letter: "B", label: "Change it", consequence: "Say what to change in a note; you'll see it again." },
      { letter: "C", label: "Don't file it", consequence: "Nothing is posted; this workspace is archived." },
    ],
    recommend: "A",
    background: body,
  };
}

function describe(list: Replacement[]): string {
  const name: Record<Replacement["kind"], [string, string]> = { token: ["token", "tokens"], email: ["email", "emails"], ip: ["IP address", "IP addresses"], host: ["hostname", "hostnames"], home: ["home path", "home paths"], repo: ["private repository", "private repositories"], org: ["private owner", "private owners"], title: ["private PR title", "private PR titles"] };
  return list.map(r => `${r.count} ${name[r.kind][r.count === 1 ? 0 : 1]}`).join(", ");
}

/**
 * A prefilled new-issue link for a developer filing by hand (no agent to send to), with the basic versions block,
 * redacted. `text` is what they typed in the sheet. Throws, with no link, when the names to hide can't be read.
 */
export async function manualIssueLink(c: Pick<ReportPluginConfig, "name" | "repo" | "diagnostics" | "redaction">, kindIn: ReportKind, typed: string): Promise<{ url: string; trimmed: boolean }> {
  const base = await namesToHide(c);
  // No GitHub call here: every repository the plugin knows counts as private.
  const r = new Redactor({ ...base, hostnames: [...(base.hostnames ?? []), hostname()], home: base.home ?? homedir(), privateRepos: [...(base.privateRepos ?? []), ...(base.publicRepos ?? [])].filter(x => x.toLowerCase() !== c.repo.toLowerCase()), publicRepos: [c.repo] });
  const d = await c.diagnostics().catch((): Diagnostics => ({ sections: [] }));
  const versions = renderDiagnostics("feedback", { sections: d.sections.map(s => ({ ...s, rows: s.rows.map(([a, b]) => [r.text(a), r.text(b)] as [string, string]) })) }, { plugin: c.name, open: true });
  const first = plainTitle(r.text(typed).split("\n").find(l => l.trim()) ?? "");
  const title = first.length > 80 ? `${first.slice(0, 77)}…` : first;
  const heading = kindIn === "bug" ? "What happened" : kindIn === "feature" ? "What I'd like" : "Feedback";
  const body = `### ${heading}\n\n${r.text(typed).trim()}\n\n${versions}\n`;
  return newIssueUrl(c.repo, title, body, [labelsFor(kindIn)[0]]);
}

export { REPORT_KINDS, type Diagnostics, type DiagnosticsSection, type ReportKind, type ReportGithub, type RedactionContext };
export { environment, LogRing } from "./diagnostics.ts";
