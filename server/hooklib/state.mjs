/**
 * The task-state file: its shape, how `checkpoint` changes it, and the head the
 * post-compaction pointer injects.
 *
 * Dependency-free, like the hooks: `checkpoint` (server bundle and `mcp.mjs`) and
 * the `SessionStart:compact` hook both read the file through this one parser, so
 * what the tool writes is exactly what the pointer shows.
 *
 * The file stays small on purpose. A state file nobody can read whole is no
 * better than none: after a compaction the agent greps it, misses what it needs,
 * and an old decision outranks a newer practice. So "Current step" keeps only its
 * newest entries when appended to, retired decisions leave, and both go to a
 * sibling `*.archive.md` that is kept for grepping, never injected.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const SECTIONS = ["Goal", "Plan", "Commands", "Current step", "Decisions", "Dead ends", "Key facts"];

/** How many Current-step entries an append keeps in the file; older ones move to the archive. */
export const CURRENT_STEP_KEEP = 5;

/** The injected head's budget in bytes, for the whole pointer text. Claude Code moves larger hook context to a file. */
export const HEAD_CAP_BYTES = 8 * 1024;

/** Past this the file is too big to re-read after a compaction, and the pointer says so. */
export const LARGE_FILE_BYTES = 30 * 1024;

/** How many of the newest Current-step entries the injected head carries. */
export const HEAD_CURRENT_STEPS = 3;

/** A fence opener: its character and length, or null. */
export function fenceOpener(line) {
  const match = /^\s*(`{3,}|~{3,})/.exec(line);
  return match === null ? null : { char: match[1][0], length: match[1].length };
}

/**
 * Whether `line` closes the fence `open` started: the same character, at least as long, and nothing after it but
 * spaces (CommonMark). A shorter run, or one with text after it, is content: a command that writes markdown holds
 * three-backtick lines inside its four-backtick fence.
 */
export function closesFence(line, open) {
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return match !== null && match[1][0] === open.char && match[1].length >= open.length;
}

/**
 * Sections by name, plus any section this version does not know, kept verbatim and
 * in order. Text before the first heading is the header and is regenerated.
 * Headings inside a fenced block are content, not headings.
 */
export function parseState(text) {
  const sections = new Map(SECTIONS.map((name) => [name, []]));
  /** @type {string[]} */
  const order = [];
  let current = null;
  let fence = null;
  for (const line of text.split("\n")) {
    if (fence === null) {
      const heading = /^##\s+(.+?)\s*$/.exec(line);
      if (heading !== null) {
        current = heading[1];
        if (!sections.has(current)) sections.set(current, []);
        if (!order.includes(current)) order.push(current);
        continue;
      }
      fence = fenceOpener(line);
    } else if (closesFence(line, fence)) {
      fence = null;
    }
    if (current !== null) sections.get(current).push(line);
  }
  for (const [name, lines] of sections) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    while (lines.length > 0 && lines[0].trim() === "") lines.shift();
    // An empty section rendered by an earlier write reads back as empty.
    if (lines.length === 1 && lines[0].trim() === "_(empty)_") lines.length = 0;
    sections.set(name, lines);
  }
  return sections;
}

export function renderState(sections, now = new Date()) {
  const parts = [`# Task state`, `_Updated ${now.toISOString()}_`, ""];
  const names = [...SECTIONS, ...[...sections.keys()].filter((name) => !SECTIONS.includes(name))];
  for (const name of names) {
    const lines = sections.get(name) ?? [];
    // Commands is new and optional: an old file without it does not grow an empty heading.
    if (name === "Commands" && lines.length === 0) continue;
    if (!SECTIONS.includes(name) && lines.length === 0) continue;
    parts.push(`## ${name}`, lines.length === 0 ? "_(empty)_" : lines.join("\n"), "");
  }
  return parts.join("\n");
}

/**
 * A section's lines split into entries: each starts at a top-level "- " line, and
 * whatever follows (indented lines, prose) belongs to it. Text before the first
 * bullet is an entry of its own, so a Current step written as prose by a plain
 * replace is kept as one entry and ages out like the rest.
 */
export function entriesOf(lines) {
  /** @type {string[][]} */
  const entries = [];
  let fence = null;
  for (const line of lines) {
    const starts = fence === null && /^- /.test(line);
    if (starts || entries.length === 0) entries.push([line]);
    else entries[entries.length - 1].push(line);
    if (fence === null) fence = fenceOpener(line);
    else if (closesFence(line, fence)) fence = null;
  }
  return entries
    .map((entry) => {
      while (entry.length > 0 && entry[entry.length - 1].trim() === "") entry.pop();
      return entry;
    })
    .filter((entry) => entry.length > 0);
}

/** A dated entry; continuation lines are indented so the entry stays one bullet. */
function entry(stamp, text) {
  const [first, ...rest] = text.split("\n");
  return [`- [${stamp}] ${first}`, ...rest.map((line) => (line.trim() === "" ? "" : `  ${line}`))];
}

/** The fence for a command: longer than any run of backticks inside it. */
function fenceFor(command) {
  const longest = Math.max(0, ...[...command.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** Commands as name → command, from `### name` headings each followed by one fenced block. */
export function parseCommands(lines) {
  /** @type {Map<string, string>} */
  const commands = new Map();
  let name = null;
  let fence = null;
  /** @type {string[]} */
  let body = [];
  for (const line of lines) {
    if (fence === null) {
      const heading = /^###\s+(.+?)\s*$/.exec(line);
      if (heading !== null) {
        name = heading[1];
        continue;
      }
      const opener = fenceOpener(line);
      if (opener !== null && name !== null) {
        fence = opener;
        body = [];
      }
      continue;
    }
    if (closesFence(line, fence)) {
      commands.set(name, body.join("\n"));
      fence = null;
      name = null;
      continue;
    }
    body.push(line);
  }
  return commands;
}

export function renderCommands(commands) {
  const lines = [];
  for (const [name, command] of commands) {
    const fence = fenceFor(command);
    if (lines.length > 0) lines.push("");
    lines.push(`### ${name}`, `${fence}sh`, command, fence);
  }
  return lines;
}

/** The sibling file old entries move to. Never injected; kept for grepping. */
export function archivePath(path) {
  return /\.md$/.test(path) ? path.replace(/\.md$/, ".archive.md") : `${path}.archive.md`;
}

/**
 * Applies one `checkpoint` call to parsed sections, in place.
 *
 * Returns what changed and what went to the archive; the caller writes the archive
 * first, then the file, so a crash in between duplicates an entry in the archive
 * rather than losing one.
 */
export function applyCheckpoint(sections, args, stamp) {
  const notes = [];
  /** @type {string[]} */
  const archived = [];
  let added = 0;

  for (const [name, value] of Object.entries({ Goal: args.goal, Plan: args.plan })) {
    if (typeof value === "string" && value.trim() !== "") sections.set(name, [value.trim()]);
  }

  if (typeof args.current_step === "string" && args.current_step.trim() !== "") {
    const text = args.current_step.trim();
    if (args.current_step_mode === "append") {
      // Prose left by a plain replace becomes a bullet, or it would read back as part of the entry above it.
      const earlier = entriesOf(sections.get("Current step") ?? []).map((lines) =>
        /^- /.test(lines[0]) ? lines : [`- ${lines[0]}`, ...lines.slice(1).map((line) => (line.trim() === "" ? "" : `  ${line}`))],
      );
      const entries = [entry(stamp, text), ...earlier];
      const kept = entries.slice(0, CURRENT_STEP_KEEP);
      const older = entries.slice(CURRENT_STEP_KEEP);
      sections.set("Current step", kept.flat());
      if (older.length > 0) {
        archived.push(`## Current step (moved ${stamp})`, ...older.flat(), "");
        notes.push(`${older.length} older Current-step entr${older.length === 1 ? "y" : "ies"} moved to the archive.`);
      }
    } else {
      sections.set("Current step", [text]);
    }
  }

  // Retire before adding, so a decision can replace the one it supersedes in a single call.
  if (Array.isArray(args.supersedes)) {
    const decisions = entriesOf(sections.get("Decisions") ?? []);
    for (const raw of args.supersedes) {
      const match = String(raw).trim();
      if (match === "") continue;
      const hits = decisions.filter((lines) => lines.join("\n").toLowerCase().includes(match.toLowerCase()));
      if (hits.length === 0) {
        notes.push(`No decision matched "${match}"; nothing retired for it.`);
        continue;
      }
      if (hits.length > 1) {
        notes.push(`"${match}" matched ${hits.length} decisions, so none was retired; use words only the one you mean contains.`);
        continue;
      }
      decisions.splice(decisions.indexOf(hits[0]), 1);
      archived.push(`## Decisions (superseded ${stamp})`, ...hits[0], "");
      notes.push(`Retired 1 decision matching "${match}" to the archive.`);
    }
    sections.set("Decisions", decisions.flat());
  }

  const additions = { Decisions: args.decisions, "Dead ends": args.dead_ends, "Key facts": args.key_facts };
  for (const [name, values] of Object.entries(additions)) {
    if (!Array.isArray(values)) continue;
    const lines = sections.get(name) ?? [];
    for (const value of values) {
      const text = String(value).trim();
      if (text === "") continue;
      // Key facts are pointers and repeat naturally; a duplicate is noise.
      if (name === "Key facts" && lines.some((line) => line.endsWith(text))) continue;
      lines.push(...(name === "Key facts" ? [`- ${text}`] : entry(stamp, text)));
      added += 1;
    }
    sections.set(name, lines);
  }

  if (Array.isArray(args.commands)) {
    const commands = parseCommands(sections.get("Commands") ?? []);
    for (const item of args.commands) {
      const name = typeof item?.name === "string" ? item.name.trim().replace(/\s+/g, " ") : "";
      if (name === "") continue;
      const command = typeof item.command === "string" ? item.command.replace(/\s+$/, "") : "";
      if (command.trim() === "") {
        if (commands.delete(name)) notes.push(`Removed command "${name}".`);
        continue;
      }
      // Replaced in place: a command keeps its position, so the section never grows by repetition.
      commands.set(name, command);
      added += 1;
    }
    sections.set("Commands", renderCommands(commands));
  }

  return { added, archived, notes };
}

export function appendArchive(path, lines) {
  if (lines.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

function bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

/** Cuts text to at most `budget` bytes on a line boundary where possible, saying it was cut. */
function cut(text, budget, marker) {
  if (bytes(text) <= budget) return text;
  const room = budget - bytes(marker) - 1;
  if (room <= 0) return "";
  let out = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/�+$/, "");
  const newline = out.lastIndexOf("\n");
  if (newline > room / 2) out = out.slice(0, newline);
  return `${out}\n${marker}`;
}

/**
 * The head of the state file, for injection after a compaction: Goal, Commands and
 * the newest Current-step entries, in that order of priority, within `budget` bytes.
 * Plan, Decisions, Dead ends and Key facts stay in the file, named so the agent
 * knows where to look.
 */
export function stateHead(text, budget) {
  const sections = parseState(text);
  const parts = [];
  const goal = (sections.get("Goal") ?? []).join("\n");
  const commands = (sections.get("Commands") ?? []).join("\n");
  const steps = entriesOf(sections.get("Current step") ?? []);
  const newest = steps.slice(0, HEAD_CURRENT_STEPS).map((lines) => lines.join("\n")).join("\n");
  if (goal !== "") parts.push({ heading: "## Goal", body: goal });
  if (commands !== "") parts.push({ heading: "## Commands (exact; use as written)", body: commands });
  if (newest !== "") {
    const label = steps.length > HEAD_CURRENT_STEPS ? `## Current step (newest ${HEAD_CURRENT_STEPS} of ${steps.length})` : "## Current step";
    parts.push({ heading: label, body: newest });
  }
  let left = budget;
  const out = [];
  for (const [index, part] of parts.entries()) {
    const head = `${part.heading}\n`;
    // Leave every later part at least a line's worth of room, so a long Goal cannot crowd out Commands.
    const reserve = (parts.length - index - 1) * 400;
    const room = Math.max(0, Math.min(left, left - reserve)) - bytes(head) - 1;
    if (room <= 0) break;
    const body = cut(part.body, room, "… (cut here; the rest is in the file)");
    if (body === "") break;
    const piece = `${head}${body}\n`;
    out.push(piece);
    left -= bytes(piece) + 1; // and the blank line that joins it to the next
  }
  return out.join("\n").trimEnd();
}

export { bytes as byteLength };
