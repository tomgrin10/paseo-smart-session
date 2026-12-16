import { defineSettings, settingsRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const displayPreferences = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({
    enable_composer_button: z.boolean().default(true),
    showSidebar: z.boolean().default(true),
    /** Paseo 0.16+, web and desktop: hide Paseo's own Claude usage card where Smart Session's covers the same login. */
    replaceUsageCard: z.boolean().default(true),
  }),
});

export const displayRpc = settingsRpc(displayPreferences.id);

/**
 * `smart-session.display.feed` (plugin subscriptions, Paseo 0.17.1+): the display document pushed from the server's
 * settings subscription, first its current value, then every write. A plain object rather than `defineSubscription`,
 * which a 0.14 host's `@getpaseo/plugin` lacks; an older host refuses it and the client keeps its poll
 * (`client/feed.ts`, invariant `push-before-poll`).
 */
export const displayFeed = {
  name: "smart-session.display.feed",
  input: z.object({}),
  event: z.object({ status: z.string(), revision: z.string().optional(), values: z.unknown().optional() }),
} as const;
