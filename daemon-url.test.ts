/**
 * Issue #81: Paseo accepts several comma-separated `daemon.listen` addresses; Smart Session built
 * `ws://<the whole list>/ws`, which `new URL` rejects, so every governor tick failed and nothing compacted.
 */
import "./test-tmp.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_DAEMON_URL, daemonUrlFromListen } from "./server/hooklib/daemon-url.mjs";

test("one listen address is used as it is", () => {
  assert.equal(daemonUrlFromListen("127.0.0.1:6767"), "ws://127.0.0.1:6767/ws");
  assert.equal(daemonUrlFromListen("10.0.0.5:16767"), "ws://10.0.0.5:16767/ws");
});

test("a comma-separated list gives one valid URL, loopback first", () => {
  assert.equal(daemonUrlFromListen("127.0.0.1:6767,10.0.0.5:6767"), "ws://127.0.0.1:6767/ws");
  assert.equal(daemonUrlFromListen("10.0.0.5:6767, 127.0.0.1:6767"), "ws://127.0.0.1:6767/ws");
  assert.equal(daemonUrlFromListen("10.0.0.5:6767,192.168.1.2:6767"), "ws://10.0.0.5:6767/ws");
  assert.equal(daemonUrlFromListen("localhost:6767,10.0.0.5:6767"), "ws://localhost:6767/ws");
  for (const listen of ["127.0.0.1:6767,10.0.0.5:6767", "a:1,b:2", " , 10.0.0.5:6767 ,"]) {
    assert.doesNotThrow(() => new URL(daemonUrlFromListen(listen)), listen);
  }
});

test("a wildcard host is reached on loopback", () => {
  assert.equal(daemonUrlFromListen("0.0.0.0:6767"), "ws://127.0.0.1:6767/ws");
  assert.equal(daemonUrlFromListen("[::]:6767"), "ws://[::1]:6767/ws");
});

test("nothing usable falls back to the default", () => {
  for (const listen of [undefined, null, 6767, "", " , ", "not a host:abc"]) {
    assert.equal(daemonUrlFromListen(listen), DEFAULT_DAEMON_URL, String(listen));
  }
});

test("the scripts Claude Code runs resolve a listed config the same way", async () => {
  const home = mkdtempSync(join(tmpdir(), "ss-listen-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:16767,10.0.0.5:16767" } }));
  const before = { home: process.env.PASEO_HOME, url: process.env.PASEO_DAEMON_URL };
  process.env.PASEO_HOME = home;
  delete process.env.PASEO_DAEMON_URL;
  try {
    const specifier = "./server/hooklib/daemon.mjs";
    const { daemonUrl } = (await import(specifier)) as { daemonUrl(): string };
    assert.equal(daemonUrl(), "ws://127.0.0.1:16767/ws");
  } finally {
    if (before.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = before.home;
    if (before.url !== undefined) process.env.PASEO_DAEMON_URL = before.url;
  }
});
