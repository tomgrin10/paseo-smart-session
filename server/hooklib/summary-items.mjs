/**
 * The pending items a compaction summary carries, and whether each lives anywhere else.
 *
 * Invariant (`no-pending-item-lives-only-in-a-summary`): every pending, waiting or later item in the summary Smart
 * Session is about to replace maps to a Follow-up task or a state-file line, or the agent is shown it once before the
 * compaction, to record or drop. A summary is lossy: an item that lives only there fades after a few compactions.
 *
 * Dependency-free, because `hooks/post-compact.mjs` (Claude Code's process) records the items as each compaction
 * lands and the server reads them when the next one is requested. One file per agent,
 * `summary-items/<agentId>.json`: `{ at, items: [{ key, text, group }], surfaced: [key] }`.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pluginDir } from "./pointer.mjs";

/** At most this many items are kept per summary, and listed per request. */
export const MAX_ITEMS = 40;
export const MAX_LISTED = 12;
const MAX_TEXT = 240;

/**
 * The bullets of the summary's "Pending Tasks" section (Claude Code's layout: `7. Pending Tasks:` up to the next
 * numbered section). Each bullet, nested or not, is one item; a bullet or bold line that only labels a group
 * ("Waiting on the user:", "**Later**") is not an item but names the group of the ones under it.
 */
export function pendingItems(summary) {
  if (typeof summary !== "string") return [];
  const lines = summary.split("\n");
  const start = lines.findIndex((line) => /^\s*(?:\d+\.\s*)?(?:#+\s*)?\**\s*pending tasks\b/i.test(line));
  if (start === -1) return [];
  const items = [];
  const groups = []; // [{ indent, label }]
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\d+\.\s+\S/.test(line) || /^#{1,3}\s+\S/.test(line)) break; // the next section
    const bullet = /^(\s*)(?:[-*+•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet === null) {
      const label = /^\s*\*\*(.+?)\*\*\s*:?\s*$/.exec(line);
      if (label !== null) {
        groups.length = 0;
        groups.push({ indent: -1, label: clean(label[1]) });
        current = null;
      } else if (current !== null && line.trim() !== "") {
        current.text = `${current.text} ${line.trim()}`; // a wrapped bullet
      }
      continue;
    }
    const indent = bullet[1].replace(/\t/g, "  ").length;
    const body = bullet[2].trim();
    while (groups.length > 0 && groups[groups.length - 1].indent >= indent) groups.pop();
    // A bullet that is only a label ("**Waiting on the user:**", "Later:") heads the ones nested under it; a bold one
    // with no colon ("**Older offers**") heads the bullets after it at its own level.
    const onlyLabel = /^\*{0,2}([^*]{1,80}?)\*{0,2}:\*{0,2}$/.exec(body);
    const boldLabel = onlyLabel === null ? /^\*\*([^*]{1,80})\*\*$/.exec(body) : null;
    if (onlyLabel !== null || boldLabel !== null) {
      const level = boldLabel !== null ? indent - 0.5 : indent;
      while (groups.length > 0 && groups[groups.length - 1].indent >= level) groups.pop();
      groups.push({ indent: level, label: clean((onlyLabel ?? boldLabel)[1]) });
      current = null;
      continue;
    }
    current = { text: clean(body), group: groups.map((group) => group.label).join(" / ") || null };
    items.push(current);
  }
  return items
    .filter((item) => item.text.length > 2)
    .slice(0, MAX_ITEMS)
    .map((item) => ({ key: keyOf(item.text), text: item.text.slice(0, MAX_TEXT), group: item.group }));
}

function clean(text) {
  return text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

function keyOf(text) {
  return createHash("sha256").update(normalized(text)).digest("hex").slice(0, 16);
}

function normalized(text) {
  return text.toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();
}

const pathFor = (agentId) => join(pluginDir(), "summary-items", `${String(agentId).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

export function readSummaryItems(agentId) {
  try {
    const parsed = JSON.parse(readFileSync(pathFor(agentId), "utf8"));
    return { at: parsed.at ?? null, items: Array.isArray(parsed.items) ? parsed.items : [], surfaced: Array.isArray(parsed.surfaced) ? parsed.surfaced : [] };
  } catch {
    return { at: null, items: [], surfaced: [] };
  }
}

function write(agentId, record) {
  mkdirSync(join(pluginDir(), "summary-items"), { recursive: true });
  const path = pathFor(agentId);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(record), "utf8");
  renameSync(temp, path);
}

/**
 * Records the pending items of the summary a compaction just wrote, replacing the last summary's. An item already
 * shown to the agent stays shown: it is never asked about again, whichever summary carries it next.
 */
export function recordSummaryItems(agentId, summary, at = new Date().toISOString()) {
  if (typeof agentId !== "string" || agentId === "") return;
  try {
    const items = pendingItems(summary);
    const previous = readSummaryItems(agentId);
    write(agentId, { at, items, surfaced: previous.surfaced.slice(-400) });
  } catch {
    // Bookkeeping must never break the compaction it describes.
  }
}

/** Marks items as shown, so they are never listed again. */
export function markSurfaced(agentId, keys) {
  if (keys.length === 0) return;
  const record = readSummaryItems(agentId);
  write(agentId, { ...record, surfaced: [...new Set([...record.surfaced, ...keys])].slice(-400) });
}

/** Ids an item names: issue or PR numbers, question numbers, hex ids, backticked names. */
export function idsOf(text) {
  const ids = new Set();
  for (const match of text.matchAll(/#\d{1,6}\b/g)) ids.add(match[0].toLowerCase());
  for (const match of text.matchAll(/\bQ\d{1,5}\b/g)) ids.add(match[0].toLowerCase());
  for (const match of text.matchAll(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi)) ids.add(match[0].toLowerCase());
  for (const match of text.matchAll(/`([^`]{3,80})`/g)) ids.add(match[1].toLowerCase());
  return [...ids];
}

const STOP = new Set(("about after again also because been before being both could does done each from have here into just like make more most much must need only other over same should since some still such than that their them then there these they this those very wait want were what when where which while will with would your the and for are but not you all any can had has her his its may our out own was who why how off per via yet now new old one two once then ask asks asked user users later older waiting offer").split(" "));

function wordsOf(text) {
  return [...new Set(normalized(text).split(" ").filter((word) => word.length >= 4 && !STOP.has(word) && !/^#?\d+$/.test(word)))];
}

/**
 * Whether an item lives somewhere else: `places` are the lines that count (state-file lines, Follow-up task titles,
 * asks and evidence). Exact first: any id the item names appears in a place. Then words: one place holds at least
 * two thirds of the item's significant words (at least two). Cheap on purpose; a miss costs one listed line that the
 * agent, which reads it, judges for itself.
 */
export function isMapped(item, places) {
  const lowered = places.map((place) => place.toLowerCase());
  const ids = idsOf(item.text);
  if (ids.some((id) => lowered.some((place) => containsId(place, id)))) return true;
  const words = wordsOf(item.text);
  if (words.length === 0) return lowered.some((place) => normalized(place).includes(normalized(item.text)));
  const need = Math.max(Math.min(2, words.length), Math.ceil(words.length * (2 / 3)));
  return places.some((place) => {
    const have = new Set(normalized(place).split(" "));
    return words.filter((word) => have.has(word)).length >= need;
  });
}

function containsId(place, id) {
  const at = place.indexOf(id);
  if (at === -1) return false;
  // "#12" is not "#123"; a hex id is not part of a longer one.
  const after = place.charAt(at + id.length);
  return !/[0-9a-z]/.test(after);
}

/**
 * The items of the agent's last summary that map nowhere and were never shown, at most `MAX_LISTED`, oldest group
 * order kept. `places` as for `isMapped`.
 */
export function unmappedItems(agentId, places) {
  const record = readSummaryItems(agentId);
  const shown = new Set(record.surfaced);
  return record.items.filter((item) => !shown.has(item.key) && !isMapped(item, places)).slice(0, MAX_LISTED);
}
