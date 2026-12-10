// The core v2 `reply` effect writer for Discord (design 3.6, 7.3): posts the answer of an `@AutoCraft ask ...` or a do task where
// the request came from (its channel, as a reply to the message), through sendToFollow, with the same rule on every Discord post: an item of
// a private or quiet repo gets the pointer to its chat instead of the text (answers.ts). The reply to a message a model read after
// the request returned (src/commands/request.ts readMessage) is one post for the whole message with every item's line, as the
// @-command's answer shows them (request-v2.ts publicShown); when commands ran it answers and follows the items that ran as the
// @-command's answer does (threads.ts answerAndFollow). Install it with installEffectWriters while core_v2 is on.
import type { Db } from "../db/index.ts";
import type { Effect } from "../effects/contract.ts";
import { t } from "../i18n/index.ts";
import { answerText, chatPointer } from "./answers.ts";
import type { DiscordKeys } from "./keys.ts";
import { parseReplyRef, publicShown, type Shown } from "./request-v2.ts";
import { MISSING_ACCESS, RestError, UNKNOWN_CHANNEL } from "./rest.ts";
import { answerAndFollow, sendToFollow, type ThreadRest } from "./threads.ts";
import { discordDetail } from "./visibility.ts";

const MARKER = /\n*<!-- autocraft-effect:[^>]*-->\s*$/;
const refOf = (i: { repo: string; number: number }): string => `${i.repo.split("/").pop()!}#${i.number}`;

/**
 * The writer for `reply` effects. A reply on another surface, or one with no Discord target, is nothing to post here and settles.
 * Without `keys` (no key file in this process) a message's reply is posted and follows nothing.
 */
export function discordReplyWriter(rest: ThreadRest, keys: DiscordKeys | null = null): (db: Db, effect: Extract<Effect, { kind: "reply" }>) => Promise<unknown> {
  return async (db, effect) => {
    if (effect.via !== "discord") return null;
    const at = parseReplyRef(effect.ref);
    if (!at || !at.channelId) return null;
    try {
      if (effect.items?.length) {
        const many = effect.items.length > 1;
        const shown: Shown = {
          v2: true, readOnly: false, lines: effect.items.map((x) => (many ? t("{ref}: {line}", { ref: refOf(x.item), line: x.line }) : x.line)),
          items: effect.items.map((x) => ({ ...x.item, line: x.line, outcome: x.ran ? "run" : "no" })),
        };
        const content = (await publicShown(db, shown)).join("\n").slice(0, 1990) || t("Nothing ran.");
        const ran = effect.items.filter((x) => x.ran).map((x) => x.item);
        if (keys && effect.follow && ran.length) {
          const f = effect.follow;
          // The bot's channel permissions are known only to the gateway: the thread is tried, and a failure answers with a reply.
          return await answerAndFollow(db, keys, rest, {
            ...at, content, ran, command: f.command, login: f.login, author: f.author ?? "", at: new Date().toISOString(), threads: true,
            threadFailed: (e) => console.log(`discord: a late reply in channel ${at.channelId} started no thread (${(e as Error).message}); answering with a reply`),
          });
        }
        return await sendToFollow(rest, { kind: "reply", ...at }, { content });
      }
      const body = effect.body.replace(MARKER, "");
      const full = (await discordDetail(db, [effect.item])).get(refOf(effect.item)) === "full";
      const content = full ? answerText(body, chatPointer(effect.item.repo, effect.item.number)) : chatPointer(effect.item.repo, effect.item.number);
      return await sendToFollow(rest, { kind: "reply", guildId: at.guildId, channelId: at.channelId, messageId: at.messageId }, { content });
    } catch (e) {
      // A channel that is gone or closed to the bot never takes the post: settle instead of retrying.
      if (e instanceof RestError && (e.code === UNKNOWN_CHANNEL || e.code === MISSING_ACCESS)) return null;
      throw e;
    }
  };
}
