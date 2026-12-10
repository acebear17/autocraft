// The GitHub tab of the item page: the item's body, its comments and the CI summary of the head, from the mirror. GET /api/v2/items/:repo/:n/github
import { loadComments, loadItems, loadPrMirror, loadRepos } from "../../../data/mirror/index.ts";
import { loadLatestCiRuns } from "../../../data/build/index.ts";
import { ciLogPath } from "../../../autoci/index.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veiled } from "./common.ts";
import type { ItemGithubResponse } from "./shapes.ts";

export async function get(db: Db, req: Req): Promise<ItemGithubResponse> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  const item = { repo: req.params.repo!, number };
  await needVisible(db, req, item.repo);
  const [r, text] = await Promise.all([reader(db, req), loadItems(db, [item], "text")]);
  const row = text.get(refOf(item));
  if (!row) throw new HttpError(404, `no item ${refOf(item)}`);
  if (veiled(r, item)) return { item, url: null, author: null, body: "", ci: null, ciLog: null, comments: [] };
  const pull = row.kind === "pr";
  const [comments, pr, runs, repo] = await Promise.all([
    loadComments(db, [item], { order: "created", body: true }), pull ? loadPrMirror(db, [item]) : Promise.resolve(null),
    pull ? loadLatestCiRuns(db, item.repo, [number]) : Promise.resolve(null), pull ? loadRepos(db, { names: [item.repo] }) : Promise.resolve(null),
  ]);
  // The AutoCraft CI log of the head (src/autoci), whose page is public only for a public repo.
  const run = runs?.get(number);
  const ciLog = run && run.head === row.head_oid && repo?.get(item.repo)?.visibility === "public" ? ciLogPath(run.id) : null;
  return {
    item, url: row.url ?? null, author: row.author ?? null, body: row.body ?? "", ci: pr?.get(refOf(item))?.checks?.overall ?? null, ciLog,
    comments: (comments.get(refOf(item)) ?? []).map((c) => ({ id: c.id, kind: c.kind, author: c.author, at: c.created_at, body: c.body ?? "", reviewState: c.review_state })),
  };
}
