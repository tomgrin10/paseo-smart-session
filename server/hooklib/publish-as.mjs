/**
 * The `PreToolUse` hook on the artifact tools, and the `PostToolUse` record on Artifact, as
 * functions: `hooks/publish-as.mjs` wires them to stdin, stdout and the daemon, and the tests call
 * them with the plugin's own handlers.
 *
 * A page published from a session on another Claude account (under ZeroSub) is published as the
 * main account instead, so the person owns it. The decision and the helper run live in the plugin
 * (`server/publish-as.ts`); this only asks. A call it takes over is answered "deny" with the link:
 * the only way a `PreToolUse` hook can stop the original publish and still hand text back. That
 * reason leads with the success, so the model doesn't retry.
 *
 * A call on an existing page (an Artifact read or file listing, ArtifactData, ArtifactComments)
 * that another account owns runs on that account the same way, and its result comes back the same
 * way. `open`, `pin`, `unpin`, `list` without a url and `quickstart` run on the target, since the
 * person views pages there; a page the target can't see is never opened on the caller's account. The `PostToolUse` record tells the plugin which account owns each page a session publishes
 * or reads directly, so its pages stay reachable after the session moves to another account.
 *
 * It never fails the turn: anything unexpected (no daemon, an old plugin, a malformed event) lets
 * the call through as it is, which is what happened before this hook existed.
 */

/** Under the hook's own timeout (180 s in settings.json), with room to answer. */
export const DEADLINE_MS = 160_000;
export const HELPER_ENV = "SMART_SESSION_PUBLISH_HELPER";

export const UNREACHABLE =
  "Smart Session couldn't reach Paseo to check which Claude account this artifact should be published as, so it is published on this session's own account. If that isn't the user's main account, they may not be able to open it: say so when you share the link.";

const filled = (value) => typeof value === "string" && value.trim() !== "";

/** Only a publish can create or change a page; anything else never reaches the daemon. */
export function mayPublish(input) {
  if (input === null || typeof input !== "object") return false;
  const action = filled(input.action) ? input.action.trim() : "publish";
  if (action !== "publish") return false;
  return ["url", "type_url", "file_path"].some((key) => filled(input[key]))
    || (input.files !== undefined && input.files !== null);
}

/**
 * Whether a call may need another account: a publish, or a call on an existing page (one that names
 * its url). Anything else never reaches the daemon, so the hook costs nothing for it.
 */
export function mayRoute(tool, input) {
  if (input === null || typeof input !== "object") return false;
  // A claude-artifacts call about no page (`NO_PAGE_TOOLS` in `shared/publish-as.ts`), shown as an Artifact call.
  if (/^mcp__claude-artifacts__(guide|describe_capabilities|describe_type|list_types)$/.test(input.mcp_call?.tool_name)) return false;
  if (tool === "ArtifactData" || tool === "ArtifactComments") return filled(input.url);
  if (tool !== "Artifact") return false;
  const action = filled(input.action) ? input.action.trim() : "publish";
  if (action === "read") return filled(input.url);
  // Showing or pinning a page, and the account-wide list and quickstart, are the target's (what the
  // person views); mirrors `classify` in `shared/publish-as.ts`.
  if (action === "open" || action === "pin" || action === "unpin") return filled(input.url);
  if (action === "quickstart") return true;
  if (action === "list") return filled(input.url) ? (input.scope === "files" || input.scope === "assets") : true;
  return mayPublish(input);
}

const output = (fields) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });

/**
 * @param {any} event The hook's stdin, parsed.
 * @param {{ env: Record<string, string | undefined>, call: (method: string, input: unknown) => Promise<any>, native: boolean, deadlineMs?: number, now?: () => number }} context
 * @returns {Promise<object | null>} The hook's stdout, or null to say nothing.
 */
export async function publishAsHook(event, context) {
  if (!mayRoute(event?.tool_name, event?.tool_input)) return null;
  // A helper is on the main account already; never let it start another helper.
  if (context.env[HELPER_ENV] === "1") return null;
  const agentId = context.env.PASEO_AGENT_ID;
  if (!agentId) return null;
  const now = context.now ?? Date.now;

  let started;
  try {
    started = await context.call("smart-session.publish_as.start", {
      callerAgentId: agentId,
      cwd: typeof event.cwd === "string" && event.cwd !== "" ? event.cwd : process.cwd(),
      input: event.tool_input,
      via: "hook",
      tool: event.tool_name,
    });
  } catch {
    return output({ additionalContext: UNREACHABLE });
  }
  // Out of usage and not allowed to spend Extra usage: nothing was published, and the model is told why.
  if (started?.decision === "refused" && typeof started.note === "string") {
    return output({ permissionDecision: "deny", permissionDecisionReason: started.note });
  }
  if (started?.decision !== "queued") {
    return typeof started?.note === "string" && started.note !== "" ? output({ additionalContext: started.note }) : null;
  }

  const until = now() + (context.deadlineMs ?? DEADLINE_MS);
  while (now() < until) {
    let waited;
    try {
      waited = await context.call("smart-session.publish_as.wait", {
        jobId: started.jobId, waitMs: Math.max(0, Math.min(25_000, until - now())), native: context.native,
      });
    } catch {
      break;
    }
    if (waited?.done) {
      // The owner was a guess and can't see the page: the call runs as it was, on this account.
      if (waited.allow === true) return output({ additionalContext: waited.text });
      return output({ permissionDecision: "deny", permissionDecisionReason: waited.text });
    }
  }
  return output({
    permissionDecision: "deny",
    permissionDecisionReason: `Not confirmed yet: Smart Session is still publishing this as ${started.owner} and stopped waiting. Don't call Artifact for it again. In a minute, call ${context.native ? "smart_publish_as" : "publish_as"} with the same file_path: it updates that same page and returns its link.`,
  });
}

/**
 * The `PostToolUse` record: tells the plugin which account owns a page this session just published
 * or read directly. Says nothing, and never fails the turn.
 *
 * @param {any} event The hook's stdin, parsed.
 * @param {{ env: Record<string, string | undefined>, call: (method: string, input: unknown) => Promise<any> }} context
 */
export async function recordHook(event, context) {
  if (event?.tool_name !== "Artifact" || event?.tool_input === null || typeof event?.tool_input !== "object") return null;
  if (context.env[HELPER_ENV] === "1") return null;
  const agentId = context.env.PASEO_AGENT_ID;
  if (!agentId) return null;
  const action = filled(event.tool_input.action) ? event.tool_input.action.trim() : "publish";
  if (action !== "publish" && action !== "read") return null;
  try {
    await context.call("smart-session.publish_as.record", {
      callerAgentId: agentId, tool: event.tool_name, input: event.tool_input, response: event.tool_response ?? null,
    });
  } catch {
    // A missing record only means the page is found by a guess later.
  }
  return null;
}
