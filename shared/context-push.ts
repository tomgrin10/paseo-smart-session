/**
 * `smart-session.context.usage`: one agent's context occupancy, pushed from this plugin's server to a visible pill.
 *
 * The server never reads the daemon for it: `server/context-push.ts` re-sends what the recorder's existing minute
 * tick already read (`server/recorder.ts`), only to pills subscribed for that agent and only when it changed. A plain
 * object rather than `defineSubscription`, which a 0.14 host's `@getpaseo/plugin` lacks (subscriptions are 0.17.1+).
 */
import { z } from "zod";

export const ContextUsageEventSchema = z.object({
  agentId: z.string(),
  usedTokens: z.number().nullable(),
  maxTokens: z.number().nullable(),
  /** When the daemon's listing was read; a pill keeps whichever reading is newer. */
  at: z.string(),
});
export type ContextUsageEvent = z.infer<typeof ContextUsageEventSchema>;

export const contextUsageSubscription = {
  name: "smart-session.context.usage",
  input: z.object({ agentId: z.string() }),
  event: ContextUsageEventSchema,
} as const;
