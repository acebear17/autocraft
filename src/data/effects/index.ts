// Reads and writes of the effects outbox (design 3.6), on SQLite and Postgres. T1.7.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { Effect, EffectRow, EffectState } from "../../effects/contract.ts";
import type { ItemKey } from "../../item/contract.ts";

type Raw = { id: number; payload: string; state: string; tries: number; next_at: string; created_at: string; done_at: string | null; error: string | null; result: string | null };

const rowOf = (r: Raw): EffectRow => ({
  id: r.id, effect: JSON.parse(r.payload) as Effect, state: r.state as EffectState, tries: r.tries, nextAt: r.next_at,
  createdAt: r.created_at, doneAt: r.done_at, error: r.error, result: r.result === null ? null : JSON.parse(r.result),
});

/** Kinds of which an item keeps one pending effect: a newer one settles the older ones still pending as superseded. */
const ONE_PENDING: readonly Effect["kind"][] = ["status-comment", "merge-check"];

/**
 * Inserts the effects as pending, in their order (ids grow with it), and returns the ids of those added; an effect whose key
 * exists already is skipped (id 0 is never returned). Deferred in a pipelined write, the returned array is empty at first and
 * filled once the write was sent (after the commit when it travels with it): read it in afterCommit. One status comment and one merge check per item: an older one still
 * waiting would overwrite the new state with a stale one, so it is settled as superseded, unless a run has claimed it (it is being
 * sent; the new one is held back until it settles). A merge check takes the tries and wait of the unclaimed ones it replaces. 2 statements
 * per 1,000 effects, 3 with a merge check (one deferred statement in the case above).
 */
export async function insertEffects(db: Db, effects: Effect[], at: string): Promise<number[]> {
  if (!effects.length) return [];
  const q = queryDb(db);
  const ids: number[] = [];
  const newest = new Map<string, { repo: string; number: number; kind: string; id: number }>();
  // Deferred in a pipelined write: one statement, the insert and the settling of the older status comments it supersedes, which
  // read the rows from before it. Only where that is the same as the two statements: no merge check (its row is updated after the
  // insert), and at most one superseding effect per item and kind, so none of the inserted rows supersedes another. The ids are
  // filled once the write is sent.
  const group = (e: Effect) => `${e.kind}\t${e.item.repo}#${e.item.number}`;
  const supers = effects.filter((e) => ONE_PENDING.includes(e.kind));
  if (q.defers() && effects.length <= kx.BATCH_ROWS && !supers.some((e) => e.kind === "merge-check") && new Set(supers.map(group)).size === supers.length) {
    const k = q.k as any;
    let qb = k.with("ins", () => k.insertInto("main.effects").values(effects.map((e) => ({
      repo: e.item.repo, number: e.item.number, kind: e.kind, effect_key: e.key, payload: JSON.stringify(e), by_login: e.as,
      state: "pending", tries: 0, next_at: at, created_at: at,
    }))).onConflict((oc: any) => oc.doNothing()).returning(["id", "repo", "number", "kind"]));
    if (supers.length) {
      qb = qb.with("sup", () => k.updateTable("main.effects").from("ins as n")
        .set((eb: any) => ({ state: "done", done_at: at, result: eb.fn("concat", [eb.cast(eb.val('{"superseded":'), "text"), eb.ref("n.id"), eb.cast(eb.val("}"), "text")]) }))
        .where((eb: any) => eb.and([eb("n.kind", "in", ONE_PENDING), eb("effects.repo", "=", eb.ref("n.repo")), eb("effects.number", "=", eb.ref("n.number")), eb("effects.kind", "=", eb.ref("n.kind")),
          eb("effects.state", "=", "pending"), eb("effects.id", "<", eb.ref("n.id")),
          eb.or([eb("effects.leased_until", "is", null), eb("effects.leased_until", "<=", at)])]))
        .returning("effects.id"));
    }
    await q.defer(qb.selectFrom("ins").select("ins.id").orderBy("ins.id"), { onRows: (rows) => { ids.push(...rows.map((r) => Number(r.id))); } });
    return ids;
  }
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    ids.length = 0;
    newest.clear();
    for (const part of kx.batches(effects)) {
      const rows = await q.all(q.k.insertInto("main.effects").values(part.map((e) => ({
        repo: e.item.repo, number: e.item.number, kind: e.kind, effect_key: e.key, payload: JSON.stringify(e), by_login: e.as,
        state: "pending", tries: 0, next_at: at, created_at: at,
      }))).onConflict((oc) => oc.doNothing()).returning(["id", "repo", "number", "kind"]));
      for (const r of rows) {
        const id = Number(r.id);
        ids.push(id);
        const key = `${r.kind}\t${r.repo}#${Number(r.number)}`;
        if (ONE_PENDING.includes(r.kind as Effect["kind"]) && id > (newest.get(key)?.id ?? 0)) newest.set(key, { repo: r.repo, number: Number(r.number), kind: r.kind, id });
      }
    }
    const k = q.k as any;
    // A merge check that replaces one waiting to be tried again keeps its tries and its wait: a write that keeps failing is not sent early
    // by every change of its text, and reaches the final failure health reports. Before the older rows are settled.
    for (const part of kx.chunks([...newest.values()].filter((n) => n.kind === "merge-check"))) {
      const v = kx.valuesTable(db, part, { repo: "text", number: "bigint", kind: "text", id: "bigint" }, "v");
      const older = (eb: any) => eb.selectFrom("main.effects as o").whereRef("o.repo", "=", "v.repo").whereRef("o.number", "=", "v.number").whereRef("o.kind", "=", "v.kind")
        .where("o.state", "=", "pending").whereRef("o.id", "<", "v.id").where((ob: any) => ob.or([ob("o.leased_until", "is", null), ob("o.leased_until", "<=", at)]));
      await q.run(k.updateTable("main.effects").from(v)
        .set((eb: any) => ({
          tries: eb.fn.coalesce(older(eb).select(eb.fn.max("o.tries").as("t")), eb.lit(0)),
          next_at: eb.fn.coalesce(older(eb).where("o.next_at", ">", at).select(eb.fn.max("o.next_at").as("n")), eb.val(at)),
        }))
        .where((eb: any) => eb("effects.id", "=", eb.ref("v.id"))));
    }
    for (const part of kx.chunks([...newest.values()].map((n) => ({ ...n, result: JSON.stringify({ superseded: n.id }) })))) {
      const v = kx.valuesTable(db, part, { repo: "text", number: "bigint", kind: "text", id: "bigint", result: "text" }, "v");
      await q.run(k.updateTable("main.effects").from(v)
        .set((eb: any) => ({ state: "done", done_at: at, result: eb.ref("v.result") }))
        .where((eb: any) => eb.and([eb("effects.repo", "=", eb.ref("v.repo")), eb("effects.number", "=", eb.ref("v.number")), eb("effects.kind", "=", eb.ref("v.kind")),
          eb("effects.state", "=", "pending"), eb("effects.id", "<", eb.ref("v.id")),
          // A row a run has claimed is being sent: it settles itself, and the newer row waits for it (dueEffects).
          eb.or([eb("effects.leased_until", "is", null), eb("effects.leased_until", "<=", at)])])));
    }
  });
  return ids.sort((a, b) => a - b);
}

/** Kinds that must not be sent while an older one of the item is backing off (a stale state line must not overwrite a newer one). */
export const ORDERED_KINDS: readonly Effect["kind"][] = ["status-comment", "comment-edit", "merge-check"];

/**
 * Pending effects due at `now`, oldest first, that may be sent now: none while an older effect of its item is claimed by a
 * run (so an item's effects go out in order, one at a time), and an ordered kind (ORDERED_KINDS) not while an older one of
 * its kind on the item is waiting to be tried again. `kinds` keeps only the rows of the kinds `only` names, or leaves out those
 * of the kinds `not` names; the order check still looks at every kind. 1 statement.
 */
export async function dueEffects(db: Db, now: string, limit: number, kinds: { only?: readonly Effect["kind"][]; not?: readonly Effect["kind"][] } = {}): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects as e").select(["e.id", "e.payload", "e.state", "e.tries", "e.next_at", "e.created_at", "e.done_at", "e.error", "e.result"])
    .where("e.state", "=", "pending").where("e.next_at", "<=", now)
    .$if(kinds.only !== undefined, (b) => b.where(kx.inList(db, "e.kind", [...kinds.only!], "text")))
    .$if(!!kinds.not?.length, (b) => b.where(kx.inList(db, "e.kind", [...kinds.not!], "text", true)))
    .where((eb) => eb.not(eb.exists(eb.selectFrom("main.effects as o").select("o.id")
      .whereRef("o.repo", "=", "e.repo").whereRef("o.number", "=", "e.number").whereRef("o.id", "<", "e.id").where("o.state", "=", "pending")
      .where((ob) => ob.or([ob("o.leased_until", ">", now), ob.and([ob("e.kind", "in", [...ORDERED_KINDS]), ob("o.kind", "=", ob.ref("e.kind")), ob("o.next_at", ">", now)])])))))
    .orderBy("e.id").limit(limit));
  return rows.map(rowOf);
}

/**
 * Claims due effects before they are sent: moves next_at and leased_until to the end of a lease, only for the rows still
 * pending and due at `now`. Returns the ids claimed; one another run claimed or settled first is left out. A row whose run
 * died is due again when the lease ends. One statement that takes only its row locks.
 */
export async function claimEffects(db: Db, ids: readonly number[], now: string, leaseUntil: string): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.effects").set({ next_at: leaseUntil, leased_until: leaseUntil })
    .where((eb) => kx.inList(db, eb.ref("id"), ids, "bigint")).where("state", "=", "pending").where("next_at", "<=", now).returning("id"))));
  return new Set(rows.map((r) => Number(r.id)));
}

/**
 * claimEffects of one row inside the caller's write: false when another run claimed or settled it first. In a pipelined write
 * it is deferred (predicted: the row was still pending and due), so it goes out with the write's next message; a mismatch fails
 * the write, which runs once more without the pipeline and finds the row taken.
 */
export async function claimEffectIn(db: Db, id: number, now: string, leaseUntil: string): Promise<boolean> {
  const q = queryDb(db);
  const update = q.k.updateTable("main.effects").set({ next_at: leaseUntil, leased_until: leaseUntil }).where("id", "=", id).where("state", "=", "pending").where("next_at", "<=", now);
  if (q.defers()) {
    await q.defer(q.k.with("w", () => update.returning("id")).selectNoFrom([kx.deferredCheck("w", 1, `claim of effect ${id}`)]));
    return true;
  }
  return (await q.all(update.returning("id"))).length > 0;
}

/** Gives back claimed effects that were not sent: each due again at the next_at it had, while the lease is still this one. */
export async function releaseEffects(db: Db, rows: readonly { id: number; nextAt: string }[], leaseUntil: string): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const k = q.k as any;
  const v = kx.valuesTable(db, rows.map((r) => ({ id: r.id, next_at: r.nextAt })), { id: "bigint", next_at: "text" }, "v");
  await retryRows(db, () => atomically(db, 1, () => q.run(k.updateTable("main.effects").from(v).set((eb: any) => ({ next_at: eb.ref("v.next_at"), leased_until: null }))
    .where((eb: any) => eb.and([eb("effects.id", "=", eb.ref("v.id")), eb("effects.state", "=", "pending"), eb("effects.leased_until", "=", leaseUntil)])))));
}

/**
 * The payload of each of `items`' (`repo#number`) newest pending effect of `kind`. Other items' rows are not read. 1 statement per
 * 1,000 items.
 */
export async function pendingEffects(db: Db, kind: Effect["kind"], items: readonly ItemKey[]): Promise<Map<string, Effect>> {
  const q = queryDb(db);
  const out = new Map<string, Effect>();
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = await q.all(q.k.selectFrom("main.effects").select(["id", "repo", "number", "payload"]).where("state", "=", "pending").where("kind", "=", kind)
      .where(kx.refIn(db, "effects", part)).orderBy("id"));
    // Ordered by id: a newer row of the item replaces an older one.
    for (const r of rows) out.set(`${r.repo}#${Number(r.number)}`, JSON.parse(r.payload) as Effect);
  }
  return out;
}

/**
 * Moves a pending effect and ends its claim; false when it was not pending any more (another worker took it). One statement
 * that takes only its row lock; inside a transaction it joins it.
 */
export async function settleEffect(db: Db, id: number, patch: { state: EffectState; tries: number; nextAt?: string; doneAt?: string | null; error?: string | null; result?: unknown }): Promise<boolean> {
  const q = queryDb(db);
  const set: Record<string, unknown> = { state: patch.state, tries: patch.tries, error: patch.error ?? null, leased_until: null };
  if (patch.nextAt !== undefined) set.next_at = patch.nextAt;
  if (patch.doneAt !== undefined) set.done_at = patch.doneAt;
  if (patch.result !== undefined) set.result = JSON.stringify(patch.result);
  const update = q.k.updateTable("main.effects").set(set).where("id", "=", id).where("state", "=", "pending");
  // Deferred in a pipelined write (predicted: the row was still pending).
  if (q.defers()) {
    await q.defer(q.k.with("w", () => update.returning("id")).selectNoFrom([kx.deferredCheck("w", 1, `effect ${id}`)]));
    return true;
  }
  const r = await retryRows(db, () => atomically(db, 1, () => q.run(update)));
  return r.changes > 0;
}

/** The `effect-failed` history line of a final failure; the item's state is not touched. */
export async function recordEffectFailed(db: Db, row: EffectRow, error: string, at: string): Promise<void> {
  const q = queryDb(db);
  const { repo, number } = row.effect.item;
  const st = await q.get(q.k.selectFrom("main.item_state").select("state").where("repo", "=", repo).where("number", "=", number));
  const state = st?.state ?? "idle";
  const data = { kind: "effect-failed", effectId: row.id, effect: row.effect.kind, error };
  await q.run(q.k.insertInto("main.item_events").values({
    repo, number, at, kind: "effect-failed", event_key: `effect-failed:${row.id}`, actor: null, via: null, data: JSON.stringify(data),
    state_before: state, state_after: state, line: `A ${row.effect.kind} write failed for good: ${error}`,
  }).onConflict((oc) => oc.doNothing()));
}

/**
 * What the daily cap counts for `repo` (src/effects/followups.ts followUpCapHold), classed blocking post-merge findings
 * (`regression`) aside: `filed`, the new issues its follow-ups made at or after `since` (a comment on an open issue is none),
 * and `ahead`, its pending follow-ups other than `id` that go before one of rank `rank`: a lower rank (a blocking finding and a
 * high one 0, a low one 2, any other 1), or the same rank and older. Counted in the database, as every send asks. 2 statements.
 */
export async function followUpCounts(db: Db, o: { repo: string; since: string; id: number; rank: number }): Promise<{ filed: number; ahead: number }> {
  const q = queryDb(db);
  const rows = () => q.k.selectFrom("main.effects").select((eb) => eb.fn.countAll<number>().as("n")).where("kind", "=", "open-issue")
    .where((eb) => eb(eb.fn.coalesce(kx.jsonText(db, "payload", "$.repo"), eb.ref("repo")), "=", o.repo))
    .where((eb) => eb(eb.fn.coalesce(kx.jsonBool(db, "payload", "$.regression"), eb.lit(0)), "=", 0));
  const severity = kx.jsonText(db, "payload", "$.severity");
  const [filed, ahead] = await db.together(() => Promise.all([
    q.get(rows().where("state", "=", "done").where("done_at", ">=", o.since).where(kx.jsonText(db, "result", "$.number"), "is not", null)
      .where(kx.jsonBool(db, "result", "$.commented"), "is", null)),
    q.get(rows().where("state", "=", "pending").where("id", "!=", o.id).where((eb) => {
      const rank = eb.case()
        .when(kx.jsonBool(db, "payload", "$.blocking"), "=", 1).then(eb.lit<number>(0))
        .when(severity, "=", "high").then(eb.lit<number>(0))
        .when(severity, "=", "low").then(eb.lit<number>(2))
        .else(eb.lit<number>(1)).end();
      return eb.or([eb(rank, "<", o.rank), eb.and([eb(rank, "=", o.rank), eb("id", "<", o.id)])]);
    })),
  ]));
  return { filed: Number(filed?.n ?? 0), ahead: Number(ahead?.n ?? 0) };
}

/** Clears what a pending effect says while it waits, keeping its claim. One statement that takes only its row lock. */
export async function clearEffectError(db: Db, id: number): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.updateTable("main.effects").set({ error: null }).where("id", "=", id).where("state", "=", "pending"))));
}

/** Effects that ended failed, newest first (the health list). */
export async function failedEffects(db: Db, limit: number): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.effects").select(["id", "payload", "state", "tries", "next_at", "created_at", "done_at", "error", "result"])
    .where("state", "=", "failed").orderBy("id", "desc").limit(limit));
  return rows.map(rowOf);
}

/** What a retired fork-run approval's result says: GitHub refused it before the app's permissions changed. */
export const RETIRED = "permissions changed";

/**
 * Fork-run approvals GitHub refused for good in `repos`, set aside after the app's permissions changed: their key is freed, so
 * the item core may send the approval again, and the item's facts no longer read them as refused (src/item/facts.ts).
 */
export async function retireRefusedApprovals(db: Db, repos: readonly string[], at: string): Promise<number> {
  if (!repos.length) return 0;
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.effects").set({ effect_key: null, result: JSON.stringify({ retired: RETIRED, at }) })
    .where("kind", "=", "approve-runs").where("state", "=", "failed").where("repo", "in", [...repos])));
  return r.changes;
}

/** Whether an effect row was set aside by retireRefusedApprovals. */
export const retired = (row: { result: unknown }): boolean => (row.result as { retired?: unknown } | null)?.retired === RETIRED;
