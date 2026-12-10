// Which logins are bots for the review stage. Imports nothing but the environment reader, so the database layer can use it.
import { envVar } from "../env.ts";
import { DEFAULT_REVIEW_BOTS } from "../itemtools/server/bot-text.ts";

/** The configured review bot logins, lower case: the default list of accounts without a `[bot]` suffix, or `AUTOCRAFT_REVIEW_BOTS` (comma-separated logins) instead. */
export const reviewBots = (): string[] => (envVar("REVIEW_BOTS")?.split(",") ?? DEFAULT_REVIEW_BOTS).map((x) => x.trim().toLowerCase()).filter(Boolean);

export function isBotLogin(login: string): boolean {
  const list = reviewBots();
  const l = login.toLowerCase();
  return l.endsWith("[bot]") || list.includes(l.replace(/\[bot\]$/, ""));
}

/** A one-line comment that only addresses a bot ("@coderabbitai resume", "@dependabot rebase"): a command, not discussion. */
export function isBotCommand(body: string): boolean {
  const m = /^@([\w-]+(?:\[bot\])?)(?:\s.*)?$/.exec(body.trim());
  return !!m && !body.trim().includes("\n") && isBotLogin(m[1]!);
}
