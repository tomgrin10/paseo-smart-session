import { randomUUID } from "node:crypto";

/**
 * The id of a message Smart Session sends an agent (`own-ids-say-so`): it always starts with this, so another plugin can
 * tell from the id alone that a person didn't write it. Paseo keeps the id on the chat message (`clientMessageId`).
 *
 * The daemon clients' types take nothing else, so a send without it doesn't compile.
 */
export type OwnMessageId = `smart-session-${string}`;

const OWN = "smart-session-";

/** This id, marked as ours; a new one when the sender has none. An id that is marked already stays as it is. */
export function ownMessageId(id: string = randomUUID()): OwnMessageId {
  return id.startsWith(OWN) ? id as OwnMessageId : `${OWN}${id}`;
}
