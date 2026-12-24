#!/usr/bin/env node
/**
 * The compaction hook, registered on two events because neither one can do the
 * whole job.
 *
 * `PostCompact` is the event that knows a compaction happened and carries the
 * summary and its trigger — but Claude Code's hook-output schema has no
 * `PostCompact` variant, so anything it returns in `hookSpecificOutput` is
 * rejected wholesale and injects nothing. It is used here for what it can do:
 * record the compaction, reset the threshold latch so the warnings are available
 * again in the emptied window, and leave the state-file pointer pending.
 *
 * `SessionStart` with `source: "compact"` runs in the fresh context and *does*
 * accept `additionalContext`, so it delivers the pointer. If it never fires, the
 * `PostToolUse` threshold hook delivers the same note on the next tool call.
 * Either way it is said exactly once — see hooks/pointer.mjs.
 */

import { isPublishHelper } from "./context.mjs";
import { handleCompactEvent } from "../server/hooklib/compact-event.mjs";
import { isNested } from "../server/hooklib/nested.mjs";

async function main() {
  if (isPublishHelper()) return;
  const raw = await new Promise((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => resolve(input));
  });

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return;
  }
  // A claude the agent runs itself: not the agent (`server/hooklib/nested.mjs`).
  if (isNested(event)) return;
  const out = await handleCompactEvent(event);
  if (out !== null) await new Promise((resolve) => process.stdout.write(out, resolve));
}

// Exit once said: a daemon connection Follow-up's read left open must never hold the hook past its timeout.
main().finally(() => process.exit(0));
