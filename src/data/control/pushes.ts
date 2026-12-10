// Own pushes (M06 control-b): the pushes AutoCraft makes to pull requests.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import type { RefKey } from "../mirror/types.ts";
import type { MadePush, NewOwnPush } from "./types.ts";

const keysJoin = (db: Db, keys: KeySource) => resolveKeys(db, keys, "kk");

const isEmptyKeys = (keys: unknown): boolean => Array.isArray(keys) && keys.length === 0;

/** Records a push to a pull request right before it is made. The same commit tried again after a try that did not land takes the new try's time. */
export async function addOwnPush(db: Db, p: NewOwnPush, at: string = new Date().toISOString()): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.own_pushes").values({ repo: p.repo, number: p.number, from_oid: p.from, to_oid: p.to, action: p.action, at, lines: p.lines })
    .onConflict((oc) => oc.columns(["repo", "number", "to_oid"]).doUpdateSet({ at }).where("main.own_pushes.landed_at", "is", null)));
}

/** The push recorded by `addOwnPush` is done. */
export async function landOwnPush(db: Db, p: Pick<NewOwnPush, "repo" | "number" | "to">, at: string = new Date().toISOString()): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.own_pushes").set({ landed_at: at }).where("repo", "=", p.repo).where("number", "=", p.number).where("to_oid", "=", p.to).where("landed_at", "is", null));
}

/** Whether AutoCraft's push of `to` to `repo#number` is recorded as done. 1 statement. */
export async function ownPushLanded(db: Db, p: { repo: string; number: number; to: string }): Promise<boolean> {
  const q = queryDb(db);
  return !!await q.get(q.k.selectFrom("main.own_pushes").select("to_oid").where("repo", "=", p.repo).where("number", "=", p.number).where("to_oid", "=", p.to).where("landed_at", "is not", null));
}

/** The recorded pushes of each PR, landed or not. */
export async function loadMadePushes(db: Db, keys: KeySource): Promise<Map<RefKey, MadePush[]>> {
  const out = new Map<RefKey, MadePush[]>();
  if (isEmptyKeys(keys)) return out;
  return madePushesFrom(await queryDb(db).all(madePushesQuery(db, keys)), out);
}

/** loadMadePushes' statement. */
export const madePushesQuery = (db: Db, keys: KeySource) => queryDb(db).k.selectFrom("main.own_pushes as p").innerJoin(keysJoin(db, keys), (j) => j.onRef("kk.repo", "=", "p.repo").onRef("kk.number", "=", "p.number"))
  .select(["p.repo as repo", "p.number as number", "p.from_oid as from_oid", "p.to_oid as to_oid", "p.action as action", "p.at as at", "p.lines as lines", "p.landed_at as landed_at"]).orderBy("p.at");

/** Adds the rows of madePushesQuery to `out`, by ref, in row order. */
export function madePushesFrom(rows: readonly unknown[], out = new Map<RefKey, MadePush[]>()): Map<RefKey, MadePush[]> {
  for (const r of rows as { repo: string; number: number; from_oid: string; to_oid: string; action: string; at: string; lines: number | null; landed_at: string | null }[]) {
    const ref = `${r.repo}#${Number(r.number)}`;
    (out.get(ref) ?? out.set(ref, []).get(ref)!).push({ from: r.from_oid, to: r.to_oid, action: r.action, at: r.at, lines: r.lines === null ? null : Number(r.lines), landed: r.landed_at !== null, landedAt: r.landed_at });
  }
  return out;
}
