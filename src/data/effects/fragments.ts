// Predicates other modules embed in their statements (src/data/** only).
import type { Expression } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";

/**
 * The number of the item whose follow-up issue `repo#number` is, or null: the item of the done `open-issue` effect that filed it
 * (src/effects/followups.ts; the filed issue's number is in the effect's result, in the item's own repo). A row that only
 * commented on an open issue (`commented`) filed nothing.
 */
export const followupParentOf = (db: Db, eb: kx.AnyEb, repo: kx.Ex, number: kx.Ex): Expression<number | null> =>
  kx.schemaEb(eb).selectFrom("main.effects as fe").select("fe.number").where("fe.repo", "=", kx.exprOf(eb, repo)).where("fe.kind", "=", "open-issue").where("fe.state", "=", "done")
    .where(kx.jsonNum(db, "fe.result", "$.number"), "=", kx.exprOf(eb, number)).where(kx.jsonBool(db, "fe.result", "$.commented"), "is", null).limit(1) as unknown as Expression<number | null>;
