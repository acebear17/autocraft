// Started work as the item core holds it (item_state): an item with a goal a person set, not parked, merged or closed. A parked row
// keeps its goal for a resume (design 2.4), but nothing runs on it. An issue's implementation PR is started work too while the issue
// is (item_state.pr_number). The query fragments the kept modules use to
// tell started work from automatic work: started work runs whatever the repo's switch says.
import type { AliasableExpression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { AUTO_RULE, TERMINAL_STATES, type State } from "../../item/contract.ts";
import * as control from "./fragments.ts";
import * as intake from "../intake/fragments.ts";
import { resolveKeys, type KeySource } from "../keys.ts";

const one = (eb: kx.AnyEb) => eb.lit(1).as("one");
/** The states in which a row with a goal holds no started work. */
export const NOT_STARTED_STATES: readonly State[] = [...TERMINAL_STATES, "parked"];
const live = (x: any, a: string) => x.where(`${a}.goal`, "is not", null).where(`${a}.state`, "not in", [...NOT_STARTED_STATES]);

/** The item holds started work, or it is the implementation PR of an issue that does. One probe per arm, each on its index. */
export function startedExpr(eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex): AliasableExpression<SqlBool> {
  const t = kx.schemaEb(eb) as any, r = kx.exprOf(eb, repo), n = kx.exprOf(eb, number);
  return eb.or([
    eb.exists(live(t.selectFrom("main.item_state as ss").select(one(eb)).where("ss.repo", "=", r).where("ss.number", "=", n), "ss")),
    eb.exists(live(t.selectFrom("main.item_state as si").select(one(eb)).where("si.repo", "=", r).where("si.pr_number", "=", n).where("si.kind", "=", "issue"), "si")),
  ]);
}

/** A person ended the item: its row was closed by a command, held, or put in the backlog (parked). */
export const parkedExpr = (eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex): AliasableExpression<SqlBool> =>
  eb.exists(kx.schemaEb(eb).selectFrom("main.item_state as ps").select(one(eb)).where("ps.repo", "=", kx.exprOf(eb, repo)).where("ps.number", "=", kx.exprOf(eb, number)).where("ps.state", "=", "parked"));

/** The automatic half of `inScopeExpr`: the repo's switch is on, an outside-author hold does not keep the item back, and no person parked it. */
export function autoEligibleExpr(eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex): AliasableExpression<SqlBool> {
  return eb.and([control.pipelineOn(eb, repo), eb.not(intake.heldExpr(eb, repo, number)), eb.not(parkedExpr(eb, repo, number))]);
}

/** The item is in the pipeline: started work, or automatic work the repo's switch lets run. */
export function inScopeExpr(_db: Db, eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex): AliasableExpression<SqlBool> {
  return eb.or([startedExpr(eb, repo, number), autoEligibleExpr(eb, repo, number)]);
}

/**
 * The refs (`repo#number`) of every item that holds started work, and of the implementation PRs of started issues. `people`: only work
 * a person started or approved, not what the automatic merge rule took up. `asked`: also the items with a live task a person asked
 * for (a `do`, an update), which runs whether or not the item has a goal. 1 statement.
 */
export async function loadStartedRefs(db: Db, o: { repos?: readonly string[]; people?: boolean; asked?: boolean } = {}): Promise<Set<string>> {
  const q = queryDb(db);
  const inRepos = (col: string) => (b: any) => b.where(kx.inList(db, col, [...o.repos!]));
  const started = (q.k as any).selectFrom("main.item_state as s").select(["s.repo", "s.number", "s.pr_number", "s.kind"])
    .where("s.goal", "is not", null).where("s.state", "not in", [...NOT_STARTED_STATES])
    .$if(!!o.repos, inRepos("s.repo"))
    .$if(!!o.people, (b: any) => b.where((eb: any) => eb.or([eb("s.started_by", "<>", AUTO_RULE), eb.and([eb("s.approved_by", "is not", null), eb("s.approved_by", "<>", AUTO_RULE)])])));
  // A person's task as the task routing reads it (src/runner/core-route.ts switchedOn): requested by a login other than the rule's.
  const asked = () => (q.k as any).selectFrom("main.tasks as t")
    .select((eb: any) => ["t.repo", "t.number", eb.lit(null).as("pr_number"), kx.literal("task").as("kind")])
    .where(kx.literalIn("t.state", ["queued", "running"])).where("t.requested_by", "is not", null).where("t.requested_by", "<>", AUTO_RULE)
    .$if(!!o.repos, inRepos("t.repo"));
  const rows = await q.all(o.asked ? started.unionAll(asked()) : started, { label: "control.loadStartedRefs" }) as { repo: string; number: number; pr_number: number | null; kind: string }[];
  const out = new Set<string>();
  for (const r of rows) {
    out.add(`${r.repo}#${Number(r.number)}`);
    if (r.kind === "issue" && r.pr_number !== null) out.add(`${r.repo}#${Number(r.pr_number)}`);
  }
  return out;
}

/** One person's started work as the Task Runner routing reads it: `goal` and `state` of the item core's row. */
export type StartedRow = { repo: string; number: number; goal: string; state: string; startedBy: string; approvedBy: string | null };

/**
 * The Task Runner routing's started work (src/remote/started.ts): every row with started work (`live`), and the implementation PRs of
 * started issues (`prs`, under the issue's people). A row's starter is its approver when no starter is kept. 1 statement.
 */
export async function loadStartedWork(db: Db): Promise<{ live: StartedRow[]; prs: { repo: string; pr: number; startedBy: string; approvedBy: string | null }[] }> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_state as s").select(["s.repo", "s.number", "s.kind", "s.goal", "s.state", "s.pr_number", "s.started_by", "s.approved_by"])
    .where("s.goal", "is not", null).where("s.state", "not in", [...NOT_STARTED_STATES])
    .where((eb: any) => eb.or([eb("s.started_by", "is not", null), eb("s.approved_by", "is not", null)])).orderBy("s.repo").orderBy("s.number"), { label: "control.loadStartedWork" }) as
    { repo: string; number: number; kind: string; goal: string; state: string; pr_number: number | null; started_by: string | null; approved_by: string | null }[];
  const live: StartedRow[] = [], prs: { repo: string; pr: number; startedBy: string; approvedBy: string | null }[] = [];
  for (const r of rows) {
    const startedBy = (r.started_by ?? r.approved_by)!;
    live.push({ repo: r.repo, number: Number(r.number), goal: r.goal, state: r.state, startedBy, approvedBy: r.approved_by });
    if (r.kind === "issue" && r.pr_number !== null) prs.push({ repo: r.repo, pr: Number(r.pr_number), startedBy, approvedBy: r.approved_by });
  }
  return { live, prs };
}

/** The refs of `keys` that are in scope (`inScopeExpr`), whatever their kind or state. 1 statement. */
export async function loadInScope(db: Db, keys: KeySource): Promise<Set<string>> {
  if (Array.isArray(keys) && keys.length === 0) return new Set();
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom(resolveKeys(db, keys, "sk")).select(["sk.repo", "sk.number"])
    .where((eb: any) => inScopeExpr(db, eb, "sk.repo", "sk.number")), { label: "control.loadInScope" }) as { repo: string; number: number }[];
  return new Set(rows.map((r) => `${r.repo}#${Number(r.number)}`));
}

/** The refs of the items a person put in the backlog (parked, kind backlog), optionally of one repo. 1 statement. */
export async function loadBacklogRefs(db: Db, o: { repo?: string } = {}): Promise<Set<string>> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_state as s").select(["s.repo", "s.number"]).where("s.state", "=", "parked").where("s.parked_kind", "=", "backlog")
    .$if(!!o.repo, (b: any) => b.where("s.repo", "=", o.repo)), { label: "control.loadBacklogRefs" }) as { repo: string; number: number }[];
  return new Set(rows.map((r) => `${r.repo}#${Number(r.number)}`));
}
