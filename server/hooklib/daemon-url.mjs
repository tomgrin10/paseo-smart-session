/**
 * The daemon's WebSocket URL from Paseo's `daemon.listen` setting. Dependency-free, so both the plugin server
 * (`server/daemon.ts`) and the scripts Claude Code runs (`server/hooklib/daemon.mjs`) read it the same way.
 *
 * Paseo accepts several comma-separated listen addresses ("127.0.0.1:6767,10.0.0.5:6767") and listens on all of
 * them; building `ws://<whole list>/ws` is an invalid URL (issue #81). One address is picked: a loopback one if
 * listed, else the first. A wildcard host (0.0.0.0, ::) is reached on loopback. Anything that still isn't a valid
 * ws:// URL falls back to the documented default.
 */

export const DEFAULT_DAEMON_URL = "ws://127.0.0.1:6767/ws";

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?$/i;

/** One `host:port` entry as a ws:// URL, or null when it isn't one. */
function entryUrl(entry) {
  let address = entry.trim();
  if (address === "") return null;
  address = address.replace(/^0\.0\.0\.0(?=:|$)/, "127.0.0.1").replace(/^\[::\](?=:|$)/, "[::1]");
  const url = `ws://${address}/ws`;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "ws:" && parsed.hostname !== "" ? url : null;
  } catch {
    return null;
  }
}

/** The ws:// URL to reach the daemon for a `daemon.listen` value (a string, or anything else for the default). */
export function daemonUrlFromListen(listen) {
  if (typeof listen !== "string") return DEFAULT_DAEMON_URL;
  const entries = listen.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  const ordered = [...entries.filter((entry) => LOOPBACK.test(entry)), ...entries];
  for (const entry of ordered) {
    const url = entryUrl(entry);
    if (url !== null) return url;
  }
  return DEFAULT_DAEMON_URL;
}
