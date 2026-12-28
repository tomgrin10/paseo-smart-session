import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { hostApi } from "./server/host-api.ts";

/** Paseo 0.23: the handler's API stops working when the handler returns. */
function scoped(serve: () => (input: unknown, context: never) => Promise<unknown>) {
  const rows: string[] = [];
  const call = async () => {
    let open = true;
    const append = async (row: string) => { await new Promise((r) => setTimeout(r, 5)); if (!open) throw new Error("Caller-scoped context.paseo cannot be used after its handler returned"); rows.push(row); };
    try { return await serve()({}, { paseo: { append } } as never); } finally { open = false; }
  };
  return { rows, call };
}
type Api = { append(row: string): Promise<void> };

test("each piece of work runs while a handler's API is open, also one after another and at the same time", async () => {
  const host = scoped(() => api.serve); const api = hostApi(host.call);
  await api.run((paseo) => (paseo as unknown as Api).append("one"));
  await Promise.all(["two", "three"].map((row) => api.run((paseo) => (paseo as unknown as Api).append(row))));
  assert.deepEqual(host.rows.sort(), ["one", "three", "two"]);
});

test("work that fails, and a call that never reaches the handler, reject; nothing runs later", async () => {
  const host = scoped(() => api.serve); const api = hostApi(host.call);
  await assert.rejects(api.run(async () => { throw new Error("no such agent"); }), /no such agent/);
  let ran = 0;
  const lost = hostApi(async () => { throw new Error("Connection timed out"); });
  await assert.rejects(lost.run(async () => { ran++; }), /Connection timed out/);
  const elsewhere = hostApi(async () => ({ ok: true }));
  await assert.rejects(elsewhere.run(async () => { ran++; }), /runtime API is unavailable/);
  await lost.serve({}, { paseo: {} } as never); await elsewhere.serve({}, { paseo: {} } as never);
  assert.equal(ran, 0);
});

test("no handler keeps its context's API for later", () => {
  const files = ["index.server.ts", ...readdirSync("server", { recursive: true }).map((f) => `server/${String(f)}`).filter((f) => f.endsWith(".ts"))];
  const kept = files.flatMap((f) => readFileSync(f, "utf8").split("\n").filter((line) => /(?<!const )\b\w+ = context\.paseo/.test(line)).map((line) => `${f}: ${line.trim()}`));
  // The bug reporter's: read again by the same call that set it.
  assert.deepEqual(kept.filter((line) => !line.includes("const seen =")), []);
});
