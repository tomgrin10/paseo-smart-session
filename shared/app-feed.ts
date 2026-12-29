/**
 * `smart-session.app.feed` (plugin subscriptions, Paseo 0.17.1+): what the open app keeps on screen from Smart Session,
 * in one subscription. Each event carries only the parts that changed: who is enrolled (the pills), ZeroSub's
 * subscriptions, the budget (the sidebar row) and which usage cards may stand in for Paseo's own. Each part is its RPC's answer as the app asks for it (`small-replies`).
 * A plain object rather than `defineSubscription`, which a 0.14 host's `@getpaseo/plugin` lacks. An older host refuses it
 * and the client reads the RPCs (`client/app-feed.ts`, invariant `push-before-poll`).
 */
import { z } from "zod";

import { EnrolmentStateSchema } from "./governor.ts";
import { budgetStatus, subscriptionsStatus, usageCardsStatus } from "./smart-session.ts";

export const AppFeedEventSchema = z.object({
  pills: EnrolmentStateSchema.optional(),
  subscriptions: subscriptionsStatus.output.optional(),
  budget: budgetStatus.output.optional(),
  usageCards: usageCardsStatus.output.optional(),
});
export type AppFeedEvent = z.infer<typeof AppFeedEventSchema>;
export type AppPart = keyof AppFeedEvent;
export type AppValues = { [P in AppPart]-?: NonNullable<AppFeedEvent[P]> };

export const appFeed = { name: "smart-session.app.feed", input: z.object({}), event: AppFeedEventSchema } as const;
