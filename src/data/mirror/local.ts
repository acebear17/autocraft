// Write-through after a GitHub write and the sync item writer (M01 mirror-a).
import type { Compilable, Expression, SqlBool } from "kysely";
import type { Db, Param } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "../control/audit.ts";
import { stageInserts } from "../stages/index.ts";
import { withdrawGoneItemCalls } from "../runners/index.ts";
import { advanceOrgHighWater } from "./sync.ts";
import { gateReplaces, gatesFrom, gatesQuery, upsertGates } from "./checks.ts";
import { keepKnownMergeableExpr } from "./fragments.ts";
import { refKey, splitKey } from "./shared.ts";
import type { CommentInsert, GateRead, HashFields, ItemEntry, ItemHashes, LocalPatch, RefKey, SavedItems, SaveItemsOptions } from "./types.ts";

type Kind<K extends LocalPatch["kind"]> = Extract<LocalPatch, { kind: K }>;

/** The last patch of each item: a statement cannot touch one row twice. */
const lastOf = <T extends { repo: string; number: number }>(xs: readonly T[]): T[] => [...new Map(xs.map((x) => [refKey(x.repo, x.number), x])).values()];

/**
 * `UPDATE main.items ... FROM (rows) v WHERE items.(repo, number) = v.(repo, number) AND <more>`, in chunks of 10,000 rows; returns the items matched.
 * Call inside `db.write`.
 */
async function updateItemsFrom(db: Db, rows: Record<string, Param>[], cols: Parameters<typeof kx.valuesTable>[2], set: (eb: kx.AnyEb) => Record<string, Expression<unknown>>, more: (eb: kx.AnyEb) => Expression<SqlBool>[] = () => []): Promise<RefKey[]> {
  const q = queryDb(db);
  const out: RefKey[] = [];
  for (const update of itemUpdates(db, rows, cols, set, more)) {
    const hit = await q.all(update, { label: "mirror.applyLocal" }) as { repo: string; number: number }[];
    for (const r of hit) out.push(refKey(r.repo, r.number));
  }
  return out;
}

/** The statements of updateItemsFrom, each returning the items it matched. */
function itemUpdates(db: Db, rows: Record<string, Param>[], cols: Parameters<typeof kx.valuesTable>[2], set: (eb: kx.AnyEb) => Record<string, Expression<unknown>>, more: (eb: kx.AnyEb) => Expression<SqlBool>[] = () => []): Compilable<unknown>[] {
  const q = queryDb(db);
  return kx.chunks(rows).map((chunk) => {
    const v = kx.valuesTable(db, chunk.map(keyed), keyedCols(cols), "v");
    return (q.k.updateTable("main.items as it") as any).from(v).set(set)
      .where((eb: kx.AnyEb) => eb.and([eb("it.repo", "=", eb.ref("v.k_repo")), eb("it.number", "=", eb.ref("v.k_number")), ...more(eb)]))
      .returning(["repo", "number"]);
  });
}

const ONE = { repo: "text", number: "bigint" } as const;

/** The mirror held the item as it was just before our own write: at `v.before` or later, and before `v.after`. */
const heldBefore = (eb: kx.AnyEb) => [eb("it.updated_at", ">=", eb.ref("v.before")), eb("it.updated_at", "<", eb.ref("v.after"))];
/** Our own write's update time, when the mirror held the item as it was just before the write (LocalPatch `updatedAt`). */
const ownUpdate = (eb: kx.AnyEb) => eb.case().when(eb.and(heldBefore(eb))).then(eb.ref("v.after")).else(eb.ref("it.updated_at")).end();

// The row source names its key columns `k_repo` and `k_number`, so that an unqualified `RETURNING repo, number` means the updated table on both engines.
const keyed = ({ repo, number, ...rest }: Record<string, Param>): Record<string, Param> => ({ k_repo: repo!, k_number: number!, ...rest });
const keyedCols = ({ repo, number, ...rest }: Parameters<typeof kx.valuesTable>[2]) => ({ k_repo: repo!, k_number: number!, ...rest });

/**
 * The one writer for local state after a GitHub write: one `db.write`, one statement per patch kind present (a `comment` patch: its
 * upsert and, for a new comment, the item's count and update time), the audit rows of base changes
 * through `control.addAudit`, the stage rows of label patches (stages stageInserts), and a `diff_facts` delete for a `base` patch
 * without `keepDiff`, and the withdrawal of the queued model calls whose items it merged or closed (runners withdrawGoneItemCalls). Each patch writes only while its guard holds (`merged`, `state`: the item is OPEN; `live`: the PR's head); `changed`
 * lists the items a statement matched. A patch of an item given twice in one kind: the last wins. The items a `state` patch ended
 * and the PRs a `base` patch moved send their item events in the same transaction (src/mirror-events.ts emitLocal). Label and
 * assignee patches alone go out in one message (QueryDb.batch).
 */
export async function applyLocal(db: Db, patches: LocalPatch[]): Promise<{ changed: RefKey[] }> {
  if (!patches.length) return { changed: [] };
  const q = queryDb(db);
  const of = <K extends LocalPatch["kind"]>(k: K): Kind<K>[] => lastOf(patches.filter((p): p is Kind<K> => p.kind === k));
  const merged = of("merged"), state = of("state"), labels = of("labels"), base = of("base"), live = of("live"), assignees = of("assignees"), comments = of("comment");
  // Labels and assignees alone: statements that depend on no read and send no event, so the write goes out in one message.
  if (patches.every((p) => p.kind === "labels" || p.kind === "assignees")) {
    const out = await q.batch(labelWrites(db, labels, assignees));
    return { changed: [...new Set(out.flatMap((r) => r.rows.flatMap((x) => (x.repo === undefined || x.repo === null ? [] : [refKey(String(x.repo), Number(x.number))]))))] };
  }
  return await db.write(async () => {
    const changed = new Set<RefKey>();
    const add = (refs: RefKey[]) => refs.forEach((r) => changed.add(r));
    const open = (eb: kx.AnyEb) => [eb("it.state", "=", "OPEN")];

    const ended: RefKey[] = [];
    const based: { item: { repo: string; number: number }; base: string; head: string }[] = [];
    if (merged.length) ended.push(...await updateItemsFrom(db, merged.map((p) => ({ repo: p.repo, number: p.number, at: p.at })), { ...ONE, at: "text" },
      (eb) => ({ state: eb.val("MERGED"), merged_at: eb.fn.coalesce("it.merged_at", eb.ref("v.at")), closed_at: eb.fn.coalesce("it.closed_at", eb.ref("v.at")) }), open));
    const stated = state.length ? await updateItemsFrom(db, state.map((p) => ({ repo: p.repo, number: p.number, state: p.state, at: p.at ?? null })), { ...ONE, state: "text", at: "text" },
      (eb) => ({ state: eb.ref("v.state"), closed_at: eb.fn.coalesce("it.closed_at", eb.ref("v.at")) }), open) : [];
    ended.push(...stated);
    add(ended);
    // The queued model calls of items that left the pipeline go with them.
    await withdrawGoneItemCalls(db, ended.map(splitKey));
    if (labels.length || assignees.length) {
      const writes = labelWrites(db, labels, assignees);
      for (const w of writes) {
        const hit = await q.all(w, { label: "mirror.applyLocal" }) as { repo?: string; number?: number }[];
        add(hit.flatMap((r) => (r.repo === undefined ? [] : [refKey(r.repo, Number(r.number))])));
      }
    }
    if (comments.length) {
      // The count and the update time move together, from the item as it was just before the write: held before the comment's time,
      // or already at it (the item changed in the same second) while the mirror does not hold the comment yet, which a read made
      // since would have stored with the count that includes it. Before the upsert, which makes the comment held.
      const created = comments.filter((p) => p.created && p.updatedAt);
      if (created.length) add(await updateItemsFrom(db, created.map((p) => ({ repo: p.repo, number: p.number, before: p.updatedAt!.before, after: p.updatedAt!.after, cid: p.comment.id })),
        { ...ONE, before: "text", after: "text", cid: "text" }, (eb) => ({ comments_count: eb("it.comments_count", "+", 1), updated_at: eb.ref("v.after") }),
        (eb) => [eb.or([eb.and(heldBefore(eb)), eb.and([eb("it.updated_at", "=", eb.ref("v.after")), eb.not(eb.exists(kx.schemaEb(eb).selectFrom("main.comments as cc").select(eb.lit(1).as("one")).where("cc.id", "=", eb.ref("v.cid"))))])])]));
      // Our comment as GitHub stored it; the sync's next read of the item finds it unchanged.
      for (const b of kx.batches(comments.map((p) => p.comment))) await q.run(q.k.insertInto("main.comments").values(b as never).onConflict((oc) => oc.column("id").doUpdateSet(kx.excluded(COMMENT_UPSERT))));
    }

    if (base.length) {
      const was = new Map<RefKey, string | null>();
      for (const c of kx.chunks(base)) {
        for (const r of await q.all(q.k.selectFrom("main.items as i").select(["i.repo", "i.number", "i.base_ref"]).where(kx.refIn(db, "i", c.map((p) => [p.repo, p.number] as const))), { label: "mirror.applyLocal" }))
          was.set(refKey(r.repo, r.number), r.base_ref);
      }
      const moved = base.filter((p) => was.has(refKey(p.repo, p.number)) && was.get(refKey(p.repo, p.number)) !== p.baseRef);
      const dropped = base.filter((p) => !p.keepDiff);
      if (dropped.length) {
        for (const c of kx.chunks(dropped)) await q.run(q.k.deleteFrom("main.diff_facts").where(kx.tupleIn(db, ["repo", "number", "head_oid"], c.map((p) => [p.repo, p.number, p.head] as const), ["text", "bigint", "text"])));
      }
      if (moved.length) {
        add(await updateItemsFrom(db, moved.map((p) => ({ repo: p.repo, number: p.number, base: p.baseRef })), { ...ONE, base: "text" }, (eb) => ({ base_ref: eb.ref("v.base") })));
        await addAudit(db, moved.map((p) => ({ login: p.by ?? "merge", action: "base-changed", target: refKey(p.repo, p.number), details: { head: p.head, from: was.get(refKey(p.repo, p.number)) ?? null, base: p.baseRef } })));
      }
      based.push(...moved.map((p) => ({ item: { repo: p.repo, number: p.number }, base: p.baseRef, head: p.head })));
    }

    if (live.length) {
      const rows = live.map((p) => ({ repo: p.repo, number: p.number, head: p.pr.head, state: p.pr.state ?? null, draft: p.pr.draft ? 1 : 0, mergeable: p.pr.mergeable, mcm: p.pr.maintainerCanModify === undefined ? null : p.pr.maintainerCanModify ? 1 : 0, at: p.at }));
      // The planner reads the mirrored value when the checks row is missing or at another head: a conflict seen live must reach it.
      const known = rows.filter((r) => r.mergeable === "CONFLICTING" || r.mergeable === "MERGEABLE");
      if (known.length) add(await updateItemsFrom(db, known, { ...ONE, head: "text", mergeable: "text" }, (eb) => ({ mergeable: eb.ref("v.mergeable") }),
        (eb) => [eb("it.kind", "=", "pr"), eb("it.head_oid", "=", eb.ref("v.head"))]));
      for (const chunk of kx.chunks(rows)) {
        const v = kx.valuesTable(db, chunk.map(keyed), keyedCols({ ...ONE, head: "text", state: "text", draft: "bigint", mergeable: "text", mcm: "bigint", at: "text" }), "v");
        const hit = await q.all((q.k.updateTable("main.pr_checks as pc") as any).from(v).set((eb: kx.AnyEb) => {
          const same = eb("pc.head_oid", "=", eb.ref("v.head"));
          return {
            head_oid: eb.ref("v.head"),
            state: eb.fn.coalesce("v.state", "pc.state"),
            is_draft: eb.ref("v.draft"),
            // A known live value wins; UNKNOWN keeps a known stored value at the same head.
            mergeable: eb.case().when(same).then(eb.case().when(eb("v.mergeable", "in", ["CONFLICTING", "MERGEABLE"])).then(eb.ref("v.mergeable"))
              .else(eb.fn.coalesce(eb.fn("nullif", ["pc.mergeable", eb.val("UNKNOWN")]), eb.ref("v.mergeable"))).end()).else(eb.ref("v.mergeable")).end(),
            maintainer_can_modify: eb.fn.coalesce("v.mcm", "pc.maintainer_can_modify"),
            // The old head's checks say nothing about the new one: pending until the checks sync reads them.
            overall: eb.case().when(same).then(eb.ref("pc.overall")).else(eb.val("pending")).end(),
            checks: eb.case().when(same).then(eb.ref("pc.checks")).else(eb.val("[]")).end(),
            fetched_at: eb.ref("v.at"),
          };
        }).where((eb: kx.AnyEb) => eb.and([eb("pc.repo", "=", eb.ref("v.k_repo")), eb("pc.number", "=", eb.ref("v.k_number"))]))
          .returning(["repo", "number"]), { label: "mirror.applyLocal" }) as { repo: string; number: number }[];
        add(hit.map((r) => refKey(r.repo, r.number)));
      }
    }
    // The item core hears of what a sync would not see as a change any more: a close found by a live read, a base we moved.
    // A merge we made reaches it as the merge mechanics' event.
    const byRef = new Map(state.map((p) => [refKey(p.repo, p.number), p.state] as const));
    const { emitLocal } = await import("../../mirror-events.ts");
    await emitLocal(db, { ended: stated.map((r) => ({ item: splitKey(r), state: byRef.get(r)! })), based });
    return { changed: [...changed] };
  });
}

/** The statements of label and assignee patches: the items' updates (each returning the items it matched) and the label patches' stage rows. */
function labelWrites(db: Db, labels: Kind<"labels">[], assignees: Kind<"assignees">[]): Compilable<unknown>[] {
  const stages = labels.flatMap((p) => (p.stage ? [{ repo: p.repo, number: p.number, stage: "labeled", ...p.stage }] : []));
  return [
    ...(labels.length ? itemUpdates(db, labels.map((p) => ({ repo: p.repo, number: p.number, labels: JSON.stringify(p.labels), before: p.updatedAt?.before ?? null, after: p.updatedAt?.after ?? null })),
      { ...ONE, labels: "text", before: "text", after: "text" }, (eb) => ({ labels: eb.ref("v.labels"), updated_at: ownUpdate(eb) })) : []),
    ...stageInserts(db, stages),
    ...(assignees.length ? itemUpdates(db, assignees.map((p) => ({ repo: p.repo, number: p.number, assignees: JSON.stringify(p.assignees), before: p.updatedAt?.before ?? null, after: p.updatedAt?.after ?? null })),
      { ...ONE, assignees: "text", before: "text", after: "text" }, (eb) => ({ assignees: eb.ref("v.assignees"), updated_at: ownUpdate(eb) })) : []),
  ];
}

/** Items GitHub no longer returns: CLOSED (closed_at kept when set) with an `item-gone` audit row for each item that was still OPEN, their queued model calls withdrawn, and a `closed` item event in the same transaction. Returns the items closed. */
export async function closeGoneItems(db: Db, refs: RefKey[], now: string): Promise<number> {
  if (!refs.length) return 0;
  return await db.write(async () => {
    const closed = await updateItemsFrom(db, lastOf(refs.map(splitKey)).map((r) => ({ repo: r.repo, number: r.number, now })), { ...ONE, now: "text" },
      (eb) => ({ state: eb.val("CLOSED"), closed_at: eb.fn.coalesce("it.closed_at", eb.ref("v.now")) }), (eb) => [eb("it.state", "=", "OPEN")]);
    await addAudit(db, closed.map((target) => ({ login: "sync", action: "item-gone", target, details: { reason: "not found or transferred on GitHub; marked CLOSED" }, at: now })));
    await withdrawGoneItemCalls(db, closed.map(splitKey));
    const { emitLocal } = await import("../../mirror-events.ts");
    await emitLocal(db, { ended: closed.map((r) => ({ item: splitKey(r), state: "CLOSED" as const })) });
    return closed.length;
  });
}

const ITEM_COLUMNS: readonly string[] = kx.cols("main.items").filter((c) => c !== "jev_failed_hash");
const COMMENT_COLUMNS: readonly string[] = kx.cols("main.comments");
const COMMENT_UPSERT = ["repo", "number", "kind", "author", "created_at", "body", "review_state", "commit_oid", "counted", "author_association", "mentions_pipeline", "url"] as const;
const ITEM_UPSERT = ITEM_COLUMNS.filter((c) => c !== "repo" && c !== "number" && c !== "mergeable" && c !== "text_refs");

/** A stored value as compared with one about to be written: numbers and text by their text, null and undefined as null. */
const same = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null) || (a != null && b != null && String(a) === String(b));

/**
 * The sync writer: one `db.write`; per chunk of 500 entries one read of the stored rows, read times and writer opinions given, then one of the comments
 * of the changed items written with theirs, then an upsert of the changed items, the text refs of changed pull requests, the comments
 * that changed or left (an identical comment writes nothing), the writer opinions that replace the stored ones (gateReplaces), and
 * `item_reads`. The org high water is advanced last, in the same transaction, so what the sync records commits with the items or not at
 * all. An item given twice keeps its last entry. A read never replaces what a later-started read stored; a row equal to the stored
 * one writes nothing unless `force` (the call's or the entry's). The queued model calls of items the write moves from open to merged
 * or closed are withdrawn in the same transaction (runners withdrawGoneItemCalls). It reads no row of another item: the logins it saw with an account id are
 * returned for bindAuthors, after the commit. Returns what it changed (SavedItems).
 */
export async function saveItems(db: Db, entries: ItemEntry[], o: SaveItemsOptions): Promise<SavedItems> {
  const page = [...new Map(entries.map((e) => [refKey(e.repo, e.row.number), e])).values()];
  const reads = new Map((o.gates ?? []).map((g) => [refKey(g.repo, g.number), g]));
  const empty = (): SavedItems => ({ stored: 0, before: new Map(), after: new Map(), comments: new Map(), gates: new Map(), authors: new Map() });
  if (!page.length && o.advanceOrgHighWater === undefined) return empty();
  const q = queryDb(db);
  const readAt = (e: ItemEntry): string => e.readAt ?? o.readAt;
  const ref = (e: ItemEntry): RefKey => refKey(e.repo, e.row.number);
  const refsOf = (xs: readonly ItemEntry[]) => xs.map((x) => [x.repo, x.row.number] as const);
  // A write whose result nothing reads goes with the transaction's next message in a pipelined write (WriteOptions.pipeline).
  const send = async (w: Compilable<unknown>): Promise<void> => { if (q.defers()) await q.defer(w); else await q.run(w); };
  return await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    const out = empty();
    // Items this write moves from open to merged or closed: their queued model calls are withdrawn with it.
    const ended: { repo: string; number: number }[] = [];
    for (const chunk of kx.batches(page)) {
      const given = chunk.filter((e) => reads.has(ref(e)));
      const [rows, gates] = await db.together(() => allOf([
        q.all((q.k.selectFrom("main.items as i").leftJoin("main.item_reads as r", (j) => j.onRef("r.repo", "=", "i.repo").onRef("r.number", "=", "i.number"))
          .select([...ITEM_COLUMNS.map((c) => `i.${c}`), "r.synced_at as read_synced_at"] as never) as any)
          .where(kx.tupleIn(db, ["i.repo", "i.number"], refsOf(chunk), ["text", "bigint"])), { label: "mirror.saveItems" }) as Promise<Record<string, unknown>[]>,
        given.length ? q.all(gatesQuery(db, given.map((e) => ({ repo: e.repo, number: e.row.number }))), { label: "mirror.saveItems" }) : Promise.resolve([]),
      ] as const));
      const old = new Map(rows.map((r) => [refKey(String(r.repo), Number(r.number)), r]));
      const current = chunk.filter((e) => {
        const last = old.get(ref(e))?.read_synced_at;
        return typeof last !== "string" || !(Date.parse(last) > Date.parse(readAt(e)));
      });
      const changed = o.force ? current : current.filter((e) => {
        if (e.force) return true;
        const s = old.get(ref(e));
        return !s || !ITEM_COLUMNS.every((c) => same(s[c], (e.row as Record<string, unknown>)[c]));
      });
      // The stored comments of the changed items written with theirs only: the rest of the page's are not read.
      const withComments = changed.filter((e) => e.detail === "full");
      const stored = withComments.length ? await q.all(q.k.selectFrom("main.comments").select(COMMENT_COLUMNS as never)
        .where(kx.tupleIn(db, ["repo", "number"], refsOf(withComments), ["text", "bigint"])), { label: "mirror.saveItems" }) as Record<string, unknown>[] : [];
      const written = new Map<RefKey, string | null>();
      if (changed.length) {
        // The stored mergeable comes back: a known value at the same head is kept over an unknown one (keepKnownMergeableExpr).
        const back = await q.all(q.k.insertInto("main.items").values(changed.map((e) => Object.fromEntries(ITEM_COLUMNS.map((c) => [c, (e.row as Record<string, unknown>)[c] ?? null])) as never))
          .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet((eb) => ({ ...kx.excluded(ITEM_UPSERT)(eb), mergeable: keepKnownMergeableExpr(eb, "items") })))
          .returning(["repo", "number", "mergeable"]), { label: "mirror.saveItems" }) as { repo: string; number: number; mergeable: string | null }[];
        for (const r of back) written.set(refKey(r.repo, Number(r.number)), r.mergeable);
        out.stored += changed.length;
        for (const e of changed) if (old.get(ref(e))?.state === "OPEN" && e.row.state !== "OPEN") ended.push({ repo: e.repo, number: e.row.number });
        // After the upsert, which keeps the stored refs but clears them where the text changed (schema trigger items_text_refs_stale).
        const refs = changed.filter((e) => {
          const s = old.get(ref(e));
          return e.kind === "pr" && s && (s.title !== e.row.title || s.body !== e.row.body || (s.text_refs ?? null) !== (e.row.text_refs ?? null));
        }).map((e) => ({ repo: e.repo, number: e.row.number, text_refs: e.row.text_refs ?? null }));
        await kx.updateFrom(db, "main.items", ["repo", "number"], refs, ["text_refs"]);
      }
      for (const e of chunk) {
        const s = old.get(ref(e));
        if (s) out.before.set(ref(e), s);
        const m = written.get(ref(e));
        const after = written.has(ref(e)) ? { ...Object.fromEntries(ITEM_COLUMNS.map((c) => [c, (e.row as Record<string, unknown>)[c] ?? null])), mergeable: m } : s;
        if (after) out.after.set(ref(e), after);
      }
      // Unchanged rows too: a binding that failed after an earlier write's commit is made by the next read.
      for (const { row } of current) if (typeof row.author === "string" && typeof row.author_id === "number" && !out.authors.has(row.author)) out.authors.set(row.author, row.author_id);
      // The comments of items written with them: those the read no longer lists go, new and changed ones are written.
      const byItem = new Map<RefKey, Record<string, unknown>[]>();
      for (const c of stored) (byItem.get(refKey(String(c.repo), Number(c.number))) ?? byItem.set(refKey(String(c.repo), Number(c.number)), []).get(refKey(String(c.repo), Number(c.number)))!).push(c);
      const gone: (readonly [string, number, string])[] = [];
      const upserts = new Map<string, CommentInsert>();
      for (const e of withComments) {
        const had = byItem.get(ref(e)) ?? [];
        const now = [...new Map(e.comments.map((c) => [c.id, c])).values()];
        const ids = new Set(now.map((c) => c.id));
        for (const c of had) if (!ids.has(String(c.id))) gone.push([e.repo, e.row.number, String(c.id)]);
        const hadById = new Map(had.map((c) => [String(c.id), c]));
        for (const c of now) {
          const s = hadById.get(c.id);
          if (!s || !COMMENT_COLUMNS.every((col) => same(s[col], (c as Record<string, unknown>)[col]))) upserts.set(c.id, c);
        }
        out.comments.set(ref(e), { before: had.map((c) => String(c.id)), after: now.map((c) => ({ id: c.id, author: c.author ?? null, created_at: c.created_at ?? null })) });
      }
      for (const part of kx.batches(gone)) await send(q.k.deleteFrom("main.comments").where(kx.tupleIn(db, ["repo", "number", "id"], part, ["text", "bigint", "text"])));
      for (const b of kx.batches([...upserts.values()])) await send(q.k.insertInto("main.comments").values(b as never).onConflict((oc) => oc.column("id").doUpdateSet(kx.excluded(COMMENT_UPSERT))));
      // The writer opinions that replace the stored reading; the others leave it.
      const held = gatesFrom(gates);
      const replace: GateRead[] = [];
      for (const e of given) {
        const read = reads.get(ref(e))!, was = held.get(ref(e)) ?? null;
        const next = gateReplaces(was, read);
        if (next) replace.push(read);
        out.gates.set(ref(e), { before: was, after: next ? { ...read, failures: 0, failed_at: null } : was });
      }
      if (replace.length) await upsertGates(db, replace);
      if (current.length) {
        await send(q.k.insertInto("main.item_reads").values(current.map((e) => ({ repo: e.repo, number: e.row.number, synced_at: readAt(e) })))
          .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["synced_at"]))
            .where((eb) => eb(eb.fn<number>("julianday", [eb.ref("excluded.synced_at")]), ">=", eb.fn<number>("julianday", [eb.ref("main.item_reads.synced_at")])))));
      }
    }
    if (o.advanceOrgHighWater !== undefined) await advanceOrgHighWater(db, o.advanceOrgHighWater);
    await withdrawGoneItemCalls(db, ended);
    return out;
  });
}

/** Awaits every promise before it fails with the first error, so no statement of a wave is left running past its transaction. */
async function allOf<T extends readonly unknown[]>(ps: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(ps);
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

/**
 * Binds logins the sync saw with an account id to that id (saveItems' `authors`), after the items are stored. The account seen
 * under a login owns its id-less history for the whitelist; a later account with the same login does not inherit it. A login with
 * merged or closed PRs mirrored without an id is left to the backfill, which binds the author of that history. That history is
 * other items' rows, so the binding is a write of its own, made only for logins no binding names yet.
 */
export async function bindAuthors(db: Db, ids: ReadonlyMap<string, number>): Promise<void> {
  if (!ids.size) return;
  const q = queryDb(db);
  const boundOf = (logins: readonly string[]) => q.all(q.k.selectFrom("main.author_ids").select("login").where(kx.inList(db, "login", [...logins])), { label: "mirror.bindAuthors" });
  const bound = new Set((await boundOf([...ids.keys()])).map((r) => r.login));
  const open = [...ids.keys()].filter((l) => !bound.has(l));
  if (!open.length) return;
  await db.write(async () => {
    const [idless, again] = await db.together(() => allOf([
      q.all(q.k.selectFrom("main.items").select("author").distinct().where(kx.inList(db, "author", open))
        .where("kind", "=", "pr").where("state", "in", ["MERGED", "CLOSED"]).where("author_id", "is", null), { label: "mirror.bindAuthors" }),
      boundOf(open),
    ] as const));
    const skip = new Set([...idless.map((r) => r.author), ...again.map((r) => r.login)]);
    const bind = open.filter((l) => !skip.has(l)).map((login) => ({ login, id: ids.get(login)! }));
    for (const b of kx.batches(bind)) await q.run(q.k.insertInto("main.author_ids").values(b).onConflict((oc) => oc.doNothing()));
  });
}

const FILL_BATCH = 2000;

/**
 * Fills the embed hash of items that have none, and the class hash of open items whose class scheme is not `o.scheme`, in batches of 2,000 (a read
 * and one `updateFrom` per batch, in a write transaction each). The hash function is passed in so the module imports no classifier code; `o.around`
 * wraps the write of a batch (the planner's bulk-write mark for a large batch). Returns the rows written.
 */
export async function fillItemHashes(db: Db, hash: (row: HashFields) => ItemHashes, o: { scheme: string; batch?: number; around?: (source: "embed-hashes" | "class-hashes", rows: number, write: () => Promise<void>) => Promise<void> }): Promise<number> {
  const q = queryDb(db);
  const size = o.batch ?? FILL_BATCH;
  const cols = ["repo", "number", "kind", "title", "body", "additions", "deletions", "changed_files", "author_association"] as const;
  const pass = async (source: "embed-hashes" | "class-hashes"): Promise<number> => {
    let total = 0;
    for (;;) {
      const rows = await q.all(q.k.selectFrom("main.items").select(cols)
        .$if(source === "embed-hashes", (b) => b.where("embed_hash", "is", null))
        .$if(source === "class-hashes", (b) => b.where("state", "=", "OPEN").where("class_scheme", "is distinct from", o.scheme))
        .orderBy("repo").orderBy("number").limit(size), { label: "mirror.fillItemHashes" });
      const set = rows.flatMap((r): Record<string, Param>[] => {
        const h = hash(r);
        const value = source === "embed-hashes" ? h.embed_hash : h.class_hash;
        if (value === null) return [];
        return [source === "embed-hashes" ? { repo: r.repo, number: r.number, embed_hash: value } : { repo: r.repo, number: r.number, class_hash: value, class_scheme: o.scheme }];
      });
      // A hash function that gives nothing for a row leaves it unfilled: stop instead of reading it again.
      if (!set.length) return total;
      await db.write(async () => {
        const write = async (): Promise<void> => { await kx.updateFrom(db, "main.items", ["repo", "number"], set, source === "embed-hashes" ? ["embed_hash"] : ["class_hash", "class_scheme"]); };
        if (o.around) await o.around(source, set.length, write); else await write();
      });
      total += set.length;
      if (rows.length < size) return total;
    }
  };
  return (await pass("embed-hashes")) + (await pass("class-hashes"));
}
