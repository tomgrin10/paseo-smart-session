import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type HostPaseo = PluginHandlerContext["paseo"];
interface Waiting { run(paseo: HostPaseo): Promise<void>; fail(error: Error): void }

/**
 * Work that needs the API only an RPC handler receives (appending a timeline row), started from outside one.
 *
 * Invariant (`host-api-inside-its-call`): that API is used only while its handler runs. Root cause (2026-12-28): the
 * plugin called itself once and kept the handler's `context.paseo`; Paseo 0.23.0 closes it when the handler returns, so
 * a pause, a compaction and a moved history no longer showed in the chat. Now each piece of work waits here, the plugin
 * calls its own RPC, and `serve`, inside that handler, runs it. The same on every Paseo version.
 */
export function hostApi(callSelf: () => Promise<unknown>) {
  const waiting = new Set<Waiting>();
  return {
    /** Runs `work` inside a call to our own RPC; rejects as `work` does, or when the call never reached the handler. */
    async run<T>(work: (paseo: HostPaseo) => Promise<T>): Promise<T> {
      let entry!: Waiting;
      const done = new Promise<T>((resolve, reject) => {
        entry = { run: (paseo) => Promise.resolve().then(() => work(paseo)).then(resolve, reject), fail: reject };
      });
      waiting.add(entry);
      callSelf().then(() => new Error("Plugin runtime API is unavailable."), (error: unknown) => (error instanceof Error ? error : new Error(String(error))))
        .then((error) => { if (waiting.delete(entry)) entry.fail(error); });
      return done;
    },
    /** The RPC's handler: does what waits, and returns only once it is done. */
    async serve(_: unknown, context: PluginHandlerContext): Promise<{ ok: boolean }> {
      const now = [...waiting];
      waiting.clear();
      await Promise.all(now.map((entry) => entry.run(context.paseo)));
      return { ok: true };
    },
  };
}
