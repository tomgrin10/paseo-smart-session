import type { Agent, Usage } from "../../shared/guard/policy.ts";
import type { ListedPlugin } from "./standalone.ts";
import { ownMessageId, type OwnMessageId } from "../message-id.ts";
import { sendQueued, type TurnBehavior } from "../send-queued.ts";

/**
 * The slice of Paseo's daemon client that Session Guard uses, typed.
 *
 * It is the same short-lived client `server/daemon.ts` opens for the recorder; this
 * is only a narrower, typed view of it. The optional members arrived in later daemon
 * versions, and the engine checks for them before relying on them.
 */
export interface GuardClient {
  fetchAgents(options?: { filter?: { statuses?: readonly Agent["status"][] }; page?: { limit: number; cursor?: string } }): Promise<{
    entries: readonly { agent: Agent }[];
    pageInfo?: { hasMore: boolean; nextCursor?: string | null };
  }>;
  fetchAgent(agentId: string): Promise<{ agent: Agent } | null>;
  listProviderUsage(): Promise<Usage>;
  setWorkspaceLabel?(options: { workspaceId: string; label: { name: string; color: "amber" }; assigned: boolean }): Promise<unknown>;
  invokePluginRpc?(pluginId: string, method: string, input: unknown): Promise<unknown>;
  getDaemonStatus?(): Promise<{ pid: number }>;
  /** The daemon's hello; `version` says whether its app draws row badges (`supportsRowBadges`). */
  getLastServerInfoMessage?(): { version?: string | null } | null;
  listPlugins?(): Promise<readonly ListedPlugin[]>;
  listProviderSubagents?(agentId: string): Promise<{ subagents: readonly { status: string; title?: string | null; description?: string | null }[] }>;
  /** What `backgroundWork` counts, item by item. */
  listAgentBackgroundWork?(agentId: string): Promise<readonly { id: string; kind: string; description: string | null; command?: string }[]>;
  cancelAgent(agentId: string): Promise<void>;
  sendMessage(agentId: string, text: string, options: { messageId: OwnMessageId; activeTurnBehavior?: TurnBehavior }): Promise<unknown>;
}

export type Connect = <T>(work: (client: GuardClient) => Promise<T>) => Promise<T>;

/**
 * What a pass lists (`pass-costs-the-open-agents`): the agents that are open. A closed one can't run a turn, so a pass
 * needs only those a hold is about, and reads them by id. Root cause (2026-12-25): every 15 s it listed every agent there
 * ever was, megabytes on a host with many closed ones, for a handful of open ones.
 */
const OPEN_STATUSES: readonly Agent["status"][] = ["initializing", "idle", "running", "error"];

export async function openAgents(client: GuardClient, stopped: () => boolean): Promise<Agent[]> {
  const agents: Agent[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.fetchAgents({ filter: { statuses: OPEN_STATUSES }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    agents.push(...page.entries.map((entry) => entry.agent));
    if (!page.pageInfo?.hasMore) break;
    const next = page.pageInfo.nextCursor;
    if (!next || next === cursor) throw new Error("Agent pagination did not advance.");
    cursor = next;
  } while (!stopped());
  return agents;
}

/** The one way Session Guard sends an agent a message: queued, so it never replaces a turn (`sends-never-replace`). */
export async function guardSend(client: GuardClient, agentId: string, text: string, messageId: string): Promise<void> {
  await sendQueued((activeTurnBehavior) => client.sendMessage(agentId, text, { messageId: ownMessageId(messageId), activeTurnBehavior }), "steer");
}
