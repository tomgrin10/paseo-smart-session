/**
 * Every message Smart Session sends an agent goes out so it can't replace a turn (`sends-never-replace`).
 *
 * Without a behaviour Paseo sends a plugin's message as `interrupt`: it replaces a turn that is running, and one that
 * is still starting loses its prompt for good. `steer` waits for a turn that is starting, but Paseo refuses to steer a
 * slash command and replaces the turn instead. `queue` starts at once on an idle agent, else waits for the turn to end,
 * in order, with a command alone in its turn.
 *
 * A sender that is not an agent may queue from Paseo 0.18.2. Before that the host's client, or the daemon, refuses the
 * message before anything is delivered, so sending it again another way can't deliver it twice.
 */

export type TurnBehavior = "queue" | "steer";

const REFUSED = /activeTurnBehavior|queue a message behind a running turn/;

/** Whether this error is an older Paseo refusing `queue`, which it does before it delivers anything. */
export function refusesQueue(error: unknown): boolean {
  return REFUSED.test(error instanceof Error ? error.message : String(error));
}

/**
 * Sends queued; on a Paseo that can't, sends with `older` (`steer` for text; `plain`, with no
 * behaviour, for a slash command, which can't be steered). Returns whether it was queued. Any other error is thrown, and nothing is sent again.
 */
export async function sendQueued(send: (behavior: TurnBehavior | undefined) => Promise<unknown>, older: "steer" | "plain"): Promise<boolean> {
  try {
    await send("queue");
    return true;
  } catch (error) {
    if (!refusesQueue(error)) throw error;
  }
  await send(older === "plain" ? undefined : older);
  return false;
}
