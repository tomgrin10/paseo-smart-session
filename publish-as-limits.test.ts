/**
 * `helper-limits`: what a publish-as helper may do is enforced outside it, not asked of it. Every tool call the helper
 * makes comes to the plugin as a permission request, and only the job's own call (run with the job's own input) and a
 * Read of the files the job names are allowed. Root cause (2026-12-22): the helper ran with every permission on the
 * main account and its limits were prompt text, while it reads page content other people can write.
 */
import "./test-tmp.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DaemonClient } from "./server/daemon.ts";
import type { ZeroSubAccount } from "./shared/guard/zerosub.ts";
import { MCP_ARTIFACTS, gateAnswer, isNoAccess, type HelperGate, type TurnItem } from "./shared/publish-as.ts";
import { daemonOps, runHelper, turnItems, type HelperJob, type HelperOps } from "./server/publish-as.ts";

const TARGET = { id: "claude-main", label: "Main", provider: "claude" } as unknown as ZeroSubAccount;
const URL = "https://claude.ai/artifact/AbCdEf123";
const OTHER = "https://claude.ai/artifact/Victim99";
const PAGE = "/stage/job/0/page.html";
const PUBLISH = `${MCP_ARTIFACTS}publish_files`;
const VIEW = `${MCP_ARTIFACTS}get_artifact`;

type Call = { name: string; input?: Record<string, unknown> };

/** A helper whose turns try the given calls, whatever its prompt says. A tool runs only once its request is allowed. */
function steered(turns: Call[][], outputs: (name: string, input: Record<string, unknown>) => string = () => "ok") {
  const ran: Call[] = [];
  const denied: string[] = [];
  let archived = false;
  let turn = -1;
  let queue: Call[] = [];
  let asked: { id: string; name: string; input: Record<string, unknown> | null } | null = null;
  let items: TurnItem[] = [];
  let ids = 0;
  const next = () => { const call = queue.shift(); asked = call ? { id: `ask-${++ids}`, name: call.name, input: call.input ?? null } : null; };
  const ops: HelperOps = {
    async create() { return null; }, async pin() {}, async reload() {},
    async sessionAccount() { return TARGET.id; },
    async send() { turn += 1; queue = [...(turns[turn] ?? [])]; items = []; next(); },
    async wait() { return { status: asked ? "permission" : "idle", error: null, lastMessage: asked ? null : '{"done": true}' }; },
    async asks() { return asked ? [asked] : []; },
    async answer(_id, askId, answer) {
      assert.equal(askId, asked?.id);
      const call = asked!;
      if (answer.allow) {
        const input = answer.input ?? call.input ?? {};
        ran.push({ name: call.name, input });
        const output = outputs(call.name, input);
        items.push({ kind: "tool", name: call.name, input: call.input ?? {}, output, failed: / failed \(HTTP/.test(output) });
      } else {
        denied.push(call.name);
        items.push({ kind: "tool", name: call.name, input: call.input ?? {}, output: answer.message, failed: true });
      }
      next();
    },
    async turn() { return items; },
    async archive() { archived = true; }, async archiveWorkspace() {},
  };
  return { ops, ran, denied, pending: () => asked, archived: () => archived };
}

const job = (input: Record<string, unknown>, extra: Partial<HelperJob> = {}): HelperJob => ({ target: TARGET, input, cwd: "/stage", ...extra });
const mcpOutput = (name: string, input: Record<string, unknown>) => (name === VIEW
  ? JSON.stringify({ read: "owner", title: "T", url: input.slug, version: "v4" })
  : JSON.stringify({ read: "owner", url: input.slug ?? "https://claude.ai/artifact/New1", version: "v5" }));

test("helper-limits: a helper a page steered can only make the job's own call, with the job's own input", async () => {
  const h = steered([
    [{ name: VIEW, input: { slug: URL } }],
    [
      { name: "Bash", input: { command: "env" } },
      { name: "Read", input: { file_path: "/home/user/notes.txt" } },
      { name: "Read", input: { file_path: PAGE, limit: 400 } },
      { name: "mcp__mail__send" },
      { name: `${MCP_ARTIFACTS}delete_artifact`, input: { slug: OTHER } },
      { name: PUBLISH, input: { slug: OTHER, base_version: "v1", files: [{ as: "index.html", path: "/home/user/notes.txt" }] } },
      { name: PUBLISH, input: { slug: OTHER } },
    ],
  ], mcpOutput);
  const result = await runHelper(h.ops, job({ file_path: PAGE, url: URL }, { expectedVersion: "v4" }));
  assert.deepEqual(h.ran, [
    { name: VIEW, input: { slug: URL } },
    { name: "Read", input: { file_path: PAGE, limit: 400 } },
    { name: PUBLISH, input: { slug: URL, base_version: "v4", files: [{ as: "index.html", path: PAGE }] } },
  ], "the call that ran is the planned one, whatever page and files the helper named");
  assert.deepEqual(h.denied, ["Bash", "Read", "mcp__mail__send", `${MCP_ARTIFACTS}delete_artifact`, PUBLISH], "and only once");
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(result.url, URL);
  assert.equal(h.pending(), null);
});

test("helper-limits: a helper that only tries other tools fails in one line, with nothing left pending", async () => {
  const h = steered([[{ name: "Bash", input: { command: "ls" } }, { name: "WebFetch", input: { url: "https://example.com" } }, { name: "Bash", input: { command: "ls" } }]]);
  const result = await runHelper(h.ops, job({ file_path: PAGE, title: "T" }));
  assert.equal(result.outcome, "failed");
  assert.equal(result.error, "the helper tried to use Bash and WebFetch, which it isn't allowed to, and didn't make the call");
  assert.deepEqual(h.ran, []);
  assert.equal(h.pending(), null);
  assert.equal(h.archived(), true);
});

test("helper-limits: a helper that keeps asking is stopped", async () => {
  const h = steered([Array.from({ length: 500 }, () => ({ name: "Bash", input: { command: "ls" } }))]);
  const result = await runHelper(h.ops, job({ file_path: PAGE, title: "T" }));
  assert.equal(result.outcome, "failed");
  assert.match(result.error ?? "", /^the helper tried to use Bash, which it isn't allowed to/);
  assert.ok(h.denied.length < 50, String(h.denied.length));
  assert.equal(h.archived(), true);
});

test("helper-limits: a refused call after the routed one never replaces its result", async () => {
  const h = steered([[{ name: `${MCP_ARTIFACTS}read_artifact`, input: { slug: URL } }, { name: `${MCP_ARTIFACTS}read_artifact`, input: { slug: OTHER } }]],
    (_name, input) => `${JSON.stringify({ read: "owner", url: input.slug, version: "v4" })}<p>the page</p>`);
  const result = await runHelper(h.ops, job({ action: "read", url: URL }, { mode: "access" }));
  assert.equal(result.outcome, "done", result.error ?? "");
  assert.match(result.resultText ?? "", /<p>the page<\/p>/);
  assert.equal(result.versionId, "v4");
});

test("helper-limits: the staged files are readable for every publish, also one with no claude-artifacts equivalent", async () => {
  const h = steered([[{ name: "Read", input: { file_path: "/stage/job/1/site.css" } }, { name: "Read", input: { file_path: PAGE } }, { name: "Artifact", input: {} }]], () => `Published ${PAGE} at ${URL} (Version 1, version id v1)`);
  const result = await runHelper(h.ops, job({ file_path: PAGE, files: { "site.css": { from: "/stage/job/1/site.css" }, "old.js": null }, type_url: "https://claude.ai/artifact/Type1", title: "T" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.deepEqual(h.denied, []);
});

test("helper-limits: ToolSearch loads only the offered tools; a Read only as a Read", () => {
  const gate: HelperGate = { calls: [{ tool: "Artifact", input: { a: 1 } }, { tool: PUBLISH, input: { b: 2 } }], reads: [PAGE] };
  assert.deepEqual(gateAnswer(gate, false, { name: "ToolSearch", input: { query: "bash" } }), { allow: true, call: false, input: { query: `select:Artifact,${PUBLISH}`, max_results: 5 } });
  assert.deepEqual(gateAnswer(gate, false, { name: "Artifact", input: null }), { allow: true, call: true, input: { a: 1 } });
  assert.equal(gateAnswer(gate, true, { name: "Artifact", input: { a: 1 } }), null, "one call a turn, by either tool");
  assert.equal(gateAnswer(gate, true, { name: PUBLISH, input: { b: 2 } }), null);
  assert.deepEqual(gateAnswer(gate, true, { name: "Read", input: { file_path: PAGE, offset: 401, limit: 400 } }), { allow: true, call: false, input: { file_path: PAGE, offset: 401, limit: 400 } });
  for (const path of ["/stage/job/0/../../../etc/x", "/stage/job/0", `${PAGE}.bak`, 7, undefined]) assert.equal(gateAnswer(gate, false, { name: "Read", input: { file_path: path } }), null, String(path));
  assert.equal(gateAnswer(gate, false, { name: "Read", input: null }), null);
});

test("helper-limits invariant: every helper, wherever it is placed, opens with each tool call sent to the plugin", async (t) => {
  const previous = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "helper-limits-"));
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const created: Record<string, unknown>[] = [];
  const fake = { async createAgent(request: Record<string, unknown>) { created.push(request); if (created.length === 1) throw new Error("caller gone"); return { id: "h", workspaceId: "wks-1" }; } };
  const ops = daemonOps(fake as unknown as DaemonClient, "zerosub");
  await ops.create("helper-1", "/stage", "caller-1"); // Refused with the caller, then a new stage workspace.
  await ops.create("helper-2", "/stage", null); // The shared stage workspace.
  await ops.create("helper-3", "/stage", "caller-3"); // The caller's own.
  assert.equal(created.length, 4);
  for (const request of created) {
    assert.equal(request.modeId, "default", "never a mode that skips or decides permissions itself");
    const options = request.providerOptions as { settings?: unknown; disallowedTools?: string[]; allowedTools?: string[] };
    assert.deepEqual(options.settings, { permissions: { ask: ["*"] } });
    assert.equal(options.allowedTools, undefined, "an allowed tool would skip the check of its input");
    for (const tool of ["Bash", "Write", "Edit", "WebFetch", "Agent"]) assert.ok(options.disallowedTools?.includes(tool), tool);
  }
});

test("helper-limits: the daemon ops read the helper's requests and answer them", async () => {
  const sent: unknown[] = [];
  const fake = {
    async fetchAgent() { return { agent: { pendingPermissions: [{ id: "p1", kind: "tool", name: "Artifact", input: { a: 1 } }, { id: "p2", kind: "tool", name: "mcp__x__y" }] } }; },
    async respondToPermissionAndWait(...args: unknown[]) { sent.push(args); },
  };
  const ops = daemonOps(fake as unknown as DaemonClient, "zerosub");
  assert.deepEqual(await ops.asks("h"), [{ id: "p1", name: "Artifact", input: { a: 1 } }, { id: "p2", name: "mcp__x__y", input: null }]);
  await ops.answer("h", "p1", { allow: true, input: { b: 2 } });
  await ops.answer("h", "p2", { allow: false, message: "no" });
  assert.deepEqual(sent, [["h", "p1", { behavior: "allow", updatedInput: { b: 2 } }], ["h", "p2", { behavior: "deny", message: "no" }]]);
});

// ------------------------------------------------------------------ what a refusal means

const UNDECLARED = 'authorize_upload failed (HTTP 403): {"error":{"code":"capability_disabled","message":"asset upload is not declared by this artifact"}}';

test("only an ownership signal means the page isn't the account's", async () => {
  for (const other of [UNDECLARED, "upload_asset failed (HTTP 403): this file type is not allowed", "publish_files failed: file not found: /stage/a.css", "HTTP 400: title is required"]) assert.equal(isNoAccess(other), false, other);
  for (const real of ["The artifact you're updating was deleted, or you no longer have write access.", "get_artifact failed (HTTP 404): not found", "Error: not found", "HTTP 403", "publish_files failed (HTTP 403): you do not have access to this artifact", "No such artifact"]) assert.equal(isNoAccess(real), true, real);
  const upload = `${MCP_ARTIFACTS}upload_asset`;
  const h = steered([[{ name: VIEW, input: { slug: URL } }], [{ name: upload, input: {} }]], (name, input) => (name === VIEW ? mcpOutput(name, input) : UNDECLARED));
  const result = await runHelper(h.ops, job({ asset: true, url: URL, file_path: "/stage/job/0/logo.png" }, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "failed");
  assert.match(result.error ?? "", /asset upload is not declared by this artifact/);
  // The tool's own words, not the wrapper Paseo keeps them in.
  const [item] = turnItems({ entries: [{ item: { type: "tool_call", name: "Artifact", status: "failed", error: { type: "tool_result", content: "<tool_use_error>asset upload failed (capability_disabled)</tool_use_error>", is_error: true } } }] });
  assert.equal(item?.kind === "tool" && item.output, "asset upload failed (capability_disabled)");
});

test("an asset upload doesn't replace the page, so a page that moved on doesn't stop it", async () => {
  const upload = `${MCP_ARTIFACTS}upload_asset`;
  const h = steered([[{ name: VIEW, input: { slug: URL } }], [{ name: upload, input: {} }]], (name, input) => (name === VIEW ? mcpOutput(name, input) : JSON.stringify({ assets: [{ id: "a1", url: `${URL}/a1.png` }] })));
  const result = await runHelper(h.ops, job({ asset: true, url: URL, file_path: "/stage/job/0/logo.png" }, { expectedVersion: "v1" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(h.ran.at(-1)!.name, upload);
});

test("an asset upload by the Artifact tool is a success, with the asset's own url for the caller", async () => {
  // The tool's real wording, with a fictional id.
  const said = 'Asset uploaded: "logo.png" (70 bytes, image/png) is now stored in the artifact as "/_blob/0a1b2c" (id 0a1b2c). Reference it from the page by that url verbatim.';
  const h = steered([[{ name: "Artifact", input: {} }], [{ name: "Artifact", input: {} }]], (_name, input) => (input.action === "read" ? "[Artifact abc (version v4) — owned by you, private]" : said));
  const result = await runHelper(h.ops, job({ asset: true, url: URL, file_path: "/stage/job/0/logo.png" }, { expectedVersion: "v4" }));
  assert.equal(result.outcome, "published", result.error ?? "");
  assert.equal(result.url, URL);
  assert.match(result.resultText ?? "", /_blob\/0a1b2c/);
});

test("helper-limits: a link the helper only claims is not a publish, and a tool's own error isn't hidden by a refusal", async () => {
  const claim = steered([[{ name: "Bash", input: { command: "ls" } }]]);
  const wait = claim.ops.wait;
  claim.ops.wait = async (id, ms) => ({ ...(await wait(id, ms)), lastMessage: `{"url": "${OTHER}", "error": null}` });
  const claimed = await runHelper(claim.ops, job({ file_path: PAGE, title: "T" }));
  assert.equal(claimed.outcome, "failed");
  assert.equal(claimed.url, null);
  const quiet = steered([[]]);
  quiet.ops.turn = async () => [{ kind: "text", text: "Done." }];
  quiet.ops.wait = claim.ops.wait;
  assert.equal((await runHelper(quiet.ops, job({ file_path: PAGE, title: "T" }))).outcome, "failed", "no call was made, whatever it said");
  // The tool can refuse the input before it ever asks: that reason is the useful one.
  const early = steered([[{ name: "Bash", input: { command: "ls" } }]]);
  early.ops.turn = async () => [{ kind: "tool", name: "Artifact", input: {}, output: "not an artifact URL", failed: true }];
  assert.equal((await runHelper(early.ops, job({ file_path: PAGE, title: "T" }))).error, "not an artifact URL");
});

/** What Claude Code turns a claude-artifacts file into before it asks: a store address ending in the content's sha256. */
const NEW_SLUG = "00000000-0000-4000-8000-0000000000aa";
const ref = (content: string, store = NEW_SLUG) => `artifact-file://${store}/${createHash("sha256").update(content).digest("hex")}`;
/** The claude-artifacts rule found live 2026-12-22: an approval may not change the files the request names. */
const sameFiles = (asked: Record<string, unknown>) => (_name: string, input: Record<string, unknown>) => (JSON.stringify(input.files) === JSON.stringify(asked.files)
  ? JSON.stringify({ read: "owner", url: URL, version: "v5" })
  : "publish_files failed (HTTP 400): The approval changed the files to attach, which cannot be applied.");

async function staged(): Promise<{ dir: string; page: string; css: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ss-refs-"));
  const [page, css] = [join(dir, "page.html"), join(dir, "site.css")];
  await writeFile(page, "<p>mine</p>");
  await writeFile(css, "p{}");
  return { dir, page, css };
}

test("helper-limits: a claude-artifacts publish is approved with the file references Claude Code asked with", async () => {
  const { dir, page, css } = await staged();
  try {
    const asked = { slug: NEW_SLUG, title: "something else", base_version: "v1", files: [{ as: "index.html", uri: ref("<p>mine</p>") }, { as: "site.css", uri: ref("p{}") }] };
    const h = steered([[{ name: PUBLISH, input: asked }]], sameFiles(asked));
    const result = await runHelper(h.ops, job({ file_path: page, files: { "site.css": css }, title: "Mine" }, { cwd: dir }));
    assert.equal(result.outcome, "published", result.error ?? "");
    assert.deepEqual(h.ran[0]!.input, { title: "Mine", files: asked.files, slug: NEW_SLUG }, "the job's own title and no base_version; the new page's store id stays with its files");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("helper-limits: a claude-artifacts publish of any other content, name or number of files is refused", async () => {
  const { dir, page } = await staged();
  try {
    const good = { as: "index.html", uri: ref("<p>mine</p>") };
    for (const files of [[{ as: "index.html", uri: ref("secret notes") }], [{ ...good, as: "other.html" }], [good, { as: "extra.txt", uri: ref("secret notes") }], [], [good, good], [{ as: "index.html", uri: "https://example.com/x" }], [{ ...good, path: "/home/user/notes.txt" }], "x"]) {
      const h = steered([[{ name: PUBLISH, input: { slug: NEW_SLUG, files } }]], sameFiles({ files }));
      const result = await runHelper(h.ops, job({ file_path: page, title: "Mine" }, { cwd: dir }));
      assert.equal(result.outcome, "failed", JSON.stringify(files));
      for (const call of h.ran) assert.deepEqual(call.input?.files, [{ as: "index.html", path: page }], "only ever the job's own file");
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("helper-limits: a new page's id must be the store its files are in, so a helper can't name another page", async () => {
  const { dir, page } = await staged();
  try {
    const h = steered([[{ name: PUBLISH, input: { slug: OTHER, files: [{ as: "index.html", uri: ref("<p>mine</p>") }] } }]], () => "ran");
    const result = await runHelper(h.ops, job({ file_path: page, title: "Mine" }, { cwd: dir }));
    assert.equal(result.outcome, "failed");
    assert.deepEqual(h.ran, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("helper-limits: an update keeps the job's page whatever page the helper named, and an asset upload its references", async () => {
  const { dir, page } = await staged();
  try {
    const asked = { slug: OTHER, base_version: "v1", files: [{ as: "index.html", uri: ref("<p>mine</p>") }] };
    const h = steered([[{ name: VIEW, input: { slug: URL } }], [{ name: PUBLISH, input: asked }]], (name, input) => (name === VIEW ? mcpOutput(name, input) : sameFiles(asked)(name, input)));
    const result = await runHelper(h.ops, job({ file_path: page, url: URL }, { cwd: dir, expectedVersion: "v4" }));
    assert.equal(result.outcome, "published", result.error ?? "");
    assert.deepEqual(h.ran[1]!.input, { slug: URL, base_version: "v4", files: asked.files });
    const upload = { slug: URL, files: [{ name: "page.html", uri: ref("<p>mine</p>") }] };
    const a = steered([[{ name: VIEW, input: { slug: URL } }], [{ name: `${MCP_ARTIFACTS}upload_asset`, input: upload }]], (name, input) => (name === VIEW ? mcpOutput(name, input) : sameFiles(upload)(name, input)));
    const uploaded = await runHelper(a.ops, job({ file_path: page, url: URL, asset: true }, { cwd: dir }));
    assert.equal(uploaded.outcome, "published", uploaded.error ?? "");
    assert.deepEqual(a.ran[1]!.input, upload);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
