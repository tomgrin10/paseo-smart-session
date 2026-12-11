/**
 * Keeps `window-usage.json` current from the recorder's minute listing (rules in
 * `shared/window-usage.ts`). Reads the file once per process, then writes it atomically (a temp
 * name, then a rename) only when it changed, so a reader never sees half a file.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { dataDir } from "./store.ts";
import { advanceWindowUsage, parseWindowUsage, WINDOW_USAGE_FILE, type CostedAgent, type WindowReading, type WindowUsage } from "../shared/window-usage.ts";

let last: { text: string; value: WindowUsage | null } | null = null;

const path = () => join(dataDir(), WINDOW_USAGE_FILE);

export async function updateWindowUsage(input: { now?: number; account: string; reading: WindowReading | null; agents: readonly CostedAgent[] }): Promise<WindowUsage> {
  if (last === null) {
    const text = await readFile(path(), "utf8").catch(() => "");
    last = { text, value: parseWindowUsage(text) };
  }
  const next = advanceWindowUsage(last.value, { now: input.now ?? Date.now(), account: input.account, reading: input.reading, agents: input.agents });
  // `at` moves every minute; write only when something a reader or the next minute needs moved.
  const { at: _at, ...body } = next;
  const previousBody = last.value === null ? null : (({ at: _a, ...rest }) => rest)(last.value);
  if (previousBody !== null && JSON.stringify(previousBody) === JSON.stringify(body)) {
    last = { text: last.text, value: next };
    return next;
  }
  const text = `${JSON.stringify(next)}\n`;
  await mkdir(dataDir(), { recursive: true });
  const temp = `${path()}.${randomUUID()}.tmp`;
  await writeFile(temp, text, "utf8");
  await rename(temp, path());
  last = { text, value: next };
  return next;
}

/** Teardown: the next process reads the file again. */
export function forgetWindowUsage(): void {
  last = null;
}
