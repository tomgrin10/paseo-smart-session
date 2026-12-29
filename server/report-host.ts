import { withDaemon, type DaemonClient } from "./daemon.ts";
import { ownMessageId, type OwnMessageId } from "./message-id.ts";
import type { NamesPaseo } from "./report-issue-adapter.ts";
import type { ReportPaseo } from "./report-send.ts";

type Page = { limit: number; cursor?: string };
type Listing<T> = { entries: T[]; pageInfo?: { hasMore?: boolean; nextCursor?: string | null } };
/** The calls this needs beyond `DaemonClient`'s own. */
type ReportClient = Pick<DaemonClient, "sendMessage"> & {
  fetchAgents(options: { page: Page }): Promise<unknown>;
  fetchWorkspaces(options: { page: Page }): Promise<unknown>;
  createAgent(options: { config: { provider: string; model?: string; cwd: string; title?: string }; workspaceId: string } & ({ initialPrompt?: undefined } | { initialPrompt: string; clientMessageId: OwnMessageId })): Promise<{ id: string }>;
};

/** Every page: a daemon answers with the first 200 agents when it isn't asked for more. */
async function all<T>(read: (page: Page) => Promise<unknown>): Promise<{ entries: T[] }> {
  const entries: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = (await read({ limit: 200, ...(cursor === undefined ? {} : { cursor }) })) as Listing<T>;
    entries.push(...page.entries);
    if (!page.pageInfo?.hasMore) return { entries };
    const next = page.pageInfo.nextCursor;
    if (!next || next === cursor) throw new Error("Paseo's list did not end.");
    cursor = next;
  }
}

/**
 * What Report a bug reads and does in Paseo, on Smart Session's own connection.
 *
 * Invariant (`report-sees-every-name`): the names to keep out of a report, and whom it can go to, come from this and
 * never from a handler's `context.paseo`, and from every page. Root cause (2026-12-29): the host's plugin client doesn't
 * declare `projectless_workspaces` (`every-agent-is-seen`), so Paseo 0.22+ left out workspaces without a project and
 * their agents without a word, and a list without paging stops at 200 agents. Their titles stayed in the draft and in
 * the Open on GitHub link, and Send said such an agent "isn't available any more".
 */
export function reportHost(run: <T>(work: (client: DaemonClient) => Promise<T>) => Promise<T> = withDaemon): NamesPaseo & ReportPaseo {
  function on<T>(work: (client: ReportClient) => Promise<T>): Promise<T> {
    return run((client) => work(client as unknown as ReportClient));
  }
  type Agents = Awaited<ReturnType<ReportPaseo["agents"]["list"]>>["entries"][number];
  type Workspaces = Awaited<ReturnType<(NamesPaseo & ReportPaseo)["workspaces"]["list"]>>["entries"][number] & { id: string; workspaceDirectory?: string | null };
  const workspaces = () => on((client) => all<Workspaces>((page) => client.fetchWorkspaces({ page })));
  return {
    agents: {
      list: () => on((client) => all<Agents>((page) => client.fetchAgents({ page }))),
      // The behaviour is `sendReport`'s, which queues (`sends-never-replace`).
      ref: (id) => ({ send: async (text, options) => { await on((client) => client.sendMessage(id, text, options)); } }),
    },
    workspaces: {
      list: workspaces,
      ref: (id) => ({
        agents: {
          create: async ({ config, title, prompt }) => {
            const cwd = (await workspaces()).entries.find((w) => w.id === id)?.workspaceDirectory;
            if (!cwd) throw new Error("That workspace isn't available any more. Pick another one.");
            const [provider, ...model] = config.provider.split("/");
            const first = prompt === undefined ? {} : { initialPrompt: prompt, clientMessageId: ownMessageId() };
            return on((client) => client.createAgent({
              config: { provider: provider!, ...(model.length > 0 ? { model: model.join("/") } : {}), cwd, ...(title === undefined ? {} : { title }) },
              workspaceId: id,
              ...first,
            }));
          },
        },
      }),
    },
  };
}
