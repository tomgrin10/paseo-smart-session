/**
 * `SessionStart`: names the agent's session to the commands its Bash runs, so a claude started there isn't taken for the
 * agent (`server/hooklib/nested.mjs`). Says nothing.
 */
import { isPublishHelper } from "./context.mjs";
import { isNested, nameSession } from "../server/hooklib/nested.mjs";

async function main() {
  if (isPublishHelper()) return;
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const event = JSON.parse(raw);
  if (!isNested(event)) nameSession(event);
}

void main().catch(() => {});
