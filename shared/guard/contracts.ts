import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { PauseSchema, PolicySchema } from "./policy.ts";

/** Host-scoped, so every client of this daemon sees one Session Guard policy. */
export const guardPreferences = defineSettings({ id: "session-guard", scope: "host", version: 1, schema: PolicySchema });

/**
 * Who is running Session Guard on this host.
 *
 * - `off`: the feature is disabled here, and this plugin holds no lock.
 * - `active`: this plugin is the host's one governor.
 * - `deferred`: the standalone `paseo-session-guard` plugin is enabled, or another live
 *   process holds the governor lock. Nothing is paused from here until that changes.
 * - `error`: the saved state or the lock could not be read.
 */
export const GovernorSchema = z.enum(["off", "active", "deferred", "error"]);
export type Governor = z.infer<typeof GovernorSchema>;

const ProviderSchema = z.object({ providerId: z.string(), usedPct: z.number().nullable(), resetsAt: z.string().nullable() });

export const statusRpc = defineRpc({
  name: "smart-session.guard.status",
  /** `app`: only what the app draws (`appPauses`), as the feed pushes it; a bare call still gets every pause whole. */
  input: z.object({ app: z.boolean().optional() }),
  output: z.object({
    governor: GovernorSchema,
    /** Whether the standalone plugin is configured and enabled; null when unknown or not checked. */
    standalone: z.boolean().nullable(),
    checkedAt: z.string().nullable(), error: z.string().nullable(),
    pauses: z.array(PauseSchema), overrides: z.record(z.string(), z.boolean()),
    /** Item keys Follow-up confirmed it shows in Needs you (`pause:<id>`); absent or [] without Follow-up. */
    inbox: z.array(z.string()).optional(),
    policy: PolicySchema,
    providers: z.array(ProviderSchema),
  }),
});
/** How one session's finished holds ended, for the chat cards that are on screen (`small-replies`). */
export const settledRpc = defineRpc({
  name: "smart-session.guard.settled", input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ pauses: z.array(PauseSchema.pick({ id: true, phase: true, settledAt: true, dismissed: true, manualResume: true })) }),
});
export type SettledPause = z.infer<typeof settledRpc.output>["pauses"][number];
/** One agent's view, for the agent itself: its own protection and pauses, nobody else's. */
export const agentStatusRpc = defineRpc({
  name: "smart-session.guard.agent", input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    governor: GovernorSchema,
    enabled: z.boolean(), protected: z.boolean(), override: z.boolean().nullable(),
    thresholdPct: z.number(), autoResume: z.boolean(), retryTransientErrors: z.boolean(),
    pauses: z.array(z.object({ id: z.string(), phase: PauseSchema.shape.phase, provider: z.string(), resetsAt: z.string().nullable(), movesTo: z.string().optional(), waits: z.string().optional() })),
    providers: z.array(ProviderSchema),
    summary: z.array(z.string()),
  }),
});
export const setProtectionRpc = defineRpc({
  name: "smart-session.guard.protection",
  // `source`: which control sent it, for the guard's trace (the daemon doesn't say who calls).
  input: z.object({ agentId: z.string().min(1), enabled: z.boolean().nullable(), source: z.string().regex(/^[a-z-]{1,40}$/).optional() }),
  output: z.object({ ok: z.boolean() }),
});
export const cancelResumeRpc = defineRpc({
  name: "smart-session.guard.cancel", input: z.object({ agentId: z.string().min(1) }), output: z.object({ ok: z.boolean() }),
});
export const resumeNowRpc = defineRpc({
  name: "smart-session.guard.resume-now", input: z.object({ agentId: z.string().min(1), pauseId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});
/**
 * Move now: stop a held session's background work and move it to an account with room at once,
 * where it continues (`held-background-work`). The page's button and the `guard_move_now` agent tool.
 */
export const moveNowRpc = defineRpc({
  name: "smart-session.guard.move-now", input: z.object({ agentId: z.string().min(1), pauseId: z.string().min(1) }),
  // `move-now-says-what-happened`: moved, already, pending, held (not moved, and why) or not-held (how it ended).
  output: z.object({ outcome: z.enum(["moved", "already", "pending", "held", "not-held"]), detail: z.string() }),
});
export const dismissPauseRpc = defineRpc({
  name: "smart-session.guard.dismiss-pause", input: z.object({ agentId: z.string().min(1), pauseId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});
export const demoPauseRpc = defineRpc({
  name: "smart-session.guard.demo-pause", input: z.object({ agentId: z.string().min(1) }), output: z.object({ ok: z.boolean() }),
});
// Obtains the host-owned IPC API; network clients cannot impersonate plugins.
export const runtimeRpc = defineRpc({ name: "smart-session.guard.runtime", input: z.object({}), output: z.object({ ok: z.boolean() }) });

/**
 * `smart-session.guard.status-feed` (plugin subscriptions, Paseo 0.17.1+): `statusRpc`'s answer, pushed when it
 * changes (after each governor pass and each action), never on a timer of its own. `checkedAt` alone never pushes.
 * An older host refuses it and the client keeps its poll (`client/feed.ts`, invariant `push-before-poll`).
 */
export const statusFeed = { name: "smart-session.guard.status-feed", input: z.object({}), event: statusRpc.output } as const;
