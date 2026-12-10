// What decides a tracked repo's scope (src/core/scope.ts repoInScope): its switch, and whether a person started work in it, which
// runs whatever the switch says. Started work is an item the item core holds with a goal, not parked, merged or closed.
import type { AliasableExpression, SqlBool } from "kysely";
import type { RepoScope } from "../../core/scope.ts";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { NOT_STARTED_STATES } from "./started.ts";

/** An item of the repo holds a goal a person set (started, approved or commanded work), and is not parked, merged or closed. */
export const startedRepo = (eb: kx.AnyEb, repoCol: kx.Ex): AliasableExpression<SqlBool> =>
  eb.exists(kx.schemaEb(eb).selectFrom("main.item_state as sr").select(eb.lit(1).as("one")).where("sr.repo", "=", kx.exprOf(eb, repoCol))
    .where("sr.goal", "is not", null).where("sr.state", "not in", [...NOT_STARTED_STATES]));

/** The columns of a repo's scope facts over `t` (an alias of `tracked_repos`). A close is a command on an item, so `close` is `live`. */
export const repoScopeCols = (eb: kx.AnyEb, t: string) =>
  [eb.ref(`${t}.pipeline`).as("repo_on"), startedRepo(eb, `${t}.name`).as("live"), startedRepo(eb, `${t}.name`).as("close")] as const;

export const repoScopeOf = (r: { repo_on: unknown; live: unknown; close: unknown }): RepoScope =>
  ({ on: !!Number(r.repo_on), live: !!Number(r.live), close: !!Number(r.close) });

/** What decides the scope of each tracked repo (of `repos`), in name order. 1 statement. */
export async function loadRepoScopes(db: Db, repos?: readonly string[]): Promise<Map<string, RepoScope>> {
  if (repos && !repos.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.tracked_repos as t").select((eb: any) => ["t.name as name", ...repoScopeCols(eb, "t")])
    .$if(!!repos, (b: any) => b.where(kx.inList(db, "t.name", [...repos!]))).orderBy("t.name"), { label: "control.loadRepoScopes" }) as { name: string; repo_on: unknown; live: unknown; close: unknown }[];
  return new Map(rows.map((r) => [r.name, repoScopeOf(r)]));
}
