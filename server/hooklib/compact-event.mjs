/**
 * What the compaction hook does with one event (`hooks/post-compact.mjs` reads stdin and writes what this returns).
 * Kept here, apart from the stdin plumbing, so a test can drive a forced compaction with a fake Follow-up read
 * (`open-tasks-survive-compaction.test.ts`).
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  clearPending,
  deliveredRecently,
  markDelivered,
  pluginDir,
  pointerText,
  stateAgeSeconds,
  statePath,
  writePending,
} from "./pointer.mjs";
import { resetLedger } from "./asks.mjs";
import { recordSummaryItems } from "./summary-items.mjs";
import { compactionTasksOn, fetchOpenWork, openTasksBlock } from "./open-work.mjs";

/**
 * How recently SessionStart must have spoken for PostCompact to stay quiet.
 *
 * The two events are milliseconds apart for the same compaction; anything on this
 * scale separates "already said" from a genuinely new one.
 */
const SAME_COMPACTION_MS = 120_000;

function resetLatch(sessionId) {
  if (typeof sessionId !== "string") return;
  const path = join(pluginDir(), "thresholds", `${sessionId}.json`);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // A stale latch only costs a missed warning; never fail the turn over it.
  }
}

/** Records what compaction cost, so the policy can be graded later. */
function recordCompaction(event, eventName, age) {
  try {
    const dir = pluginDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "compaction-events.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        event: eventName,
        sessionId: event.session_id ?? null,
        agentId: process.env.PASEO_AGENT_ID ?? null,
        trigger: event.trigger ?? event.source ?? null,
        summaryChars: typeof event.compact_summary === "string" ? event.compact_summary.length : null,
        statePath: statePath(),
        stateAgeSeconds: age,
      })}\n`,
      { flag: "a" },
    );
  } catch {
    // Bookkeeping must never break the turn it is describing.
  }
}

/**
 * Which event this invocation is, without trusting a single field.
 *
 * `hook_event_name` is authoritative when present; the payload shape decides
 * otherwise, since only `SessionStart` carries `source`.
 */
function eventNameOf(event) {
  if (typeof event.hook_event_name === "string") return event.hook_event_name;
  return typeof event.source === "string" ? "SessionStart" : "PostCompact";
}

/**
 * The pointer, plus the agent's open Follow-up tasks when Follow-up answers (`open-tasks-survive-compaction`). One
 * read per compaction, only on the path that will say or queue the pointer; any failure leaves the pointer as it was.
 */
async function pointerWithTasks(text, openWork) {
  if (text === null || !compactionTasksOn()) return text;
  const agentId = process.env.PASEO_AGENT_ID;
  if (agentId === undefined || agentId === "") return text;
  let block = null;
  try {
    block = openTasksBlock(await openWork(agentId));
  } catch {
    block = null;
  }
  return block === null ? text : `${text}\n\n${block}`;
}

/**
 * Handles one PostCompact or SessionStart event. Returns the line to write to stdout, or null for silence.
 * `deps.openWork` is Follow-up's read (default: one RPC through the daemon, `fetchOpenWork`).
 */
export async function handleCompactEvent(event, deps = {}) {
  const openWork = deps.openWork ?? fetchOpenWork;
  const eventName = eventNameOf(event);
  // Every other way a session starts — startup, clear, resume, fork — has its own
  // context and its own reasons; only compaction just destroyed something.
  if (eventName === "SessionStart" && event.source !== "compact") return null;

  const sessionId = event.session_id;
  const path = statePath();
  const age = stateAgeSeconds(path);
  const text = pointerText(path, age);

  resetLatch(sessionId);
  // A new epoch: the occupancy the last ask was about no longer exists, so a
  // session that fills up again is entitled to be asked again.
  resetLedger(sessionId);
  recordCompaction(event, eventName, age);
  // The new summary's pending items, checked when the next compaction is asked for
  // (`no-pending-item-lives-only-in-a-summary`). Never throws.
  if (eventName === "PostCompact") recordSummaryItems(process.env.PASEO_AGENT_ID, event.compact_summary);

  if (eventName !== "SessionStart") {
    // PostCompact cannot speak. Leave the note for whoever can — unless
    // SessionStart already said it moments ago for this same compaction.
    if (!deliveredRecently(sessionId, SAME_COMPACTION_MS)) writePending(sessionId, await pointerWithTasks(text, openWork));
    return null;
  }

  if (text === null) return null;
  const said = await pointerWithTasks(text, openWork);
  clearPending(sessionId);
  markDelivered(sessionId);
  return `${JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: said },
    suppressOutput: true,
  })}\n`;
}
