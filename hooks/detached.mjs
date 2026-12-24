#!/usr/bin/env node
/**
 * Tells a detached session how to reach Smart Session's tools: on `PostToolUseFailure` for a `smart_*` call and on
 * `UserPromptSubmit`. (`PostToolUse` is covered by `context-threshold.mjs`, which already runs on every tool call.)
 *
 * A plugin update detaches native tools from every open session until Paseo reopens it, which it does only for a
 * prompt that arrives while the agent is idle. A failed `smart_*` call raises `PostToolUseFailure`, never
 * `PostToolUse` (Claude Code 2.1.322, verified end to end), and once the client re-lists its tools the agent may not
 * call `smart_*` at all, so the notice rides every hook that fires anyway. It is said once per agent per worker
 * instance (`detachedOnce`).
 *
 * On `UserPromptSubmit` it also looks for a `/compact` the prompt just cancelled (`cancelled.mjs`) and for
 * background jobs a session restart killed (`killed-jobs.mjs`), and carries a confirmed compaction's continuation the
 * governor has not sent yet (`continuation.mjs`).
 */

import { BRIDGE } from "./ask.mjs";
import { noteCancelledCompaction } from "./cancelled.mjs";
import { continuationNotice } from "./continuation.mjs";
import { detachedOnce, isPublishHelper, markDetachedTold } from "./context.mjs";
import { killedJobsNotice, markKilledTold } from "./killed-jobs.mjs";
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
  // Subagents share the parent's tools; the parent is told.
  if (event.agent_id !== undefined && event.agent_id !== null) return;
  // A claude the agent runs itself: not the agent (`server/hooklib/nested.mjs`).
  if (isNested(event)) return;
  const name = event.hook_event_name;
  if (name !== "PostToolUseFailure" && name !== "UserPromptSubmit") return;
  // The replacing prompt is the first thing to run after a cancelled /compact: record it and say so.
  const cancelled = name === "UserPromptSubmit" ? noteCancelledCompaction(event, { prompting: true }) : null;
  // The first prompt after a restart: name the background jobs it killed.
  const killed = name === "UserPromptSubmit" ? killedJobsNotice(event) : null;
  // A prompt that arrived after a compaction, before its continuation went out: the continuation rides this turn.
  const continuation = name === "UserPromptSubmit" ? continuationNotice(event) : null;
  const notice = detachedOnce(BRIDGE);
  const text = [killed?.text ?? null, cancelled, continuation, notice?.text ?? null].filter((part) => part !== null).join("\n\n");
  if (text === "") return;
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: text }, suppressOutput: true })}\n`);
  if (notice !== null) markDetachedTold(notice.instance);
  if (killed !== null) markKilledTold(killed.agentId, killed.jobs);
}

void main().catch(() => {});
