import { appSlug } from "../../github/identity.ts";
import { mentionName, shownMention } from "../../github/slugs.ts";
import type { Db } from "../../db/index.ts";

/** GET /api/mention: the name to type to address the app in a GitHub comment (the mention name, else the app's slug); null without an app. */
export async function mention(db: Db): Promise<{ mention: string | null }> {
  return { mention: shownMention(appSlug(), await mentionName(db)) };
}
