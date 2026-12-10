// The work on the items a thread (or a command reply) follows, shown where the command was answered (src/discord/threads.ts).
//
// The status message: one message per target with one line per followed item, the item's label and the state's public form from
// view(), never a runner, Task Runner owner or infrastructure detail ("Working: Reviewing the PR.", "Working: Queued to start." (a
// task other than an update that no Task Runner has claimed, or whose call is held), "Waiting to start." (the label is not
// repeated where the public form starts with it), "Merged."), with a link button per item. The first pass after a follow posts it;
// later passes edit it in place, and post it anew only when Discord no longer has it (10008) or its thread is archived (50083; the new post reopens it). A status change posts nothing.
//
// New posts only where a person must act or an item finished:
//   - a question: the status line, the recommendation in one line, the blocking parts, the other planned parts, the follow-ups
//     (listed parts that do not block) as a count ("+8 follow-ups"), and a link button to the status comment on GitHub (to the item where none is known),
//     where the full parts list stays. It is keyed by a hash of the text it shows, not by the question: the same question asked
//     again posts nothing, a changed one posts anew. A new link edits only the button.
//   - a finish: the item's status line and link once it is merged or closed (not for an item that was finished when it was followed).
//
// Long questions: one whose short text (status line, recommendation, blocking and other planned parts and follow-up count) does not fit one message
// gets a Haiku summary of its blocking parts (discord.result.haiku, on an Interactive slot); without a summary they are cut to
// fit, with how many more are on GitHub. The text is kept in memory by its hash,
// so a send that is tried again makes no new call.
//
// Private repos and quiet items (visibility.ts discordDetail): status lines and links only, never parts, questions or review text;
// an item waiting for an answer shows only its label. An item that becomes status-only after its question was posted has that
// message edited down to its status line and link.
//
// When: like Alerts.start (alerts.ts), a poll of the change markers of the item core's `core` topic; a change runs one pass, and so
// does a new follow (AtCommands' `followed`). A pass reads each followed item's view, visibility and status comment, and builds a
// target's messages only where one of its items changed, is newly followed, or had a post fail. Nothing here writes a planner topic
// (`discord_follow_posts` and `discord_follow_status` feed none). What was shown is kept per (target, item) in `discord_follow_posts`
// and per target in `discord_follow_status`, so a restart posts nothing twice. A target whose channel is gone or closed to the bot
// (Discord codes 10003, 50001) stops being followed; any other failed send backs that target off (FAIL_FIRST_MS, doubling up to
// FAIL_MAX_MS) and its items are tried again after it.
import { createHash } from "node:crypto";
import { runModelStep, type ClaudeStep } from "../agents/step.ts";
import { exclusive } from "../async-seq.ts";
import type { ItemRef } from "../commands/parsed.ts";
import * as dc from "../data/discord/index.ts";
import type { FollowPost, FollowStatus } from "../data/discord/index.ts";
import { loadStatusCommentIds } from "../data/github/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { itemId, type View } from "../item/contract.ts";
import { views as loadViews } from "../item/view.ts";
import { partLine, partsShown, type PartsShown } from "../prstatus/status.ts";
import { commentStatuses } from "../public/status.ts";
import type { DiscordKeys } from "./keys.ts";
import { DISCORD_TAKE_WAIT_MS } from "./limits.ts";
import { MISSING_ACCESS, RestError, THREAD_ARCHIVED, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE, type DiscordRest, type EditBody } from "./rest.ts";
import { parseResult, type ResultAsk, type ResultLine, type ResultPart } from "./result-ask.ts";
import { followsOf, resultAad as sealAad, sendToFollow, statusAad, type Follow } from "./threads.ts";
import { discordDetail, type DiscordDetail } from "./visibility.ts";

/** Discord allows 2000 characters per message; a result is kept under this. */
export const RESULT_MAX = 1900;
const POLL_MS = 2000;
const TOPICS = ["core"];
/** Link buttons in one action row. */
const ROW_BUTTONS = 5;
/** The back-off of a target after a failed send: the first wait, doubled per failure in a row up to the last. */
export const FAIL_FIRST_MS = 30_000;
export const FAIL_MAX_MS = 30 * 60_000;
/** Result texts kept in memory by hash. */
const TEXT_CACHE = 200;
/** Characters of a question's recommendation line in Discord; a longer one is cut with an ellipsis. */
export const REC_MAX = 300;
/** Link buttons Discord shows on one message (five rows of five). */
const MESSAGE_BUTTONS = 25;
/** The states whose reach posts the item's finish. */
const FINISHED: readonly View["state"][] = ["merged", "closed"];

/**
 * What the thread shows of one item. `result`: the parts and the question's line, null while no question waits or where only status
 * may show; `asked` is the question's id, which keyed its post before the key was its content. `head`: a pull request's head in the
 * mirror ('' for an issue), recorded with each change of its status line or post (FollowPost.head).
 */
export type ItemView = {
  ref: ItemRef; key: string; url: string; status: string; detail: DiscordDetail; head: string; state: View["state"];
  /** `shown`: what the open question does with the parts, for their labels (partsShown). */
  result: { key: string; asked: number; parts: ResultPart[]; rec: string | null; shown: PartsShown } | null;
};

export type ResultDeps = {
  db: Db; keys: DiscordKeys; rest: Pick<DiscordRest, "createMessage" | "editMessage">; log: (line: string) => void;
  /** The Haiku summary of a long result's parts; null when there is none. Tests replace it. */
  summarize?: (db: Db, a: ResultAsk) => Promise<ResultLine[] | null>;
  now?: () => number;
};

const SUMMARY_STEP: ClaudeStep<ResultAsk, ResultLine[]> = {
  provider: "claude", id: "discord.result.haiku",
  toPrompt: (a) => [a],
  parse: async (text, a) => {
    const v = parseResult(text, a);
    return v === null ? null : { value: v };
  },
};

export const modelSummary = async (db: Db, a: ResultAsk): Promise<ResultLine[] | null> => {
  const r = await runModelStep(db, SUMMARY_STEP, a, { maxWaitMs: DISCORD_TAKE_WAIT_MS });
  return r.ok ? r.value : null;
};

const shortKey = (i: ItemRef): string => `${i.repo.split("/").pop()!}#${i.number}`;
const hash = (s: string): string => createHash("sha256").update(s).digest("base64url").slice(0, 22);
/** Text from GitHub or a model in a message: no mention or link syntax, one line. */
const plain = (s: string): string => s.replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();

/** What is read of every followed item each pass: its view, visibility and status comment id; `sig` changes when any does. */
type Glance = { v: View | undefined; detail: DiscordDetail; commentId: string | undefined; sig: string };

/**
 * The status line: the label and the state's public form (View.public: no runner, login, slot, quota or infrastructure detail),
 * or the label alone while a question waits (its line goes in the result) or where the public form repeats it.
 */
export function statusOf(v: Pick<View, "state" | "label" | "public">): string {
  if (v.state === "asking") return `${v.label}.`;
  return v.public.startsWith(v.label) ? v.public : t("{label}: {line}", { label: v.label, line: v.public });
}

export async function glances(db: Db, refs: readonly ItemRef[]): Promise<Map<string, Glance>> {
  const out = new Map<string, Glance>();
  if (!refs.length) return out;
  const keys = refs.map((r) => ({ repo: r.repo.split("/").pop()!, number: r.number }));
  const [shown, detail, commentIds] = await db.together(() => Promise.all([loadViews(db, keys), discordDetail(db, refs), loadStatusCommentIds(db, keys.map(itemId))]));
  for (const k of keys) {
    const key = itemId(k);
    const v = shown.get(key);
    const d = detail.get(key) ?? "status", commentId = commentIds.get(key);
    // What is posted: the public form, and the state line only as a question's recommendation.
    const seen = v ? `${v.state}|${hash(v.question ? v.line : v.public)}|${hash(JSON.stringify([v.parts, partsShown(v)]))}|${v.question?.id ?? ""}` : "-";
    out.set(key, { v, detail: d, commentId, sig: `${seen}|${d}|${commentId ?? ""}` });
  }
  return out;
}

/** What each of `refs` shows now, by `repo#number`; an item without a public status row or an item core row is absent. */
export async function itemViews(db: Db, refs: readonly ItemRef[], seen?: Map<string, Glance>): Promise<Map<string, ItemView>> {
  const out = new Map<string, ItemView>();
  if (!refs.length) return out;
  const keys = refs.map((r) => ({ repo: r.repo.split("/").pop()!, number: r.number }));
  const [g, statuses, mirror] = await Promise.all([seen ?? glances(db, refs), commentStatuses(db, refs), loadItems(db, keys, "pr")]);
  for (const ref of refs) {
    const key = shortKey(ref);
    const status = statuses.get(key), at = g.get(key);
    if (!status || !at?.v) continue;
    const { v, detail } = at;
    const asking = v.state === "asking" && !!v.question;
    const parts: ResultPart[] = v.parts.map((p) => ({ n: p.n, title: plain(p.title), state: p.state, ...(p.blocking ? { major: true } : {}) }));
    const view: ItemView = {
      ref, key, url: at.commentId ? `${status.url}#issuecomment-${at.commentId}` : status.url, status: statusOf(v), detail, state: v.state,
      head: v.kind === "pr" ? mirror.get(key)?.head_oid ?? "" : "",
      result: asking && detail === "full" ? { key: "", asked: v.question!.id, parts, rec: v.line, shown: partsShown(v) } : null,
    };
    // Keyed by the text the post shows: the same question asked again posts nothing, a changed one posts anew.
    if (view.result) view.result.key = `q:${hash(shortResult(view))}`;
    out.set(key, view);
  }
  return out;
}

const button = (label: string, url: string): unknown => ({ type: 2, style: 5, label: label.slice(0, 80), url });
const rows = (buttons: unknown[]): unknown[] => {
  const out: unknown[] = [];
  for (let i = 0; i < buttons.length && out.length < 5; i += ROW_BUTTONS) out.push({ type: 1, components: buttons.slice(i, i + ROW_BUTTONS) });
  return out;
};

/** The recommendation on one line, cut near REC_MAX with an ellipsis. */
export function recLine(rec: string | null): string | null {
  const one = rec ? plain(rec) : "";
  if (!one) return null;
  return one.length <= REC_MAX ? one : `${one.slice(0, REC_MAX - 1).trimEnd()}…`;
}

/** The result's text as GitHub's status comment shows it: the status line, the parts, the recommendation line. */
export const fullResult = (v: ItemView): string => {
  const r = v.result!;
  return [`**${v.key}** ${v.status}`, ...(r.parts.length ? [[t("Parts:"), ...r.parts.map((p) => partLine(p, r.shown))].join("\n")] : []), ...(r.rec ? [r.rec] : [])].join("\n\n");
};

const blockingParts = (v: ItemView): ResultPart[] => v.result!.parts.filter((p) => p.major);
/** The count of the follow-ups (listed parts that do not block); null when there are none. */
function followUps(v: ItemView): string | null {
  const n = v.result!.parts.filter((p) => !p.major && p.state === "listed").length;
  return n ? (n === 1 ? t("+1 follow-up") : t("+{n} follow-ups", { n })) : null;
}
/** The planned parts that do not block: made before the item goes on, so a recommendation that fixes them names them. */
const plannedParts = (v: ItemView): ResultPart[] => v.result!.parts.filter((p) => !p.major && p.state === "planned");
const plannedLines = (v: ItemView): string | null => {
  const planned = plannedParts(v);
  return planned.length ? [t("Also planned:"), ...planned.map((p) => partLine(p, v.result!.shown))].join("\n") : null;
};
/** The question's text around its blocking parts: the status line and recommendation before, the planned parts and the count of the follow-ups after. */
const questionText = (v: ItemView, blocking: string | null): string =>
  [`**${v.key}** ${v.status}`, recLine(v.result!.rec), blocking, plannedLines(v), followUps(v)].filter((s): s is string => !!s).join("\n\n");

/** A question in Discord: the status line, the recommendation in one line, the blocking parts, the other planned parts, and the follow-ups as a count; the full list is on GitHub. */
export function shortResult(v: ItemView): string {
  const blocking = blockingParts(v);
  return questionText(v, blocking.length ? [t("Blocking:"), ...blocking.map((p) => partLine(p, v.result!.shown))].join("\n") : null);
}

/** The question cut to fit: as many blocking parts as fit, then how many more are on GitHub. */
export function cutResult(v: ItemView, max = RESULT_MAX): string {
  const blocking = blockingParts(v);
  let room = max - questionText(v, null).length - 80;
  const lines: string[] = [];
  for (const p of blocking) {
    const l = partLine(p, v.result!.shown);
    if (l.length + 1 > room) break;
    lines.push(l);
    room -= l.length + 1;
  }
  const more = blocking.length - lines.length;
  if (more) lines.push(t("- …and {n} more on GitHub", { n: more }));
  return questionText(v, blocking.length ? [t("Blocking:"), ...lines].join("\n") : null).slice(0, max);
}

/** The question with Haiku's summary of its blocking parts. */
export function summaryResult(v: ItemView, lines: readonly ResultLine[], max = RESULT_MAX): string {
  const text = questionText(v, [t("Blocking, in short:"), ...lines.map((l) => `- **${l.parts.join(", ")}** ${plain(l.text)}`)].join("\n"));
  return text.length <= max ? text : cutResult(v, max);
}

const linkRow = (v: ItemView): unknown[] => rows([button(t("Full result on GitHub"), v.url)]);

/** The target's status message: a line per item shown, by repo and number (the same whatever order the follows are read in), cut to fit with a count of the rest; a link button per item. */
export function statusMessage(items: readonly ItemView[], max = RESULT_MAX): { content: string; components: unknown[] } | null {
  if (!items.length) return null;
  const shown = [...items].sort((a, b) => (a.ref.repo < b.ref.repo ? -1 : a.ref.repo > b.ref.repo ? 1 : a.ref.number - b.ref.number));
  const lines: string[] = [];
  let room = max - 60;
  for (const v of shown) {
    const l = `**${v.key}** ${v.status}`;
    if (l.length + 1 > room) break;
    lines.push(l);
    room -= l.length + 1;
  }
  const more = shown.length - lines.length;
  if (more) lines.push(t("…and {n} more", { n: more }));
  return { content: lines.join("\n").slice(0, max), components: rows(shown.slice(0, MESSAGE_BUTTONS).map((v) => button(v.key, v.url))) };
}
/** The channel is gone or closed to the bot: following it is over. */
const goneTarget = (e: unknown): boolean => e instanceof RestError && (e.code === UNKNOWN_CHANNEL || e.code === MISSING_ACCESS);

export class ThreadResults {
  #d: ResultDeps;
  #running: Promise<void> | null = null;
  #again = false;
  #last = "";
  /** Each followed item's Glance signature as the last pass handled it. */
  #sig = new Map<string, string>();
  /** Items whose post failed or waits out a back-off, to build again on the next pass. */
  #pending = new Set<string>();
  #backoff = new Map<string, { until: number; fails: number }>();
  #texts = new Map<string, string>();

  constructor(d: ResultDeps) {
    this.#d = d;
  }

  /** Polls the change markers of the item core topic; a change, or the end of a target's back-off, runs one pass. Runs a first pass at once. */
  start(signal: AbortSignal): void {
    void this.sync();
    const poll = exclusive(async () => {
      try {
        const seqs = await this.#d.db.seqs();
        const sig = TOPICS.map((k) => seqs[k] ?? 0).join(",");
        const now = this.#now();
        const retry = this.#pending.size > 0 && [...this.#backoff.values()].some((b) => b.until <= now);
        if (sig !== this.#last || retry) { this.#last = sig; void this.sync(); }
      } catch (e) {
        this.#d.log(`discord: thread results poll failed: ${(e as Error).message}`);
      }
    });
    const timer = setInterval(() => void poll.skip(), POLL_MS);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /** One pass. Passes never overlap; a request during a pass runs another after it, and its promise resolves when that one has finished. */
  sync(): Promise<void> {
    if (this.#running) { this.#again = true; return this.#running; }
    const run = (async () => {
      try {
        do {
          this.#again = false;
          try { await this.#pass(); } catch (e) { this.#d.log(`discord: thread results pass failed: ${(e as Error).message}`); }
        } while (this.#again);
      } finally {
        this.#running = null;
      }
    })();
    this.#running = run;
    return run;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  async #pass(): Promise<void> {
    const { db, keys } = this.#d;
    const [rows, posts, statuses] = await Promise.all([dc.loadAllFollows(db), dc.loadFollowPosts(db), dc.loadFollowStatus(db)]);
    // Counted from the stored rows, so a target whose seal does not open is not taken for one nobody follows.
    const followed = new Set(rows.map((r) => dc.followPostKey(r)));
    const targets = new Set(rows.map((r) => r.targetHash));
    if ([...posts.keys()].some((k) => !followed.has(k)) || [...statuses.keys()].some((k) => !targets.has(k))) await dc.pruneFollowPosts(db);
    const follows = followsOf(keys, rows);
    const refs = [...new Map(follows.flatMap((f) => f.items).map((i) => [shortKey(i), i])).values()];
    const seen = await glances(db, refs);
    const fresh = (f: Follow, i: ItemRef): boolean => !posts.has(dc.followPostKey({ targetHash: f.targetHash, repo: i.repo, number: i.number }));
    const due = new Set(refs.map(shortKey).filter((k) => this.#pending.has(k) || this.#sig.get(k) !== seen.get(k)?.sig));
    for (const f of follows) for (const i of f.items) if (fresh(f, i)) due.add(shortKey(i));
    for (const k of [...this.#sig.keys()]) if (!seen.has(k)) this.#sig.delete(k);
    if (!due.size) return;
    // A target with a due item is built whole: its status message has a line per item.
    const active = follows.filter((f) => f.items.some((i) => due.has(shortKey(i))));
    const wanted = new Set(active.flatMap((f) => f.items.map(shortKey)));
    const views = await itemViews(db, refs.filter((r) => wanted.has(shortKey(r))), seen);
    const pending = new Set<string>();
    const now = this.#now();
    for (const f of active) {
      const items = f.items.filter((i) => due.has(shortKey(i)));
      const b = this.#backoff.get(f.targetHash);
      if (b && b.until > now) { for (const i of items) pending.add(shortKey(i)); continue; }
      try {
        await this.#target(f, views, posts, statuses);
        this.#backoff.delete(f.targetHash);
      } catch (e) {
        if (goneTarget(e)) {
          this.#d.log(`discord: thread results: target ${f.targetHash.slice(0, 8)} is gone or closed to the bot (${(e as RestError).code}); it stops following`);
          await dc.removeFollows(db, [f.targetHash]);
          this.#backoff.delete(f.targetHash);
          continue;
        }
        const fails = (b?.fails ?? 0) + 1;
        const wait = Math.min(FAIL_MAX_MS, FAIL_FIRST_MS * 2 ** (fails - 1));
        this.#backoff.set(f.targetHash, { until: now + wait, fails });
        this.#d.log(`discord: thread results not posted (target ${f.targetHash.slice(0, 8)}, failure ${fails}, next try in ${Math.round(wait / 1000)} s): ${(e as Error).message}`);
        for (const i of items) pending.add(shortKey(i));
      }
    }
    for (const k of due) { const g = seen.get(k); if (g) this.#sig.set(k, g.sig); }
    this.#pending = pending;
  }

  /** Edits a message of the target; false when Discord no longer has it (10008) or its thread is archived (50083). */
  async #edit(f: Follow, messageId: string, body: EditBody): Promise<boolean> {
    try {
      await this.#d.rest.editMessage(f.target.channelId, messageId, body);
      return true;
    } catch (e) {
      // Gone, or in an archived thread: the caller posts anew, which also reopens the thread.
      if (e instanceof RestError && (e.code === UNKNOWN_MESSAGE || e.code === THREAD_ARCHIVED)) return false;
      throw e;
    }
  }

  /**
   * The status message first, then per item its question or finish post; each post is recorded as soon as it is sent. An item's row
   * takes its new status hash and head with the status message; its time (FollowPost.at) moves only with a post of its own.
   */
  async #target(f: Follow, views: Map<string, ItemView>, posts: Map<string, FollowPost>, statuses: Map<string, FollowStatus>): Promise<void> {
    const { db, keys, rest } = this.#d;
    const at = new Date(this.#now()).toISOString();
    const shown = f.items.flatMap((item) => {
      const v = views.get(shortKey(item));
      return v ? [{ item, v, base: { targetHash: f.targetHash, repo: item.repo, number: item.number } }] : [];
    });
    const prevOf = (base: { targetHash: string; repo: string; number: number }): FollowPost | undefined => posts.get(dc.followPostKey(base));
    const save = async (p: FollowPost): Promise<void> => { await dc.saveFollowPosts(db, [p]); posts.set(dc.followPostKey(p), p); };

    // The status message: edited when what it shows changed, posted when the target has none yet and an item is new or changed.
    // A refused edit (an archived thread, say) does not hold back the question and finish posts, which reach the thread; the pass
    // then backs the target off and builds its items again, which tries the status message again.
    const message = statusMessage(shown.map((s) => s.v));
    let statusFailed: { error: unknown } | null = null;
    if (message) {
      const contentHash = hash(JSON.stringify(message));
      const row = statuses.get(f.targetHash);
      const news = shown.some(({ v, base }) => prevOf(base)?.statusHash !== hash(v.status));
      if (row ? row.contentHash !== contentHash : news) {
        try {
          const id = row ? keys.open(row.sealed, statusAad(f.targetHash))?.messageId : undefined;
          let sealed = row?.sealed ?? "";
          if (!id || !await this.#edit(f, id, message)) {
            const sent = await sendToFollow(rest, f.target, message);
            sealed = keys.seal({ guildId: f.target.guildId, channelId: f.target.channelId, messageId: sent.id, at }, statusAad(f.targetHash));
          }
          const s: FollowStatus = { targetHash: f.targetHash, sealed, contentHash, at };
          await dc.saveFollowStatus(db, s);
          statuses.set(f.targetHash, s);
        } catch (e) {
          if (goneTarget(e)) throw e;
          statusFailed = { error: e };
        }
      }
    }

    for (const { v, base } of shown) {
      const prev = prevOf(base);
      const statusHash = hash(v.status);
      const msg = prev?.sealed ? keys.open(prev.sealed, sealAad(base))?.messageId : undefined;
      let next: FollowPost = prev ?? { ...base, statusHash: "", resultKey: "", resultHash: "", linkHash: "", sealed: "", head: v.head, at };
      if (v.result) {
        // Hashed before any summary and without the link, so an unchanged question makes no model call and a new link edits only the button.
        const resultHash = hash(shortResult(v)), linkHash = hash(v.url);
        // A post keyed by the question's id (before the key was its content) is the same question.
        const same = !!prev && (prev.resultKey === v.result.key || prev.resultKey === `q:${v.result.asked}`);
        if (same && prev.resultHash === resultHash && prev.linkHash === linkHash) {
          // Asked again unchanged: nothing to post.
        } else {
          // The message to edit; dropped once Discord says it is gone, so it is not edited again before the post.
          let live = same ? msg : undefined;
          let linked = false;
          if (live && prev?.resultHash === resultHash) {
            if (await this.#edit(f, live, { components: linkRow(v) })) {
              next = { ...next, resultKey: v.result.key, linkHash };
              linked = true;
            } else {
              live = undefined;
            }
          }
          if (!linked) {
            const body = { content: await this.#resultText(v, resultHash), components: linkRow(v) };
            if (live && await this.#edit(f, live, body)) {
              next = { ...next, resultKey: v.result.key, resultHash, linkHash, head: v.head, at };
            } else {
              const sent = await sendToFollow(rest, f.target, body);
              const sealed = keys.seal({ guildId: f.target.guildId, channelId: f.target.channelId, messageId: sent.id, at }, sealAad(base));
              next = { ...next, resultKey: v.result.key, resultHash, linkHash, sealed, head: v.head, at };
            }
          }
        }
      } else {
        if (v.detail === "status" && next.resultKey.startsWith("q:")) {
          // The item may show only its status now: its earlier question message keeps no parts or recommendation.
          if (msg) await this.#edit(f, msg, { content: `**${v.key}** ${v.status}`, components: rows([button(v.key, v.url)]) });
          next = { ...next, resultKey: "", resultHash: "", linkHash: "", sealed: "" };
        }
        if (FINISHED.includes(v.state)) {
          const end = `end:${v.state}`;
          // Posted when the item reaches the state while followed; one finished when it was followed only records it.
          if (next.resultKey !== end && prev && prev.statusHash !== statusHash) {
            const sent = await sendToFollow(rest, f.target, { content: `**${v.key}** ${v.status}`, components: rows([button(v.key, v.url)]) });
            const sealed = keys.seal({ guildId: f.target.guildId, channelId: f.target.channelId, messageId: sent.id, at }, sealAad(base));
            // A question post's id stays, so a reply to it still maps to the item.
            next = { ...next, resultKey: end, resultHash: "", linkHash: hash(v.url), sealed: next.sealed || sealed, head: v.head, at };
          } else if (next.resultKey !== end) {
            next = { ...next, resultKey: end };
          }
        } else if (next.resultKey.startsWith("end:")) {
          // Open again: a later finish posts again.
          next = { ...next, resultKey: "" };
        }
      }
      // While the status message failed, its items' status stays unrecorded, so the next try still finds them new.
      if (!statusFailed && next.statusHash !== statusHash) next = { ...next, statusHash, head: v.head };
      if (next !== prev) await save(next);
    }
    if (statusFailed) throw statusFailed.error;
  }

  /** The short question when it fits, else Haiku's summary of its blocking parts, else the question cut to fit; kept by `resultHash`. */
  async #resultText(v: ItemView, resultHash: string): Promise<string> {
    const kept = this.#texts.get(resultHash);
    if (kept !== undefined) return kept;
    const full = shortResult(v);
    let text = full;
    if (full.length > RESULT_MAX) {
      const r = v.result!;
      let lines: ResultLine[] | null = null;
      try {
        lines = await (this.#d.summarize ?? modelSummary)(this.#d.db, { ref: v.key, recommendation: r.rec, parts: blockingParts(v) });
      } catch (e) {
        this.#d.log(`discord: result summary failed: ${(e as Error).message.slice(0, 200)}`);
      }
      text = lines ? summaryResult(v, lines) : cutResult(v);
    }
    this.#texts.set(resultHash, text);
    if (this.#texts.size > TEXT_CACHE) this.#texts.delete(this.#texts.keys().next().value!);
    return text;
  }
}

