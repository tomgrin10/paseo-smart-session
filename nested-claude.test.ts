/**
 * hooks-act-only-for-the-agents-own-session: a `claude -p` an agent runs from its own shell inherits PASEO_AGENT_ID and
 * runs the same user-level hooks. Root cause (2026-12-24): the agent id was taken as proof the session is the agent, so
 * the child wrote the agent's turn end, took its notices and was asked to compact.
 */
import "./test-tmp.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isNested, nameSession } from "./server/hooklib/nested.mjs";

const AGENT = "a1", OWN = "11111111-aaaa", CHILD = "22222222-bbbb";

test("another session's id in the shell variable means a child; none, or its own, means the agent", () => {
  const event = { session_id: OWN };
  assert.equal(isNested(event, { SMART_SESSION_SHELL_OF: "", CODEX_THREAD_ID: "" }), false, "the agent, as launched");
  assert.equal(isNested(event, { SMART_SESSION_SHELL_OF: OWN }), false);
  assert.equal(isNested(event, { SMART_SESSION_SHELL_OF: CHILD }), true);
  assert.equal(isNested(event, { SMART_SESSION_SHELL_OF: "", CODEX_THREAD_ID: "t-1" }), true, "started by a Codex agent");
  assert.equal(isNested(event, { CODEX_THREAD_ID: "t-1" }), false, "opened before 3.11: nothing was cleared at launch");
  assert.equal(isNested({}, { SMART_SESSION_SHELL_OF: CHILD }), false);
});

test("SessionStart names the session to its shell, and gives a child auto-compact back only when Smart Session took it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ss-nested-")), file = join(dir, "env.sh");
  const event = { hook_event_name: "SessionStart", session_id: OWN }, env = { CLAUDE_ENV_FILE: file, PASEO_AGENT_ID: AGENT };
  nameSession(event, { CLAUDE_ENV_FILE: file });
  nameSession({ ...event, session_id: "x; rm -rf /" }, env);
  nameSession({ ...event, hook_event_name: "Stop" }, env);
  assert.equal(existsSync(file), false, "not an agent, not an id, not a start");
  nameSession(event, env);
  assert.equal(readFileSync(file, "utf8").trim(), `export SMART_SESSION_SHELL_OF=${OWN}`);
  nameSession(event, { ...env, SMART_SESSION_AUTO_COMPACT_OFF: "1" });
  assert.match(readFileSync(file, "utf8"), /unset DISABLE_AUTO_COMPACT SMART_SESSION_AUTO_COMPACT_OFF/);
});

test("in a child every hook is silent and records nothing; in the agent they still speak", async () => {
  const run = (script: string, event: Record<string, unknown>, shellOf: string) => {
    const home = mkdtempSync(join(tmpdir(), "ss-nested-")), data = join(home, "plugin-data", "smart-session");
    mkdirSync(join(data, "managed"), { recursive: true });
    writeFileSync(join(data, "managed", `${AGENT}.json`), JSON.stringify({ managed: true, at: new Date().toISOString() }));
    const transcript = join(home, "t.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-6", usage: { input_tokens: 950_000, output_tokens: 1 } } })}\n`);
    return new Promise<{ out: string; data: string }>((done) => {
      const child = spawn(process.execPath, [script], { env: { ...process.env, PASEO_HOME: home, PASEO_AGENT_ID: AGENT, SMART_SESSION_SHELL_OF: shellOf, CODEX_THREAD_ID: "", SMART_SESSION_TOOLS: "native" }, stdio: ["pipe", "pipe", "ignore"] });
      let out = ""; child.stdout.on("data", (c) => (out += c)); child.on("close", () => done({ out, data }));
      child.stdin.end(JSON.stringify({ session_id: OWN, transcript_path: transcript, cwd: home, ...event }));
    });
  };
  const cases: [string, Record<string, unknown>][] = [
    ["hooks/context-threshold.mjs", { hook_event_name: "PostToolUse", tool_name: "Bash" }],
    ["hooks/ask-compact.mjs", { hook_event_name: "Stop" }],
    ["hooks/post-compact.mjs", { hook_event_name: "PostCompact", trigger: "auto" }],
    ["hooks/detached.mjs", { hook_event_name: "UserPromptSubmit", prompt: "hi" }],
  ];
  await Promise.all(cases.map(async ([script, event]) => {
    const { out, data } = await run(script, event, CHILD);
    assert.equal(out, "", script);
    for (const left of ["turn-ends", "compaction-events.jsonl", "latches", "asks"]) assert.equal(existsSync(join(data, left)), false, `${script}: ${left}`);
  }));
  assert.match((await run(...cases[0]!, "")).out, /conversation/, "the agent itself is told");
  assert.equal(existsSync(join((await run(...cases[1]!, "")).data, "turn-ends", `${AGENT}.json`)), true, "and its turn end is recorded");
});
