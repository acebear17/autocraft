// Who a car's merge commits name as author: the person who put the PR in the merge queue, under their GitHub noreply address so
// GitHub links the commit to their account. AutoCraft commits it and is its co-author (src/merge/train/build.ts).
import * as access from "../../data/access/index.ts";
import type { Db } from "../../db/index.ts";
import type { Waiting } from "./types.ts";

/**
 * By PR number, the author of the merge commit of each queued PR at its queued head: its approver, when their access row is bound to a GitHub id. A PR the
 * automatic merge rule approved (no approver), or an approver with no bound id, has none and its merge commit is AutoCraft's alone.
 */
export async function queueAuthors(db: Db, queue: readonly Waiting[]): Promise<Map<number, { head: string; name: string; email: string }>> {
  const logins = [...new Set(queue.flatMap((w) => (w.approver ? [w.approver] : [])))];
  const rows = await access.loadAccess(db, logins);
  const out = new Map<number, { head: string; name: string; email: string }>();
  for (const w of queue) {
    const row = w.approver ? rows.get(w.approver.toLowerCase()) : undefined;
    if (!row || row.github_id === null || row.github_id === undefined) continue;
    out.set(w.item.number, { head: w.head, name: row.login, email: `${Number(row.github_id)}+${row.login}@users.noreply.github.com` });
  }
  return out;
}
