/**
 * The server's end of `shared/app-feed.ts`: one `ValueFeed` per part behind one subscription, so a change reads and
 * sends that part only. Whoever changes what a part is made of calls `appFeedHub.changed(part)`: the writes in
 * `index.server.ts`, the governor's tick (task state written by the agents' own processes) and the recorder's tick
 * (usage and ZeroSub). With no app open a call costs nothing.
 */
import { appFeed, type AppFeedEvent, type AppPart, type AppValues } from "../shared/app-feed.ts";
import { ValueFeed, serveFeed } from "./feed.ts";

type Feeds = { [P in AppPart]: ValueFeed<AppValues[P]> };

let feeds: Feeds | null = null;

export const appFeedHub = {
  /** Whether any app has the feed open. */
  get open(): boolean { return feeds !== null && feeds.pills.size > 0; },
  changed(...parts: AppPart[]): void {
    for (const part of parts) void feeds?.[part].changed();
  },
};

/** Serves the feed from its readers; the returned cleanup takes them off the hub. */
export function serveAppFeed(server: { handle: unknown }, read: { [P in AppPart]: () => Promise<AppValues[P]> }): () => void {
  const mine: Feeds = {
    pills: new ValueFeed({ read: read.pills }),
    subscriptions: new ValueFeed({ read: read.subscriptions }),
    // How old the newest reading is moves every second, and the sidebar row doesn't draw it.
    budget: new ValueFeed({ read: read.budget, key: ({ recorder: _recorder, ...rest }) => JSON.stringify(rest) }),
    usageCards: new ValueFeed({ read: read.usageCards }),
  };
  feeds = mine;
  serveFeed<AppFeedEvent>(server, appFeed, {
    serve(push) {
      const stops = [
        mine.pills.serve((pills) => push({ pills })),
        mine.subscriptions.serve((subscriptions) => push({ subscriptions })),
        mine.budget.serve((budget) => push({ budget })),
        mine.usageCards.serve((usageCards) => push({ usageCards })),
      ];
      return () => { for (const stop of stops) stop(); };
    },
  });
  return () => { if (feeds === mine) feeds = null; };
}
