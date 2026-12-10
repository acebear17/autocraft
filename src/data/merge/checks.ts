// The "AutoCraft merge" check run as last posted (`merge_checks`), and the instance's mark of a refused Checks permission
// (`lane_state` mark `merge-check-denied`), src/merge/check.ts.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import type { ItemKey } from "../../item/contract.ts";

export type MergeCheckStatus = "in_progress" | "success" | "neutral";
export type MergeCheckRow = { repo: string; number: number; head: string; checkId: string | null; status: MergeCheckStatus; text: string; final: boolean; updatedAt: string };

type Raw = { repo: string; number: number; head: string; check_id: string | null; status: string; text: string; final: number; updated_at: string };
const rowOf = (r: Raw): MergeCheckRow => ({
  repo: r.repo, number: Number(r.number), head: r.head, checkId: r.check_id, status: r.status as MergeCheckStatus, text: r.text, final: Number(r.final) === 1, updatedAt: r.updated_at,
});

/** The check as last posted on PR `number`, or null. 1 statement. */
export async function loadMergeCheck(db: Db, repo: string, number: number): Promise<MergeCheckRow | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_checks").select(["repo", "number", "head", "check_id", "status", "text", "final", "updated_at"]).where("repo", "=", repo).where("number", "=", number));
  return r ? rowOf(r) : null;
}

/** The checks as posted of `items`, by `repo#number`; an item with none is left out. 1 statement per 1,000 items. */
export async function loadMergeChecks(db: Db, items: readonly ItemKey[]): Promise<Map<string, MergeCheckRow>> {
  const q = queryDb(db);
  const out = new Map<string, MergeCheckRow>();
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = await q.all(q.k.selectFrom("merge_checks").select(["repo", "number", "head", "check_id", "status", "text", "final", "updated_at"]).where(kx.refIn(db, "merge_checks", part)));
    for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, rowOf(r));
  }
  return out;
}

const DENIED = { kind: "mark", step: "merge-check-denied", repo: "" } as const;

/**
 * Records the check as posted. A write that went through also clears the mark of a refused Checks permission: the app has it now.
 */
export async function saveMergeCheck(db: Db, row: MergeCheckRow): Promise<void> {
  const q = queryDb(db);
  // Row writes: the check's row and the mark's. In a pipelined write both are deferred (an upsert and a delete have no outcome to predict).
  await retryRows(db, () => db.write(async () => {
    const values = { repo: row.repo, number: row.number, head: row.head, check_id: row.checkId, status: row.status, text: row.text, final: row.final ? 1 : 0, updated_at: row.updatedAt };
    const upsert = q.k.insertInto("merge_checks").values(values).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet({
      head: values.head, check_id: values.check_id, status: values.status, text: values.text, final: values.final, updated_at: values.updated_at,
    }));
    const clear = q.k.deleteFrom("lane_state").where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).where("repo", "=", DENIED.repo);
    for (const w of [upsert, clear]) {
      if (q.defers()) await q.defer(w);
      else await q.run(w);
    }
  }, { rows: true }));
}

/** Records what AutoCraft decided about a posted check without writing to GitHub: whether it is final, and when it was last looked at. */
export async function touchMergeCheck(db: Db, repo: string, number: number, o: { final: boolean; updatedAt: string }): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("merge_checks").set({ final: o.final ? 1 : 0, updated_at: o.updatedAt }).where("repo", "=", repo).where("number", "=", number));
}

/** Marks, once, when GitHub first refused a write of the check for the app's missing Checks permission (`at`). */
export async function saveMergeCheckDenied(db: Db, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("lane_state").values({ ...DENIED, value: at, job_id: null, at }).onConflict((oc) => oc.columns(["kind", "step", "repo"]).doNothing()));
}

/** Since when GitHub refuses the check's writes for the app's missing Checks permission; null when the last write went through. 1 statement. */
export async function mergeCheckDeniedSince(db: Db): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("lane_state").select("value").where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).where("repo", "=", DENIED.repo));
  return r?.value ?? null;
}

const UNSEEN = { kind: "mark", step: "merge-check-unseen" } as const;

/**
 * Marks, once per repo, that GitHub kept refusing merges for the "AutoCraft merge" check AutoCraft had posted (the ruleset may
 * require it from another app, or the check name differs): `at` is when.
 */
export async function saveMergeCheckUnseen(db: Db, repo: string, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("lane_state").values({ ...UNSEEN, repo, value: at, job_id: null, at }).onConflict((oc) => oc.columns(["kind", "step", "repo"]).doNothing()));
}

/** Clears the repo's mark: a merge with the check went through, or the check was turned off. */
export async function clearMergeCheckUnseen(db: Db, repo: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("lane_state").where("kind", "=", UNSEEN.kind).where("step", "=", UNSEEN.step).where("repo", "=", repo));
}

/** The repos GitHub keeps refusing merges in for the check AutoCraft posted, with since when. 1 statement. */
export async function mergeCheckUnseen(db: Db): Promise<{ repo: string; since: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("lane_state").select(["repo", "value"]).where("kind", "=", UNSEEN.kind).where("step", "=", UNSEEN.step).orderBy("repo"));
  return rows.map((r) => ({ repo: r.repo, since: r.value ?? "" }));
}

/** An item whose check may need a write: its head on GitHub as the mirror has it, whether the mirror shows it merged, its row's last change, and the check as last posted. */
export type MergeCheckCandidate = { item: ItemKey; head: string; merged: boolean; changedAt: string; row: MergeCheckRow | null };

/** Whether any posted check is not final yet. 1 statement. */
export async function anyOpenMergeCheck(db: Db): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("merge_checks").select("repo").where("final", "=", 0).limit(1)));
}

/**
 * The repo's checks left as success and not final on a PR that is not merged: neither the mirror (`items`) nor the item core
 * (`item_state`) shows it merged; a PR with no row in either counts as not merged (a car's integration PR). A success that the
 * train posted for a landing that never pushed, which src/merge/train/land.ts landedAlready puts back in progress. 1 statement.
 */
export async function openSuccessMergeChecks(db: Db, repo: string): Promise<MergeCheckRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.merge_checks as c")
    .leftJoin("main.items as i", (j) => j.onRef("i.repo", "=", "c.repo").onRef("i.number", "=", "c.number"))
    .leftJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "c.repo").onRef("s.number", "=", "c.number"))
    .select(["c.repo", "c.number", "c.head", "c.check_id", "c.status", "c.text", "c.final", "c.updated_at"])
    .where("c.repo", "=", repo).where("c.status", "=", "success").where("c.final", "=", 0)
    .where((eb) => eb.or([eb("i.state", "is", null), eb("i.state", "<>", "MERGED")]))
    .where((eb) => eb.or([eb("s.state", "is", null), eb("s.state", "<>", "merged")]))
    .orderBy("c.number"));
  return rows.map(rowOf);
}

/** The commits of `at` that are the tip of a car recorded landed, as `<repo>@<sha>`: the train put them on the default branch. 1 statement. */
export async function landedCarTips(db: Db, at: readonly { repo: string; head: string }[]): Promise<Set<string>> {
  if (!at.length) return new Set();
  const rows = await queryDb(db).all(queryDb(db).k.selectFrom("main.merge_batches").select(["repo", "commit_sha"])
    .where(kx.inList(db, "repo", [...new Set(at.map((a) => a.repo))])).where("state", "=", "merged").where(kx.inList(db, "commit_sha", [...new Set(at.map((a) => a.head))])));
  return new Set(rows.map((r) => `${r.repo}@${r.commit_sha}`));
}

/**
 * The repos where a check may need a write. `since`: a PR row of the repo changed since then (a change of one row can move every
 * other queued item's place). `sweep`: a candidate (mergeCheckCandidates) whose row changed after its check was last written, an
 * approved queued item with no open check, an open check in a repo whose check is not in `on`, or a check left as success on an
 * item that neither the mirror nor the item core shows merged, last written before `before` (a failed reopen after a landing that did not push; the cutoff
 * keeps the sweep off a success a landing has just posted and is about to push). 1 statement.
 */
export async function mergeCheckDueRepos(db: Db, on: readonly string[], o: { since: string } | { sweep: true; before: string }): Promise<string[]> {
  const q = queryDb(db);
  if ("since" in o) {
    const rows = await q.all(q.k.selectFrom("main.item_state as s").select("s.repo").distinct().where("s.kind", "=", "pr").where("s.updated_at", ">=", o.since));
    return rows.map((r) => r.repo);
  }
  const rows = await q.all(q.k.selectFrom("main.item_state as s")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .leftJoin("main.merge_checks as c", (j) => j.onRef("c.repo", "=", "s.repo").onRef("c.number", "=", "s.number"))
    .select("s.repo").distinct()
    .where("s.kind", "=", "pr")
    .where((eb) => eb.or([
      eb.and([eb("c.repo", "is not", null), eb("c.final", "=", 0), ...(on.length ? [eb.or([eb("s.updated_at", ">", eb.ref("c.updated_at")), kx.inList(db, "s.repo", [...on], "text", true)])] : [])]),
      eb.and([eb("c.final", "=", 0), eb("c.status", "=", "success"), eb("s.state", "<>", "merged"), eb("i.state", "<>", "MERGED"), eb("c.updated_at", "<", o.before)]),
      ...(on.length ? [eb.and([queued(db, eb, on), eb.or([eb("c.repo", "is", null), eb("c.final", "=", 1), eb("s.updated_at", ">", eb.ref("c.updated_at"))])])] : []),
    ])));
  return rows.map((r) => r.repo);
}

/** Open, approved for merge, not on hold, in one of the repos `on`: an item whose check is in progress while it stays so. */
const queued = (db: Db, eb: kx.AnyEb, on: readonly string[]) => eb.and([
  kx.inList(db, "s.repo", [...on]), eb("s.goal", "=", "merge"), eb("s.approved_by", "is not", null), kx.inList(db, "s.state", ["merged", "closed", "parked"], "text", true),
]);

/**
 * The items whose check may need a write: open PRs approved for merge and not on hold in the repos `on`, and every item with a check
 * that is not final (its repo's check may have been turned off since). `repos`, `items`: only the items in those repos or those
 * items. 1 statement.
 */
export async function mergeCheckCandidates(db: Db, on: readonly string[], o: { repos?: readonly string[]; items?: readonly ItemKey[] } = {}): Promise<MergeCheckCandidate[]> {
  const scoped = o.repos !== undefined || o.items !== undefined;
  if (scoped && !o.repos?.length && !o.items?.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.item_state as s")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .leftJoin("main.merge_checks as c", (j) => j.onRef("c.repo", "=", "s.repo").onRef("c.number", "=", "s.number"))
    .select(["s.repo", "s.number", "s.updated_at as changed_at", "i.head_oid", "i.state as mirror_state", "c.head", "c.check_id", "c.status", "c.text", "c.final", "c.updated_at"])
    .where("s.kind", "=", "pr")
    .where((eb) => eb.or([
      eb.and([eb("c.repo", "is not", null), eb("c.final", "=", 0)]),
      ...(on.length ? [queued(db, eb, on)] : []),
    ]))
    .$if(scoped, (s) => s.where((eb) => eb.or([
      ...(o.repos?.length ? [kx.inList(db, "s.repo", [...o.repos])] : []),
      ...(o.items?.length ? [kx.refIn(db, "s", o.items.map((i): [string, number] => [i.repo, i.number]))] : []),
    ])));
  const rows = await q.all(sel.orderBy("s.repo").orderBy("s.number"));
  return rows.flatMap((r) => {
    const head = r.head_oid ?? r.head;
    if (!head) return [];
    const row = r.head !== null && r.status !== null && r.text !== null && r.updated_at !== null
      ? rowOf({ repo: r.repo, number: r.number, head: r.head, check_id: r.check_id, status: r.status, text: r.text, final: r.final ?? 0, updated_at: r.updated_at }) : null;
    return [{ item: { repo: r.repo, number: Number(r.number) }, head, merged: r.mirror_state === "MERGED", changedAt: r.changed_at, row }];
  });
}
