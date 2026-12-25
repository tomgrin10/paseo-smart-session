import type { GuardClient } from "./server/guard/client.ts";
import type { Agent } from "./shared/guard/policy.ts";

/** What Paseo's listing leaves out: archived agents, and those whose status wasn't asked for. */
export const listedBy = (options: Parameters<GuardClient["fetchAgents"]>[0]) => (agent: Agent): boolean =>
  !agent.archivedAt && (options?.filter?.statuses === undefined || options.filter.statuses.includes(agent.status));
