// The outside-author protections over JSON (src/outside.ts): the three numbers, and the operator's releases.
import { listHeldAuthors } from "../../data/intake/index.ts";
import type { HeldAuthor } from "../../../web/src/api/types.ts";
import { OutsideError, releaseAuthor, setOutsideLimits } from "../../outside.ts";
import { HttpError } from "../server/util.ts";
import type { Req } from "../types.ts";
import { hiddenRepos } from "./visible.ts";
import type { Db } from "../../db/index.ts";

const operator = (req: Req, what: string): void => {
  if (req.user.role !== "operator") throw new HttpError(403, `only operators ${what}`);
};

const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if (e instanceof OutsideError) throw new HttpError(e.status, e.message);
    throw e;
  }
};

/** Operator: sets the daily budgets and the surge threshold; 0 turns a protection off. */
export async function putLimits(db: Db, req: Req) {
  operator(req, "change the outside-author limits");
  return await wrap(async () => await setOutsideLimits(db, req.user.login, req.json));
}

/** Operator: exempts every item now held for one author. */
export async function releaseAll(db: Db, req: Req) {
  operator(req, "release items");
  const author = (req.json as { author?: unknown } | null)?.author;
  if (typeof author !== "string" || !/^[A-Za-z0-9\[\]-]{1,60}$/.test(author)) throw new HttpError(400, "author must be a login");
  return { released: await wrap(async () => await releaseAuthor(db, req.user.login, author)) };
}

/** Operator: the authors with held items, most items first. */
export async function held(db: Db, req: Req): Promise<HeldAuthor[]> {
  operator(req, "see the held authors");
  return (await listHeldAuthors(db, { hidden: await hiddenRepos(db, req) })).map((r) => ({ author: r.author, prs: r.prs, issues: r.count - r.prs, oldest: r.oldest, surge: r.surge }));
}
