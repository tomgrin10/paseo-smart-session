#!/usr/bin/env node
/**
 * One-time cleanup for the background "stage" workspaces publish-as helpers left before `a-helper-leaves-nothing-behind`
 * (see `helper-leaves-nothing-behind.test.ts`). Dry run by default: it lists what it would archive and archives
 * nothing. `--apply` archives them, one at a time, through `paseo workspace archive` (never forced).
 *
 * A workspace is archived only when all of these hold:
 *   - it is a background workspace whose directory is this plugin's publish-as stage folder;
 *   - it holds at least one agent, and every agent in it is a publish-as helper (by Smart Session's label);
 *   - every one of those helpers is gone: archived, or closed.
 * Archiving keeps the stage folder (Paseo removes only directories it owns, such as worktrees).
 *
 * Usage: node cleanup-stage-workspaces.mjs [--apply] [--home <paseo home>]
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HELPER_LABEL = { key: "smart-session.helper", value: "publish-as" };
const GONE = new Set(["closed"]);

/** The stage folder publish-as helpers run in, as `server/publish-as.ts` makes it. */
export const stageDirOf = (paseoHome) => join(paseoHome, "plugin-data", "smart-session", "publish-as", "stage");

const expand = (path, home) => (typeof path === "string" && path.startsWith("~/") ? join(home, path.slice(2)) : path);

/**
 * The workspaces to archive, from `paseo workspace ls --background --json` and `paseo agent ls -a -g --json` rows.
 * Pure, so the selection is tested without a daemon.
 */
export function selectLeaked(workspaces, agents, stageDir, home = homedir()) {
  const byWorkspace = new Map();
  for (const agent of agents) {
    if (typeof agent?.workspaceId !== "string") continue;
    const list = byWorkspace.get(agent.workspaceId) ?? [];
    list.push(agent);
    byWorkspace.set(agent.workspaceId, list);
  }
  const target = resolve(stageDir);
  const picked = [];
  const skipped = { notStage: 0, noAgents: 0, otherAgents: 0, helperLive: 0 };
  for (const workspace of workspaces) {
    if (workspace?.background !== true || typeof workspace.cwd !== "string" || resolve(expand(workspace.cwd, home)) !== target) { skipped.notStage++; continue; }
    const inside = byWorkspace.get(workspace.workspaceId) ?? [];
    if (inside.length === 0) { skipped.noAgents++; continue; }
    if (!inside.every((agent) => agent.labels?.[HELPER_LABEL.key] === HELPER_LABEL.value)) { skipped.otherAgents++; continue; }
    if (!inside.every((agent) => agent.archivedAt || GONE.has(agent.status))) { skipped.helperLive++; continue; }
    picked.push({ workspaceId: workspace.workspaceId, agents: inside.length, lastCreatedAt: inside.map((agent) => agent.createdAt ?? "").sort().at(-1) ?? null });
  }
  return { picked, skipped };
}

function paseo(args) {
  return execFileSync("paseo", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

async function main(argv) {
  const apply = argv.includes("--apply");
  const at = argv.indexOf("--home");
  const paseoHome = at >= 0 ? argv[at + 1] : (process.env.PASEO_HOME ?? join(homedir(), ".paseo"));
  const homeArgs = at >= 0 ? ["--home", paseoHome] : [];
  const workspaces = JSON.parse(paseo(["workspace", "ls", "--background", "--json", ...homeArgs]));
  const agents = JSON.parse(paseo(["agent", "ls", "-a", "-g", "--json", ...homeArgs]));
  const { picked, skipped } = selectLeaked(workspaces, agents, stageDirOf(paseoHome));
  console.log(`${picked.length} leaked stage workspace(s) to archive; skipped: ${JSON.stringify(skipped)}`);
  if (!apply) {
    console.log("Dry run: nothing archived. Run again with --apply to archive them.");
    return;
  }
  let archived = 0;
  const failed = [];
  for (const { workspaceId } of picked) {
    try { paseo(["workspace", "archive", workspaceId, ...homeArgs]); archived++; }
    catch (error) { failed.push({ workspaceId, error: String(error?.stderr ?? error?.message ?? error).trim().slice(0, 200) }); }
  }
  console.log(`archived ${archived}, failed ${failed.length}`);
  for (const row of failed) console.log(`  ${row.workspaceId}: ${row.error}`);
  if (failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
