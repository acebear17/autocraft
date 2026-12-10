// Commands to the bot written in a watched channel, publicly. A person's message is a command when it is addressed to the bot (it
// mentions the bot, or it replies to the bot's message in a thread the bot follows or to the bot's command reply) and its text without
// mentions starts with a command word (an alias counts) or reads whole as one (`yes`, `urgent`). A mention that is no command stays a
// search ping (pings.ts). A command goes to request() as `/autocraft do` sends it (request-v2.ts): the same reading, linked login and
// write permission per repo as every surface; request() refuses while core_v2 is off.
//
// Items: those the text names. A command naming none acts on its context: the items of the message it replies to (the bot's reply
// or result post, else the message's mention rows and the items its text names), else the thread's. Named items replace the
// context; they need not be among it. `review all` reads as `review`. A bare number, and a command in a thread with several items,
// are settled against the conversation first (context.ts).
//
// `status` (alone, or followed by items) is a lookup, not a command to the item: anyone may send it, at most READ_LIMIT a minute. It
// answers with a plain reply like `/autocraft status`: the items named, else the replied-to message's items (its mention rows, the
// bot's reply's items, and the item links and references in its text), else the thread's items; with none, the same "No item found".
//
// Who: a sender with no linked login, or without write access on a repo of the command's items, gets one short public reply (at most
// one per REFUSAL_GAP_MS) and nothing runs.
//
// `ask <question>` (and text the reading takes for only a question) is a read-only `do` task on its item. The bot replies to the
// question's message with the confirmation line, and the task's answer comes as a reply to it (the `reply` effect, reply-v2.ts),
// in the channel or thread where it was asked. A question starts no thread and makes nothing follow its item.
//
// Answer: when anything ran, the bot starts a public thread on the command message ("review · photocraft#123 (+2)") and posts the
// confirmation lines there, the lines GitHub shows (an item of a private or quiet repo shows a status line and its link only); a command sent in a thread is answered in that thread. Without Create Public
// Threads, Send Messages in Threads or Read Message History in the channel, or when starting the thread fails, the answer is a plain
// reply (logged once per channel). The thread, or that reply, then follows the items that ran (threads.ts). A command that ran nothing
// gets a plain reply. No reply mentions anyone. Text only a model can read is recorded and read by a job (request.ts): the bot
// replies at once that it is reading it, and the reading's outcome comes later as one reply for the message (reply-v2.ts), which
// answers and follows the same way (threads.ts answerAndFollow).
import * as dc from "../data/discord/index.ts";
import type { PermissionFn } from "../remote/permission.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { askedQuestion, describe, parse } from "../commands/parse.ts";
import type { ItemRef, Parsed } from "../commands/parsed.ts";
import type { ReadDeps } from "../commands/read.ts";
import { commandOf } from "../commands/vocab.ts";
import { bareNumbers, commandHead, repliedItems, settle } from "./context.ts";
import { prepareDo, type DoText } from "./do.ts";
import type { DiscordKeys } from "./keys.ts";
import { statusReply } from "./commands.ts";
import { parseRefs, withoutRefs, type ItemKey, type TextMessage } from "./refs.ts";
import { messageItems, trackedRepos } from "./store.ts";
import { loginOf, mayCommand } from "./links.ts";
import { CREATE_PUBLIC_THREADS, READ_MESSAGE_HISTORY, SEND_MESSAGES_IN_THREADS, guildPerms } from "./perms.ts";
import { answerAndFollow, followOf, replyTarget, threadTarget, type Follow, type ThreadRest } from "./threads.ts";
import { WindowLimits } from "./window-limit.ts";
import { discordRequest, publicShown, type Shown } from "./request-v2.ts";

/** The least time between two refusal replies to one sender. */
export const REFUSAL_GAP_MS = 10 * 60_000;
const THREAD_PERMS = CREATE_PUBLIC_THREADS | SEND_MESSAGES_IN_THREADS | READ_MESSAGE_HISTORY;
const SEEN_MAX = 2000;
/** Status lookups per sender. */
const READ_LIMIT = { n: 10, ms: 60_000 };
const MENTION = /<@[!&]?\d+>/g;

/** The text of a message without mentions, on one line. */
export const withoutMentions = (s: string): string => s.replace(MENTION, " ").replace(/\s+/g, " ").trim();

/** Whether text written to the bot may be a command: it starts with a command word or alias (or is `ask <question>`), or reads whole as one. `take` then drops text that parses as ambiguous and has no items to act on. */
export function isCommand(text: string): boolean {
  return startsWithCommandWord(text) || (text.trim().length > 0 && parse(text).kind !== "ambiguous");
}

/** For a status request (`status`, then nothing but item references and separators), the text after the word; else null. */
export function statusRest(text: string): string | null {
  const m = /^status\b[\s,.:;!?]*(.*)$/i.exec(text);
  if (!m) return null;
  return withoutRefs(m[1]!).replace(/\b(?:of|for|and|on)\b|[\s,.:;!?&]/gi, "") ? null : m[1]!;
}

/** Whether the text starts with a command word or alias, or is `ask <question>`. */
export function startsWithCommandWord(text: string): boolean {
  if (askedQuestion(text) !== null) return true;
  const words = text.toLowerCase().replace(/[‘’]/g, "'").split(/[\s,.:;!]+/).filter(Boolean);
  for (let n = Math.min(4, words.length); n > 0; n--) if (commandOf(words.slice(0, n).join(" "))) return true;
  return false;
}

/** What a message carries that the bot reads (pings.ts PingMessage is this and more). */
export type AtMessage = {
  id: string; channel_id: string; guild_id?: string; content?: string;
  author?: { id: string };
  message_reference?: { message_id?: string; type?: number };
  referenced_message?: ({ author?: { id?: string } } & TextMessage) | null;
};

export type AtRest = ThreadRest;
export type AtDeps = {
  db: Db; keys: DiscordKeys; rest: AtRest; log: (line: string) => void; read?: ReadDeps; now?: () => number;
  /** Replaces the GitHub App permission lookup (tests). */
  permission?: PermissionFn;
  /** Called once the answer is posted and its target follows what ran: the thread's first status lines go out without waiting for an item change. */
  followed?: () => void;
};

const refOf = (i: ItemRef): string => `${i.repo.split("/").pop()!}#${i.number}`;

/** The command as the thread name and the follow rows show it. */
function commandLabel(p: Parsed): string {
  if (p.kind === "commands") return describe(p.parts) || t("command");
  return p.kind === "yes" ? "yes" : t("command");
}

/** The Discord error code in an error from rest.ts, else the message's first words. */
function discordCode(e: unknown): string {
  const msg = (e as Error).message ?? "";
  return /\b(\d{5})\b/.exec(msg)?.[1] ?? String((e as { status?: number }).status ?? "error");
}

/**
 * An item the text does not name (taken from the replied-to message or the thread, or picked out of the conversation by
 * context.ts) is named in the reply, which for one item request() leaves out.
 */
function named(d: DoText, shown: Shown): Shown {
  const one = shown.items.length === 1 ? shown.items[0]! : null;
  if ((!d.picked && d.named.length > 0) || !one || shown.lines.length !== 1 || shown.lines[0]!.includes(`#${one.number}`)) return shown;
  return { ...shown, lines: [t("{ref}: {line}", { ref: refOf(one), line: shown.lines[0]! })] };
}

export class AtCommands {
  #d: AtDeps;
  #refusals = new WindowLimits();
  #reads = new WindowLimits();
  #logged = new Set<string>();
  /** Ids of messages already taken as commands: a replayed MESSAGE_CREATE (gateway resume) must not run one twice. */
  #seen = new Set<string>();

  constructor(deps: AtDeps) {
    this.#d = deps;
  }

  /**
   * The job that answers `m` as a command, or null when it is none. `m` is a person's new message in a watched channel; `mentioned`:
   * its text names the bot. The job never throws past the caller's job runner.
   */
  async take(m: AtMessage, o: { botId: string; mentioned: boolean }): Promise<(() => Promise<void>) | null> {
    const { db, keys } = this.#d;
    const text = withoutMentions(m.content ?? "");
    const status = statusRest(text);
    if (status === null && !isCommand(text)) return null;
    const here = await followOf(db, keys, threadTarget(keys, m.channel_id));
    // A forward (type 1) is not a reply.
    const repliedId = m.message_reference?.type ? undefined : m.message_reference?.message_id;
    const toBot = !!repliedId && m.referenced_message?.author?.id === o.botId;
    const ourReply = toBot ? await followOf(db, keys, replyTarget(keys, repliedId)) : null;
    if (!o.mentioned && !(toBot && (here || ourReply))) return null;
    if (status !== null) {
      if (!this.#once(m.id)) return async () => {};
      return () => this.#status(m, status, repliedId, ourReply?.items ?? [], here?.items ?? []);
    }
    const replied = repliedId ? await repliedItems(db, keys, { messageId: repliedId, message: m.referenced_message, ours: ourReply?.items ?? [], thread: here, toBot }) : [];
    const context = replied.length ? replied : here?.items ?? [];
    // Text that starts with a command word but reads as ambiguous is a command only with items to act on; otherwise it is a search.
    const d = prepareDo(text, context);
    if (d.parsed.kind === "ambiguous" && !(startsWithCommandWord(text) && (d.named.length || context.length || bareNumbers(d.text).clean))) return null;
    if (!this.#once(m.id)) return async () => {};
    return () => this.#run(m, d, here, replied);
  }

  /** False when message `id` was already taken. */
  #once(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.add(id);
    if (this.#seen.size > SEEN_MAX) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }

  /** Answers a status request (`rest`: the text after `status`). `ours`: the items of the bot's reply it answers; `thread`: those of the thread it is in. */
  async #status(m: AtMessage, rest: string, repliedId: string | undefined, ours: readonly ItemKey[], thread: readonly ItemKey[]): Promise<void> {
    const { db, keys, rest: discord } = this.#d;
    if (!this.#reads.allow((this.#d.now ?? Date.now)(), [{ key: keys.hash("author", m.author!.id), ...READ_LIMIT }])) return;
    let items: ItemKey[];
    if (withoutRefs(rest) !== rest) items = parseRefs(rest, await trackedRepos(db));
    else {
      const seen = new Set<string>();
      items = [...ours.map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number })), ...(repliedId ? await messageItems(db, keys, repliedId, m.referenced_message) : [])]
        .filter((i) => !seen.has(`${i.repo}#${i.number}`) && !!seen.add(`${i.repo}#${i.number}`));
      if (!items.length) items = thread.map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number }));
    }
    const { content, components } = await statusReply(db, items);
    await discord.createMessage(m.channel_id, { content, components, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
  }

  async #run(m: AtMessage, said: DoText, here: Follow | null, replied: readonly ItemRef[]): Promise<void> {
    const { db, keys } = this.#d;
    const userId = m.author!.id;
    const login = await loginOf(db, keys, userId);
    if (!login) return await this.#refuse(m, t("Link your Discord account with /autocraft account action:link to send commands. Nothing ran."));
    if (!await mayCommand(db, keys, userId, login)) return await this.#refuse(m, t("Commands need an AutoCraft login with write access. Nothing ran."));
    const settled = await settle(db, keys, said, { channelId: m.channel_id, replied, thread: here, userId, login, nowMs: (this.#d.now ?? Date.now)() });
    if (settled.kind === "ask") {
      await this.#d.rest.createMessage(m.channel_id, { content: settled.line, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
      return;
    }
    const d = settled.d;
    // The text as the conversation settled it (a bare number written out as repo#n); the items it acts on when it names none.
    const items = d.named.length ? [] : replied.length ? replied : d.context;
    const where = (await dc.loadWatchedChannels(db, [m.channel_id])).get(m.channel_id);
    // On one item the thread posted about, the head the mirror had when that post was written is the one the person is taken to have seen.
    const head = await commandHead(db, here, d.named.length ? d.named : items);
    const shown = named(d, await discordRequest(db, { login, text: d.text, items, messageId: m.id, guildId: m.guild_id ?? where?.guildId ?? null, channelId: m.channel_id, replyLater: true, author: keys.hash("author", userId), head, log: this.#d.log, ...(this.#d.read ? { read: this.#d.read } : {}), ...(this.#d.permission ? { permission: this.#d.permission } : {}) }));
    if (shown.readOnly) {
      // A question is answered by a reply to its message, where it was asked: no thread, nothing to follow.
      const content = (await publicShown(db, shown)).join("\n").slice(0, 1990) || t("Nothing ran.");
      await this.#d.rest.createMessage(m.channel_id, { content, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
      return;
    }
    await this.#answer(m, d, shown, login);
    if (shown.items.some((o) => o.outcome === "run")) this.#d.followed?.();
  }

  /** One short public reply per sender within REFUSAL_GAP_MS; later ones are dropped. */
  async #refuse(m: AtMessage, line: string): Promise<void> {
    const now = (this.#d.now ?? Date.now)();
    if (!this.#refusals.allow(now, [{ key: this.#d.keys.hash("author", m.author!.id), n: 1, ms: REFUSAL_GAP_MS }])) return;
    await this.#d.rest.createMessage(m.channel_id, { content: line, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
  }

  async #answer(m: AtMessage, d: DoText, result: Shown, login: string): Promise<void> {
    const { db, keys, rest } = this.#d;
    const content = (await publicShown(db, result)).join("\n").slice(0, 1990) || t("Nothing ran.");
    const ran = result.items.filter((o) => o.outcome === "run").map((o) => ({ repo: o.repo, number: o.number }));
    const guildId = m.guild_id ?? (await dc.loadWatchedChannels(db, [m.channel_id])).get(m.channel_id)?.guildId ?? "";
    const threads = guildPerms.has(guildId, m.channel_id, THREAD_PERMS);
    if (ran.length && !threads) this.#logOnce(m.channel_id, "missing Create Public Threads, Send Messages in Threads or Read Message History; answering with a reply", "perms");
    await answerAndFollow(db, keys, rest, {
      guildId, channelId: m.channel_id, messageId: m.id, content, ran, command: commandLabel(d.parsed), login, author: keys.hash("author", m.author!.id),
      at: new Date((this.#d.now ?? Date.now)()).toISOString(), threads,
      threadFailed: (e) => this.#logOnce(m.channel_id, `starting a thread failed (${(e as Error).message}); answering with a reply`, discordCode(e)),
    });
  }

  /** Once per channel and cause (`cause`: the Discord error code, or a fixed word). */
  #logOnce(channelId: string, what: string, cause: string): void {
    const key = `${channelId}|${cause}`;
    if (this.#logged.has(key)) return;
    this.#logged.add(key);
    this.#d.log(`discord: command in channel ${channelId}: ${what}`);
  }
}
