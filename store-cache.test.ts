/**
 * The log store parses each line once and reads only what was appended since (`server/store.ts`):
 * a view rebuilt every few seconds re-parsed weeks of history each time, most of the
 * plugin's idle CPU. These hold that, and that every read still sees exactly the file.
 */

import "./test-tmp.ts";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = await mkdtemp(join(tmpdir(), "ss-store-cache-"));
process.env.PASEO_HOME = home;
const dir = join(home, "plugin-data", "smart-session");
await mkdir(dir, { recursive: true });
const { appendUsage, clearCaches, readAccountLog, readUsage, readContext } = await import("./server/store.ts");
const { segmentBlocks } = await import("./shared/blocks.ts");

const sample = (at: string, pct: number) => ({
  at, fetchedAt: null, src: "paseo" as const, account: null,
  windows: { five_hour: { pct, resetsAt: "2026-12-01T15:00:00.000Z" } }, credits: null,
});

test("a second read hands back the rows the first one parsed, plus only what was appended", async (t) => {
  t.after(() => rm(join(dir, "usage-2026-12.jsonl"), { force: true }));
  await appendUsage(sample("2026-12-01T10:00:00.000Z", 1) as never);
  await appendUsage(sample("2026-12-01T10:01:00.000Z", 2) as never);
  const first = await readUsage();
  assert.equal(first.length, 2);
  await appendUsage(sample("2026-12-01T10:02:00.000Z", 3) as never);
  const second = await readUsage();
  assert.deepEqual(second.map((row) => row.windows.five_hour!.pct), [1, 2, 3]);
  // Parsed once: the same objects, not a fresh parse of the whole month.
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
  // The array itself is the caller's to change.
  assert.notEqual(second, first);
});

test("an unfinished last line is read when it parses, and picked up whole once it lands", async (t) => {
  const path = join(dir, "context-2026-12.jsonl");
  t.after(() => rm(path, { force: true }));
  const row = (n: number) => JSON.stringify({ at: `2026-12-01T10:0${n}:00.000Z`, agentId: `a${n}`, usedTokens: n });
  await writeFile(path, `${row(1)}\n${row(2)}`);
  assert.deepEqual((await readContext()).map((r) => r.agentId), ["a1", "a2"]);
  // A write in progress: half a line, skipped like any unparseable line, never kept.
  await appendFile(path, `\n${row(3).slice(0, 10)}`);
  assert.deepEqual((await readContext()).map((r) => r.agentId), ["a1", "a2"]);
  await appendFile(path, `${row(3).slice(10)}\n`);
  assert.deepEqual((await readContext()).map((r) => r.agentId), ["a1", "a2", "a3"]);
});

test("a replaced, shrunk or rewritten file is read whole again", async (t) => {
  const path = join(dir, "holds-2026-12.jsonl");
  t.after(() => rm(path, { force: true }));
  const line = (id: string) => `${JSON.stringify({ at: "2026-12-01T10:00:00.000Z", id })}\n`;
  await writeFile(path, line("a") + line("b"));
  assert.deepEqual((await readAccountLog<{ at: string; id: string }>("holds")).map((r) => r.id), ["a", "b"]);
  // Replaced by rename: a new inode.
  await writeFile(`${path}.new`, line("c") + line("d") + line("e"));
  await rename(`${path}.new`, path);
  assert.deepEqual((await readAccountLog<{ at: string; id: string }>("holds")).map((r) => r.id), ["c", "d", "e"]);
  // Shrunk in place.
  await writeFile(path, line("f"));
  assert.deepEqual((await readAccountLog<{ at: string; id: string }>("holds")).map((r) => r.id), ["f"]);
  // Rewritten in place at the same size.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await writeFile(path, line("g"));
  assert.deepEqual((await readAccountLog<{ at: string; id: string }>("holds")).map((r) => r.id), ["g"]);
});

test("reads at the same moment never count an appended line twice", async (t) => {
  const path = join(dir, "moves-2026-12.jsonl");
  t.after(() => rm(path, { force: true }));
  const line = (n: number) => `${JSON.stringify({ at: `2026-12-01T10:00:0${n}.000Z`, n })}\n`;
  await writeFile(path, line(1));
  await readAccountLog("moves");
  await appendFile(path, line(2) + line(3));
  const reads = await Promise.all([readAccountLog("moves"), readAccountLog("moves"), readAccountLog("moves")]);
  for (const rows of reads) assert.equal(rows.length, 3);
});

test("since filters by each row's own instant, as before", async (t) => {
  t.after(() => rm(join(dir, "usage-2026-12.jsonl"), { force: true }));
  clearCaches();
  await appendUsage(sample("2026-12-01T10:00:00.000Z", 1) as never);
  await appendUsage(sample("2026-12-01T12:00:00.000Z", 2) as never);
  const rows = await readUsage({ sinceMs: Date.parse("2026-12-01T11:00:00.000Z") });
  assert.deepEqual(rows.map((row) => row.windows.five_hour!.pct), [2]);
});

test("segmenting the same readings twice gives the same blocks", () => {
  const rows = [
    sample("2026-12-01T10:00:00.000Z", 1),
    { ...sample("2026-12-01T10:30:00.000Z", 5), windows: { five_hour: { pct: 5, resetsAt: "2026-12-01T15:00:59.873850Z" } } },
    { ...sample("2026-12-01T16:00:00.000Z", 2), windows: { five_hour: { pct: 2, resetsAt: "2026-12-01T21:00:00.000Z" } } },
    { ...sample("2026-12-01T22:00:00.000Z", 0), windows: { five_hour: { pct: 0, resetsAt: null } } },
  ] as never[];
  const first = segmentBlocks(rows);
  assert.equal(first.length, 3);
  assert.deepEqual(segmentBlocks(rows), first);
  assert.deepEqual(segmentBlocks([...rows].reverse()), first);
});

process.on("exit", () => void rm(home, { recursive: true, force: true }));

test("a torn line in the middle of a file is said once per file, not on every read, and a write in progress never", async (t) => {
  const paths = ["usage", "context"].map((kind) => join(dir, `${kind}-2026-12.jsonl`));
  t.after(async () => { for (const path of paths) await rm(path, { force: true }); });
  clearCaches();
  const said: string[] = [];
  t.mock.method(console, "error", (text: string) => { said.push(text); });
  const line = `${JSON.stringify(sample("2026-12-01T10:00:00.000Z", 1))}\n`;
  for (const path of paths) await writeFile(path, `${line}${"\0".repeat(20)}torn\n${line}`);
  for (let i = 0; i < 3; i++) { assert.equal((await readUsage()).length, 2); await readContext(); }
  assert.equal(said.length, 2);
  assert.match(said[0]!, /skipped 1 unparseable line\(s\) in usage-2026-12\.jsonl/);
  assert.match(said[1]!, /in context-2026-12\.jsonl/);
  await appendFile(paths[0]!, line.slice(0, 10));
  await readUsage();
  assert.equal(said.length, 2, "half a line is a write in progress");
  await appendFile(paths[0]!, `\n${line}`);
  assert.equal((await readUsage()).length, 3);
  await readUsage();
  assert.equal(said.length, 3, "one more torn line is news");
  assert.match(said[2]!, /skipped 2 unparseable/);
});
