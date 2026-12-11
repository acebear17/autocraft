// The reviews a review channel started (`discord_review_starts`), counted per poster against `discord_reviews_per_day`
// (src/discord/review-channel.ts). The poster is a keyed hash of the Discord user id; no message text is kept.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";

/** How far back the count reaches. */
export const REVIEW_WINDOW_MS = 24 * 3_600_000;

/**
 * Records one review the poster `author` (keyed hash) started on the item at `head` (null for an issue); `shared` false for one that
 * goes to the poster's own restricted Task Runner, which the daily limit does not count unless it is claimed on a shared Task Runner
 * after all (countReviewStart). With `login`, the item's review-channel mark
 * too (reviewChannelMarks): the review the poster's linked login started there, and when.
 */
export async function addReviewStart(db: Db, row: { author: string; repo: string; number: number; head: string | null; at: string; shared?: boolean; login?: string }): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.discord_review_starts").values({ author: row.author, repo: row.repo, number: row.number, head: row.head, at: row.at, shared: row.shared === false ? 0 : 1 }));
  if (row.login !== undefined) {
    await q.run(q.k.insertInto("main.review_channel_items").values({ repo: row.repo, number: row.number, login: row.login, at: row.at })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["login", "at"]))));
  }
}

/** The review-channel mark of each item (addReviewStart): the login that started its review there and when, by `repo#number`. */
export async function reviewChannelMarks(db: Db, items: readonly { repo: string; number: number }[]): Promise<Map<string, { login: string; at: string }>> {
  const out = new Map<string, { login: string; at: string }>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = await q.all(q.k.selectFrom("main.review_channel_items as m").select(["m.repo", "m.number", "m.login", "m.at"]).where(kx.refIn(db, "m", part)), { label: "discord.reviewChannelMarks" });
    for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, { login: r.login, at: r.at });
  }
  return out;
}

/** The times of the reviews on shared Task Runners `author` started within the day before `now`, oldest first. */
export async function reviewStartsSince(db: Db, author: string, now: string): Promise<string[]> {
  const q = queryDb(db);
  const since = new Date(Date.parse(now) - REVIEW_WINDOW_MS).toISOString();
  const rows = await q.all(q.k.selectFrom("main.discord_review_starts").select("at").where("author", "=", author).where("at", ">", since).where("shared", "=", 1).orderBy("at"), { label: "discord.reviewStartsSince" });
  return rows.map((r) => r.at);
}

/**
 * Removes the starts and review-channel marks older than the day before `nowMs`, except those of an item whose review is still queued or
 * running: its mark still routes it, and an uncounted start of it still counts when a shared Task Runner claims it (countReviewStart).
 * One transaction.
 */
export async function pruneReviewStarts(db: Db, nowMs: number): Promise<void> {
  const q = queryDb(db);
  const since = new Date(nowMs - REVIEW_WINDOW_MS).toISOString();
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.discord_review_starts as d").where("d.at", "<=", since).where((eb) => eb.or([eb("d.shared", "=", 1), eb.not(unfinishedReview(eb, "d"))])));
    await q.run(q.k.deleteFrom("main.review_channel_items as m").where("m.at", "<=", since).where((eb) => eb.not(unfinishedReview(eb, "m"))));
  });
}

/** Whether the item of row `t` (`repo`, `number`) has a review queued or running. */
export const unfinishedReview = (eb: kx.Eb, t: string) =>
  eb.exists(eb.selectFrom("main.tasks as rt").select(eb.lit(1).as("one")).where("rt.repo", "=", eb.ref(`${t}.repo`)).where("rt.number", "=", eb.ref(`${t}.number`))
    .where("rt.kind", "=", "review").where("rt.state", "in", ["queued", "running"]));

/**
 * How many items `author` (keyed hash) started a review of in the last day that went uncounted (`shared` false, for the restricted
 * Task Runner) and whose review is still queued: it will take a call of that runner, which the runner's leased calls do not show
 * yet. A running review is left out, as its leased calls are already in the runner's count.
 */
export async function uncountedInFlight(db: Db, author: string, now: string): Promise<number> {
  const q = queryDb(db);
  const since = new Date(Date.parse(now) - REVIEW_WINDOW_MS).toISOString();
  const starts = await q.all(q.k.selectFrom("main.discord_review_starts").select(["repo", "number"]).where("author", "=", author).where("at", ">", since).where("shared", "=", 0), { label: "discord.uncountedStarts" });
  const items = [...new Map(starts.map((r) => [`${r.repo}#${Number(r.number)}`, [r.repo, Number(r.number)] as [string, number]])).values()];
  let live = 0;
  for (const part of kx.chunks(items)) {
    const rows = await q.all(q.k.selectFrom("main.tasks as t").select(["t.repo", "t.number"]).where("t.kind", "=", "review").where("t.state", "=", "queued").where(kx.refIn(db, "t", part)), { label: "discord.uncountedLive" });
    live += new Set(rows.map((r) => `${r.repo}#${Number(r.number)}`)).size;
  }
  return live;
}

/**
 * Counts the review-channel start of `item` at `at` toward its poster's daily limit, as its review is claimed on a shared Task Runner:
 * the start's row becomes `shared` while fewer than `limit` of the poster's starts in the day before `now` count. True when it counts
 * (or did already); false at the limit, or when the row is gone (removed past the window, where it would count for nothing). One statement.
 */
export async function countReviewStart(db: Db, item: { repo: string; number: number }, at: string, limit: number, now: string): Promise<boolean> {
  const q = queryDb(db);
  const since = new Date(Date.parse(now) - REVIEW_WINDOW_MS).toISOString();
  const r = await q.run(q.k.updateTable("main.discord_review_starts as d").set({ shared: 1 })
    .where("d.repo", "=", item.repo).where("d.number", "=", item.number).where("d.at", "=", at)
    .where((eb) => eb.or([
      eb("d.shared", "=", 1),
      eb(eb.selectFrom("main.discord_review_starts as u").select((e) => e.fn.countAll<number>().as("n"))
        .where("u.author", "=", eb.ref("d.author")).where("u.shared", "=", 1).where("u.at", ">", since), "<", limit),
    ])));
  return Number(r.changes) > 0;
}

/** Part of a deletion request by Discord user id: the poster's rows. Returns how many. */
export async function forgetReviewStarts(db: Db, author: string): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.deleteFrom("main.discord_review_starts").where("author", "=", author))).changes);
}
