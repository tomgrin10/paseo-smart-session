import "./test-tmp.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Runs a script that makes a folder with a file in it, then does `ending`. Returns what is left in its temp folder. */
async function leftBy(ending: string, signal?: NodeJS.Signals): Promise<string[]> {
  const shared = mkdtempSync(join(tmpdir(), "shared-"));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import ${JSON.stringify(join(here, "test-tmp.ts"))};
    import { mkdtempSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    const dir = mkdtempSync(join(tmpdir(), "made-"));
    writeFileSync(join(dir, "file"), "x");
    process.stdout.write(dir);
    ${ending}
  `], { env: { ...process.env, TMPDIR: shared }, stdio: ["ignore", "pipe", "ignore"] });
  let made = "";
  child.stdout.on("data", (chunk) => {
    made += String(chunk);
    if (signal) child.kill(signal);
  });
  const [code, by] = await new Promise<[number | null, NodeJS.Signals | null]>((done) => child.on("close", (c, s) => done([c, s])));
  if (signal) assert.equal(by, signal, `ended with ${code} instead of by the signal`);
  assert.ok(made.startsWith(shared), `the folder was made in ${made}`);
  return readdirSync(shared);
}

test("a test process leaves no temp folder behind, however it ends", async () => {
  assert.deepEqual(await leftBy(""), [], "after a pass");
  assert.deepEqual(await leftBy("process.exitCode = 1;"), [], "after a failed test");
  assert.deepEqual(await leftBy("throw new Error('boom');"), [], "after an uncaught error");
  assert.deepEqual(await leftBy("setInterval(() => {}, 1000);", "SIGTERM"), [], "after timeout's signal");
});

test("every test file that makes temp folders imports test-tmp first", () => {
  const without = readdirSync(here).filter((name) => name.endsWith(".test.ts")).filter((name) => {
    const text = readFileSync(join(here, name), "utf8");
    if (!/\btmpdir\b/.test(text)) return false;
    return !/^(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s)*import "\.\/test-tmp\.ts";/.test(text);
  });
  assert.deepEqual(without, [], 'add `import "./test-tmp.ts";` as the first import');
});
