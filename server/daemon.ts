/**
 * Smart Session's connection to Paseo's own daemon.
 *
 * The plugin SDK exposes neither provider usage nor per-agent context usage, so
 * this borrows the host's daemon client the way paseo-defer does.
 *
 * Invariant: one daemon connection per process, held and reused
 * (one-held-daemon-connection). It reopens only after a real drop or a failed
 * call on a dead socket, with backoff after a failed open, and closes in
 * the plugin's teardown (`closeDaemon`, run last by `index.server.ts`), so the subprocess still exits and
 * reload never wedges (`check-teardown.mjs`). 2026-11-18 live: `withDaemon`
 * opened a WebSocket per call (governor and guard ticks, the recorder's minute,
 * usage reads), about 13-17 hellos a minute in the daemon log.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { resolveDaemonPassword } from "./daemon-password.mjs";
import { daemonUrlFromListen } from "./hooklib/daemon-url.mjs";
import { ownMessageId, type OwnMessageId } from "./message-id.ts";
import { sendQueued, type TurnBehavior } from "./send-queued.ts";

const CONNECT_TIMEOUT_MS = 10_000;

export interface DaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  fetchAgents(options?: { sort: { key: "updated_at"; direction: "desc" }[] }): Promise<unknown>;
  listProviderUsage(): Promise<unknown>;
  sendMessage(agentId: string, text: string, options: { messageId: OwnMessageId; activeTurnBehavior?: TurnBehavior; /** Another agent this message is from: Paseo adds its sender line. */ sourceAgentId?: string; sourceAgentServerId?: string }): Promise<unknown>;
  /** Takes a queued message back unless it is already starting (Paseo 0.18.2+). */
  withdrawAgentQueueItem?(agentId: string, messageId: string): Promise<{ withdrawn: boolean }>;
  /** The daemon's hello; its `version` says whether a steered message waits out a compaction (`queuesContinuation`). */
  getLastServerInfoMessage?(): { version?: string | null } | null;
  /** The publish-as helper's lifecycle (`server/publish-as.ts`). */
  createAgent(options: {
    agentId: string;
    provider: string;
    model: string;
    modeId: string;
    cwd: string;
    title: string;
    background: boolean;
    /** An existing workspace to place it in (publish-as reuses one stage workspace). */
    workspaceId?: string;
    /** The agent asking: Paseo places the new one in that agent's workspace and folder. */
    callerAgentId?: string;
    /** Claude's own options; publish-as adds the stage folder as an extra directory and its permission rules. */
    providerOptions?: { additionalDirectories?: string[]; disallowedTools?: string[]; settings?: { permissions?: { ask?: string[] } } };
    env: Record<string, string>;
    labels: Record<string, string>;
  }): Promise<unknown>;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  /** Closes and reopens the provider session with current configuration, rerunning session-open hooks. */
  refreshAgent(agentId: string): Promise<unknown>;
  sendAgentMessage(agentId: string, text: string, options: { messageId: OwnMessageId }): Promise<unknown>;
  waitForFinish(agentId: string, timeout?: number): Promise<{ status: string; error: string | null; lastMessage: string | null }>;
  /** Answers a tool call an agent is waiting for permission to make, and returns once the daemon took the answer. */
  respondToPermissionAndWait(agentId: string, requestId: string, response: { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string }): Promise<unknown>;
  /** The helper's turn, read back from its tool calls (`turnItems` in `server/publish-as.ts`). */
  fetchAgentTimeline(agentId: string, options?: { direction?: "tail" | "before" | "after"; cursor?: unknown; limit?: number; projection?: "projected" | "canonical" }): Promise<unknown>;
  /** The agent's live background jobs, Paseo's own items among them (`PASEO_OWN`). Absent from older clients. */
  listAgentBackgroundWork?(agentId: string): Promise<readonly { id: string; kind: string; description: string | null; command?: string; startedAt?: string | null }[]>;
  archiveAgent(agentId: string): Promise<unknown>;
  /** The agent's snapshot, for the workspace Paseo placed a publish-as helper in. */
  fetchAgent?(agentId: string): Promise<unknown>;
  /** Archives a workspace and its agents; a local directory stays. Absent from older clients. */
  archiveWorkspace?(workspaceId: string): Promise<unknown>;
}

interface DaemonClientModule {
  DaemonClient: new (options: {
    url: string;
    clientId: string;
    clientType: string;
    reconnect: { enabled: boolean };
    connectTimeoutMs: number;
    suppressSendErrors: boolean;
    password?: string;
  }) => DaemonClient;
}

let daemonClientModule: DaemonClientModule | null = null;

/**
 * The specifier is assembled rather than written as a literal so the plugin
 * compiler cannot resolve it at build time: `paseo plugin add` installs from Git
 * and runs no package manager, so a statically imported dependency fails to
 * compile. Resolving through the subprocess's own `require` also guarantees the
 * client matches the daemon's protocol version exactly.
 */
function loadDaemonClientModule(): DaemonClientModule {
  if (daemonClientModule !== null) return daemonClientModule;
  const specifier = ["@getpaseo", "client", "internal", "daemon-client"].join("/");
  try {
    daemonClientModule = require(specifier) as DaemonClientModule;
  } catch (error) {
    throw new Error(
      `This Paseo host does not expose its daemon client (${specifier}), which Smart Session needs to read plan usage and agent context: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return daemonClientModule;
}

let cachedUrl: string | null = null;

async function resolveUrl(): Promise<string> {
  if (cachedUrl !== null) return cachedUrl;
  const fromEnv = process.env.PASEO_DAEMON_URL;
  if (fromEnv !== undefined && fromEnv !== "") {
    cachedUrl = fromEnv;
    return cachedUrl;
  }
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  let listen: unknown;
  try {
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      daemon?: { listen?: unknown };
    };
    listen = raw.daemon?.listen;
  } catch {
    // Fall through to the documented default.
  }
  // One address out of a comma-separated list, or the default: never an unparseable URL (issue #81).
  cachedUrl = daemonUrlFromListen(listen);
  return cachedUrl;
}

/** The connection options, without the password. */
async function clientOptions() {
  const password = await resolveDaemonPassword();
  return {
    url: await resolveUrl(),
    clientId: "paseo-smart-session",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    suppressSendErrors: true,
    // Invariant (`every-agent-is-seen`): Paseo 0.22.0+ leaves out agents in a workspace without a project, in every
    // listing and lookup, for a client that doesn't declare this. Root cause (2026-12-23): such an agent asked to compact
    // three times, each request waited six hours for a session that "did not come back", and the last resort and Pause at
    // the limit never saw it either; it filled up and stood still for three hours. Older hosts ignore it.
    capabilities: { projectless_workspaces: true },
    ...(password === undefined ? {} : { password }),
  };
}

/** Builds and connects one client. The only place a DaemonClient is constructed. */
export async function openDaemon(): Promise<DaemonClient> {
  const { DaemonClient } = loadDaemonClientModule();
  const client = new DaemonClient(await clientOptions());
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** A long-lived connection is replaced after this long, so one never ages past daemon-side limits. */
export const SHARED_CLIENT_MAX_MS = 30 * 60_000;
/** Backoff after a failed open: 1 s, doubling, capped at 30 s. Calls in the window fail fast. */
export const OPEN_BACKOFF_MS = 1_000;
export const OPEN_BACKOFF_MAX_MS = 30_000;

export interface SharedDaemon {
  /** Runs `work` on the held connection, opening it if there is none. */
  run<T>(work: (client: DaemonClient) => Promise<T>): Promise<T>;
  /** Closes the connection; nothing opens afterwards. */
  close(): Promise<void>;
}

type Entry = { client: Promise<DaemonClient>; opened: number; users: number; retired: boolean; unsubscribe?: () => void };
type StatusSource = { getConnectionState?(): { status: string }; subscribeConnectionStatus?(listener: (state: { status: string }) => void): () => void };

const live = (client: DaemonClient) => {
  const status = (client as unknown as StatusSource).getConnectionState?.().status;
  return status === undefined || status === "connected";
};

/**
 * One held connection, shared by every caller (one-held-daemon-connection). Concurrent
 * callers join the open in flight; a dropped socket is retired at once and the next
 * call opens a fresh one; a retired socket closes after its last call finishes.
 */
export function sharedDaemon(
  open: () => Promise<DaemonClient> = openDaemon,
  options: { maxMs?: number; now?: () => number; backoffMs?: number; backoffMaxMs?: number; name?: string } = {},
): SharedDaemon {
  const maxMs = options.maxMs ?? SHARED_CLIENT_MAX_MS;
  const now = options.now ?? Date.now;
  const backoffMs = options.backoffMs ?? OPEN_BACKOFF_MS;
  const backoffMaxMs = options.backoffMaxMs ?? OPEN_BACKOFF_MAX_MS;
  const name = options.name ?? "Smart Session";
  let current: Entry | null = null;
  let stopped = false;
  let failures = 0;
  let retryAt = 0;
  let lastError: unknown = null;
  const all = new Set<Entry>();

  const shut = async (entry: Entry) => {
    all.delete(entry);
    if (current === entry) current = null;
    entry.unsubscribe?.();
    const client = await entry.client.catch(() => null);
    if (client) await client.close().catch(() => undefined);
  };
  const retire = (entry: Entry) => {
    entry.retired = true;
    if (current === entry) current = null;
    if (entry.users === 0) void shut(entry);
  };

  const run = async <T>(work: (client: DaemonClient) => Promise<T>): Promise<T> => {
    if (stopped) throw new Error(`${name} is stopping.`);
    if (current && now() - current.opened >= maxMs) retire(current);
    if (!current) {
      if (failures > 0 && now() < retryAt) throw lastError instanceof Error ? lastError : new Error(String(lastError));
      const entry: Entry = { client: Promise.resolve(null as unknown as DaemonClient), opened: now(), users: 0, retired: false };
      entry.client = open().then(
        (client) => {
          failures = 0;
          if (stopped) {
            void client.close().catch(() => undefined);
            throw new Error(`${name} is stopping.`);
          }
          // A real drop retires it at once (reconnect is off on the client itself).
          entry.unsubscribe = (client as unknown as StatusSource).subscribeConnectionStatus?.((state) => {
            if (state.status === "disconnected" || state.status === "disposed") retire(entry);
          });
          return client;
        },
        (error: unknown) => {
          failures++;
          lastError = error;
          retryAt = now() + Math.min(backoffMs * 2 ** (failures - 1), backoffMaxMs);
          all.delete(entry);
          if (current === entry) current = null;
          throw error;
        },
      );
      current = entry;
      all.add(entry);
    }
    const entry = current;
    entry.users++;
    try {
      const client = await entry.client;
      try {
        return await work(client);
      } catch (error) {
        // A dead socket is not reused: the next call opens a fresh one.
        if (!live(client)) retire(entry);
        throw error;
      }
    } finally {
      entry.users--;
      if (entry.retired && entry.users === 0 && all.has(entry)) void shut(entry);
    }
  };

  const close = async () => {
    stopped = true;
    await Promise.allSettled([...all].map((entry) => shut(entry)));
  };
  return { run, close };
}

/** The process's one held connection. */
const shared = sharedDaemon();

/**
 * Closes the held connection. `index.server.ts` runs it after every other teardown, so a
 * feature stopping mid-call finishes on a live socket, and then the subprocess can exit.
 */
export function closeDaemon(): Promise<void> {
  return shared.close();
}

/** Runs `work` on the process's one held daemon connection. */
export function withDaemon<T>(work: (client: DaemonClient) => Promise<T>): Promise<T> {
  return shared.run(work);
}

/**
 * The raw `provider.usage.list` payload.
 *
 * Deliberately untyped past `unknown`: it goes straight into the normalizer in
 * `shared/usage.ts`, which is the one place that knows how to read it, and which
 * tolerates a daemon that renames a field.
 */
export async function readProviderUsage(client: DaemonClient): Promise<unknown> {
  return (await client.listProviderUsage()) as unknown;
}

export type AgentState = "initializing" | "idle" | "running" | "error" | "closed";

export interface AgentRow {
  readonly id: string;
  readonly title: string | null;
  readonly provider: string;
  readonly model: string | null;
  readonly status: AgentState;
  readonly cwd: string | null;
  readonly workspaceId: string | null;
  /** Context occupancy as of the agent's last turn; absent until it has run one. */
  readonly usedTokens: number | null;
  readonly maxTokens: number | null;
  readonly costUsd: number | null;
  /** The agent's labels (a publish-as helper carries `smart-session.helper`). Absent from older fakes. */
  readonly labels?: Readonly<Record<string, string>>;
  readonly lastUserMessageAt?: string | null;
  readonly archivedAt?: string | null;
  /** The last turn's error while the status is `error`. */
  readonly lastError?: string | null;
  /** When the agent was created (ISO); absent from older fakes. */
  readonly createdAt?: string | null;
  /** Paseo's `backgroundWork.count` (shells and monitors left running); null from a daemon that predates it. */
  readonly backgroundCount?: number | null;
  /** The daemon's last update to the agent. */
  readonly updatedAt?: string | null;
  /** The provider session Paseo saved for the agent; null when it has none. */
  readonly session?: { readonly provider: string; readonly sessionId: string } | null;
}

/** An agent snapshot as the daemon sends it; only what is read here. */
interface AgentSnapshot {
  id?: string;
  title?: string | null;
  provider?: string;
  model?: string | null;
  status?: string;
  cwd?: string | null;
  workspaceId?: string | null;
  labels?: Record<string, string>;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastError?: string | null;
  backgroundWork?: { count?: number };
  persistence?: { provider?: string; sessionId?: string } | null;
  lastUsage?: {
    contextWindowUsedTokens?: number;
    contextWindowMaxTokens?: number;
    totalCostUsd?: number;
  };
}

function toRow(agent: AgentSnapshot & { id: string }): AgentRow {
  return {
  id: agent.id,
  title: agent.title ?? null,
  provider: agent.provider ?? "unknown",
  model: agent.model ?? null,
  status: (agent.status ?? "closed") as AgentState,
  cwd: agent.cwd ?? null,
  workspaceId: agent.workspaceId ?? null,
  usedTokens: agent.lastUsage?.contextWindowUsedTokens ?? null,
  maxTokens: agent.lastUsage?.contextWindowMaxTokens ?? null,
  costUsd: agent.lastUsage?.totalCostUsd ?? null,
  labels: agent.labels ?? {},
  lastUserMessageAt: agent.lastUserMessageAt ?? null,
  archivedAt: agent.archivedAt ?? null,
  createdAt: agent.createdAt ?? null,
  backgroundCount: typeof agent.backgroundWork?.count === "number" ? agent.backgroundWork.count : null,
  updatedAt: agent.updatedAt ?? null,
  lastError: agent.lastError ?? null,
  session: typeof agent.persistence?.sessionId === "string" ? { provider: agent.persistence.provider ?? agent.provider ?? "unknown", sessionId: agent.persistence.sessionId } : null,
};
}

/**
 * Every agent the daemon knows, with its context-window occupancy.
 *
 * `lastUsage` rides on the agent *snapshot* (`entries[].agent`), not on the leaner
 * list-item shape, which carries no usage at all.
 *
 * The order asked for is the daemon's own default, so it lists the same agents; asked for by name, Paseo 0.23 reads
 * only the page from its database and answers in under half the time. Any `filter`, even an empty one, undoes most of it.
 */
export async function readAgents(client: DaemonClient): Promise<AgentRow[]> {
  const payload = (await client.fetchAgents({ sort: [{ key: "updated_at", direction: "desc" }] })) as { entries?: readonly { agent?: AgentSnapshot }[] };
  return (payload.entries ?? []).flatMap(({ agent }) => (agent?.id === undefined ? [] : [toRow({ ...agent, id: agent.id })]));
}

/** One agent's row, or null when the daemon has none by that id. */
export async function readAgent(client: DaemonClient, agentId: string): Promise<AgentRow | null> {
  const agent = ((await client.fetchAgent?.(agentId)) as { agent?: AgentSnapshot | null } | null | undefined)?.agent;
  return agent?.id === undefined ? null : toRow({ ...agent, id: agent.id });
}

/**
 * Delivers text to an agent as a new message.
 *
 * A leading `/compact` is not a string the model reads: Paseo parses slash
 * commands out of a prompt and honours the root-only set — `clear`, `compact`,
 * `context`, `usage` and friends — so this is the supported route to compaction,
 * and the reason an agent can be made to compact itself at all.
 */
export async function sendToAgent(
  client: DaemonClient,
  agentId: string,
  text: string,
  options?: { steer?: boolean; messageId?: string },
): Promise<boolean> {
  // Queued, so it never replaces a turn that started meanwhile (`sends-never-replace`). Before Paseo 0.18.2 it goes
  // out as it always did: `steer` only on a daemon that waits out a compaction for it (`queuesContinuation`).
  const messageId = ownMessageId(options?.messageId);
  return sendQueued(
    (behavior) => client.sendMessage(agentId, text, { messageId, ...(behavior === undefined ? {} : { activeTurnBehavior: behavior }) }),
    options?.steer === true ? "steer" : "plain",
  );
}

/** Takes a queued message back. True only when it was still waiting, so it never reached the agent. Never throws. */
export async function withdrawFromAgent(client: DaemonClient, agentId: string, messageId: string): Promise<boolean> {
  try {
    return (await client.withdrawAgentQueueItem?.(agentId, messageId))?.withdrawn === true;
  } catch {
    return false;
  }
}

/** The daemon's version from its hello (`server_info.version`), or null when the client doesn't say. */
export function daemonVersion(client: DaemonClient): string | null {
  const version = client.getLastServerInfoMessage?.()?.version;
  return typeof version === "string" ? version : null;
}
