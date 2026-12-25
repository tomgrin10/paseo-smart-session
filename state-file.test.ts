import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-ignore - plain .mjs, no types
import { agentTools } from "./server/agent-tools.mjs";
// @ts-ignore - plain .mjs, no types
import { pointerText } from "./server/hooklib/pointer.mjs";
// @ts-ignore - plain .mjs, no types
import { CURRENT_STEP_KEEP, HEAD_CAP_BYTES, entriesOf, parseCommands, parseState } from "./server/hooklib/state.mjs";
import { compactionInstructions } from "./shared/governor.ts";
import { promptCard } from "./shared/chat.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "state-file-"));
  const stateFile = join(dir, "agent-x.md");
  const tools = agentTools({ agentId: "agent-x", call: async () => ({}), home: dir, stateFile });
  const checkpoint = (args: Record<string, unknown>) => tools.checkpoint.run(args) as Promise<string>;
  return { dir, stateFile, checkpoint, read: () => readFileSync(stateFile, "utf8"), archive: join(dir, "agent-x.archive.md") };
}

test("append mode puts the newest Current-step entry first and keeps the newest few", async () => {
  const s = setup();
  await s.checkpoint({ goal: "Ship the widget", current_step: "Step 0 prose" });
  for (let n = 1; n <= 7; n += 1) await s.checkpoint({ current_step: `Step ${n}`, current_step_mode: "append" });
  const entries = entriesOf(parseState(s.read()).get("Current step"));
  assert.equal(entries.length, CURRENT_STEP_KEEP);
  assert.match(entries[0][0], /^- \[[\d: -]+\] Step 7$/);
  assert.match(entries[CURRENT_STEP_KEEP - 1][0], /Step 3$/);
  assert.doesNotMatch(s.read(), /Step 2|Step 0 prose/);
  // Everything that left is in the archive, oldest last, none lost.
  const archive = readFileSync(s.archive, "utf8");
  for (const gone of ["Step 0 prose", "Step 1", "Step 2"]) assert.match(archive, new RegExp(gone));
  assert.match(s.read(), /^_Updated \d{4}-\d\d-\d\dT/m);
});

test("append keeps an entry's continuation lines with it", async () => {
  const s = setup();
  await s.checkpoint({ current_step: "Waiting on:\n- a build\n- a review", current_step_mode: "append" });
  await s.checkpoint({ current_step: "Next thing", current_step_mode: "append" });
  const entries = entriesOf(parseState(s.read()).get("Current step"));
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1].slice(1), ["  - a build", "  - a review"]);
});

test("replace mode (the default) still overwrites Current step and archives nothing", async () => {
  const s = setup();
  await s.checkpoint({ current_step: "first" });
  await s.checkpoint({ current_step: "second" });
  assert.deepEqual(parseState(s.read()).get("Current step"), ["second"]);
  assert.equal(existsSync(s.archive), false);
});

test("supersedes retires exactly the one matching decision to the archive", async () => {
  const s = setup();
  await s.checkpoint({ decisions: ["Never open a registry PR by hand; the bot does it", "Use port 4100 for the demo"] });
  const out = await s.checkpoint({ supersedes: ["registry PR"], decisions: ["Open the registry PR by hand right after a release"] });
  assert.match(out, /Retired 1 decision/);
  const decisions = parseState(s.read()).get("Decisions").join("\n");
  assert.doesNotMatch(decisions, /the bot does it/);
  assert.match(decisions, /port 4100/);
  assert.match(decisions, /by hand right after a release/);
  assert.match(readFileSync(s.archive, "utf8"), /superseded[\s\S]*the bot does it/);
});

test("supersedes refuses an ambiguous or missing match and says so", async () => {
  const s = setup();
  await s.checkpoint({ decisions: ["Deploy on Monday", "Deploy with the canary"] });
  const ambiguous = await s.checkpoint({ supersedes: ["deploy"] });
  assert.match(ambiguous, /matched 2 decisions, so none was retired/);
  const none = await s.checkpoint({ supersedes: ["nothing like it"] });
  assert.match(none, /No decision matched/);
  assert.equal(entriesOf(parseState(s.read()).get("Decisions")).length, 2);
});

test("commands are keyed by name and replaced in place, never appended", async () => {
  const s = setup();
  await s.checkpoint({ commands: [{ name: "push", command: "git push origin HEAD" }, { name: "test", command: "npm test" }] });
  await s.checkpoint({ commands: [{ name: "push", command: "GH_TOKEN=$(helper token) git push origin HEAD" }] });
  const commands = parseCommands(parseState(s.read()).get("Commands"));
  assert.deepEqual([...commands.keys()], ["push", "test"], "same order, no duplicate");
  assert.equal(commands.get("push"), "GH_TOKEN=$(helper token) git push origin HEAD");
  const removed = await s.checkpoint({ commands: [{ name: "test", command: "" }] });
  assert.match(removed, /Removed command "test"/);
  assert.deepEqual([...parseCommands(parseState(s.read()).get("Commands")).keys()], ["push"]);
});

test("a command with backticks, quotes and a line that looks like a heading survives a round trip", async () => {
  const s = setup();
  // A heredoc writing markdown: its own line opens with three backticks, then a '## Goal' line. Stored in a
  // four-backtick fence, neither may close the fence or become a heading.
  const tricky = "printf '%s\\n' \"```\"\n## Goal\necho `date`\ncat > notes.md <<'MD'\n```sh\n## Goal\nnot a heading\n```\nMD";
  await s.checkpoint({ goal: "Real goal", commands: [{ name: "odd", command: tricky }] });
  await s.checkpoint({ current_step: "later" });
  await s.checkpoint({ current_step: "step with a fence:\n```sh\nls\n``` trailing text is content\n## Dead ends\n```", current_step_mode: "append" });
  await s.checkpoint({ current_step: "after", current_step_mode: "append" });
  const sections = parseState(s.read());
  assert.equal(entriesOf(sections.get("Current step")).length, 3, "a fence in an entry neither ends early nor splits the section");
  assert.deepEqual(sections.get("Dead ends"), []);
  assert.equal(parseCommands(sections.get("Commands")).get("odd"), tricky);
  assert.deepEqual(sections.get("Goal"), ["Real goal"], "the fenced '## Goal' is not a heading");
});

test("an old state file keeps working: its entries parse, unknown sections survive, no Commands heading appears", async () => {
  const s = setup();
  writeFileSync(
    s.stateFile,
    [
      "# Task state",
      "_Updated 2026-01-02T03:04:05.000Z (hand note)_",
      "",
      "## Goal",
      "Old goal",
      "",
      "## Current step",
      "Prose written by a plain replace.",
      "",
      "## Decisions",
      "- [2026-01-02 03:04] An old decision",
      "",
      "## Notes by hand",
      "Something an agent added itself.",
      "",
      "## Dead ends",
      "_(empty)_",
      "",
    ].join("\n"),
  );
  await s.checkpoint({ current_step: "New step", current_step_mode: "append" });
  const text = s.read();
  assert.match(text, /## Notes by hand\nSomething an agent added itself\./);
  assert.doesNotMatch(text, /## Commands/);
  assert.doesNotMatch(text, /_\(empty\)_\n_\(empty\)_/);
  const entries = entriesOf(parseState(text).get("Current step"));
  assert.match(entries[0][0], /New step/);
  assert.deepEqual(entries[1], ["- Prose written by a plain replace."]);
  assert.match(text, /An old decision/);
});

test("the post-compaction pointer injects Goal, Commands and the newest three steps, not the rest", async () => {
  const s = setup();
  await s.checkpoint({ goal: "Ship the widget", plan: "PLAN-MARKER", key_facts: ["FACT-MARKER"], decisions: ["DECISION-MARKER"] });
  await s.checkpoint({ commands: [{ name: "push", command: "tool-wrapper push --exact" }] });
  for (let n = 1; n <= 5; n += 1) await s.checkpoint({ current_step: `Step ${n}`, current_step_mode: "append" });
  const text = pointerText(s.stateFile, 10);
  assert.match(text, /## Goal\nShip the widget/);
  assert.match(text, /tool-wrapper push --exact/);
  assert.match(text, /Step 5[\s\S]*Step 4[\s\S]*Step 3/);
  assert.doesNotMatch(text, /Step 2|PLAN-MARKER|FACT-MARKER|DECISION-MARKER/);
  assert.match(text, /newest 3 of 5/);
  assert.doesNotMatch(text, /Warning: the file is/);
});

test("the pointer stays within its cap and warns when the file is large", async () => {
  const s = setup();
  const huge = "x".repeat(20_000);
  await s.checkpoint({ goal: `Goal ${huge}`, commands: [{ name: "c", command: `run ${huge}` }], key_facts: Array.from({ length: 200 }, (_, i) => `fact ${i} ${"y".repeat(200)}`) });
  for (let n = 1; n <= 3; n += 1) await s.checkpoint({ current_step: `Step ${n} ${huge}`, current_step_mode: "append" });
  const text = pointerText(s.stateFile, 10);
  assert.ok(Buffer.byteLength(text, "utf8") <= HEAD_CAP_BYTES, `pointer is ${Buffer.byteLength(text, "utf8")} bytes`);
  assert.match(text, /Warning: the file is \d+ KB/);
  assert.match(text, /## Commands/, "a long Goal does not crowd out Commands");
  assert.match(text, /cut here/);
});

test("checkpoint warns when the file it wrote is over the size line", async () => {
  const s = setup();
  const out = await s.checkpoint({ goal: "g", current_step: "z".repeat(40_000) });
  assert.match(out, /too big to re-read after a compaction/);
});

test("the /compact instructions ask for commands verbatim and still read back as a card", () => {
  const text = compactionInstructions({ reason: "Step done.", statePath: "/home/user/state.md" });
  assert.match(text, /Keep verbatim[^.]*Commands section/);
  const card = promptCard(text);
  assert.equal(card?.reason, "Step done.");
  assert.equal(card?.statePath, "/home/user/state.md");
});
