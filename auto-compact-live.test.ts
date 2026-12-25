/**
 * `smart-session-owns-compaction`, against the real Claude Code: a managed session never gets an `auto` compaction,
 * and its `/compact` still works.
 *
 * Live and opt-in (`SMART_SESSION_LIVE_CLAUDE=1`): it runs `claude -p` on Haiku a few times with the logged-in
 * account, so CI skips it. Each run gets the env the real session-open contribution gives a managed session, a 3%
 * auto-compact threshold (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, which can only lower it) so a short session is past it,
 * no settings but a logging `PostCompact` hook, and a debug log. Claude Code logs `autocompact:` each time it weighs
 * an automatic compaction (`RESEARCH.md` §3.8). The control run, with no switch, must weigh one; the managed run must
 * weigh none and record no `auto` PostCompact; `/compact` in the managed session must write a compact boundary.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { PluginServerContext } from "@getpaseo/plugin/server";

const live = process.env.SMART_SESSION_LIVE_CLAUDE === "1";
const AGENT = "agent-live";

test("a managed session never gets an auto compaction from Claude Code, and its /compact still works", { skip: !live && "set SMART_SESSION_LIVE_CLAUDE=1 to run against the logged-in claude" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "auto-compact-live-"));
  process.env.PASEO_HOME = join(dir, "paseo");
  mkdirSync(join(process.env.PASEO_HOME, "plugin-data", "smart-session"), { recursive: true });
  const { contributeSessionMcp } = await import("./server/session-mcp.ts");
  const { setEnrolled } = await import("./server/settings.ts");
  await setEnrolled(AGENT, true);
  let open: any;
  contributeSessionMcp({ before(_name: string, handler: unknown) { open = handler; return () => undefined; } } as unknown as PluginServerContext, async () => ({}));
  const opened = await open({ request: { agentId: AGENT, provider: "claude", purpose: "interactive", reason: "create", workspaceId: "w", cwd: dir, labels: {}, env: {}, mcpServers: {}, tools: [] } });
  const managedEnv: Record<string, string> = { DISABLE_AUTO_COMPACT: opened.env.DISABLE_AUTO_COMPACT };
  assert.equal(managedEnv.DISABLE_AUTO_COMPACT, "1");

  const events = join(dir, "post-compact.jsonl");
  const hook = join(dir, "hook.mjs");
  writeFileSync(hook, `import { appendFileSync } from "node:fs"; let s = ""; process.stdin.on("data", (c) => s += c).on("end", () => appendFileSync(${JSON.stringify(events)}, s.trim() + "\\n"));`);
  const settings = join(dir, "settings.json");
  writeFileSync(settings, JSON.stringify({ hooks: { PostCompact: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(hook)}` }] }] } }));

  const run = (name: string, extra: Record<string, string>, args: string[]) => {
    const env: Record<string, string | undefined> = { ...process.env, ...extra, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "3" };
    delete env.PASEO_AGENT_ID;
    delete env.SMART_SESSION_TOOLS;
    const log = join(dir, `${name}.log`);
    const out = execFileSync("claude", ["-p", "--model", "haiku", "--setting-sources", "", "--settings", settings, "--debug-file", log, "--output-format", "json", ...args], { env, cwd: dir, encoding: "utf8", timeout: 180_000 });
    const weighed = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.includes("autocompact:")).length : 0;
    return { sessionId: (JSON.parse(out) as { session_id: string }).session_id, weighed };
  };
  const triggers = () => (existsSync(events) ? readFileSync(events, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { trigger?: string }).trigger) : []);

  const control = run("control", {}, ["Reply with the word ok"]);
  const controlNext = run("control-2", {}, ["--resume", control.sessionId, "Reply with the word ok"]);
  assert.ok(control.weighed + controlNext.weighed > 0, "without the switch Claude Code weighs an automatic compaction");

  const fromManaged = triggers().length;
  const managed = run("managed", managedEnv, ["Reply with the word ok"]);
  const managedNext = run("managed-2", managedEnv, ["--resume", managed.sessionId, "Reply with the word ok"]);
  assert.equal(managed.weighed + managedNext.weighed, 0, "a managed session never weighs one");
  const before = triggers().length;
  run("managed-compact", managedEnv, ["--resume", managed.sessionId, "/compact"]);
  const after = triggers().slice(before);
  assert.deepEqual(after, ["manual"], "its /compact still runs, as a manual one");
  assert.ok(!triggers().slice(fromManaged).includes("auto"), "no auto PostCompact in the managed session");
});
