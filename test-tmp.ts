/**
 * A test file's temp folders go away when it ends. Import this first in every `*.test.ts` that uses `tmpdir()`.
 *
 * Node runs each test file in a process of its own, so this makes one folder per file, points TMPDIR at it (for the
 * file's own `tmpdir()` calls and for whatever it starts), and removes it when the process ends: after a pass, a
 * failure, an uncaught error, or a signal such as `timeout`'s. Only SIGKILL leaves it behind.
 *
 * It is an import and not a flag or a wrapper script, so a plain `node --test some.test.ts` cleans up too.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "smart-session-test-"));
process.env.TMPDIR = root;

function remove(): void {
  try {
    // Retries: a process the test started may still be writing here.
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    process.stderr.write(`test-tmp: ${root} stays behind: ${String(error)}\n`);
  }
}

process.on("exit", remove);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    remove();
    process.kill(process.pid, signal);
  });
}
