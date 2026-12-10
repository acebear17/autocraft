// Review channels: channels an operator marked `review` (`discord_channels.review`; a thread or forum post counts under its parent),
// where people without write access post their own pull requests and issues to have them reviewed. See docs/pipeline.md.
//
// Who: a sender whose commands can run (a link made with a dashboard code and an operator or maintainer access row, links.ts
// mayRunCommands; a viewer's commands are refused, so a viewer is handled here like anyone else) is left to the
// @-commands and pings as in any channel (pings.ts). Every other person's new message in a review channel is handled here, and
// review is the only thing it can start: no ping or command word is needed, the items it links or names (refs.ts parseRefs, public
// tracked repos only: an item of a private repo reads as no item, so no reply tells which private repos are tracked) are each reviewed,
// at most MENTION_MAX_ITEMS of them in a message. A message that names no item, or whose words read as another command (merge, fix-up, hold, a
// weight word, a status lookup, yes, ...), runs nothing and gets one short reply, at most one per REFUSAL_GAP_MS per sender. A sender
// with no linked GitHub login gets the /verify link: the public verify pages link the Discord account to the GitHub login they
// prove (a verified link), which gives no dashboard access and no command beyond this.
//
// Each item: refused when its author (the mirror's) is not the sender's linked login, or when it is a pull request whose head the
// mirror has not read yet. Not started
// again when a review of it is queued or running, or one ended at its current head (data/task reviewAtHead): the reply links it.
// Each sender starts at most `discord_reviews_per_day` reviews in 24 hours (`discord_review_starts`, keyed by the sender's keyed
// hash, counted and its starts reserved one sender at a time); past it the reply says when the next one is possible. A sender whose
// own restricted Task Runner is connected and ready (src/remote/restricted.ts) has no limit on as many reviews as it has free calls: those run there. A message
// that started nothing gets its refusal lines for at most ITEM_REFUSAL_MESSAGES messages per sender per REFUSAL_GAP_MS. A review starts as request() with one structured `review` and
// `reviewOnly` (no write check, no merge approval; refused on an item whose work or question a maintainer looks after), by the
// linked login, from Discord, and runs on the sender's own restricted Task Runner when it has room, else on shared Task Runners like any
// review a person asked for.
//
// Answer: one reply, in a public thread started on the post (or in the thread it was sent in), which then follows the items that
// started, so their result and link come there when the review ends (threads.ts answerAndFollow, results.ts). Each start and
// each refusal sent is audited (`discord-review`, `discord-review-refused`).
import * as dc from "../data/discord/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { reviewAtHead } from "../data/task/index.ts";
import { request } from "../commands/request.ts";
import { parse } from "../commands/parse.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { publicRepoNames } from "../public/status.ts";
import { REFUSAL_GAP_MS, startsWithCommandWord, statusRest, withoutMentions, type AtMessage } from "./at-commands.ts";
import { audit } from "./audit.ts";
import { addAudit } from "../data/control/index.ts";
import type { DiscordKeys } from "./keys.ts";
import { MENTION_MAX_ITEMS } from "./limits.ts";
import { loginOf, mayRunCommands } from "./links.ts";
import { CREATE_PUBLIC_THREADS, READ_MESSAGE_HISTORY, SEND_MESSAGES_IN_THREADS, guildPerms } from "./perms.ts";
import { parseRefs, withoutRefs, type ItemKey } from "./refs.ts";
import { publicShown, replyRef, shownOf } from "./request-v2.ts";
import { itemViews } from "./results.ts";
import { trackedRepos } from "./store.ts";
import { answerAndFollow, type ThreadRest } from "./threads.ts";
import { restrictedRunnerRoom } from "../remote/restricted.ts";
import { WindowLimits } from "./window-limit.ts";

const THREAD_PERMS = CREATE_PUBLIC_THREADS | SEND_MESSAGES_IN_THREADS | READ_MESSAGE_HISTORY;
const SEEN_MAX = 2000;
const VERIFY_PATH = "/verify";
/** Messages per sender within REFUSAL_GAP_MS that may be answered with refusal lines when none of their items started. */
const ITEM_REFUSAL_MESSAGES = 5;
/** The longest reply (Discord's limit is 2000 characters). */
const REPLY_MAX = 1990;
const MORE_RESERVE = 60;

/** `s` cut to at most `n` UTF-16 units without splitting a surrogate pair. */
const cutAt = (s: string, n: number): string => {
  const e = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(e) ? e.slice(0, -1) : e;
};

/**
 * The lines as one reply of at most REPLY_MAX characters. When they do not fit, whole lines are left out (the `first` ones, the
 * reviews that started, are kept before the others) and a last line says how many.
 */
export function fitLines(lines: readonly { line: string; first: boolean }[]): string {
  const join = (xs: readonly string[]): string => xs.join("\n");
  if (join(lines.map((x) => x.line)).length <= REPLY_MAX) return join(lines.map((x) => x.line));
  const budget = REPLY_MAX - MORE_RESERVE;
  const keep = new Set<number>();
  let used = 0;
  for (const want of [true, false]) {
    for (const [i, x] of lines.entries()) {
      if (x.first !== want) continue;
      const add = x.line.length + (keep.size ? 1 : 0);
      if (used + add <= budget) { keep.add(i); used += add; }
    }
  }
  const shown = lines.flatMap((x, i) => (keep.has(i) ? [x.line] : []));
  if (!shown.length) shown.push(cutAt(lines[0]!.line, budget - 1) + "…");
  return join([...shown, t("…and {n} more lines are not shown.", { n: lines.length - Math.max(1, keep.size) })]);
}

export type ReviewChannelDeps = {
  db: Db; keys: DiscordKeys; rest: ThreadRest; log: (line: string) => void;
  /** The dashboard's public address, for the /verify link; null when unknown. */
  baseUrl: string | null;
  now?: () => number;
  /** Called once the answer is posted and its thread follows what started, so the first status lines go out at once. */
  followed?: () => void;
};

const refOf = (i: ItemKey): string => `${i.repo}#${i.number}`;
/** Words a message may carry beside its items without reading as anything but a review: separators only. */
const BARE = /^[\s,.:;!?&+-]*$/;

/**
 * Whether the text apart from its item references reads as a command other than a plain `review` (a command word first, `do` or `ask` first,
 * or the whole of it read as one): such a message is refused rather than taken for a review.
 */
export function otherCommand(text: string): boolean {
  if (statusRest(withoutMentions(text)) !== null) return true;
  const rest = withoutRefs(withoutMentions(text)).replace(/\s+/g, " ").trim();
  if (BARE.test(rest)) return false;
  if (/^(?:do|ask)(?![\w-])/i.test(rest)) return true;
  const p = parse(rest);
  const commandish = startsWithCommandWord(rest) || p.kind !== "ambiguous";
  if (!commandish) return false;
  return !(p.kind === "commands" && p.parts.length > 0 && p.parts.every((x) => x.word === "review"));
}

export class ReviewChannel {
  #d: ReviewChannelDeps;
  #refusals = new WindowLimits();
  /** Ids of messages already taken: a replayed MESSAGE_CREATE (gateway resume) must not start or count anything twice. */
  #seen = new Set<string>();
  /** The newest job of each sender (keyed hash), so one sender's jobs run one after another: the daily count and the repeat check read what the jobs before them wrote. */
  #chains = new Map<string, Promise<void>>();

  constructor(deps: ReviewChannelDeps) {
    this.#d = deps;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  /**
   * The job that answers `m` in a review channel, or null when the channel is none or the sender's commands can run (the @-commands
   * and pings then read it as in any channel). `m` is a person's new message. The job never throws past the caller's job runner.
   */
  async take(m: AtMessage & { author: { id: string } }): Promise<(() => Promise<void>) | null> {
    const { db, keys } = this.#d;
    const where = (await dc.loadReviewChannels(db, [m.channel_id])).get(m.channel_id);
    if (!where) return null;
    const userId = m.author.id;
    const login = await loginOf(db, keys, userId);
    if (login && await mayRunCommands(db, keys, userId, login)) return null;
    if (!this.#once(m.id)) return async () => {};
    return () => this.#serial(keys.hash("author", userId), () => this.#run(m, where, login));
  }

  /** Runs `job` once the sender's earlier jobs have ended; its own outcome (or failure) is the result. */
  #serial(key: string, job: () => Promise<void>): Promise<void> {
    const run = (this.#chains.get(key) ?? Promise.resolve()).then(job);
    const tail: Promise<void> = run.catch(() => {}).then(() => { if (this.#chains.get(key) === tail) this.#chains.delete(key); });
    this.#chains.set(key, tail);
    return run;
  }

  /** False when message `id` was already taken. */
  #once(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.add(id);
    if (this.#seen.size > SEEN_MAX) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }

  async #run(m: AtMessage & { author: { id: string } }, where: { guildId: string; parentId: string | null }, login: string | null): Promise<void> {
    const { db, keys } = this.#d;
    const text = m.content ?? "";
    // Public repos only: an item of a private repo reads as no item, as an untracked repo's does.
    const isPublic = new Set(await publicRepoNames(db));
    const items = parseRefs(text, (await trackedRepos(db)).filter((r) => isPublic.has(r.name)));
    if (!items.length) return await this.#refuse(m, login, "no-items", t("Post a link to your own pull request or issue to have it reviewed. Only reviews run here; nothing ran."));
    if (items.length > MENTION_MAX_ITEMS) return await this.#refuse(m, login, "too-many", t("A message may name at most {max} items; nothing ran.", { max: MENTION_MAX_ITEMS }));
    if (otherCommand(text)) return await this.#refuse(m, login, "not-review", t("Only reviews of your own pull requests and issues run here: post the link alone. Nothing ran."));
    if (!login) {
      const url = this.#d.baseUrl ? `${this.#d.baseUrl.replace(/\/+$/, "")}${VERIFY_PATH}` : null;
      return await this.#refuse(m, null, "not-verified", url
        ? t("Verify your GitHub account first, then post again: {url}. Nothing ran.", { url })
        : t("Verify your GitHub account on AutoCraft's /verify page first, then post again. Nothing ran."));
    }
    const author = keys.hash("author", m.author.id);
    const nowMs = this.#now();
    const now = new Date(nowMs).toISOString();
    const [cards, prs] = await Promise.all([loadItems(db, items, "card"), loadItems(db, items, "pr")]);
    const lines: { item: ItemKey; line: string }[] = [];
    /** The refusals of this message, audited once a reply that tells them is sent. */
    const refusals: { target: string; why: string }[] = [];
    const refused = (item: ItemKey, why: string, line: string): void => {
      lines.push({ item, line });
      refusals.push({ target: refOf(item), why });
    };
    const eligible: { item: ItemKey; head: string | null }[] = [];
    for (const item of items) {
      const key = refOf(item);
      const card = cards.get(key);
      if (!card) { refused(item, "unknown", t("AutoCraft has not read {ref} yet; post it again shortly.", { ref: key })); continue; }
      if ((card.author ?? "").toLowerCase() !== login.toLowerCase()) { refused(item, "not-author", t("{ref} is by someone else: only the author's own items are reviewed here.", { ref: key })); continue; }
      // A pull request with no head read yet would be checked for repeats like an issue (any finished review blocks): wait for its head.
      const head = card.kind === "pr" ? prs.get(key)?.head_oid ?? null : null;
      if (card.kind === "pr" && !head) { refused(item, "unknown", t("AutoCraft has not read {ref} yet; post it again shortly.", { ref: key })); continue; }
      const done = await reviewAtHead(db, item, head);
      if (done) {
        const url = (await itemViews(db, [item])).get(key)?.url ?? card.url ?? key;
        const line = done.state === "done"
          ? t("{ref} was reviewed at its current head already: {url}", { ref: key, url })
          : t("{ref} is being reviewed already: {url}", { ref: key, url });
        refused(item, "repeat", line);
        continue;
      }
      eligible.push({ item, head });
    }
    // The daily limit: the reviews this sender started on shared Task Runners in the last 24 hours, then the ones this message would
    // start. The sender's jobs run one at a time (#serial), so what is counted here is written before the next message counts. The
    // reviews that go to the sender's own restricted Task Runner (connected, fresh, ready: src/remote/restricted.ts) have no limit, but
    // only as many as it has free calls now; the others of the message go to shared runners and count. One of those that its runner
    // does not take after all falls to shared runners only within the limit, and counts as it is claimed there (core-route.ts sharedCount).
    // The room is what it has free now less the queued reviews an earlier message sent there that it has not claimed yet (the running ones hold leased calls already).
    const own = eligible.length > 0 ? Math.min(eligible.length, Math.max(0, await restrictedRunnerRoom(db, login, nowMs) - await dc.uncountedInFlight(db, author, now))) : 0;
    const max = SETTINGS.discordReviewsPerDay.read(await setting(db, SETTINGS.discordReviewsPerDay.name));
    const times = eligible.length > own ? await dc.reviewStartsSince(db, author, now) : [];
    const room = own + Math.max(0, max - times.length);
    const start = eligible.slice(0, room);
    if (eligible.length > room) {
      // The start that frees a slot for the next review: with this message's starts counted, the one `max` places from the newest.
      const counted = [...times, ...start.slice(own).map(() => now)];
      const at = max > 0 ? Math.ceil((Date.parse(counted[counted.length - max]!) + dc.REVIEW_WINDOW_MS) / 1000) : 0;
      for (const x of eligible.slice(room)) {
        const ref = refOf(x.item);
        refused(x.item, "limit", max > 0
          ? t("{ref}: you have started {count} of the {max} reviews allowed in 24 hours; the next is possible <t:{at}:R>.", { ref, count: counted.length, max, at })
          : t("{ref}: reviews are not started from review channels now; nothing ran.", { ref }));
      }
    }
    const ran: ItemKey[] = [];
    if (start.length) {
      // The request and the items' review-channel marks are one write: the mark (a review of the item runs on the sender's restricted Task
      // Runner only while this start holds) is there when the queued review is first routed, and a routing pass never sees one without it.
      const { shown, marked } = await db.write(async () => {
        const marked: ItemKey[] = [];
        const result = await request(db, {
          // Stamped with this message's time, which the items' review-channel marks carry too (restrictedStarter compares them).
          actor: { login, githubId: null }, on: null, items: start.map((x) => x.item), text: "review", commands: [{ word: "review" }], via: "discord", at: now,
          replyTo: replyRef({ guildId: m.guild_id ?? where.guildId, channelId: m.channel_id, messageId: m.id }), replyAuthor: author,
          ...(start.length === 1 && start[0]!.head ? { head: start[0]!.head } : {}),
        }, { reviewOnly: true, readers: false });
        const shown = shownOf(result);
        for (const s of shown.items) {
          const n = start.findIndex((e) => e.item.repo === s.repo && e.item.number === s.number);
          if (s.outcome !== "run" || n < 0) continue;
          const x = start[n]!;
          await dc.addReviewStart(db, { author, repo: x.item.repo, number: x.item.number, head: x.head, at: now, shared: n >= own, login });
          await audit(db, login, "discord-review", refOf(x.item), { head: x.head });
          marked.push(x.item);
        }
        return { shown, marked };
      });
      ran.push(...marked);
      const shownLines = await publicShown(db, shown);
      const many = items.length > 1;
      if (shown.items.length) {
        for (const [i, s] of shown.items.entries()) lines.push({ item: s, line: shown.items.length === 1 && many && !shownLines[i]!.includes(`#${s.number}`) ? t("{ref}: {line}", { ref: refOf(s), line: shownLines[i]! }) : shownLines[i]! });
      } else {
        lines.push(...shownLines.map((line) => ({ item: start[0]!.item, line })));
      }
      for (const s of shown.items) if (s.outcome !== "run") refusals.push({ target: refOf(s), why: "request" });
      if (!shown.items.length) for (const x of start) refusals.push({ target: refOf(x.item), why: "request" });
    }
    // A message that started nothing is answered, and its refusals audited, for a few messages per sender within the gap only.
    if (!ran.length && !this.#refusals.allow(nowMs, [{ key: `items:${author}`, n: ITEM_REFUSAL_MESSAGES, ms: REFUSAL_GAP_MS }])) return;
    await addAudit(db, refusals.map((r) => ({ login, action: "discord-review-refused", target: r.target, details: { why: r.why } })));
    // In the order the message named the items.
    const order = new Map(items.map((i, n) => [refOf(i), n]));
    lines.sort((a, b) => (order.get(refOf(a.item)) ?? 0) - (order.get(refOf(b.item)) ?? 0));
    const started = new Set(ran.map(refOf));
    await this.#answer(m, where, lines.length ? fitLines(lines.map((x) => ({ line: x.line, first: started.has(refOf(x.item)) }))) : t("Nothing ran."), ran, login, author);
    if (ran.length) this.#d.followed?.();
  }

  /** One short reply per sender within REFUSAL_GAP_MS, audited; later ones are dropped. */
  async #refuse(m: AtMessage & { author: { id: string } }, login: string | null, why: string, line: string): Promise<void> {
    const { db, keys, rest } = this.#d;
    if (!this.#refusals.allow(this.#now(), [{ key: keys.hash("author", m.author.id), n: 1, ms: REFUSAL_GAP_MS }])) return;
    await rest.createMessage(m.channel_id, { content: line, allowed_mentions: { parse: [] }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
    await audit(db, login ?? "discord", "discord-review-refused", null, { why });
  }

  async #answer(m: AtMessage, where: { guildId: string; parentId: string | null }, content: string, ran: ItemKey[], login: string, author: string): Promise<void> {
    const { db, keys, rest } = this.#d;
    const guildId = m.guild_id ?? where.guildId;
    await answerAndFollow(db, keys, rest, {
      guildId, channelId: m.channel_id, messageId: m.id, content, ran, command: "review", login, author,
      at: new Date(this.#now()).toISOString(), threads: guildPerms.has(guildId, m.channel_id, THREAD_PERMS), parentId: where.parentId,
      threadFailed: (e) => this.#d.log(`discord: review channel ${m.channel_id}: starting a thread failed (${(e as Error).message}); answering with a reply`),
    });
  }
}
