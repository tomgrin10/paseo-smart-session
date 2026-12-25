// `no-pending-item-lives-only-in-a-summary`: every pending, waiting or later item in the summary Smart Session is
// about to replace maps to a Follow-up task or a state-file line, or the agent is shown it once, before the
// compaction, to record or drop. Every string here is invented; the shapes follow an audit of items that lived only
// in a summary's "Pending Tasks" list and faded after a few compactions.

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { CallPlugin } from "./server/call-plugin/index.ts";
import { isMapped, markSurfaced, pendingItems, readSummaryItems, recordSummaryItems, unmappedItems } from "./server/hooklib/summary-items.mjs";
import { unmappedForRequest } from "./server/unmapped-items.ts";
import { unmappedLines } from "./server/agent-tools.mjs";

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ss-items-"));
  process.env.PASEO_HOME = home;
  return home;
}

/** A Claude Code compaction summary, numbered sections and all. */
function summary(pending: string): string {
  return [
    "1. Primary Request and Intent:",
    "   - Build the widget exporter for example/app.",
    "2. Key Technical Concepts:",
    "   - - not a pending item, a concept",
    "7. Pending Tasks:",
    pending,
    "8. Current Work:",
    "   - Writing the exporter tests.",
    "9. Optional Next Step:",
    "   - Run the tests.",
  ].join("\n");
}

// The audit's shapes: a waiting-on-the-user trio, a "later" extraction, and older offers, none with a task.
const C1 = summary(
  [
    "   - Draft PR #4821 open; CI is the next check.",
    "   - **Waiting on the user:**",
    "     - Whether to delete the three scratch repos under example-org",
    "     - A long-press test on a phone for the context menu",
    "     - The setup-companion idea: a wizard that writes the config file",
    "   - Later: extract the shared retry helper into the plugin kit",
    "   - **Older offers**",
    "   - Offered a dark theme for the export dialog",
  ].join("\n"),
);
// The next summaries carry the same items, reworded a little, then drop them one by one.
const C2 = summary(
  [
    "   - Draft PR #4821 open; CI is the next check.",
    "   - Waiting on the user: whether to delete the three scratch repos under example-org; a long-press test on a phone for the context menu.",
    "   - Later: extract the shared retry helper into the plugin kit",
  ].join("\n"),
);
const C3 = summary("   - Draft PR #4821 open; CI is the next check.");

test("pendingItems reads only the Pending Tasks section, nested bullets and group labels included", () => {
  const items = pendingItems(C1);
  assert.deepEqual(
    items.map((item) => [item.text, item.group]),
    [
      ["Draft PR #4821 open; CI is the next check.", null],
      ["Whether to delete the three scratch repos under example-org", "Waiting on the user"],
      ["A long-press test on a phone for the context menu", "Waiting on the user"],
      ["The setup-companion idea: a wizard that writes the config file", "Waiting on the user"],
      ["Later: extract the shared retry helper into the plugin kit", null],
      ["Offered a dark theme for the export dialog", "Older offers"],
    ],
  );
  assert.equal(new Set(items.map((item) => item.key)).size, items.length);
  assert.deepEqual(pendingItems("no sections at all"), []);
  assert.deepEqual(pendingItems(undefined), []);
});

test("isMapped: an exact id first, then most of the item's words in one place", () => {
  const item = (text: string) => ({ key: "k", text, group: null });
  assert.equal(isMapped(item("Draft PR #4821 open; CI is the next check."), ["- PR #4821 draft, head 1a2b3c4"]), true);
  assert.equal(isMapped(item("Draft PR #482 open"), ["- PR #4821 draft"]), false, "#482 is not #4821");
  assert.equal(isMapped(item("Task 9f3e2a1c: rotate the staging token"), ["9f3e2a1c Rotate token"]), true);
  assert.equal(isMapped(item("Whether to delete the three scratch repos under example-org"), ["- Delete scratch repos under example-org? asked, no answer"]), true);
  assert.equal(isMapped(item("Whether to delete the three scratch repos under example-org"), ["- scratch notes", "- repos list"]), false, "words split over places do not count");
  assert.equal(isMapped(item("A long-press test on a phone for the context menu"), ["- Context menu shipped"]), false);
});

test("an item that lives only in the summary is shown before the compaction where it faded, and only once", () => {
  freshHome();
  const agent = "agent-fade";
  const state = ["## Goal", "Build the widget exporter.", "## Current step", "- PR #4821 draft; CI next."];

  // C1 lands. The next request (which would produce C2) lists everything with no other home.
  recordSummaryItems(agent, C1, "2026-01-01T10:00:00Z");
  const first = unmappedItems(agent, state);
  assert.deepEqual(
    first.map((item) => item.text),
    [
      "Whether to delete the three scratch repos under example-org",
      "A long-press test on a phone for the context menu",
      "The setup-companion idea: a wizard that writes the config file",
      "Later: extract the shared retry helper into the plugin kit",
      "Offered a dark theme for the export dialog",
    ],
    "the PR line maps to the state file; the rest were surfaced before C2, where the companion idea and the offer fade",
  );
  markSurfaced(agent, first.map((item) => item.key));

  // C2 carries some of them again: never asked twice, even across summaries.
  recordSummaryItems(agent, C2, "2026-01-01T12:00:00Z");
  assert.equal(readSummaryItems(agent).at, "2026-01-01T12:00:00Z");
  const second = unmappedItems(agent, state);
  assert.deepEqual(
    second.map((item) => item.text),
    ["Waiting on the user: whether to delete the three scratch repos under example-org; a long-press test on a phone for the context menu."],
    "a reworded merge of two items is a new line, shown once; the unchanged later item is not asked again",
  );
  markSurfaced(agent, second.map((item) => item.key));
  recordSummaryItems(agent, C2, "2026-01-01T14:00:00Z");
  assert.deepEqual(unmappedItems(agent, state), []);
  recordSummaryItems(agent, C3, "2026-01-01T16:00:00Z");
  assert.deepEqual(unmappedItems(agent, state), []);
});

test("items recorded in the state file or a Follow-up task are not listed", () => {
  freshHome();
  const agent = "agent-mapped";
  recordSummaryItems(agent, C1);
  const places = [
    "- Waiting on the user: delete scratch repos under example-org (asked)",
    "- Phone long-press test of the context menu: the user runs it",
    "a1b2c3d4 Setup companion wizard that writes the config file",
    "Extract the shared retry helper into the plugin kit",
    "- PR #4821",
  ];
  assert.deepEqual(
    unmappedItems(agent, places).map((item) => item.text),
    ["Offered a dark theme for the export dialog"],
  );
});

test("at most MAX_LISTED items per request, and an agent with no summary has none", () => {
  freshHome();
  const many = summary(Array.from({ length: 30 }, (_, i) => `   - Invented chore number ${i} about the ${["alpha", "beta", "gamma"][i % 3]} module ${"x".repeat(i)}`).join("\n"));
  recordSummaryItems("agent-many", many);
  assert.equal(unmappedItems("agent-many", []).length, 12);
  assert.deepEqual(unmappedItems("agent-none", []), []);
});

const followUp =
  (answer: "ok" | "absent" | "unknown", sent: unknown[] = []): CallPlugin =>
  async <T,>(plugin: string, method: string, input: unknown) => {
    sent.push({ plugin, method, input });
    if (answer === "absent") return { status: "absent", reason: "not-installed" } as never;
    if (answer === "unknown") return { status: "unknown", reason: "timeout", message: "slow" } as never;
    return {
      status: "ok",
      value: {
        obligations: [
          { id: "a1b2c3d4", title: "Setup companion wizard that writes the config file", status: "pending", ask: null, evidence: null },
          { id: "e5f6a7b8", title: "Decide on scratch repos", status: "blocked", ask: "Delete the three scratch repos under example-org?", evidence: "" },
        ],
        questions: [{ id: "Q12", title: "Dark theme for the export dialog?" }],
      } as T,
    };
  };

test("the request reads Follow-up's tasks read-only when it is there, and the state file alone without it", async () => {
  const home = freshHome();
  const statePath = join(home, "state.md");
  writeFileSync(statePath, "## Current step\n- PR #4821 draft\n");
  writeFileSync(join(home, "state.archive.md"), "- Long-press phone test for the context menu: done, works\n");

  recordSummaryItems("agent-ok", C1);
  const sent: unknown[] = [];
  const withTasks = await unmappedForRequest("agent-ok", statePath, followUp("ok", sent));
  assert.deepEqual(sent, [{ plugin: "follow-up", method: "follow.agent-status", input: { agentId: "agent-ok" } }]);
  assert.deepEqual(withTasks.map((item) => item.text), ["Later: extract the shared retry helper into the plugin kit"]);
  assert.deepEqual(await unmappedForRequest("agent-ok", statePath, followUp("ok")), [], "shown once");

  for (const answer of ["absent", "unknown"] as const) {
    recordSummaryItems(`agent-${answer}`, C1);
    const alone = await unmappedForRequest(`agent-${answer}`, statePath, followUp(answer));
    assert.deepEqual(
      alone.map((item) => item.text),
      [
        "Whether to delete the three scratch repos under example-org",
        "The setup-companion idea: a wizard that writes the config file",
        "Later: extract the shared retry helper into the plugin kit",
        "Offered a dark theme for the export dialog",
      ],
      `${answer}: the state file and its archive count, nothing else`,
    );
  }
  assert.deepEqual(await unmappedForRequest("agent-nothing", null, undefined), []);
});

test("the PostCompact hook records the new summary's pending items", async () => {
  const home = mkdtempSync(join(tmpdir(), "ss-items-hook-"));
  const child = execFile(process.execPath, ["hooks/post-compact.mjs"], { env: { ...process.env, PASEO_HOME: home, PASEO_AGENT_ID: "agent-hook" } });
  child.stdin?.end(JSON.stringify({ hook_event_name: "PostCompact", session_id: "s1", trigger: "manual", compact_summary: C1 }));
  await new Promise((resolve) => child.on("exit", resolve));
  const recorded = JSON.parse(readFileSync(join(home, "plugin-data", "smart-session", "summary-items", "agent-hook.json"), "utf8"));
  assert.equal(recorded.items.length, 6);
  assert.equal(recorded.items[1].group, "Waiting on the user");
});

test("request_compaction's reply lists the items once, with how to record or drop each", () => {
  assert.deepEqual(unmappedLines(undefined), []);
  assert.deepEqual(unmappedLines([]), []);
  const lines = unmappedLines([
    { text: "Whether to delete the three scratch repos under example-org", group: "Waiting on the user" },
    { text: "Offered a dark theme for the export dialog", group: null },
  ]);
  assert.match(lines.join("\n"), /these 2 pending items/);
  assert.match(lines.join("\n"), /update_obligation/);
  assert.match(lines.join("\n"), /checkpoint/);
  assert.match(lines.join("\n"), /Dropped: <item>: <reason>/);
  assert.match(lines.join("\n"), /not listed again/);
  assert.deepEqual(lines.slice(-2), ["- Waiting on the user: Whether to delete the three scratch repos under example-org", "- Offered a dark theme for the export dialog"]);
});
