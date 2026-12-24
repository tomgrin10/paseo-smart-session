import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { AUTO_COMPACT_OURS, SHELL_OF } from "./hooklib/nested.mjs";
import { HELPER_ENV, HELPER_LABEL } from "../shared/publish-as.ts";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readPointer, shimFor } from "./hook-path.ts";
import { mcpDefinition, resolvePluginDir } from "./install.ts";
import { type Invoke, nativeTools, nativeToolsAvailable } from "./native-tools.ts";
import { markManaged } from "./last-resort.ts";
import { listEnrolment, readSettings } from "./settings.ts";

const paseoHome = () => process.env.PASEO_HOME ?? join(homedir(), ".paseo");

async function paseoConfig(): Promise<Record<string, any> | null> {
  try { return JSON.parse(await readFile(join(paseoHome(), "config.json"), "utf8")); } catch { return null; }
}

/** `hooks-act-only-for-the-agents-own-session`: no launch starts inside another session's shell (`hooklib/nested.mjs`). */
export const NO_SHELL = { [SHELL_OF]: "", CODEX_THREAD_ID: "" };

/** Providers whose sessions get the tools. A test harness may widen it to its fixture provider. */
const providers = () => (process.env.SMART_SESSION_TOOL_PROVIDERS ?? "claude,codex").split(",").map((name) => name.trim());

/**
 * The agent tools are a launch contribution, so nothing global is written. On Paseo 0.15+ they go
 * on `request.tools` and the daemon serves them through the agent's own Paseo MCP; otherwise this
 * launch alone gets `mcp.mjs` as a stdio server. `SMART_SESSION_TOOLS` tells the hooks which names
 * the agent has (`smart_checkpoint` or `checkpoint`).
 */
export function contributeSessionMcp(server: PluginServerContext, invoke: Invoke) {
  // A reload or update detaches native tools from open sessions until each reopens. This worker's instance, and the
  // instance that attached each session, let the hooks tell a detached session how to reach the tools meanwhile
  // (hooks/context.mjs toolsMode). Written synchronously, before any session can open.
  const instance = randomUUID();
  const data = join(paseoHome(), "plugin-data", "smart-session");
  try {
    mkdirSync(join(data, "tools"), { recursive: true });
    writeFileSync(join(data, `tools-instance.json.${instance}`), JSON.stringify({ instance }));
    renameSync(join(data, `tools-instance.json.${instance}`), join(data, "tools-instance.json"));
  } catch { /* Without it the hooks assume the tools are attached. */ }
  return server.before("agent.session_open", async ({ request }) => {
    if (request.purpose !== "interactive" || !providers().includes(request.provider)
      || request.labels["plugin-tools/enabled"] === "false") return;
    if (!(await readSettings()).enabled) return { ...request, env: { ...request.env, ...NO_SHELL } }; // The hooks of "publish as" still run.
    // A publish-as helper gets none of Smart Session: it can't checkpoint, compact or enrol itself.
    if (request.labels[HELPER_LABEL.key] === HELPER_LABEL.value || request.env?.[HELPER_ENV] === "1") return;
    const compaction = await compactionEnv(request);
    if (process.env.SMART_SESSION_FORCE_STDIO !== "1" && nativeToolsAvailable(request, await paseoConfig())) {
      await writeFile(join(data, "tools", `native-${request.agentId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`), JSON.stringify({ instance })).catch(() => undefined);
      return { ...request, env: { ...request.env, ...NO_SHELL, ...compaction, SMART_SESSION_TOOLS: "native" }, tools: [...request.tools, ...nativeTools(invoke)] };
    }
    return withStdio({ ...request, env: { ...request.env, ...NO_SHELL, ...compaction } });
  });
}

/**
 * Invariant (`smart-session-owns-compaction`): a session Smart Compact speaks to launches with Claude Code's
 * auto-compact off, so its compactions are all Smart Session's (asked of the agent, or the last resort,
 * `server/last-resort.ts`), each with its context and timing; and a session it doesn't speak to keeps Claude Code's.
 *
 * `DISABLE_AUTO_COMPACT=1` in the launch env is the switch Claude Code 2.1.337 honours per process: it turns off both
 * the threshold and the prompt-too-long compaction, keeps `/compact`, and keeps Claude Code's block at the window less
 * 3,000 tokens. Never `DISABLE_COMPACT`, which also disables `/compact`; and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` can only
 * lower the threshold, never lift it (`RESEARCH.md` §3.8). Managed means a Claude session, Smart Compact on, its hooks
 * registered (nothing would ask it otherwise) and the session enrolled; the marker records it for the last resort.
 */
async function compactionEnv(request: PluginSessionOpenRequest): Promise<Record<string, string>> {
  let managed = false;
  try {
    const settings = await readSettings();
    managed = request.provider === "claude" && settings.enabled && settings.installHooks
      && (await listEnrolment()).some((row) => row.agentId === request.agentId && row.enrolled);
  } catch {
    managed = false; // Unreadable: Claude Code keeps its own, which is never worse than today.
  }
  if (request.provider === "claude") markManaged(request.agentId, managed);
  if (!managed) return {};
  const theirs = request.env?.DISABLE_AUTO_COMPACT ?? process.env.DISABLE_AUTO_COMPACT; // The person's own choice holds in a child too.
  return { DISABLE_AUTO_COMPACT: "1", ...(theirs ? {} : { [AUTO_COMPACT_OURS]: "1" }) };
}

async function withStdio(request: PluginSessionOpenRequest): Promise<PluginSessionOpenRequest | void> {
  const directory = await resolvePluginDir();
  if (!directory) return;
  // Through the stable shim when it is in place, so a session opened just before an
  // update does not hold a path Paseo is about to delete.
  const shim = shimFor("mcp.mjs");
  const definition = mcpDefinition(directory, undefined, (await readPointer()) === directory && existsSync(shim) ? shim : undefined);
  return {
    ...request,
    env: { ...request.env, SMART_SESSION_TOOLS: "stdio" },
    mcpServers: { ...request.mcpServers, "smart-session": { ...definition, env: {
      ...definition.env, PASEO_AGENT_ID: request.agentId,
      PASEO_HOME: paseoHome(), SMART_SESSION_MCP_SCOPE: "paseo",
      ...(process.env.PASEO_DAEMON_URL ? { PASEO_DAEMON_URL: process.env.PASEO_DAEMON_URL } : {}),
      ...(process.env.PASEO_PASSWORD ? { PASEO_PASSWORD: process.env.PASEO_PASSWORD } : {}),
      ...(process.env.PASEO_PASSWORD_FILE ? { PASEO_PASSWORD_FILE: process.env.PASEO_PASSWORD_FILE } : {}),
    } } },
  };
}
