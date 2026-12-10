// The stage log (`stages`): what happened to an item at each step of the shell (classification, labels, batches, merges).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { resolveKeys as keysOf } from "../keys.ts";
import "./triggers.ts";
import type { ItemKeys, RefKey, StageEventRow } from "./types.ts";
export type * from "./types.ts";

const refKey = (repo: string, number: number): RefKey => `${repo}#${number}`;
const noKeys = (keys: ItemKeys): boolean => Array.isArray(keys) && keys.length === 0;

const insertRow = (r: StageEventRow) => ({ repo: r.repo, number: r.number, stage: r.stage, at: r.at, actor: r.actor, note: r.note });

/** The only writer of `stages`; joins the caller's transaction; 1 statement per 500 rows. */
export async function addStageEvents(db: Db, rows: StageEventRow[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(rows)) await q.run(q.k.insertInto("main.stages").values(part.map(insertRow)));
  });
}

/**
 * Every label the label passes added to each item, as one note "added: a, b": the `labeled` notes of all passes merged in the
 * order they were written (at, rowid), each label once (case-insensitive). Null for an item whose passes left no note. 1 statement, keyed.
 */
export async function loadLabeledNotes(db: Db, keys: ItemKeys): Promise<Map<RefKey, string | null>> {
  const out = new Map<RefKey, string | null>();
  if (noKeys(keys)) return out;
  const q = queryDb(db);
  const { k } = q;
  const labeled = await q.all(k.selectFrom("main.stages as s").innerJoin(keysOf(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "s.repo").onRef("kk.number", "=", "s.number"))
    .select(["s.repo", "s.number", "s.note"]).where("s.stage", "=", "labeled").orderBy("s.at").orderBy(kx.rowid("main.stages", "s")));
  const added = new Map<RefKey, string[]>();
  for (const l of labeled) {
    const ref = refKey(l.repo, l.number);
    const have = added.get(ref) ?? [];
    added.set(ref, have);
    for (const a of l.note?.startsWith("added: ") ? l.note.slice(7).split(", ") : []) if (a && !have.some((h) => h.toLowerCase() === a.toLowerCase())) have.push(a);
  }
  for (const [ref, a] of added) out.set(ref, a.length ? `added: ${a.join(", ")}` : null);
  return out;
}
