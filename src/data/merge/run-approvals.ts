// CI run approvals (`ci_run_approvals`) (package merge-b).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { onRepos } from "../control/index.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { headOf, refOf } from "./read.ts";
import { splitHead } from "./settle.ts";
import type { HeadRef, RunApproval, RunResult, RunsInput, WaitingRun } from "./types.ts";

/**
 * The key in a row's `failed` map that says GitHub refused the identity the permission to approve runs at the head; its value is the
 * runsSig of the waiting runs it was refused for. AutoCraft tries again at a new head, once the installation's permissions change
 * (clearRunDenials), or under the box identity, which has no such signal, once a checks sync reads other waiting runs than those.
 */
export const RUNS_DENIED = "denied";

/**
 * The key in a row's `failed` map that marks a run GitHub answered 'not waiting for approval' for. Unlike `approved`, which a checks sync
 * empties after its TTL, `failed` stays until the head moves, so the run is not approved again at this head, and the item core does not
 * count it as waiting there (a check suite can keep a stale `action_required`).
 */
export const notWaitingKey = (id: number): string => `gone:${id}`;

/** A non-zero number that stands for a set of waiting runs, so a later reading can tell whether they changed. */
export function runsSig(runs: readonly { id: number }[]): number {
  let h = 7;
  for (const id of runs.map((r) => r.id).sort((a, b) => a - b)) h = (h * 31 + id) % 2_147_483_647;
  return h || 1;
}

/** How long approved runs may stay unfinished before the PR is trusted to CI's own state again. */
const APPROVED_TTL_MS = 2 * 3_600_000;

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try { return text ? (JSON.parse(text) as T) : fallback; } catch { return fallback; }
};

/** Waiting and approved runs of the items in `keys`, per head. 1 statement. */
export async function loadRunApprovals(db: Db, keys: KeySource): Promise<Map<HeadRef, RunApproval>> {
  return runApprovalsFrom(await queryDb(db).all(runApprovalsQuery(db, keys)));
}

/** loadRunApprovals' statement. */
export const runApprovalsQuery = (db: Db, keys: KeySource) => queryDb(db).k.selectFrom("ci_run_approvals as a")
  .innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "a.repo").onRef("kk.number", "=", "a.number"))
  .select(["a.repo", "a.number", "a.head_oid", "a.runs", "a.approved", "a.reread", "a.failed", "a.cross_repo", "a.checked_at", "a.approved_at"]);

/** The rows of runApprovalsQuery by head. */
export function runApprovalsFrom(raw: readonly unknown[]): Map<HeadRef, RunApproval> {
  const rows = raw as { repo: string; number: number; head_oid: string; runs: string; approved: string; reread: number; failed: string; cross_repo: number; checked_at: string; approved_at: string | null }[];
  return new Map(rows.map((r) => [headOf(r.repo, Number(r.number), r.head_oid), {
    head: r.head_oid, runs: parse<WaitingRun[]>(r.runs, []), approved: parse<number[]>(r.approved, []), reread: !!r.reread, failed: parse<Record<string, number>>(r.failed, {}),
    crossRepo: !!r.cross_repo, checkedAt: r.checked_at, approvedAt: r.approved_at,
  } satisfies RunApproval]));
}

/**
 * Records the workflow runs waiting for approval at each open PR's head, from the check suites the sync read. The previous rows are read
 * and rewritten in one `db.write` because `approved` and `reread` carry over from them; the repos' switches are read before it.
 */
export async function recordRuns(db: Db, rows: RunsInput[], at: string, o: { recheckDenied?: boolean } = {}): Promise<void> {
  const open = new Map<string, RunsInput>();
  for (const c of rows) if (c.state === "OPEN") open.set(refOf(c.repo, c.number), c);
  if (open.size === 0) return;
  const list = [...open.values()];
  const on = await onRepos(db, [...new Set(list.map((c) => c.repo))]);
  const q = queryDb(db);
  await db.write(async () => {
    const prevs = new Map<string, { repo: string; number: number; head_oid: string; approved: string; reread: number; failed: string; approved_at: string | null }>();
    for (const chunk of kx.chunks(list))
      for (const p of await q.all(q.k.selectFrom("ci_run_approvals").select(["repo", "number", "head_oid", "approved", "reread", "failed", "approved_at"])
        .where(kx.refIn(db, "ci_run_approvals", chunk.map((c): [string, number] => [c.repo, c.number])))))
        prevs.set(refOf(p.repo, p.number), p);
    const puts: { repo: string; number: number; head_oid: string; cross_repo: number; runs: string; approved: string; reread: number; failed: string; checked_at: string; approved_at: string | null }[] = [];
    for (const c of list) {
      const prev = prevs.get(refOf(c.repo, c.number));
      const suites = c.suites ?? [];
      const same = prev?.head_oid === c.head_oid ? prev : undefined;
      const approved = parse<number[]>(same?.approved, []);
      const byId = new Map(suites.map((x) => [x.id, x]));
      const fresh = !!same?.approved_at && Date.now() - Date.parse(same.approved_at) < APPROVED_TTL_MS;
      // An approved run is settled once its suite completed with something other than the old action_required.
      const left = approved.filter((id) => fresh && !(byId.get(id)?.status === "COMPLETED" && byId.get(id)?.conclusion !== "ACTION_REQUIRED"));
      const waiting: WaitingRun[] = suites.filter((x) => x.conclusion === "ACTION_REQUIRED" && !approved.includes(x.id)).map((x) => ({ id: x.id, name: x.name, event: x.event }));
      if (!prev && !waiting.length) continue;
      // With the repo off nothing clears a mark the suites do not confirm, so the sync does.
      const reread = same?.reread && (suites.some((x) => x.conclusion === "ACTION_REQUIRED") || on.has(c.repo)) ? 1 : 0;
      puts.push({ repo: c.repo, number: c.number, head_oid: c.head_oid, cross_repo: c.cross_repo ? 1 : 0, runs: JSON.stringify(waiting), approved: JSON.stringify(left), reread, failed: !same ? "{}" : o.recheckDenied ? withoutDenied(same.failed, waiting) : same.failed, checked_at: at, approved_at: same?.approved_at ?? null });
    }
    for (const values of kx.batches(puts))
      await q.run(q.k.insertInto("ci_run_approvals").values(values)
        .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head_oid", "cross_repo", "runs", "approved", "reread", "failed", "checked_at", "approved_at"]))));
  });
}

/** `failed` without its RUNS_DENIED mark; with `waiting`, only when those are not the runs the mark was set for. */
const withoutDenied = (failed: string, waiting?: readonly { id: number }[]): string => {
  const f = parse<Record<string, number>>(failed, {});
  if (!(RUNS_DENIED in f) || (waiting && f[RUNS_DENIED] === runsSig(waiting))) return failed;
  delete f[RUNS_DENIED];
  return JSON.stringify(f);
};

/** Clears the RUNS_DENIED mark of the rows of the repos `which` names, so the ci-approve step tries their runs again. Returns how many rows it cleared. */
export async function clearRunDenials(db: Db, which: (repo: string) => boolean): Promise<number> {
  const q = queryDb(db);
  return await db.write(async () => {
    const rows = (await q.all(q.k.selectFrom("ci_run_approvals").select(["repo", "number", "head_oid", "failed"])
      .where((eb) => kx.like(db, eb.ref("failed"), eb.val(`%"${RUNS_DENIED}"%`))))).filter((r) => which(r.repo));
    for (const r of rows)
      await q.run(q.k.updateTable("ci_run_approvals").set({ failed: withoutDenied(r.failed) }).where("repo", "=", r.repo).where("number", "=", r.number).where("head_oid", "=", r.head_oid));
    return rows.length;
  });
}

/** Marks PRs for a read of their workflow runs: deletes rows of other heads and upserts the `reread` mark at the given head. */
export async function markRereads(db: Db, rows: { repo: string; number: number; head: string }[], at: string): Promise<void> {
  if (rows.length === 0) return;
  const q = queryDb(db);
  const last = new Map(rows.map((r) => [refOf(r.repo, r.number), r]));
  const list = [...last.values()];
  await db.write(async () => {
    await q.run(q.k.deleteFrom("ci_run_approvals").where(kx.refIn(db, "ci_run_approvals", list.map((r): [string, number] => [r.repo, r.number])))
      .where((eb) => eb.not(kx.tupleIn(db, [eb.ref("repo"), eb.ref("number"), eb.ref("head_oid")], list.map((r) => [r.repo, r.number, r.head], ), ["text", "bigint", "text"]))));
    for (const values of kx.batches(list.map((r) => ({ repo: r.repo, number: r.number, head_oid: r.head, cross_repo: 1, runs: "[]", approved: "[]", reread: 1, failed: "{}", checked_at: at }))))
      await q.run(q.k.insertInto("ci_run_approvals").values(values).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({ reread: 1, checked_at: eb.ref("excluded.checked_at") }))));
  });
}

/**
 * Stores approval results: reads the current `approved` lists of the heads, merges the new ids in, and updates the rows, in one
 * `db.write`. `approvedNow` stamps `approved_at`; the `reread` mark is cleared.
 */
export async function saveRunResults(db: Db, rows: RunResult[]): Promise<void> {
  if (rows.length === 0) return;
  const q = queryDb(db);
  const k = q.k as any;
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const list = [...byKey.values()].map((r) => ({ r, ...splitHead(r.key) }));
  await db.write(async () => {
    const prev = new Map<HeadRef, number[]>();
    for (const chunk of kx.chunks(list))
      for (const p of await q.all(q.k.selectFrom("ci_run_approvals").select(["repo", "number", "head_oid", "approved"])
        .where((eb) => kx.tupleIn(db, [eb.ref("repo"), eb.ref("number"), eb.ref("head_oid")], chunk.map((c) => [c.repo, c.number, c.head]), ["text", "bigint", "text"]))))
        prev.set(headOf(p.repo, p.number, p.head_oid), parse<number[]>(p.approved, []));
    const at = new Date().toISOString();
    for (const chunk of kx.chunks(list)) {
      const v = kx.valuesTable(db, chunk.map(({ r, repo, number, head }) => ({
        repo, number, head, runs: JSON.stringify(r.runs), approved: JSON.stringify([...new Set([...(prev.get(r.key) ?? []), ...r.approved])]),
        failed: JSON.stringify(r.failed), stamp: r.approvedNow ? at : null,
      })), { repo: "text", number: "bigint", head: "text", runs: "text", approved: "text", failed: "text", stamp: "text" }, "v");
      await q.run(k.updateTable("ci_run_approvals").from(v)
        .set((eb: any) => ({ runs: eb.ref("v.runs"), approved: eb.ref("v.approved"), reread: 0, failed: eb.ref("v.failed"), approved_at: eb.fn.coalesce(eb.ref("v.stamp"), eb.ref("ci_run_approvals.approved_at")) }))
        .where((eb: any) => eb.and([eb("ci_run_approvals.repo", "=", eb.ref("v.repo")), eb("ci_run_approvals.number", "=", eb.ref("v.number")), eb("ci_run_approvals.head_oid", "=", eb.ref("v.head"))])));
    }
  });
}
