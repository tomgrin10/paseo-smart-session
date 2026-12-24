/**
 * Invariant (`hooks-act-only-for-the-agents-own-session`): a `claude -p` an agent runs from its own shell inherits
 * `PASEO_AGENT_ID`, and the user-level hooks run in it too. It is not the agent: speaking to it, or recording its
 * turns, compactions and cancels as the agent's, is wrong on both sides.
 *
 * Claude Code gives its hooks its own `CLAUDE_CODE_SESSION_ID`, so that can't show a claude inside a claude. So
 * `SessionStart` (`hooks/name-session.mjs`) writes this session's id into `CLAUDE_ENV_FILE`, which Claude Code applies
 * to every command its Bash runs and not to its own hooks. A hook that sees another session's id there is in a child.
 * Under a Codex agent, Codex's own `CODEX_THREAD_ID` shows it. Every launch starts with both empty (`NO_SHELL`,
 * `server/session-mcp.ts`), so a daemon started from an agent's shell doesn't silence its own agents.
 *
 * Dependency-free, like the hooks.
 */
import { appendFileSync } from "node:fs";

/** The session whose shell started this process. */
export const SHELL_OF = "SMART_SESSION_SHELL_OF";
/** Set at launch beside `DISABLE_AUTO_COMPACT` when Smart Session, not the person, turned auto-compact off. */
export const AUTO_COMPACT_OURS = "SMART_SESSION_AUTO_COMPACT_OFF";

/** Whether this hook runs in a claude that an agent started itself. An agent opened before 3.11 has no `SHELL_OF` and is served as before. */
export function isNested(event, env = process.env) {
  if (env[SHELL_OF] === undefined || typeof event?.session_id !== "string" || event.session_id === "") return false;
  return [env[SHELL_OF], env.CODEX_THREAD_ID].some((id) => id !== undefined && id !== "" && id !== event.session_id);
}

/**
 * Names this session to the commands its Bash runs. A child also gets Claude Code's own auto-compact back: Smart Session
 * turned it off for the agent alone, and compacts nothing in a child. Never throws.
 */
export function nameSession(event, env = process.env) {
  const file = env.CLAUDE_ENV_FILE;
  if (event?.hook_event_name !== "SessionStart" || !file || !env.PASEO_AGENT_ID || !/^[\w-]+$/.test(event.session_id ?? "")) return;
  const lines = [`export ${SHELL_OF}=${event.session_id}`];
  if (env[AUTO_COMPACT_OURS] === "1") lines.push(`unset DISABLE_AUTO_COMPACT ${AUTO_COMPACT_OURS}`);
  try {
    appendFileSync(file, `\n${lines.join("\n")}\n`);
  } catch { /* A child is then taken for the agent, as before. */ }
}
