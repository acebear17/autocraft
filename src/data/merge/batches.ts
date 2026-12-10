// Batches (`merge_batches`, `merge_batch_prs`, `merge_repo_state`) (package merge-a).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { mergeDomain } from "../../db/domains.ts";
import { addAudit } from "../control/index.ts";
import { batchViews, refOf, toBatchView } from "./read.ts";
import { ACTIVE_BATCH, BLOCKED_BY_REVIEW, CLOSED_BY_PERSON } from "./types.ts";
import type { BatchByTask, BatchPageView, BatchState, BatchUpdate, BatchView, HeadRef, NewBatch } from "./types.ts";


/** The repos with a batch still being worked on (ACTIVE_BATCH). 1 statement. */
export async function activeBatchRepos(db: Db): Promise<string[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("merge_batches").select("repo").distinct().where("state", "in", ACTIVE_BATCH))).map((r) => r.repo);
}

/** Batches by id, with members. 1 statement. */
export async function loadBatches(db: Db, ids: number[]): Promise<Map<number, BatchView>> {
  if (ids.length === 0) return new Map();
  const rows = await queryDb(db).all(batchViews(db).where(kx.inList(db, "b.id", ids, "bigint")));
  return new Map(rows.map((r) => [r.id, toBatchView(r)]));
}

/** Every batch that is still being worked on (ACTIVE_BATCH), with members, oldest first. 1 statement. */
export async function loadActiveBatches(db: Db): Promise<BatchView[]> {
  return (await queryDb(db).all(batchViews(db).where("b.state", "in", ACTIVE_BATCH).orderBy("b.id"))).map(toBatchView);
}

/** One-key wrapper over `loadBatches`. */
export async function getBatch(db: Db, id: number): Promise<BatchView | undefined> {
  return (await loadBatches(db, [id])).get(id);
}

/** The id of the batch with that branch. */
export async function loadBatchByBranch(db: Db, repo: string, branch: string): Promise<number | undefined> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("merge_batches").select("id").where("repo", "=", repo).where("branch", "=", branch).orderBy("id", "desc").limit(1)))?.id;
}

/** Child batches (split from `id`), newest first. */
export async function loadBatchChildren(db: Db, id: number): Promise<{ id: number; createdAt: string }[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("merge_batches").select(["id", "created_at"]).where("parent_id", "=", id).orderBy("id", "desc"))).map((r) => ({ id: r.id, createdAt: r.created_at }));
}

/** The batch, its parent's state and its children in one statement. */
export async function loadBatchPage(db: Db, id: number): Promise<BatchPageView | null> {
  const q = queryDb(db);
  const r = await q.get(batchViews(db).where("b.id", "=", id).select((eb) => [
    eb.selectFrom("merge_batches as p").select("p.state").whereRef("p.id", "=", "b.parent_id").as("parent_state"),
    kx.jsonRows(db, eb.selectFrom("merge_batches as c").select(["c.id", "c.created_at"]).whereRef("c.parent_id", "=", "b.id").orderBy("c.id", "desc")).as("children"),
  ]));
  if (!r) return null;
  const { parent_state, children, ...batch } = r;
  return {
    batch: toBatchView(batch), parent: (parent_state as BatchState | null) ?? null,
    children: kx.parseJsonRows<{ id: number; created_at: string }>(children).map((c) => ({ id: c.id, createdAt: c.created_at })),
  };
}

/** The batch of each build task id. 1 statement. */
export async function loadBatchesByTask(db: Db, taskIds: number[]): Promise<Map<number, BatchByTask>> {
  if (taskIds.length === 0) return new Map();
  const rows = await queryDb(db).all(batchViews(db).where(kx.inList(db, "b.task_id", taskIds, "bigint")).orderBy("b.id", "desc"));
  const out = new Map<number, BatchByTask>();
  for (const r of rows) {
    const b = toBatchView(r);
    if (!out.has(b.task_id!)) out.set(b.task_id!, { id: b.id, repo: b.repo, branch: b.branch, commitSha: b.commit_sha, baseSha: b.base_sha, fork: b.fork, members: b.members.map((m) => m.number) });
  }
  return out;
}

/** Opens a batch in one `db.write` under the repo's merge domain, as the train's car openings: branch name, batch row, member rows and the `batch-start` audit row. */
export async function openBatch(db: Db, b: NewBatch): Promise<{ id: number; branch: string }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const prefix = `integration-${b.repo}-${b.at.slice(0, 10).replace(/-/g, "")}-`;
    const n = (await q.get(q.k.selectFrom("merge_batches").select((eb) => eb.fn.countAll<number>().as("n")).where("repo", "=", b.repo)
      .where((eb) => kx.like(db, "branch", eb.val(`${prefix}%`)))))!.n;
    const branch = `${prefix}${Number(n) + 1}`;
    const row = (await q.get(q.k.insertInto("merge_batches").values({
      repo: b.repo, branch, state: "checking", base_sha: b.baseSha, commit_sha: b.commitSha, parent_id: b.parentId, task_id: b.taskId, created_at: b.at, updated_at: b.at,
      build_state: b.build, build_tries: b.build === "pending" ? 1 : 0, topped_up: b.toppedUp ? 1 : 0, opened_at: b.openedAt ?? null,
      below_id: b.belowId ?? null, root_sha: b.rootSha ?? null, side: b.side ? 1 : 0,
    }).returning("id")))!;
    const id = Number(row.id);
    for (const values of kx.batches(b.members.map((m, i) => ({ batch_id: id, repo: b.repo, number: m.number, head_oid: m.head_oid, position: i }))))
      await q.run(q.k.insertInto("merge_batch_prs").values(values));
    await addAudit(db, [{ login: "batch", action: "batch-start", target: `${b.repo}:${branch}`, at: b.at, details: { run: b.runId, base: b.baseSha, prs: b.prs } }]);
    return { id, branch };
  }, { locks: [mergeDomain(b.repo)] });
}

const COLUMN_TYPE = {
  state: "text", commit_sha: "text", base_sha: "text", task_id: "bigint", retries: "bigint", pr_number: "bigint", pr_url: "text", summary: "text",
  fork: "text", merge_sha: "text", build_state: "text", build_tries: "bigint", ci_reruns: "bigint", ci_rerun_at: "text", opened_at: "text",
} as const satisfies Record<string, kx.ElemType>;

type Changed = { id: number; repo: string; branch: string };

/** The updates of `updateBatches`, returning each changed batch's repo and branch. */
async function applyUpdates(db: Db, repo: string, rows: BatchUpdate[]): Promise<Changed[]> {
  if (rows.length === 0) return [];
  const q = queryDb(db);
  const k = q.k as any;
  const byId = new Map<number, BatchUpdate>();
  for (const r of rows) {
    const prev = byId.get(r.id);
    byId.set(r.id, prev ? { ...r, set: { ...prev.set, ...r.set }, onlyIf: r.onlyIf ?? prev.onlyIf } : r);
  }
  const groups = new Map<string, BatchUpdate[]>();
  for (const r of byId.values()) {
    const shape = `${Object.keys(r.set).sort().join(",")}|${(r.onlyIf ?? []).slice().sort().join(",")}`;
    (groups.get(shape) ?? groups.set(shape, []).get(shape)!).push(r);
  }
  const changed: Changed[] = [];
  for (const group of groups.values()) {
    const cols = Object.keys(group[0]!.set) as (keyof typeof COLUMN_TYPE)[];
    const only = group[0]!.onlyIf;
    for (const chunk of kx.chunks(group)) {
      const v = kx.valuesTable(db, chunk.map((r) => ({ id: r.id, at: r.at, ...(r.set as Record<string, string | number | null>) })),
        { id: "bigint", at: "text", ...Object.fromEntries(cols.map((c) => [c, COLUMN_TYPE[c]])) }, "v");
      changed.push(...(await q.all(k.updateTable("merge_batches").from(v)
        .set((eb: any) => ({ ...Object.fromEntries(cols.map((c) => [c, eb.ref(`v.${c}`)])), updated_at: eb.ref("v.at") }))
        .where((eb: any) => eb.and([eb("merge_batches.id", "=", eb.ref("v.id")), eb("merge_batches.repo", "=", repo), ...(only ? [eb("merge_batches.state", "in", only)] : [])]))
        .returning(["merge_batches.id as id", "merge_batches.repo as repo", "merge_batches.branch as branch"])) as Changed[]));
    }
  }
  return changed;
}

/** Updates batches of `repo` with `kx.updateFrom`, under the repo's merge domain; `onlyIf` is the compare-and-set. Returns the ids changed. */
export async function updateBatches(db: Db, repo: string, rows: BatchUpdate[]): Promise<number[]> {
  if (rows.length === 0) return [];
  return (await db.write(async () => await applyUpdates(db, repo, rows), { locks: [mergeDomain(repo)] })).map((c) => c.id);
}



/**
 * The heads of the PRs whose failed batch was set aside (`batch-again`: a CI fix found nothing of the PR's, or a person said to batch
 * it again) after it failed with them alone, each with the time of its latest set-aside; a hold a person made (a closed batch PR,
 * requested changes) is no CI failure. A set-aside covers only the ejections made at or before it (ejectionReleased): a later
 * ejection at the same head holds again. 1 statement.
 */
export async function loadReleasedHeads(db: Db, refs: { repo: string; number: number }[]): Promise<Map<HeadRef, string>> {
  if (!refs.length) return new Map();
  return releasedHeadsFrom(await queryDb(db).all(releasedHeadsQuery(db, refs)));
}

/** loadReleasedHeads' statement. */
export const releasedHeadsQuery = (db: Db, refs: readonly { repo: string; number: number }[]) => queryDb(db).k.selectFrom("audit").select(["target", "details", "at"]).where("action", "=", "batch-again")
  .where(kx.inList(db, "target", [...new Set(refs.map((r) => refOf(r.repo, r.number)))]));

/** The rows of releasedHeadsQuery by head: each head's latest set-aside. */
export function releasedHeadsFrom(rows: readonly { target: string | null; details: string | null; at: string }[]): Map<HeadRef, string> {
  const out = new Map<HeadRef, string>();
  for (const r of rows) {
    let d: { head?: string; summary?: string | null } | null = null;
    try { d = JSON.parse(r.details ?? "null"); } catch { d = null; }
    if (!r.target || !d?.head || d.summary === CLOSED_BY_PERSON || d.summary === BLOCKED_BY_REVIEW) continue;
    const key: HeadRef = `${r.target}@${d.head}`, prev = out.get(key);
    if (prev === undefined || r.at > prev) out.set(key, r.at);
  }
  return out;
}

/**
 * Whether the ejection at `key` is set aside: a release (loadReleasedHeads) was made at or after the ejection's `at`. Both are ISO
 * stamps, so they compare as text.
 */
export function ejectionReleased(released: ReadonlyMap<string, string>, key: string, ejection: { at: string }): boolean {
  const at = released.get(key);
  return at !== undefined && at >= ejection.at;
}
