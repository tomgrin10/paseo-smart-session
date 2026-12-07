// Vendored from paseo-plugin-kit v0.5.0-beta.0 (call-plugin/index.ts). Do not edit; change the kit and run `paseo-kit vendor call-plugin <dir>`.
// Asking another plugin something, server to server, without ever reading "couldn't ask" as "has nothing".
//
// Paseo lets one plugin's server call another's RPC through the daemon client (`invokePluginRpc`). The other plugin
// may be missing, too old to have the method, slow, or the socket may go away mid-call. Each of those needs a
// different answer from the caller, so a call comes back as one of three outcomes:
//
//   ok       the plugin answered; `value` is its reply (validate it, it's another plugin's shape)
//   absent   the plugin isn't running, or runs without this RPC (older): behave as if it didn't exist
//   unknown  couldn't ask (timeout, no connection, socket gone) or the plugin failed: keep your own behavior,
//            and never treat it as "the plugin has nothing"
//
// The kit holds no connection: the plugin passes the `invoke` it already has.

/** One cross-plugin call, as the plugin's held daemon client makes it. */
export type InvokePluginRpc = (pluginId: string, method: string, input: unknown) => Promise<unknown>;

export type PluginCallResult<T = unknown> =
  | { status: "ok"; value: T }
  | { status: "absent"; reason: "not-installed" | "no-method" }
  | { status: "unknown"; reason: "timeout" | "unreachable" | "error"; message: string };

export interface CallOptions {
  /** Gives up after this long and answers `unknown` (default 2000 ms). */
  timeoutMs?: number;
}

export interface PluginCallerOptions {
  /** True while the daemon connection is up. An error while it's down is `unknown`, never the plugin's answer. */
  isConnected?: () => boolean;
  /** How long an `absent` answer is remembered before asking again (default 30 s; 0 asks every time). */
  absentTtlMs?: number;
  now?: () => number;
}

/** Throw this from `invoke` when there's no connection to ask on (not connected yet, failed open, backoff). */
export class PluginUnreachableError extends Error {
  readonly code = "plugin_unreachable";
}

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_ABSENT_TTL_MS = 30_000;

/** Paseo's answers when no plugin runs under the id (0.15+: "Plugin is not available: <id>"). */
const NOT_INSTALLED = /plugin (?:is )?not (?:available|installed|configured)|unknown plugin/i;
/** Paseo's answer when the plugin runs but has no such RPC (an older version): "Plugin <id> does not contribute RPC <m>". */
const NO_METHOD = /does not contribute RPC|unknown (?:rpc|method)/i;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Sorts a failed call into absent or unknown. Exported for plugins that make the call themselves. */
export function classifyPluginError(error: unknown, connected = true): PluginCallResult<never> {
  const message = messageOf(error);
  if ((error as { code?: unknown } | null)?.code === "plugin_unreachable") return { status: "unknown", reason: "unreachable", message };
  if (NOT_INSTALLED.test(message)) return { status: "absent", reason: "not-installed" };
  if (NO_METHOD.test(message)) return { status: "absent", reason: "no-method" };
  if (!connected) return { status: "unknown", reason: "unreachable", message };
  return { status: "unknown", reason: "error", message };
}

/**
 * Returns `callPlugin(pluginId, method, input, { timeoutMs })`. Absent answers are remembered for `absentTtlMs`, per
 * plugin (not installed) or per method (too old), so a frequent caller doesn't keep probing a missing plugin; `unknown`
 * is never remembered.
 */
export function pluginCaller(invoke: InvokePluginRpc, options: PluginCallerOptions = {}) {
  const now = options.now ?? Date.now;
  const ttl = options.absentTtlMs ?? DEFAULT_ABSENT_TTL_MS;
  const absentUntil = new Map<string, { until: number; result: PluginCallResult<never> }>();
  const remembered = (key: string) => {
    const hit = absentUntil.get(key);
    if (!hit) return undefined;
    if (now() < hit.until) return hit.result;
    absentUntil.delete(key);
    return undefined;
  };

  return async function callPlugin<T = unknown>(pluginId: string, method: string, input: unknown, call: CallOptions = {}): Promise<PluginCallResult<T>> {
    const cached = remembered(pluginId) ?? remembered(`${pluginId}\u0000${method}`);
    if (cached) return cached;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const value = await Promise.race([
        invoke(pluginId, method, input),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error(`${pluginId}.${method} took longer than ${timeoutMs} ms`), { code: "plugin_call_timeout" })), timeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
      return { status: "ok", value: value as T };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "plugin_call_timeout") return { status: "unknown", reason: "timeout", message: messageOf(error) };
      const result = classifyPluginError(error, options.isConnected ? options.isConnected() : true);
      if (result.status === "absent" && ttl > 0) {
        absentUntil.set(result.reason === "not-installed" ? pluginId : `${pluginId}\u0000${method}`, { until: now() + ttl, result });
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export type CallPlugin = ReturnType<typeof pluginCaller>;
