/** The session hooks' records: PostCompact/SessionStart (`hooks/post-compact.mjs`) and cancels (`hooks/cancelled.mjs`). */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { dataDir } from "./store.ts";

export type CompactionEvent = { agentId?: unknown; event?: unknown; at?: unknown; requestId?: unknown; cause?: unknown; trigger?: unknown };

/** The newest 64 KB of `compaction-events.jsonl`, one parsed record per line; a torn line is skipped. */
export async function readCompactionEvents(): Promise<CompactionEvent[]> {
  try {
    const raw = (await readFile(join(dataDir(), "compaction-events.jsonl"), "utf8")).slice(-65_536);
    return raw.split("\n").flatMap((line) => {
      try {
        const event = JSON.parse(line) as unknown;
        return event !== null && typeof event === "object" ? [event as CompactionEvent] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
