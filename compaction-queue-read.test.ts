import "./test-tmp.ts";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// `queue-parsed-once`: an unchanged compactions.json is parsed once, and nobody sees another caller's changes.
test("the queue file is parsed again only when it changed, and every reader gets rows of its own", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "queue-read-test-"));
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = before; });
  const { queue } = await import("./server/compaction-queue.ts");
  const { dataDir } = await import("./server/store.ts");
  await mkdir(dataDir(), { recursive: true });
  const file = join(dataDir(), "compactions.json");

  const parse = JSON.parse;
  let parses = 0;
  JSON.parse = ((text: string, ...rest: []) => { if (text.includes('"items"')) parses += 1; return parse(text, ...rest); }) as typeof JSON.parse;
  t.after(() => { JSON.parse = parse; });

  const ask = { reason: "r", statePath: null, continueAfterCompaction: false, continuationMessage: null };
  await queue.add({ agentId: "a", ...ask });
  await queue.list();
  parses = 0;
  for (let i = 0; i < 5; i += 1) await queue.list();
  assert.equal(parses, 0, "an unchanged file is not parsed again");

  // What a caller does to its rows, nested ones included, stays its own.
  const row = { ...(await queue.list())[0]!, resend: [{ id: "m1", text: "one" }] };
  await writeFile(file, JSON.stringify({ version: 1, items: [row] }), "utf8");
  const mine = (await queue.list())[0]! as unknown as { state: string; resend: { text: string }[] };
  mine.state = "failed"; mine.resend[0]!.text = "changed"; mine.resend.push({ text: "more" });
  const theirs = (await queue.list())[0]! as unknown as typeof mine;
  assert.equal(theirs.state, "pending");
  assert.deepEqual(theirs.resend, [{ id: "m1", text: "one" }]);

  // Another process' write, by rename and of the same length, is seen at once.
  const text = (await readFile(file, "utf8")).replace('"agentId":"a"', '"agentId":"b"');
  await writeFile(`${file}.new`, text, "utf8");
  await rename(`${file}.new`, file);
  assert.equal((await queue.list())[0]!.agentId, "b");
  // And our own.
  await queue.add({ agentId: "c", ...ask });
  assert.deepEqual((await queue.list()).map((item) => item.agentId), ["b", "c"]);
});
