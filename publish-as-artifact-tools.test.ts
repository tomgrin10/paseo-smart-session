/**
 * `helper-tool-agnostic`: a publish-as helper works whether its session has Claude's built-in Artifact
 * tool or the claude-artifacts MCP tools that replace it for some logins, and Claude Code can swap one
 * for the other between two turns of the same session. Root cause (2026-12-22): the main account's
 * sessions lost the Artifact tool, the helper's prompt allowed no other tool, and every republish
 * failed. The helpers here are stand-ins that do what their prompt asks with whichever tools they have.
 */
import "./test-tmp.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZeroSubAccount } from "./shared/guard/zerosub.ts";
import { MCP_ARTIFACTS, type TurnItem } from "./shared/publish-as.ts";
import { runHelper, type HelperJob, type HelperOps } from "./server/publish-as.ts";

const TARGET = { id: "claude-main", label: "Main", provider: "claude" } as unknown as ZeroSubAccount;
const URL = "https://claude.ai/artifact/AbCdEf123";
const SLUG = "00000000-0000-4000-8000-000000000001";
const NO_TOOL = '{"url": null, "error": "no artifact tool"}';

/** How the Artifact tool's read header names who a page is shared with (the org wording is the live one). */
const SHARED_PHRASE: Record<string, string> = {
  // A private page's header goes on to list the sharing its owner could choose (live wording).
  owner: ", private (from the page's Share menu the user's plan and organization allow: specific users, the user's organization, anyone with the link — a public link can still be unavailable for what this page uses; the menu says why)",
  public: ", shared with anyone with the link",
  org: ", shared with your organization (viewers see updates immediately)", users: ", shared with 2 people",
};
/** publish_files' refusal when shared_live doesn't state who the page is already shared with (live wording). */
const sharedLiveRefusal = (read: string) => `{"type":"tool_result","content":"publish_files failed (HTTP 422): nothing was published: the artifact's read value is \\"${read}\\", so the call must say shared_live \\"${read}\\"; that states who it is already shared with and changes nothing","is_error":true}`;
const sharedLiveUnwanted = '{"type":"tool_result","content":"publish_files failed (HTTP 422): nothing was published: the artifact\'s read value is \\"owner\\", so leave shared_live out","is_error":true}';

interface Page { version: string; read: string; title: string; files: Map<string, string> }
type Tools = "native" | "mcp" | "none";

/** One page service and a helper session whose tools are `tools` (or, per turn, `toolsByTurn`). */
function world(options: { tools?: Tools; toolsByTurn?: Tools[]; pages?: Record<string, Partial<Page>>; changeBeforePublish?: boolean } = {}) {
  const pages = new Map<string, Page>(Object.entries(options.pages ?? {}).map(([url, page]) => [url, { version: "v1", read: "owner", title: "Old title", files: new Map([["index.html", "<p>old</p>"]]), ...page }]));
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  const prompts: string[] = [];
  let items: TurnItem[] = [];
  let last: string | null = null;
  let turn = 0;
  const bump = (page: Page) => { page.version = `v${Number(page.version.slice(1)) + 1}`; };
  const mcp = (name: string, input: Record<string, unknown>): { output: string; failed: boolean } => {
    const page = typeof input.slug === "string" ? pages.get(input.slug) : undefined;
    if (name === "get_artifact") return page ? { output: JSON.stringify({ output: { read: page.read, slug: SLUG, title: page.title, url: input.slug, version: page.version } }), failed: false } : { output: "get_artifact failed (HTTP 404): not found", failed: true };
    if (name === "read_artifact") return page ? { output: `${JSON.stringify({ read: page.read, url: input.slug, version: page.version })}<doc>${page.files.get("index.html")}</doc>`, failed: false } : { output: "read_artifact failed (HTTP 404): not found", failed: true };
    if (name === "list_files") return page ? { output: JSON.stringify({ output: { files: [...page.files.keys()].map((path) => ({ path })), version: page.version } }), failed: false } : { output: "not found", failed: true };
    if (name === "upload_asset" && page && page.read !== "owner" && input.shared_live !== page.read) return { output: sharedLiveRefusal(page.read), failed: true };
    if (name === "upload_asset") return page ? { output: JSON.stringify({ output: { assets: [{ id: "a1", url: `${input.slug}/assets/a1.png` }] } }), failed: false } : { output: "not found", failed: true };
    if (name === "publish_files") {
      if (page) {
        if (options.changeBeforePublish) bump(page);
        if (input.base_version !== page.version) return { output: `publish_files failed (HTTP 409): ${JSON.stringify({ conflict: true, error: "Nothing was published: base_version is not the live version.", live: page.version })}`, failed: true };
        if (page.read === "owner" && input.shared_live !== undefined) return { output: sharedLiveUnwanted, failed: true };
        if (page.read !== "owner" && input.shared_live !== page.read) return { output: sharedLiveRefusal(page.read), failed: true };
        bump(page);
        for (const file of input.files as { as: string; path: string }[]) page.files.set(file.as, file.path);
        for (const path of (input.remove as string[] | undefined) ?? []) page.files.delete(path);
        return { output: `${JSON.stringify({ read: page.read, url: input.slug, version: page.version })}When you tell the user, say you created or updated the artifact.`, failed: false };
      }
      if (typeof input.title !== "string") return { output: "publish_files failed (HTTP 400): title is required when creating", failed: true };
      const url = `https://claude.ai/artifact/New${pages.size}`;
      pages.set(url, { version: "v1", read: "owner", title: input.title, files: new Map((input.files as { as: string; path: string }[]).map((file) => [file.as, file.path])) });
      return { output: `${JSON.stringify({ read: "owner", url, version: "v1" })}When you tell the user, say you created or updated the artifact.`, failed: false };
    }
    return { output: `${name}: not simulated`, failed: true };
  };
  const native = (input: Record<string, unknown>): string => {
    const page = typeof input.url === "string" ? pages.get(input.url) : undefined;
    if (input.action === "read") return page ? `[Artifact ${SLUG} (version ${page.version}) — owned by you${SHARED_PHRASE[page.read] ?? ""}; raw HTML follows]\nFull HTML saved to /tmp/saved.html.` : "Error: not found";
    if (page) bump(page);
    const url = typeof input.url === "string" ? input.url : `https://claude.ai/artifact/New${pages.size}`;
    if (!page) pages.set(url, { version: "v1", read: "owner", title: "t", files: new Map() });
    return `Published ${String(input.file_path)} at ${url} (Version 2, version id ${pages.get(url)!.version})`;
  };
  const ops: HelperOps = {
    async create() { return null; },
    async pin() {},
    async reload() {},
    async sessionAccount() { return TARGET.id; },
    async send(_id, prompt) {
      prompts.push(prompt);
      const tools = options.toolsByTurn?.[turn] ?? options.tools ?? "mcp";
      turn += 1;
      items = [];
      last = NO_TOOL;
      if (tools === "native") {
        const block = prompt.match(/Call the (\w+) tool once with exactly these parameters:\n```json\n([\s\S]*?)\n```/);
        if (!block) return;
        const input = JSON.parse(block[2]!) as Record<string, unknown>;
        calls.push({ tool: block[1]!, input });
        items.push({ kind: "tool", name: block[1]!, input, output: native(input), failed: false });
        last = '{"done": true}';
        return;
      }
      if (tools === "none") return;
      // An MCP-only session: the claude-artifacts call the prompt offers in place of a missing Artifact tool.
      for (const path of prompt.match(/You may Read these files, and no others, before that call: (.+)\n/)?.[1]?.split(", ") ?? []) {
        reads.push(path);
        items.push({ kind: "tool", name: "Read", input: { file_path: path }, output: "…", failed: false });
      }
      const block = prompt.match(/If you have no tool named \w+, call (\S+) once with exactly these parameters instead:\n```json\n([\s\S]*?)\n```/);
      if (!block) return;
      const input = JSON.parse(block[2]!) as Record<string, unknown>;
      calls.push({ tool: block[1]!, input });
      const result = mcp(block[1]!.slice(MCP_ARTIFACTS.length), input);
      items.push({ kind: "tool", name: block[1]!, input, output: result.output, failed: result.failed });
      last = '{"done": true}';
    },
    async wait() { return { status: "idle", error: null, lastMessage: last }; },
    async turn() { return items; },
    async archive() {},
    async asks() { return []; },
    async answer() {},
    async archiveWorkspace() {},
  };
  return { ops, pages, calls, reads, prompts };
}

function stagedPage(html = "<!doctype html><html><head><title>Probe page</title></head><body>acme</body></html>"): { dir: string; page: string; css: string } {
  const dir = mkdtempSync(join(tmpdir(), "ss-tools-"));
  writeFileSync(join(dir, "page.html"), html);
  writeFileSync(join(dir, "site.css"), "p{}");
  return { dir, page: join(dir, "page.html"), css: join(dir, "site.css") };
}

const job = (input: Record<string, unknown>, cwd: string, extra: Partial<HelperJob> = {}): HelperJob => ({ target: TARGET, input, cwd, ...extra });
const names = (calls: { tool: string }[]) => calls.map((call) => call.tool.replace(MCP_ARTIFACTS, "mcp:"));

test("helper-tool-agnostic: a new page publishes with publish_files when the session has no Artifact tool", async () => {
  const w = world();
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.page, icon: "test" }, staged.dir));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.match(result.url ?? "", /^https:\/\/claude\.ai\/artifact\/New/);
  assert.equal(result.versionId, "v1");
  assert.deepEqual(names(w.calls), ["mcp:publish_files"]);
  assert.deepEqual(w.calls[0]!.input, { title: "Probe page", icon: "test", files: [{ as: "index.html", path: staged.page }] }, "the page's own title; the file served as the page");
  assert.deepEqual(w.reads, [staged.page], "it may Read only the file it publishes");
});

test("helper-tool-agnostic: an update keeps its url, checks the live version, and sends it as base_version", async () => {
  const w = world({ pages: { [URL]: { version: "v4", read: "users", title: "Team page" } } });
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL, files: { "site.css": { from: staged.css }, "old.js": null } }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(result.url, URL, "the page's existing url");
  assert.equal(result.versionId, "v5");
  assert.deepEqual(names(w.calls), ["mcp:get_artifact", "mcp:publish_files"]);
  assert.deepEqual(w.calls[1]!.input, {
    slug: URL, base_version: "v4", shared_live: "users",
    files: [{ as: "index.html", path: staged.page }, { as: "site.css", path: staged.css }], remove: ["old.js"],
  });
  assert.deepEqual([...w.reads].sort(), [staged.css, staged.page].sort());
});

test("helper-tool-agnostic: a page changed since the caller saw it is reported, never overwritten", async () => {
  const before = world({ pages: { [URL]: { version: "v5" } } });
  const staged = stagedPage();
  const stale = await runHelper(before.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(stale.outcome, "conflict");
  assert.equal(stale.versionId, "v5");
  assert.deepEqual(names(before.calls), ["mcp:get_artifact"], "nothing sent to publish_files");
  // Changed between the check and the publish: the server's 409 is the same conflict.
  const race = world({ pages: { [URL]: { version: "v4" } }, changeBeforePublish: true });
  const raced = await runHelper(race.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(raced.outcome, "conflict");
  assert.equal(raced.versionId, "v5");
  assert.equal(race.pages.get(URL)!.files.get("index.html"), "<p>old</p>", "not overwritten");
});

test("helper-tool-agnostic: Artifact gone between the read and the publish still publishes, on the version it read", async () => {
  const w = world({ toolsByTurn: ["native", "mcp"], pages: { [URL]: { version: "v4" } } });
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.deepEqual(names(w.calls), ["Artifact", "mcp:publish_files"]);
  assert.equal(w.calls[1]!.input.base_version, "v4");
});

test("helper-tool-agnostic: an asset upload and a read use their claude-artifacts equivalents", async () => {
  const staged = stagedPage();
  writeFileSync(join(staged.dir, "logo.png"), "png");
  const up = world({ pages: { [URL]: { version: "v2" } } });
  const uploaded = await runHelper(up.ops, job({ asset: true, url: URL, file_path: join(staged.dir, "logo.png") }, staged.dir, { expectedVersion: "v2" }));
  assert.equal(uploaded.outcome, "published", uploaded.error ?? "");
  assert.deepEqual(up.calls[1], { tool: `${MCP_ARTIFACTS}upload_asset`, input: { slug: URL, files: [{ name: "logo.png", path: join(staged.dir, "logo.png") }] } });
  assert.match(uploaded.resultText ?? "", /assets\/a1\.png/, "the caller gets the asset's url");
  const read = world({ pages: { [URL]: { version: "v3" } } });
  const done = await runHelper(read.ops, job({ action: "read", url: URL }, staged.dir, { mode: "access" }));
  assert.equal(done.outcome, "done", done.error ?? "");
  assert.equal(done.versionId, "v3");
  assert.deepEqual(names(read.calls), ["mcp:read_artifact"]);
  assert.match(done.resultText ?? "", /<p>old<\/p>/);
});

test("helper-tool-agnostic: with neither tool, or a call with no equivalent, the helper says so in one line", async () => {
  const staged = stagedPage();
  const none = await runHelper(world({ tools: "none" }).ops, job({ file_path: staged.page }, staged.dir));
  assert.equal(none.outcome, "failed");
  assert.match(none.error ?? "", /^Neither Claude's Artifact tool nor the claude-artifacts tools are available in Main's session, so nothing was sent\.$/);
  const typed = await runHelper(world().ops, job({ type_url: "https://claude.ai/types/x", title: "T" }, staged.dir));
  assert.equal(typed.outcome, "failed");
  assert.match(typed.error ?? "", /^Main's session has only the claude-artifacts tools, and this call \(.+\) has no equivalent there yet, so nothing was sent\.$/);
});

test("helper-tool-agnostic invariant: every helper prompt offers the Artifact call and its claude-artifacts equivalent, or says there is none", async () => {
  const staged = stagedPage();
  const w = world({ tools: "native", pages: { [URL]: { version: "v1" } } });
  await runHelper(w.ops, job({ file_path: staged.page }, staged.dir));
  await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v1" }));
  await runHelper(w.ops, job({ action: "read", url: URL }, staged.dir, { mode: "access" }));
  await runHelper(w.ops, job({ action: "list", scope: "files", url: URL }, staged.dir, { mode: "access" }));
  await runHelper(w.ops, job({ action: "get", url: URL, collection: "c" }, staged.dir, { mode: "access", tool: "ArtifactData" }));
  assert.ok(w.prompts.length >= 6);
  for (const prompt of w.prompts) {
    assert.match(prompt, /Call the \w+ tool once with exactly these parameters:/);
    assert.match(prompt, /If you have no tool named \w+, (call mcp__claude-artifacts__\w+ once with exactly these parameters instead|call no other tool)/, prompt);
    assert.match(prompt, /"error": "no artifact tool"/);
    assert.doesNotMatch(prompt, /mcp__claude-artifacts__\*|claude-artifacts__\w*\*/, "never a wildcard");
  }
  // The native path is unchanged: still Artifact, still no file Read.
  assert.deepEqual(names(w.calls), ["Artifact", "Artifact", "Artifact", "Artifact", "Artifact", "ArtifactData"]);
});

test("helper-tool-agnostic: an org-shared page read with Artifact then updated with publish_files states shared_live", async () => {
  // Live 2026-12-22: the view ran on the Artifact tool, the publish on publish_files (the tool was gone by then),
  // and the update was refused for want of shared_live "org", which only the claude-artifacts view had carried.
  const w = world({ toolsByTurn: ["native", "mcp"], pages: { [URL]: { version: "v4", read: "org", title: "Shared page" } } });
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(result.url, URL);
  assert.deepEqual(names(w.calls), ["Artifact", "mcp:publish_files"], "the read header said who it is shared with: no refused call");
  assert.equal(w.calls[1]!.input.shared_live, "org");
  assert.equal(w.pages.get(URL)!.read, "org", "sharing unchanged");
});

test("helper-tool-agnostic: a refusal that names the page's sharing is retried once with that shared_live", async () => {
  // A sharing the read header words in a way this doesn't know: the refusal states it, and stating it changes nothing.
  const w = world({ toolsByTurn: ["native", "mcp", "mcp"], pages: { [URL]: { version: "v4", read: "users", title: "Team page" } } });
  const staged = stagedPage();
  const original = SHARED_PHRASE.users;
  SHARED_PHRASE.users = ", visible to a few teammates";
  try {
    const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
    assert.equal(result.outcome, "published", result.error ?? "");
    assert.deepEqual(names(w.calls), ["Artifact", "mcp:publish_files", "mcp:publish_files"]);
    assert.equal(w.calls[1]!.input.shared_live, undefined);
    assert.equal(w.calls[2]!.input.shared_live, "users");
    assert.equal(w.pages.get(URL)!.read, "users", "sharing unchanged");
  } finally { SHARED_PHRASE.users = original; }
});

test("helper-tool-agnostic: an asset upload to an org-shared page states shared_live", async () => {
  const w = world({ toolsByTurn: ["native", "mcp"], pages: { [URL]: { version: "v4", read: "org", title: "Shared page" } } });
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.css, url: URL, asset: true }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(w.calls.at(-1)!.input.shared_live, "org");
});

test("helper-tool-agnostic: a private page read with Artifact then updated with publish_files sends no shared_live", async () => {
  // Live 2026-12-22: the private page's header lists "anyone with the link" among the choices, which was taken for its sharing.
  const w = world({ toolsByTurn: ["native", "mcp"], pages: { [URL]: { version: "v4", read: "owner", title: "Mine" } } });
  const staged = stagedPage();
  const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.deepEqual(names(w.calls), ["Artifact", "mcp:publish_files"]);
  assert.equal(w.calls[1]!.input.shared_live, undefined);
});

test("helper-tool-agnostic: a refusal that says to leave shared_live out is retried once without it", async () => {
  const w = world({ toolsByTurn: ["native", "mcp", "mcp"], pages: { [URL]: { version: "v4", read: "owner", title: "Mine" } } });
  const staged = stagedPage();
  const original = SHARED_PHRASE.owner;
  SHARED_PHRASE.owner = SHARED_PHRASE.org;
  try {
    const result = await runHelper(w.ops, job({ file_path: staged.page, url: URL }, staged.dir, { expectedVersion: "v4" }));
    assert.equal(result.outcome, "published", result.error ?? "");
    assert.deepEqual(w.calls.slice(1).map((call) => call.input.shared_live), ["org", undefined]);
  } finally { SHARED_PHRASE.owner = original; }
});
