// The reviews a review channel started (`discord_review_starts`), counted per poster against `discord_reviews_per_day`
// (src/discord/review-channel.ts). The poster is a keyed hash of the Discord user id; no message text is kept.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";

/** How far back the count reaches. */
export const REVIEW_WINDOW_MS = 24 * 3_600_000;

/**
 * Records one review the poster `author` (keyed hash) started on the item at `head` (null for an issue); `shared` false for one that
 * goes to the poster's own restricted Task Runner, which the daily limit does not count. With `login`, the item's review-channel mark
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

/**
 * The times of the reviews on shared Task Runners `author` started within the day before `now`, oldest first. Rows of every poster older than the day are
 * removed first; one write.
 */
export async function reviewStartsSince(db: Db, author: string, now: string): Promise<string[]> {
  const q = queryDb(db);
  const since = new Date(Date.parse(now) - REVIEW_WINDOW_MS).toISOString();
  return await db.write(async () => {
    await q.run(q.k.deleteFrom("main.discord_review_starts").where("at", "<=", since));
    const rows = await q.all(q.k.selectFrom("main.discord_review_starts").select("at").where("author", "=", author).where("at", ">", since).where("shared", "=", 1).orderBy("at"), { label: "discord.reviewStartsSince" });
    return rows.map((r) => r.at);
  });
}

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

/** Part of a deletion request by Discord user id: the poster's rows. Returns how many. */
export async function forgetReviewStarts(db: Db, author: string): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.deleteFrom("main.discord_review_starts").where("author", "=", author))).changes);
}
