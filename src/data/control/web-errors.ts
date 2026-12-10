// Browser errors the dashboard's pages report (POST /api/web-errors), kept for WEB_ERROR_KEEP_MS.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

export const WEB_ERROR_KEEP_MS = 30 * 86_400_000;
/** Reports stored per login per day at most; a page sends at most 20 per load, so only a stuck loop or abuse reaches it. */
export const WEB_ERRORS_PER_LOGIN_DAY = 500;

export type WebErrorRow = { at: string; login: string; message: string; stack: string | null; path: string | null; build: string | null; userAgent: string | null };

export type WebErrorGroup = {
  message: string;
  count: number;
  latest: string;
  logins: number;
  /** The latest report's details. */
  stack: string | null;
  path: string | null;
  build: string | null;
  userAgent: string | null;
};

/** Stores one report; false when the login has used up its daily allowance. */
export async function addWebError(db: Db, row: WebErrorRow): Promise<boolean> {
  const q = queryDb(db);
  const dayAgo = new Date(Date.parse(row.at) - 86_400_000).toISOString();
  const seen = await q.get(q.k.selectFrom("web_errors").select((eb) => eb.fn.countAll<number>().as("n")).where("login", "=", row.login).where("at", ">", dayAgo));
  if (Number(seen?.n ?? 0) >= WEB_ERRORS_PER_LOGIN_DAY) return false;
  await q.run(q.k.insertInto("web_errors").values({
    at: row.at, login: row.login, message: row.message, stack: row.stack, path: row.path, build: row.build, user_agent: row.userAgent,
  }));
  return true;
}

/** Reports since `since`, grouped by message, most frequent first, each with its latest report's details. */
export async function loadWebErrorGroups(db: Db, since: string, limit: number): Promise<WebErrorGroup[]> {
  const q = queryDb(db);
  const groups = await q.all(q.k.selectFrom("web_errors")
    .select((eb) => ["message", eb.fn.countAll<number>().as("n"), eb.fn.max("at").as("latest"), eb.fn.count<number>("login").distinct().as("logins")])
    .where("at", ">=", since).groupBy("message").orderBy("n", "desc").orderBy("latest", "desc").limit(limit));
  if (!groups.length) return [];
  const latest = new Map<string, { stack: string | null; path: string | null; build: string | null; user_agent: string | null }>();
  for (const part of kx.batches(groups.map((g) => g.message))) {
    const rows = await q.all(q.k.selectFrom("web_errors").select(["message", "at", "stack", "path", "build", "user_agent"])
      .where("at", ">=", since).where(kx.inList(db, "message", part)).orderBy("at", "desc"));
    for (const r of rows) if (!latest.has(r.message)) latest.set(r.message, r);
  }
  return groups.map((g) => {
    const r = latest.get(g.message);
    return {
      message: g.message, count: Number(g.n), latest: String(g.latest), logins: Number(g.logins),
      stack: r?.stack ?? null, path: r?.path ?? null, build: r?.build ?? null, userAgent: r?.user_agent ?? null,
    };
  });
}

/** Deletes reports older than the keep time; returns the rows deleted. */
export async function pruneWebErrors(db: Db, nowMs: number): Promise<number> {
  const q = queryDb(db);
  return Number((await q.run(q.k.deleteFrom("web_errors").where("at", "<", new Date(nowMs - WEB_ERROR_KEEP_MS).toISOString()))).changes);
}
