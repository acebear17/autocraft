// The PR status comment (M11 workflow-b).
// reads: mirror.items
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { RefKey, StatusRow } from "./types.ts";

const T = "main.pr_status_comments";

/** One item's row, final or not; null when it has none. */
export async function loadStatusRow(db: Db, repo: string, number: number): Promise<StatusRow | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.pr_status_comments as c").select(kx.cols(T, "c")).where("c.repo", "=", repo).where("c.number", "=", number)) as StatusRow | undefined) ?? null;
}

/** Batched upsert of whole rows, one per item (the last given wins). Takes only its row locks: the rows are computed beforehand. */
export async function saveStatusComments(db: Db, rows: StatusRow[]): Promise<void> {
  const unique = [...new Map(rows.map((r) => [`${r.repo}#${r.number}`, r])).values()];
  if (!unique.length) return;
  const q = queryDb(db);
  const parts = kx.batches(unique);
  await retryRows(db, () => atomically(db, parts.length, async () => {
    for (const part of parts) {
      await q.run(q.k.insertInto(T).values(part).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["comment_id", "author", "line", "steps", "final", "failures", "retry_at", "updated_at", "pinged", "ping_failures"]))));
    }
  }));
}

/**
 * Records that a command's reply on the item showed the question `key` (`<workflow id>:<rec_at>`): the status comment pings nobody about it.
 * An item without a status comment row gets one that holds only this.
 */
export async function markQuestionShown(db: Db, repo: string, number: number, key: string, at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto(T).values({ repo, number, pinged: key, ping_failures: 0, updated_at: at })
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet({ pinged: key, ping_failures: 0 })));
  });
}

/** The GitHub id of each item's status comment (the number in its #issuecomment- URL), by `repo#number`; an item without a known one is absent. */
export async function loadStatusCommentIds(db: Db, refs: readonly RefKey[]): Promise<Map<RefKey, string>> {
  if (!refs.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.pr_status_comments as c").select(["c.repo", "c.number", "c.comment_id"]).where(kx.refIn(db, "c", refs)).where("c.comment_id", "is not", null),
    { label: "workflow.loadStatusCommentIds" });
  return new Map(rows.map((r) => [`${r.repo}#${Number(r.number)}` as RefKey, String(r.comment_id)]));
}

/** Items with a status-comment effect still pending and no comment posted yet: first posts on their way. */
export async function countPendingFirstPosts(db: Db): Promise<number> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects as e")
    .leftJoin(`${T} as c`, (j) => j.onRef("c.repo", "=", "e.repo").onRef("c.number", "=", "e.number"))
    .select(["e.repo", "e.number"]).distinct()
    .where("e.kind", "=", "status-comment").where("e.state", "=", "pending").where("c.comment_id", "is", null));
  return rows.length;
}
