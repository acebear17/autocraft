// Reads and writes of the core's item tables (design 8.1): item_state, questions, item_events and effects, on SQLite and
// Postgres. Rows come back as the contract's types; JSON columns are parsed here and nowhere else. T1.2.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { noteUnits } from "../../db/path-meter.ts";
import { freshConfig, SETTINGS } from "../control/index.ts";
import {
  INFRA_RECHECK_MS, UPSTREAM_POLL_MS, type AfterReview, type By, type Carry, type CarriedFrom, type Cause, type HeadLeft, type EventKind, type EventLine, type FailingTest, type Ignored, type ItemKey, type ItemKind, type ItemRow, type MergeQueued,
  type MergeRefused, type MergeStarted, type Parked, type Part, type UpdateFirst, type DroppedWork, type Question, type QuestionKind, type QuestionOption, type RecheckKey,
  type State, type Via, type Wait,
} from "../../item/contract.ts";
import type { Effect, EffectRow } from "../../effects/contract.ts";
import type { Command } from "../../commands/contract.ts";
import type { FindingClass, TaskSpec } from "../../task/contract.ts";

export { ciMedianMsOf, ciTimesMsOf, medianMs, p95Ms } from "./ci-duration.ts";
export { ciReadRows, type CiReadRow } from "./ci-read.ts";
export { CONTEXT_PARTS, readFactsContext, type ContextPart, type ContextRows, type ExtraRead, type PartRead } from "./facts-context.ts";
export { addFactsRows, emptyFactsRows, factsColumns, FACTS_CHUNK, loadFactsRows, type FactsRows } from "./facts-query.ts";
/** A query another statement reads as one of its columns (kx.readColumns, readFactsContext `carry`). */
export type { ColumnRead } from "../../db/kx.ts";
export { emptyRound, loadFactsRound, roundAsks, type RoundAsks, type RoundRows } from "./facts-round.ts";
export { addInbox, claimDueInbox, findInbox, inboxDue, inboxTries, releaseFailedInbox, releaseInbox, removeInbox, removeInboxEvent, removeInboxMany, resumeInbox, retryInbox, stuckInbox, type InboxRow, type StuckInbox } from "./inbox.ts";
export { addNotes, forgetReplyAuthor, loadMessage, markNotesRead, noteAudience, noteParticipants, unreadNotes, unrepliedMessages, withWriteAccess, type NoteRow } from "./notes.ts";

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};
const json = (v: unknown): string => JSON.stringify(v);
const jsonOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));
const keyOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

// ---- item_state

type StateDbRow = {
  repo: string; number: number | string; kind: string; state: string; goal: string | null; full_review: number | string; after_review: string | null;
  started_by: string | null; started_at: string | null; started_via: string | null; started_head: string | null;
  approved_by: string | null; approved_at: string | null; approved_via: string | null; approved_head: string | null;
  accepted_head: string | null; seen_head: string | null; weight: number | string; weight_auto?: number | string; weight_given?: number | string; parts: string;
  author_ask_by: string | null; author_ask_at: string | null; author_ask_via: string | null; author_ask_text: string | null;
  requests: string; merge_head: string | null; merge_mode: string | null; merge_queued_at: string | null;
  merge_started_head: string | null; merge_started_at: string | null; merge_started_call: string | null; merge_refused: string | null; merge_held: string | null; update_first: string | null; dropped_work: string | null;
  tries_since: string | null; wait_kind: string | null; wait_ref: string | null; wait_since: string | null; wait_until: string | null;
  wait_detail: string | null; parked_kind: string | null; parked_by: string | null; parked_at: string | null;
  pr_number: number | string | null; red_main: string | null; ignored: string | null; after_items?: string | null; carry: string | null; carried_from: string | null; head_left?: string | null; merge_paused?: string | null; review_asked_at?: string | null; version: number | string; updated_at: string;
};

/** ItemRow.after as stored: absent when it names nothing. */
const afterOf = (text: string | null | undefined): { after?: ItemKey[] } => {
  const after = parse<ItemKey[]>(text ?? null, []);
  return after.length ? { after } : {};
};

const by = (login: string | null, at: string | null, via: string | null, head?: string | null): By | null =>
  login === null || at === null ? null : { login, at, via: (via ?? "github") as Via, ...(head ? { head } : {}) };

function itemRowOf(r: StateDbRow): ItemRow {
  const queued: MergeQueued | null = r.merge_head === null ? null : { head: r.merge_head, at: r.merge_queued_at as string };
  const started: MergeStarted | null = r.merge_started_head === null ? null
    : { head: r.merge_started_head, at: r.merge_started_at as string, call: parse(r.merge_started_call, null as never) };
  const wait = r.wait_kind === null ? null : ({
    kind: r.wait_kind, ref: r.wait_ref, since: r.wait_since, detail: parse(r.wait_detail, {}), ...(r.wait_until === null ? {} : { until: r.wait_until }),
  } as Wait);
  const parked: Parked | null = r.parked_kind === null ? null : { kind: r.parked_kind as Parked["kind"], by: r.parked_by as string, at: r.parked_at as string };
  const askBy = by(r.author_ask_by, r.author_ask_at, r.author_ask_via);
  return {
    item: { repo: r.repo, number: Number(r.number) },
    kind: r.kind as ItemKind,
    state: r.state as State,
    goal: r.goal as ItemRow["goal"],
    fullReview: Number(r.full_review) === 1,
    afterReview: (r.after_review ?? null) as AfterReview | null,
    started: by(r.started_by, r.started_at, r.started_via, r.started_head),
    approved: by(r.approved_by, r.approved_at, r.approved_via, r.approved_head),
    acceptedHead: r.accepted_head,
    seenHead: r.seen_head,
    weight: Number(r.weight),
    weightAuto: Number(r.weight_auto ?? 0) === 1,
    weightGiven: Number(r.weight_given ?? 0) === 1,
    parts: parse<Part[]>(r.parts, []),
    authorAsk: askBy === null ? null : { by: askBy, at: r.author_ask_at as string, ...(r.author_ask_text === null ? {} : { text: r.author_ask_text }) },
    requests: parse<TaskSpec[]>(r.requests, []),
    mergeQueued: queued,
    mergePaused: parse<MergeQueued | null>(r.merge_paused ?? null, null),
    mergeStarted: started,
    mergeRefused: parse<MergeRefused | null>(r.merge_refused, null),
    updateFirst: parse<UpdateFirst | null>(r.update_first, null),
    droppedWork: parse<DroppedWork[] | null>(r.dropped_work, null),
    triesSince: r.tries_since,
    wait,
    parked,
    prNumber: r.pr_number === null ? null : Number(r.pr_number),
    redMain: parse<FailingTest[] | null>(r.red_main, null),
    ignored: parse<Ignored[]>(r.ignored, []),
    ...afterOf(r.after_items),
    carry: parse<Carry | null>(r.carry ?? null, null),
    carriedFrom: parse<CarriedFrom | null>(r.carried_from ?? null, null),
    headLeft: parse<HeadLeft | null>(r.head_left ?? null, null),
    reviewAskedAt: r.review_asked_at ?? null,
    version: Number(r.version),
    updatedAt: r.updated_at,
  };
}

/** The columns of a row, as written (version excluded: the writer sets it). */
function stateCols(row: ItemRow) {
  const w = row.wait as (Wait & { until?: string }) | null;
  return {
    kind: row.kind, state: row.state, goal: row.goal, full_review: row.fullReview ? 1 : 0, after_review: row.afterReview,
    started_by: row.started?.login ?? null, started_at: row.started?.at ?? null, started_via: row.started?.via ?? null, started_head: row.started?.head ?? null,
    approved_by: row.approved?.login ?? null, approved_at: row.approved?.at ?? null, approved_via: row.approved?.via ?? null, approved_head: row.approved?.head ?? null,
    accepted_head: row.acceptedHead, seen_head: row.seenHead, weight: row.weight, weight_auto: row.weightAuto ? 1 : 0, weight_given: row.weightGiven ? 1 : 0, parts: json(row.parts),
    author_ask_by: row.authorAsk?.by.login ?? null, author_ask_at: row.authorAsk?.at ?? null, author_ask_via: row.authorAsk?.by.via ?? null,
    author_ask_text: row.authorAsk?.text ?? null,
    requests: json(row.requests),
    // merge_mode and merge_held stay until their columns are dropped: every queued merge goes through the train.
    merge_head: row.mergeQueued?.head ?? null, merge_mode: row.mergeQueued ? "batch" : null, merge_queued_at: row.mergeQueued?.at ?? null,
    merge_paused: jsonOrNull(row.mergePaused ?? null),
    merge_started_head: row.mergeStarted?.head ?? null, merge_started_at: row.mergeStarted?.at ?? null,
    merge_started_call: row.mergeStarted ? json(row.mergeStarted.call) : null,
    merge_refused: jsonOrNull(row.mergeRefused),
    merge_held: null,
    update_first: jsonOrNull(row.updateFirst ?? null),
    dropped_work: row.droppedWork?.length ? json(row.droppedWork) : null,
    tries_since: row.triesSince,
    wait_kind: w?.kind ?? null, wait_ref: w?.ref ?? null, wait_since: w?.since ?? null, wait_until: w?.until ?? null,
    wait_detail: w ? json(w.detail) : null,
    parked_kind: row.parked?.kind ?? null, parked_by: row.parked?.by ?? null, parked_at: row.parked?.at ?? null,
    pr_number: row.prNumber, red_main: jsonOrNull(row.redMain), ignored: json(row.ignored), after_items: json(row.after ?? []), carry: jsonOrNull(row.carry), carried_from: jsonOrNull(row.carriedFrom ?? null), head_left: jsonOrNull(row.headLeft ?? null), review_asked_at: row.reviewAskedAt ?? null, updated_at: row.updatedAt,
  };
}

const STATE_COLS = kx.cols("item_state");

export async function loadItemRow(db: Db, item: ItemKey): Promise<ItemRow | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_state").select(STATE_COLS).where("repo", "=", item.repo).where("number", "=", item.number));
  return r ? itemRowOf(r as StateDbRow) : null;
}

/** The repo's rows in the merge queue (merge_head set), unordered: `queueOf` (src/merge/adapter.ts) ranks them. */
export async function mergeQueueRows(db: Db, repo: string): Promise<ItemRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(STATE_COLS).where("repo", "=", repo).where("merge_head", "is not", null));
  return rows.map((r) => itemRowOf(r as StateDbRow));
}

/**
 * The repo's rows held out of the merge queue only by a merge pause or unread pins (merge_paused set, ItemRow.mergePaused), as each
 * PR number with the head it was queued at: the merge pass keeps them in their cars.
 */
export async function mergePausedRows(db: Db, repo: string): Promise<Map<number, string>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["number", "merge_paused"]).where("repo", "=", repo).where("merge_paused", "is not", null));
  const out = new Map<number, string>();
  for (const r of rows) {
    const p = parse<MergeQueued | null>(r.merge_paused as string | null, null);
    if (p) out.set(Number(r.number), p.head);
  }
  return out;
}

/** The repos with rows in the merge queue (merge_head set, index item_state_queue). */
export async function mergeQueueRepos(db: Db): Promise<string[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("item_state").select("repo").distinct().where("merge_head", "is not", null))).map((r) => r.repo as string);
}

/** The issue whose implementation PR is `pr` (the item_state row with that pr_number; of two, the lowest number, as issuesOfPrs), or null. */
export async function issueOfPr(db: Db, pr: ItemKey): Promise<ItemKey | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_state").select(["repo", "number"]).where("repo", "=", pr.repo).where("pr_number", "=", pr.number).where("kind", "=", "issue").orderBy("number").limit(1));
  return r ? { repo: r.repo as string, number: Number(r.number) } : null;
}

/**
 * The issue whose implementation PR each of `prs` is (issueOfPr), by the PR's `repo#number`; a PR no issue names is absent. Of
 * two issues that name one PR the lowest number is kept. 1 statement per chunk.
 */
export async function issuesOfPrs(db: Db, prs: readonly ItemKey[]): Promise<Map<string, ItemKey>> {
  const out = new Map<string, ItemKey>();
  if (!prs.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(prs.map((p): [string, number] => [p.repo, p.number]))) {
    // The repo list keeps SQLite's lookup to the PRs' repos; the pair list alone lets it walk every tracked repo's rows.
    const repos = [...new Set(part.map(([repo]) => repo))];
    const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "number", "pr_number"]).where("kind", "=", "issue").where("repo", "in", repos)
      .where(kx.tupleIn(db, ["repo", "pr_number"], part, ["text", "bigint"])).orderBy("number"));
    for (const r of rows) {
      const pr = keyOf({ repo: r.repo as string, number: Number(r.pr_number) });
      if (!out.has(pr)) out.set(pr, { repo: r.repo as string, number: Number(r.number) });
    }
  }
  return out;
}

/** The item rows of `pairs` (loadItemRows' statement). */
export const itemRowsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) => queryDb(db).k.selectFrom("item_state").select(STATE_COLS).where(kx.refIn(db, "item_state", pairs));

/** Adds the rows of itemRowsQuery to `out`, by `repo#number`. */
export function itemRowsFrom(rows: readonly unknown[], out = new Map<string, ItemRow>()): Map<string, ItemRow> {
  for (const r of rows) {
    const row = itemRowOf(r as StateDbRow);
    out.set(keyOf(row.item), row);
  }
  return out;
}

export async function loadItemRows(db: Db, items: ItemKey[]): Promise<Map<string, ItemRow>> {
  const out = new Map<string, ItemRow>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) itemRowsFrom(await q.all(itemRowsQuery(db, part)), out);
  return out;
}

/**
 * Takes the row's lock for the rest of the write transaction (Postgres: SELECT … FOR UPDATE; SQLite: the writer lock). In a
 * read snapshot (a re-check's read-only run, src/item/reduce.ts) it reads the row as the snapshot holds it.
 */
export async function lockItemRow(db: Db, item: ItemKey): Promise<ItemRow | null> {
  const q = queryDb(db);
  const sel = q.k.selectFrom("item_state").select(STATE_COLS).where("repo", "=", item.repo).where("number", "=", item.number);
  const r = await q.get(db.dialect === "postgres" && !db.inTransaction("read") ? sel.forUpdate() : sel);
  return r ? itemRowOf(r as StateDbRow) : null;
}

/**
 * What lockItemRowApplied read with the row. `applied`: the keys of `eventKeys` applied to the item (eventApplied). With `live`,
 * also what decides whether facts read before the lock still hold: the item's live tasks as `<id>:<state>` in id order, and its
 * open question's id (null: none).
 */
export type LockedRow = { row: ItemRow | null; applied: ReadonlySet<string>; live?: string; question?: number | null };

/**
 * lockItemRow and which of the events under `eventKeys` were applied to the item (eventApplied), in one statement; with `live`
 * (a step that reuses facts read before its lock), the item's live tasks and open question too (LockedRow). `applied` is empty
 * without keys, and when the item has no row (the caller reads it again once it made the row).
 */
export async function lockItemRowApplied(db: Db, item: ItemKey, eventKeys: readonly string[], o: { live?: boolean } = {}): Promise<LockedRow> {
  const q = queryDb(db);
  const keys = [...new Set(eventKeys)];
  // The row is `st`: kx.jsonRows names its own row set `s`.
  const sel = q.k.selectFrom("item_state as st").select(STATE_COLS.map((c) => `st.${c}` as const))
    .select((eb) => kx.jsonRows(db, eb.selectFrom("item_events as e").select("e.event_key")
      .whereRef("e.repo", "=", "st.repo").whereRef("e.number", "=", "st.number").where(kx.inList(db, "e.event_key", keys)).orderBy("e.event_key")).as("applied"))
    .$if(o.live === true, (b) => b
      .select((eb) => kx.jsonRows(db, eb.selectFrom("tasks as t").select(["t.id", "t.state"]).whereRef("t.repo", "=", "st.repo").whereRef("t.number", "=", "st.number")
        .where("t.state", "in", ["queued", "running"]).orderBy("t.id")).as("live"))
      .select((eb) => eb.selectFrom("questions as qn").select("qn.id").whereRef("qn.repo", "=", "st.repo").whereRef("qn.number", "=", "st.number")
        .where("qn.state", "=", "open").orderBy("qn.id").limit(1).as("question")))
    .where("st.repo", "=", item.repo).where("st.number", "=", item.number);
  const r = (await q.get(db.dialect === "postgres" && !db.inTransaction("read") ? sel.forUpdate("st") : sel)) as (StateDbRow & { applied: string | null; live?: string | null; question?: number | string | null }) | undefined;
  if (!r) return { row: null, applied: new Set() };
  const applied = new Set(kx.parseJsonRows<{ event_key: string }>(r.applied).map((x) => x.event_key));
  return {
    row: itemRowOf(r), applied,
    ...(o.live ? { live: liveSignature(kx.parseJsonRows<{ id: number | string; state: string }>(r.live ?? null)), question: r.question === null || r.question === undefined ? null : Number(r.question) } : {}),
  };
}

/**
 * lockItemRowApplied with `live` for a set of items in one statement (the reducer's round, src/item/batch.ts): each item's row,
 * locked on Postgres in (repo, number) order inside a write, the keys of its own `keys` applied to it, its live tasks and open
 * question. Items without a row are absent. Keyed by `<repo>#<number>`.
 */
export async function lockItemRowsApplied(db: Db, items: readonly { item: ItemKey; keys: readonly string[] }[]): Promise<Map<string, LockedRow>> {
  const out = new Map<string, LockedRow>();
  if (!items.length) return out;
  const q = queryDb(db);
  const keys = [...new Set(items.flatMap((x) => x.keys))];
  const wanted = new Map(items.map((x) => [`${x.item.repo}#${x.item.number}`, new Set(x.keys)]));
  for (const part of kx.chunks(items.map((x): [string, number] => [x.item.repo, x.item.number]))) {
    const sel = q.k.selectFrom("item_state as st").select(STATE_COLS.map((c) => `st.${c}` as const))
      .select((eb) => kx.jsonRows(db, eb.selectFrom("item_events as e").select("e.event_key")
        .whereRef("e.repo", "=", "st.repo").whereRef("e.number", "=", "st.number").where(kx.inList(db, "e.event_key", keys)).orderBy("e.event_key")).as("applied"))
      .select((eb) => kx.jsonRows(db, eb.selectFrom("tasks as t").select(["t.id", "t.state"]).whereRef("t.repo", "=", "st.repo").whereRef("t.number", "=", "st.number")
        .where("t.state", "in", ["queued", "running"]).orderBy("t.id")).as("live"))
      .select((eb) => eb.selectFrom("questions as qn").select("qn.id").whereRef("qn.repo", "=", "st.repo").whereRef("qn.number", "=", "st.number")
        .where("qn.state", "=", "open").orderBy("qn.id").limit(1).as("question"))
      .where(kx.tupleIn(db, ["st.repo", "st.number"], part, ["text", "bigint"])).orderBy("st.repo").orderBy("st.number");
    // On Postgres the rows are locked by a statement of their own first: a READ COMMITTED statement that waits for a row lock
    // reads the locked row as it is after the wait, but its subqueries (the tasks, the question, the events) as they were when it
    // started. The read after the locks starts later and sees what the lock's holder committed.
    if (db.dialect === "postgres" && db.inTransaction("write")) {
      await q.all(q.k.selectFrom("item_state as st").select(["st.repo", "st.number"]).where(kx.tupleIn(db, ["st.repo", "st.number"], part, ["text", "bigint"]))
        .orderBy("st.repo").orderBy("st.number").forUpdate("st"));
    }
    const rows = (await q.all(sel)) as (StateDbRow & { applied: string | null; live: string | null; question: number | string | null })[];
    for (const r of rows) {
      const row = itemRowOf(r);
      const id = `${row.item.repo}#${row.item.number}`;
      const own = wanted.get(id) ?? new Set<string>();
      out.set(id, {
        row, applied: new Set(kx.parseJsonRows<{ event_key: string }>(r.applied).map((x) => x.event_key).filter((k) => own.has(k))),
        live: liveSignature(kx.parseJsonRows<{ id: number | string; state: string }>(r.live)), question: r.question === null ? null : Number(r.question),
      });
    }
  }
  return out;
}

/**
 * The guard of a round's write on Postgres (src/item/batch.ts), deferred in its pipelined transaction (defers() must hold): locks
 * each item's row, in (repo, number) order, and checks that its version, live tasks (LockedRow.live) and open question are those
 * the round's load read, and that none of its event keys was applied since. Any item that differs fails the statement, and with
 * it the transaction, which Db.write then runs again without the pipeline (where the round reads the rows with
 * lockItemRowsApplied instead).
 */
export async function guardItemRows(db: Db, rows: readonly { item: ItemKey; version: number; live: string; question: number | null; keys: readonly string[] }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  if (!q.defers()) throw new Error("guardItemRows outside a pipelined write");
  const k = q.k as any;
  const v = kx.valuesTable(db, [...rows].sort((a, b) => a.item.repo.localeCompare(b.item.repo) || a.item.number - b.item.number)
    .map((r) => ({ r: r.item.repo, n: r.item.number, ver: r.version, live: r.live, qid: r.question, keys: JSON.stringify(r.keys) })),
    { r: "text", n: "bigint", ver: "bigint", live: "text", qid: "bigint", keys: "text" }, "v");
  // Two statements, sent in turn in the write's message: the locks, then the check. A READ COMMITTED statement that waits for a
  // row lock reads the locked row as it is after the wait, but its subqueries as they were when it started; the check starts
  // after the locks were taken, so it sees the tasks, question and events their holder committed meanwhile.
  await q.defer(k.selectFrom("item_state as st").innerJoin(v, (j: any) => j.onRef("v.r", "=", "st.repo").onRef("v.n", "=", "st.number"))
    .select(["st.repo", "st.number"]).orderBy("st.repo").orderBy("st.number").forUpdate("st"));
  const held = k.selectFrom("item_state as st").innerJoin(v, (j: any) => j.onRef("v.r", "=", "st.repo").onRef("v.n", "=", "st.number"))
    .select(["st.repo", "st.number"]).whereRef("st.version", "=", "v.ver")
    .where((eb: any) => eb(eb.fn.coalesce(eb.selectFrom("tasks as t").select(kx.groupConcat(db, kx.concat(kx.concat("t.id", kx.literal(":")), "t.state"), ",", "t.id").as("s"))
      .whereRef("t.repo", "=", "st.repo").whereRef("t.number", "=", "st.number").where(kx.literalIn("t.state", ["queued", "running"])), eb.val("")), "=", eb.ref("v.live")))
    .where((eb: any) => eb(eb.selectFrom("questions as qn").select("qn.id").whereRef("qn.repo", "=", "st.repo").whereRef("qn.number", "=", "st.number")
      .where("qn.state", "=", "open").orderBy("qn.id").limit(1), "is not distinct from", eb.ref("v.qid")))
    .where((eb: any) => eb.not(eb.exists(eb.selectFrom("item_events as e").select(eb.lit(1).as("one")).whereRef("e.repo", "=", "st.repo").whereRef("e.number", "=", "st.number")
      .where("e.event_key", "in", eb.selectFrom(kx.jsonEach(db, "v.keys", "j")).select("j.value")))))
    .orderBy("st.repo").orderBy("st.number");
  await q.defer(k.with("g", () => held).selectNoFrom([kx.deferredCheck("g", rows.length, "round guard")]));
}

/** Live tasks as LockedRow.live gives them: `<id>:<state>` in id order. */
export const liveSignature = (tasks: readonly { id: number | string; state: string }[]): string =>
  tasks.map((t) => ({ id: Number(t.id), state: t.state })).sort((a, b) => a.id - b.id).map((t) => `${t.id}:${t.state}`).join(",");

/** Creates the row of an item the mirror sees for the first time (state idle); an existing row is left as it is. */
export async function ensureItemRow(db: Db, item: ItemKey, kind: ItemRow["kind"], at: string): Promise<ItemRow> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto("main.item_state").values({ repo: item.repo, number: item.number, kind, state: "idle", updated_at: at }).onConflict((oc) => oc.doNothing()));
  });
  return (await loadItemRow(db, item)) as ItemRow;
}

/** Creates idle rows for many items in one statement per chunk of 500; existing rows are left as they are. Returns the rows inserted. */
export async function ensureItemRows(db: Db, items: readonly { item: ItemKey; kind: ItemRow["kind"] }[], at: string): Promise<number> {
  const q = queryDb(db);
  let inserted = 0;
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    inserted = 0;
    for (const part of kx.chunks(items, 500)) {
      const r = await q.run(q.k.insertInto("main.item_state")
        .values(part.map((p) => ({ repo: p.item.repo, number: p.item.number, kind: p.kind, state: "idle", updated_at: at })))
        .onConflict((oc) => oc.doNothing()));
      inserted += r.changes;
    }
  });
  return inserted;
}

/**
 * ensureItemRows for a page of events (src/item/reduce.ts reduceBatch): idle rows for the items the mirror sees for the first time,
 * in one statement per chunk of 500, as a row write (an insert of values computed beforehand). Returns the ids (`repo#number`) of
 * the rows it made; existing rows are left as they are.
 */
export async function createItemRows(db: Db, items: readonly { item: ItemKey; kind: ItemRow["kind"] }[], at: string): Promise<Set<string>> {
  const out = new Set<string>();
  const q = queryDb(db);
  for (const part of kx.chunks(items, 500)) {
    const made = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.insertInto("main.item_state")
      .values(part.map((p) => ({ repo: p.item.repo, number: p.item.number, kind: p.kind, state: "idle", updated_at: at })))
      .onConflict((oc) => oc.doNothing()).returning(["repo", "number"]))));
    for (const r of made) out.add(keyOf({ repo: r.repo, number: Number(r.number) }));
  }
  return out;
}

/**
 * Takes back idle rows createItemRows made, when nothing wrote them since (version 0, no event line): a page whose items were not
 * applied leaves no row, so the retry makes it and tells the item as new. Returns how many it removed.
 */
export async function removeItemRows(db: Db, items: readonly ItemKey[]): Promise<number> {
  const q = queryDb(db);
  let removed = 0;
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    removed = 0;
    for (const part of kx.chunks(items, 500)) {
      const rows = part.map((k) => [k.repo, k.number]);
      const told = await q.all(q.k.selectFrom("item_events").select(["repo", "number"]).distinct()
        .where(kx.tupleIn(db, ["repo", "number"], rows, ["text", "bigint"])));
      const withLines = new Set(told.map((r) => keyOf({ repo: r.repo, number: Number(r.number) })));
      const free = part.filter((k) => !withLines.has(keyOf(k)));
      if (!free.length) continue;
      const r = await q.run(q.k.deleteFrom("main.item_state").where("version", "=", 0).where("state", "=", "idle")
        .where(kx.tupleIn(db, ["repo", "number"], free.map((k) => [k.repo, k.number]), ["text", "bigint"])));
      removed += r.changes;
    }
  });
  return removed;
}

/** Writes the row when its version is still `version`, bumping it; false when another write came first. */
export async function writeItemRow(db: Db, row: ItemRow, version: number): Promise<boolean> {
  const q = queryDb(db);
  return db.write(async () => {
    const write = q.k.updateTable("main.item_state").set({ ...stateCols(row), version: version + 1 })
      .where("repo", "=", row.item.repo).where("number", "=", row.item.number).where("version", "=", version);
    // Deferred in a pipelined write (predicted: the version still matched).
    if (q.defers()) {
      await q.defer(q.k.with("w", () => write.returning("version")).selectNoFrom([kx.deferredCheck("w", 1, `item_state ${row.item.repo}#${row.item.number}`)]));
      return true;
    }
    return (await q.run(write)).changes === 1;
  });
}

/**
 * Sets the wait detail of many waiting rows in one statement per 500, each only while its version is still `version` (a
 * compare-and-set that takes only the rows' locks), bumping it and `updated_at`. Returns the ids (`repo#number`) of the rows
 * written: a row another write changed since it was read is left as it is.
 */
export async function writeWaitDetails(db: Db, rows: readonly { item: ItemKey; version: number; detail: unknown }[], at: string): Promise<Set<string>> {
  const out = new Set<string>();
  const q = queryDb(db);
  for (const part of kx.chunks(rows, 500)) {
    const v = kx.valuesTable(db, part.map((r) => ({ r: r.item.repo, n: r.item.number, was: r.version, detail: JSON.stringify(r.detail) })), { r: "text", n: "bigint", was: "bigint", detail: "text" }, "v");
    const done = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.item_state").from(v)
      .set((eb) => ({ wait_detail: eb.ref("v.detail"), updated_at: at, version: eb("version", "+", 1) }))
      .whereRef("repo", "=", "v.r").whereRef("number", "=", "v.n").whereRef("version", "=", "v.was").where("state", "=", "waiting")
      .returning(["repo", "number"]))));
    for (const r of done) out.add(keyOf({ repo: r.repo, number: Number(r.number) }));
  }
  return out;
}

/** The items waiting on any of the keys (index item_state_wait), each with the key its wait matched. */
export async function itemsWaitingOn(db: Db, keys: RecheckKey[]): Promise<{ item: ItemKey; on: RecheckKey }[]> {
  if (!keys.length) return [];
  const q = queryDb(db);
  const seen = new Set<string>();
  const out: { item: ItemKey; on: RecheckKey }[] = [];
  const distinct = [...new Map(keys.map((k) => [`${k.kind}\u0000${k.ref}`, [k.kind, k.ref] as const])).values()];
  for (const part of kx.chunks(distinct)) {
    const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "number", "wait_kind", "wait_ref"]).where("state", "=", "waiting")
      .where(kx.tupleIn(db, ["wait_kind", "wait_ref"], part, ["text", "text"])).orderBy("repo").orderBy("number"));
    for (const r of rows) {
      const item = { repo: r.repo, number: Number(r.number) };
      if (!seen.has(keyOf(item))) {
        seen.add(keyOf(item));
        out.push({ item, on: { kind: r.wait_kind, ref: r.wait_ref } as RecheckKey });
      }
    }
  }
  return out;
}

/**
 * Sets the `runner` wait (ref, start and detail) of many rows waiting on a runner in one statement per 500, each only while its
 * version is still `version` (a compare-and-set that takes only the rows' locks), bumping it and `updated_at`. Returns the ids
 * (`repo#number`) of the rows written: a row another write changed since it was read is left as it is.
 */
export async function writeRunnerWaits(db: Db, rows: readonly { item: ItemKey; version: number; ref: string; since: string; detail: unknown }[], at: string): Promise<Set<string>> {
  const out = new Set<string>();
  const q = queryDb(db);
  for (const part of kx.chunks(rows, 500)) {
    const v = kx.valuesTable(db, part.map((r) => ({ r: r.item.repo, n: r.item.number, was: r.version, ref: r.ref, since: r.since, detail: JSON.stringify(r.detail) })),
      { r: "text", n: "bigint", was: "bigint", ref: "text", since: "text", detail: "text" }, "v");
    const done = await retryRows(db, () => atomically(db, 1, () => q.all(q.k.updateTable("main.item_state").from(v)
      .set((eb) => ({ wait_ref: eb.ref("v.ref"), wait_since: eb.ref("v.since"), wait_detail: eb.ref("v.detail"), updated_at: at, version: eb("version", "+", 1) }))
      .whereRef("repo", "=", "v.r").whereRef("number", "=", "v.n").whereRef("version", "=", "v.was").where("state", "=", "waiting").where("wait_kind", "=", "runner")
      .returning(["repo", "number"]))));
    for (const r of done) out.add(keyOf({ repo: r.repo, number: Number(r.number) }));
  }
  return out;
}

/** The rows waiting on a Task Runner under any of `refs` (`login:<login>`, `repo:<repo>`), in one statement, by repo and number. */
export async function runnerWaitRows(db: Db, refs: readonly string[]): Promise<ItemRow[]> {
  if (!refs.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(STATE_COLS).where("state", "=", "waiting").where("wait_kind", "=", "runner")
    .where(kx.inList(db, "wait_ref", [...new Set(refs)])).orderBy("repo").orderBy("number"));
  return [...itemRowsFrom(rows).values()];
}

/** Items in any of the states, ordered by repo and number; `after` continues a page after that item. */
export async function itemsInStates(db: Db, states: readonly State[], o?: { repo?: string; after?: ItemKey; limit?: number }): Promise<ItemKey[]> {
  if (!states.length) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("item_state").select(["repo", "number"]).where(kx.inList(db, "state", states));
  if (o?.repo !== undefined) sel = sel.where("repo", "=", o.repo);
  const after = o?.after;
  if (after) sel = sel.where((eb) => eb.or([eb("repo", ">", after.repo), eb.and([eb("repo", "=", after.repo), eb("number", ">", after.number)])]));
  sel = sel.orderBy("repo").orderBy("number");
  if (o?.limit !== undefined) sel = sel.limit(o.limit);
  return (await q.all(sel)).map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/** The repo's items that wait on a writer's changes-requested review (a `github` wait, `what` changes-requested), by number. */
export async function changesRequestedWaits(db: Db, repo: string): Promise<ItemKey[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select(["repo", "number", "wait_detail"])
    .where("repo", "=", repo).where("state", "=", "waiting").where("wait_kind", "=", "github").orderBy("number"));
  return rows.filter((r) => parse<{ what?: unknown }>(r.wait_detail as string | null, {}).what === "changes-requested").map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/**
 * Idle and parked rows with a live task or an open question: what the sweep checks of them (I4, I5, I10), since the schema's
 * checks hold the rest of their invariants. Read from the live tasks and the open questions (partial indexes tasks_live and
 * questions_open), never from every idle row. By repo and number.
 */
export async function restingRowsWithWork(db: Db): Promise<ItemKey[]> {
  const q = queryDb(db);
  const work = q.k.selectFrom("main.tasks as t").select(["t.repo", "t.number"]).where(kx.literalIn("t.state", ["queued", "running"]))
    .union(q.k.selectFrom("main.questions as qq").select(["qq.repo", "qq.number"]).where("qq.state", "=", kx.literal("open")));
  const rows = await q.all(q.k.selectFrom(work.as("w"))
    .innerJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "w.repo").onRef("s.number", "=", "w.number"))
    .select(["s.repo", "s.number"]).where(kx.inList(db, "s.state", ["idle", "parked"]))
    .orderBy("s.repo").orderBy("s.number"));
  return rows.map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/** Open mirror items of tracked repos with no item_state row (invariant I1), at most `limit`, by repo and number: one anti-join. */
export async function openItemsWithoutRow(db: Db, limit = 500): Promise<{ item: ItemKey; kind: ItemKind }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.items as i")
    .innerJoin("main.tracked_repos as tr", "tr.name", "i.repo")
    .select(["i.repo", "i.number", "i.kind"])
    .where("i.state", "=", "OPEN").where(kx.inList(db, "i.kind", ["pr", "issue"]))
    .where((eb) => eb.not(eb.exists(eb.selectFrom("main.item_state as s").select("s.number").whereRef("s.repo", "=", "i.repo").whereRef("s.number", "=", "i.number"))))
    .orderBy("i.repo").orderBy("i.number").limit(limit));
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, kind: r.kind as ItemKind }));
}

/**
 * Rows whose state the mirror contradicts (design 2.6 sweep): an open row whose mirror item merged or closed, and a closed
 * row whose mirror item is open again. At most `limit`, by repo and number.
 */
export async function rowsOffMirror(db: Db, limit = 500): Promise<{ item: ItemKey; state: State; github: "OPEN" | "CLOSED" | "MERGED"; mergedBy: string | null; updatedAt: string | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_state as s").innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .select(["s.repo", "s.number", "s.state", "i.state as github", "i.merged_by", "i.updated_at"])
    .where((eb) => eb.or([
      eb.and([kx.inList(db, "s.state", ["idle", "working", "waiting", "asking", "parked"]), kx.inList(db, "i.state", ["CLOSED", "MERGED"])]),
      // A merge the core recorded that GitHub does not show (a push to the PR raced the landing) revives the item too.
      eb.and([kx.inList(db, "s.state", ["closed", "merged"]), eb("i.state", "=", "OPEN")]),
    ])).orderBy("s.repo").orderBy("s.number").limit(limit));
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, state: r.state as State, github: r.github as "OPEN" | "CLOSED" | "MERGED", mergedBy: r.merged_by ?? null, updatedAt: r.updated_at ?? null }));
}

/**
 * The pull requests of `prs` a full review that read the code ended at, at their current head (the mirror's): the head it was
 * started at. A review on its starter's restricted Task Runner decides nothing (src/remote/restricted.ts) and does not count. By `repo#number`. 1 statement per chunk.
 */
export async function fullReviewedAtHeads(db: Db, prs: readonly ItemKey[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!prs.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(prs.map((p): [string, number] => [p.repo, p.number]))) {
    const rows = await q.all(q.k.selectFrom("main.tasks as t").innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "t.repo").onRef("i.number", "=", "t.number"))
      .select(["t.repo", "t.number"]).distinct().where(kx.refIn(db, "t", part)).where("t.kind", "=", "review").where("t.scope", "=", "full").where("t.state", "=", "done").where("t.restricted", "=", 0)
      .where(() => kx.inList(db, "t.outcome", ["replied", "needs-decision", "nothing-to-do"]))
      .whereRef("t.head_at_start", "=", "i.head_oid"));
    for (const r of rows) out.add(keyOf({ repo: r.repo as string, number: Number(r.number) }));
  }
  return out;
}

/** Which unstarted items may get a first status comment: those opened after `since` (the release) and the `backfill` set. */
export type UnstartedScope = { since: string; backfill: readonly ItemKey[] };

/** The `n` most recently updated open items per repo that nobody started, for the one-time backfill of status comments. */
export async function recentUnstarted(db: Db, n: number): Promise<ItemKey[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_state as s").innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .select(["s.repo", "s.number"]).where("i.state", "=", "OPEN").where("s.goal", "is", null).where("s.started_by", "is", null)
    .where(kx.inList(db, "s.state", ["merged", "closed"], "text", true)).orderBy("s.repo").orderBy("i.updated_at", (o) => o.desc().nullsLast()).orderBy("s.number"));
  const count = new Map<string, number>();
  const out: ItemKey[] = [];
  for (const r of rows) {
    const c = count.get(r.repo) ?? 0;
    if (c >= n) continue;
    count.set(r.repo, c + 1);
    out.push({ repo: r.repo, number: Number(r.number) });
  }
  return out;
}

/** What the status-comment pass (src/prstatus/write.ts) may render for: an item and the line its comment shows (null before the first post). */
export type StatusCandidate = { item: ItemKey; line: string | null };

/**
 * The items whose status comment may need a write: those with a posted comment that is not final, and open ones a person or
 * the automatic rule started (a goal or a starter) with no comment yet or a final one that was not deleted. With `changedSince` or `items`, only those whose row
 * changed at or after it, or that are named. With `sweep`, only open started items and those whose row changed after their
 * comment's last write: a line that changes without a row change (CI counts, a runner's state) is a started item's.
 */
export async function statusCandidates(db: Db, o: { changedSince?: string; items?: readonly ItemKey[]; sweep?: boolean; unstarted?: UnstartedScope } = {}): Promise<StatusCandidate[]> {
  const since = o.changedSince, named = o.items?.length ? o.items : undefined;
  if (since === undefined && o.items !== undefined && named === undefined) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("main.item_state as s")
    .leftJoin("main.pr_status_comments as c", (j) => j.onRef("c.repo", "=", "s.repo").onRef("c.number", "=", "s.number"))
    .leftJoin("main.tracked_repos as t", "t.name", "s.repo")
    .leftJoin("main.items as oi", (j) => j.onRef("oi.repo", "=", "s.repo").onRef("oi.number", "=", "s.number"))
    .select(["s.repo", "s.number", "c.line"])
    .where((eb) => eb.or([
      eb.and([eb("c.line", "is not", null), eb("c.final", "=", 0)]),
      // Open, not started, no comment yet, in a repo that is On (pull requests and issues alike).
      ...(o.unstarted ? [eb.and([
        eb("c.line", "is", null), eb("c.comment_id", "is", null), eb("t.pipeline", "=", 1), kx.inList(db, "s.state", ["merged", "closed"], "text", true), eb("s.goal", "is", null), eb("s.started_by", "is", null),
        eb.or([eb("oi.created_at", ">", o.unstarted.since), ...(o.unstarted.backfill.length ? [kx.refIn(db, "s", o.unstarted.backfill.map((i): [string, number] => [i.repo, i.number]))] : [])]),
      ])] : []),
      // Open and started with no comment yet, or with a final one from when it was closed (reopened since).
      eb.and([
        eb.or([eb("c.line", "is", null), eb.and([eb("c.final", "=", 1), eb("c.comment_id", "is not", null)])]),
        kx.inList(db, "s.state", ["merged", "closed"], "text", true),
        eb.or([eb("s.goal", "is not", null), eb("s.started_by", "is not", null)]),
      ]),
    ]));
  if (o.sweep) {
    sel = sel.where((eb) => eb.or([
      eb("c.line", "is", null),
      eb("s.updated_at", ">", eb.ref("c.updated_at")),
      eb.and([kx.inList(db, "s.state", ["merged", "closed"], "text", true), eb.or([eb("s.goal", "is not", null), eb("s.started_by", "is not", null)])]),
    ]));
  }
  if (since !== undefined || named !== undefined) {
    sel = sel.where((eb) => eb.or([
      ...(since !== undefined ? [eb("s.updated_at", ">=", since)] : []),
      ...(named ? [kx.refIn(db, "s", named.map((i): [string, number] => [i.repo, i.number]))] : []),
    ]));
  }
  return (await q.all(sel.orderBy("s.repo").orderBy("s.number"))).map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, line: r.line ?? null }));
}

/** Whether any item row changed after `since` (null: any row at all). 1 statement. */
export async function anyItemChangedSince(db: Db, since: string | null): Promise<boolean> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.item_state as s").select("s.number").$if(since !== null, (b) => b.where("s.updated_at", ">", since!)).limit(1));
  return rows.length > 0;
}

/** The layers that items wait on in an infra wait. */
export async function infraWaitLayers(db: Db): Promise<string[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select("wait_ref").distinct().where("state", "=", "waiting").where("wait_kind", "=", "infra"));
  return rows.map((r) => r.wait_ref).filter((x): x is string => typeof x === "string");
}

/**
 * How many items wait for a slot of the workspace pool: a `pod` wait on the workspace pool with no workspace of their own yet and
 * no unhealthy pool named. 1 statement.
 */
export async function workspaceSlotWaiters(db: Db): Promise<number> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select("wait_detail").where("state", "=", "waiting").where("wait_kind", "=", "pod").where("wait_ref", "like", "workspace:%"));
  return rows.filter((r) => {
    const d = parse<{ workspaceId?: unknown; unhealthy?: unknown }>(r.wait_detail, {});
    return d.workspaceId == null && d.unhealthy == null;
  }).length;
}

/** Items in any of the states that `login` started, approved or put on hold (with `requested`, or has a live task they asked for), most recently changed first. 1 statement. */
export async function itemsOfLogin(db: Db, login: string, states: readonly State[], limit: number, o: { requested?: boolean } = {}): Promise<ItemKey[]> {
  if (!states.length) return [];
  const q = queryDb(db);
  const who = login.toLowerCase();
  const sel = q.k.selectFrom("item_state").select(["repo", "number"]).where(kx.inList(db, "state", states))
    .where((eb) => eb.or([
      eb(eb.fn("lower", ["started_by"]), "=", who), eb(eb.fn("lower", ["approved_by"]), "=", who),
      eb.and([eb("parked_kind", "=", "hold"), eb(eb.fn("lower", ["parked_by"]), "=", who)]),
      // With `requested`: also the items with a live task `login` asked for.
      ...(o.requested ? [eb.exists(eb.selectFrom("tasks as k").select(eb.lit(1).as("one")).whereRef("k.repo", "=", "item_state.repo").whereRef("k.number", "=", "item_state.number")
        .where("k.state", "in", ["queued", "running"]).where((k) => k(k.fn("lower", ["k.requested_by"]), "=", who)))] : []),
    ]))
    .orderBy("updated_at", "desc").orderBy("repo").orderBy("number", "desc").limit(limit);
  return (await q.all(sel)).map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/**
 * Waits that come due in (`after`, `now`]: backoff and paused with a limit at their `until`, infra waits at their detail's
 * `until` (the end of a task's backoff, when it has one) and at each INFRA_RECHECK_MS mark after their `wait_since`, `github`
 * waits on an autorepin's upstream at their start and each UPSTREAM_POLL_MS mark after it, `ci` waits at their report bound
 * (`reportBy`, CORE_TIMERS "CI report bound") and their settle bound (`settleBy`, CORE_TIMERS "CI settle bound"), `github` waits on a changes-requested review at their `takeoverAt`
 * (the takeover's time, CORE_TIMERS "Review takeover"; with the detail's `proof`, the end of the infra backoff after which a
 * stopped proof runs again), and `github` CI-read waits (and mirror waits stored before them) on a head's unread checks at their report bound (the detail's `until`,
 * CORE_TIMERS "CI report bound"). `after` is the previous call's `now`; without it only `until` waits due by `now` are returned.
 * An infra wait with no end on a layer whose stored health check fails (core_health) takes no hourly mark: the layer's next
 * passing check re-checks it (`health-changed`). One statement reads every row it may return.
 */
export async function waitsDue(db: Db, now: string, o?: { after?: string; limit?: number }): Promise<ItemKey[]> {
  const q = queryDb(db);
  const after = o?.after;
  const timedDue = (eb: kx.Eb) => eb.and([eb("wait_until", "is not", null), eb("wait_until", "<=", now), ...(after !== undefined ? [eb("wait_until", ">", after)] : [])]);
  const [rows, failing] = await Promise.all([
    q.all(q.k.selectFrom("item_state").select(["repo", "number", "wait_kind", "wait_since", "wait_until", "wait_detail"]).where("state", "=", "waiting")
      .where((eb) => (after !== undefined ? eb.or([timedDue(eb), eb("wait_kind", "in", ["infra", "github", "ci"])]) : timedDue(eb)))
      .orderBy("wait_until").orderBy("repo").orderBy("number")),
    after !== undefined ? failingLayers(db) : Promise.resolve(new Set<string>()),
  ]);
  const nowMs = Date.parse(now);
  const timed = rows.filter((r) => r.wait_until !== null && r.wait_until <= now && (after === undefined || r.wait_until > after));
  // In the item step's `core-item` round (src/db/path-meter.ts): how long each wait has been due.
  noteUnits(0, { ages: timed.map((r) => nowMs - Date.parse(r.wait_until as string)).filter(Number.isFinite) });
  const out: ItemKey[] = timed.map((r) => ({ repo: r.repo, number: Number(r.number) }));
  if (after !== undefined) {
    const afterMs = Date.parse(after);
    const key = (r: { repo: string; number: number | string }) => ({ repo: r.repo, number: Number(r.number) });
    const byKind = (kind: string) => rows.filter((r) => r.wait_kind === kind);
    for (const r of byKind("infra")) {
      const since = Date.parse(r.wait_since as string);
      // A mark falls in (after, now] when the count of whole periods since `since` is higher at `now` than at `after`.
      const marks = (t: number): number => Math.max(0, Math.floor((t - since) / INFRA_RECHECK_MS));
      // A task's backoff ends at the detail's `until` (InfraWait).
      const d = parse<{ until?: unknown; layer?: unknown; ends?: unknown; error?: unknown }>(r.wait_detail as string | null, {});
      const ends = typeof d.until === "string" ? Date.parse(d.until) : NaN;
      if (ends > afterMs && ends <= nowMs) { out.push(key(r)); continue; }
      const waitsOnCheck = d.ends === undefined && typeof d.layer === "string" && failing.has(d.layer) && !(d.layer === "workspace" && d.error !== undefined);
      if (!waitsOnCheck && marks(nowMs) > marks(afterMs)) out.push(key(r));
    }
    for (const r of byKind("github")) {
      const detail = parse<{ what?: string; takeoverAt?: unknown; until?: unknown }>(r.wait_detail as string | null, {});
      if (detail.what === "changes-requested" && typeof detail.takeoverAt === "string") {
        const at = Date.parse(detail.takeoverAt);
        if (at > afterMs && at <= nowMs) out.push(key(r));
        continue;
      }
      // A CI-read wait on unread checks (or a mirror wait stored before "ci-read"), at the end of its report bound (GithubWait `until`).
      if ((detail.what === "ci-read" || detail.what === "mirror") && typeof detail.until === "string") {
        const at = Date.parse(detail.until);
        if (at > afterMs && at <= nowMs) out.push(key(r));
        continue;
      }
      if (detail.what !== "upstream") continue;
      const since = Date.parse(r.wait_since as string);
      // The start counts as a mark, so the first reading comes at the next call after the wait began.
      const marks = (t: number): number => (t < since ? 0 : Math.floor((t - since) / UPSTREAM_POLL_MS) + 1);
      if (marks(nowMs) > marks(afterMs)) out.push(key(r));
    }
    for (const r of byKind("ci")) {
      const d = parse<{ reportBy?: unknown; settleBy?: unknown }>(r.wait_detail as string | null, {});
      const due = [d.reportBy, d.settleBy].some((by) => typeof by === "string" && Date.parse(by) > afterMs && Date.parse(by) <= nowMs);
      if (due) out.push(key(r));
    }
  }
  // A row that is both timed and of a kind read for its marks comes once.
  const seen = new Set<string>();
  const unique = out.filter((i) => (seen.has(keyOf(i)) ? false : (seen.add(keyOf(i)), true)));
  return o?.limit === undefined ? unique : unique.slice(0, o.limit);
}

/** The layers whose stored health check fails (the core health setting, src/runner/core-health.ts). */
async function failingLayers(db: Db): Promise<Set<string>> {
  const raw = (await freshConfig(db, [SETTINGS.coreHealth.name])).coreHealth;
  const layers = parse<{ layers?: Record<string, { healthy?: unknown } | undefined> }>(raw, {}).layers ?? {};
  return new Set(Object.entries(layers).flatMap(([l, seen]) => (seen?.healthy === false ? [l] : [])));
}

// ---- questions

type QuestionDbRow = {
  id: number | string; repo: string; number: number | string; kind: string; text: string; recommendation: string; options: string; cause: string;
  task_id: number | string | null; asked_at: string; inbox: string; state: string;
  answered_by: string | null; answered_at: string | null; answered_via: string | null; answer_text: string | null; answer_commands: string | null;
  withdrawn_at: string | null; withdrawn_why: string | null;
};
const QUESTION_COLS = kx.cols("questions");

function questionOf(r: QuestionDbRow): Question {
  const q: Question = {
    id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, kind: r.kind as QuestionKind, text: r.text,
    recommendation: parse<Command[]>(r.recommendation, []), options: parse<QuestionOption[]>(r.options, []), cause: parse<Cause>(r.cause, null as never),
    taskId: r.task_id === null ? null : Number(r.task_id), askedAt: r.asked_at, inbox: parse<string[]>(r.inbox, []), state: r.state as Question["state"],
  };
  const answeredBy = by(r.answered_by, r.answered_at, r.answered_via);
  if (answeredBy) q.answer = { by: answeredBy, text: r.answer_text ?? "", commands: parse<Command[]>(r.answer_commands, []) };
  if (r.withdrawn_at !== null) q.withdrawn = { at: r.withdrawn_at, why: r.withdrawn_why ?? "" };
  return q;
}

export async function openQuestion(db: Db, item: ItemKey): Promise<Question | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("questions").select(QUESTION_COLS).where("repo", "=", item.repo).where("number", "=", item.number).where("state", "=", "open"));
  return r ? questionOf(r as QuestionDbRow) : null;
}

/** The open question of each item that has one, by `repo#number`. */
export async function openQuestionsOf(db: Db, items: readonly ItemKey[]): Promise<Map<string, Question>> {
  const out = new Map<string, Question>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) openQuestionsFrom(await q.all(openQuestionsQuery(db, part)), out);
  return out;
}

/** The open questions of `pairs` (openQuestionsOf's statement). */
export const openQuestionsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("questions").select(QUESTION_COLS).where("state", "=", "open").where(kx.refIn(db, "questions", pairs));

/** Adds the rows of openQuestionsQuery to `out`, by `repo#number`. */
export function openQuestionsFrom(rows: readonly unknown[], out = new Map<string, Question>()): Map<string, Question> {
  for (const r of rows) {
    const question = questionOf(r as QuestionDbRow);
    out.set(keyOf(question.item), question);
  }
  return out;
}

/** The items with an open question of `kind`, by repo and number (the partial index questions_open). */
export async function itemsWithOpenQuestion(db: Db, kind: Question["kind"]): Promise<ItemKey[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(["repo", "number"]).where("state", "=", "open").where("kind", "=", kind).orderBy("repo").orderBy("number"));
  return rows.map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

export async function loadQuestion(db: Db, id: number): Promise<Question | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("questions").select(QUESTION_COLS).where("id", "=", id));
  return r ? questionOf(r as QuestionDbRow) : null;
}

/** The answered questions of `kind` in `repo` answered at or after `since`, newest answer first. 1 statement. */
export async function answeredQuestionsSince(db: Db, repo: string, kind: Question["kind"], since: string): Promise<Question[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(QUESTION_COLS).where("repo", "=", repo).where("kind", "=", kind).where("state", "=", "answered")
    .where("answered_at", ">=", since).orderBy("answered_at", "desc"), { label: "item.answeredQuestionsSince" });
  return rows.map((r) => questionOf(r as QuestionDbRow));
}

/** The open questions of `kind` in `repo`, oldest first. 1 statement. */
export async function openQuestionsIn(db: Db, repo: string, kind: Question["kind"]): Promise<Question[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(QUESTION_COLS).where("repo", "=", repo).where("kind", "=", kind).where("state", "=", "open")
    .orderBy("id"), { label: "item.openQuestionsIn" });
  return rows.map((r) => questionOf(r as QuestionDbRow));
}

/** Inserts an open question; the unique index refuses a second open one for the item (the insert throws). */
export async function insertQuestion(db: Db, q0: Omit<Question, "id" | "state" | "answer" | "withdrawn">): Promise<Question> {
  const q = queryDb(db);
  return db.write(async () => {
    const r = await q.get(q.k.insertInto("main.questions").values({
      repo: q0.item.repo, number: q0.item.number, kind: q0.kind, text: q0.text, recommendation: json(q0.recommendation), options: json(q0.options),
      cause: json(q0.cause), task_id: q0.taskId, asked_at: q0.askedAt, inbox: json(q0.inbox), state: "open",
    }).returning("id"));
    // As the table gives it back (questionOf): its JSON columns read back as JSON reads them.
    const back = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    return { ...q0, recommendation: back(q0.recommendation), options: back(q0.options), cause: back(q0.cause), inbox: back(q0.inbox), id: Number(r?.id), state: "open" } satisfies Question;
  });
}

/** Marks an open question answered; false when it was not open. */
export async function answerQuestion(db: Db, id: number, who: By, text: string, commands: Command[]): Promise<boolean> {
  const q = queryDb(db);
  return db.write(async () => (await q.run(q.k.updateTable("main.questions").set({
    state: "answered", answered_by: who.login, answered_at: who.at, answered_via: who.via, answer_text: text, answer_commands: json(commands),
  }).where("id", "=", id).where("state", "=", "open"))).changes === 1);
}

export async function withdrawQuestion(db: Db, id: number, why: string, at: string): Promise<boolean> {
  const q = queryDb(db);
  return db.write(async () => (await q.run(q.k.updateTable("main.questions").set({ state: "withdrawn", withdrawn_at: at, withdrawn_why: why })
    .where("id", "=", id).where("state", "=", "open"))).changes === 1);
}

/** Open questions whose inbox names the login, oldest first. */
export async function openQuestionsFor(db: Db, login: string): Promise<Question[]> {
  return (await openQuestionsForMany(db, [login])).get(login) ?? [];
}

/** openQuestionsFor of several logins in one statement, by login. */
export async function openQuestionsForMany(db: Db, logins: readonly string[]): Promise<Map<string, Question[]>> {
  const out = new Map<string, Question[]>(logins.map((l) => [l, []]));
  if (!logins.length) return out;
  const q = queryDb(db);
  const needles = [...new Set(logins)].map((l) => `%${kx.likeEscape(JSON.stringify(l))}%`);
  const rows = await q.all(q.k.selectFrom("questions").select(QUESTION_COLS).where("state", "=", "open").where((eb) => eb.or(needles.map((n) => kx.like(db, "inbox", eb.val(n), "\\")))).orderBy("id"));
  for (const x of rows.map((r) => questionOf(r as QuestionDbRow))) for (const l of logins) if (x.inbox.includes(l)) out.get(l)!.push(x);
  return out;
}

/** The started items of each repo (working, waiting or asking) and those asking a person. */
export async function liveCountsByRepo(db: Db, repos: string[]): Promise<Map<string, { started: number; waiting: number }>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_state").select((eb) => ["repo", "state", eb.fn.countAll<number>().as("n")])
    .where(kx.inList(db, "repo", repos)).where(kx.inList(db, "state", ["working", "waiting", "asking"])).groupBy(["repo", "state"]), { label: "dash.repoLiveCounts" });
  const out = new Map<string, { started: number; waiting: number }>();
  for (const r of rows) {
    const c = out.get(r.repo) ?? out.set(r.repo, { started: 0, waiting: 0 }).get(r.repo)!;
    c.started += Number(r.n);
    if (r.state === "asking") c.waiting += Number(r.n);
  }
  return out;
}

export async function questionsOf(db: Db, item: ItemKey): Promise<Question[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("questions").select(QUESTION_COLS).where("repo", "=", item.repo).where("number", "=", item.number).orderBy("id"));
  return rows.map((r) => questionOf(r as QuestionDbRow));
}

/** Every question of `pairs`, oldest first (questionsOf's statement over a set). */
export const questionsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("questions").select(QUESTION_COLS).where(kx.refIn(db, "questions", pairs)).orderBy("id");

/** The rows of questionsQuery by `repo#number`, as questionsOf gives each item's. */
export function questionsFrom(rows: readonly unknown[], out = new Map<string, Question[]>()): Map<string, Question[]> {
  for (const r of rows) {
    const x = questionOf(r as QuestionDbRow), k = keyOf(x.item);
    (out.get(k) ?? out.set(k, []).get(k)!).push(x);
  }
  return out;
}

// ---- item_events

type EventDbRow = { id: number | string; repo: string; number: number | string; at: string; kind: string; actor: string | null; via: string | null; data: string | null; state_before: string | null; state_after: string; line: string };
const EVENT_COLS = kx.cols("item_events");

/**
 * Appends one event line; null when a line with the same event key exists for the item (the event was applied). Inside a pipelined
 * write it is deferred: 0, and a line already there fails the write (WriteOptions.pipeline).
 */
export async function insertEventLine(db: Db, line: Omit<EventLine, "id">, eventKey: string | null): Promise<number | null> {
  const q = queryDb(db);
  return db.write(async () => {
    const insert = q.k.insertInto("main.item_events").values({
      repo: line.item.repo, number: line.item.number, at: line.at, kind: line.kind, event_key: eventKey, actor: line.actor, via: line.via,
      data: jsonOrNull(line.data), state_before: line.before, state_after: line.after, line: line.line,
    }).onConflict((oc) => oc.doNothing()).returning("id");
    // Deferred in a pipelined write (predicted: inserted, its key not applied before); its id is not known then: 0.
    if (q.defers()) {
      await q.defer(q.k.with("w", () => insert).selectNoFrom([kx.deferredCheck("w", 1, `event line ${line.item.repo}#${line.item.number}`)]));
      return 0;
    }
    const r = await q.get(insert);
    return r ? Number(r.id) : null;
  });
}

/**
 * Appends the lines of one reducer step that folded several events, in order, in one statement; each with its event key or
 * none. Gives whether every line went in: false when a line with one of the keys exists for its item (that event was applied).
 * Inside a pipelined write it is deferred: true, and a line already there fails the write (WriteOptions.pipeline).
 */
export async function insertEventLines(db: Db, lines: readonly { line: Omit<EventLine, "id">; key: string | null }[]): Promise<boolean> {
  if (!lines.length) return true;
  const q = queryDb(db);
  return db.write(async () => {
    const insert = q.k.insertInto("main.item_events").values(lines.map(({ line, key }) => ({
      repo: line.item.repo, number: line.item.number, at: line.at, kind: line.kind, event_key: key, actor: line.actor, via: line.via,
      data: jsonOrNull(line.data), state_before: line.before, state_after: line.after, line: line.line,
    }))).onConflict((oc) => oc.doNothing()).returning("id");
    // Deferred in a pipelined write (predicted: every line inserted, none of its keys applied before).
    if (q.defers()) {
      await q.defer(q.k.with("w", () => insert).selectNoFrom([kx.deferredCheck("w", lines.length, `event lines ${lines[0]!.line.item.repo}#${lines[0]!.line.item.number}`)]));
      return true;
    }
    return (await q.all(insert)).length === lines.length;
  });
}

export async function eventApplied(db: Db, item: ItemKey, eventKey: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("item_events").select("id").where("repo", "=", item.repo).where("number", "=", item.number).where("event_key", "=", eventKey)));
}

/** The event keys of `keys` applied to their items (eventApplied's statement over a set): rows of repo, number and event_key. */
export const eventsAppliedQuery = (db: Db, keys: readonly { item: ItemKey; key: string }[]) =>
  queryDb(db).k.selectFrom("item_events").select(["repo", "number", "event_key"])
    .where(kx.tupleIn(db, ["repo", "number", "event_key"], keys.map((k) => [k.item.repo, k.item.number, k.key]), ["text", "bigint", "text"]));

/** The applied events of eventsAppliedQuery's rows, as `<repo>#<n>:<event key>`. */
export const eventsAppliedFrom = (rows: readonly unknown[]): Set<string> =>
  new Set((rows as { repo: string; number: number | string; event_key: string }[]).map((r) => `${keyOf({ repo: r.repo, number: Number(r.number) })}:${r.event_key}`));

/** Which of `keys` were applied to their items (eventApplied over a set), as `<repo>#<n>:<event key>`: one statement per chunk. */
export async function eventsApplied(db: Db, keys: readonly { item: ItemKey; key: string }[]): Promise<Set<string>> {
  const out = new Set<string>();
  const q = queryDb(db);
  for (const part of kx.chunks(keys)) for (const k of eventsAppliedFrom(await q.all(eventsAppliedQuery(db, part)))) out.add(k);
  return out;
}

/**
 * The post-merge finding an issue follows up (src/effects/followups.ts postMergeEffects): the merged item and the finding's class,
 * from the filing effect whose result is the issue, so it needs no event and holds whoever implements the issue. Null when no
 * classed filing made the issue; `class` is absent for a filing that did not record one. A classed post-merge filing always sits
 * in the merged item's repo (the effect has no `repo`), which is the issue's repo, so only that repo's effects are read and the
 * (repo, kind, created_at) index narrows them. 1 statement.
 */
export async function postMergeFindingOf(db: Db, issue: ItemKey): Promise<{ merged: ItemKey; class?: FindingClass } | null> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("effects").select(EFFECT_COLS).where("repo", "=", issue.repo).where("kind", "=", "open-issue").where("state", "=", "done")
    .where("result", "like", `%"number":${issue.number}%`).orderBy("id"));
  for (const r of rows) {
    const row = effectRowOf(r as EffectDbRow);
    const e = row.effect;
    if (e.kind !== "open-issue" || !e.regression) continue;
    const made = row.result as { number?: unknown; repo?: unknown } | null;
    if (made?.number !== issue.number || (typeof made.repo === "string" ? made.repo : e.repo ?? e.item.repo) !== issue.repo) continue;
    return { merged: e.item, ...(e.class && { class: e.class }) };
  }
  return null;
}

/**
 * What a person's command or answer under `eventKey` on the item came to: its history line (null when it has none) and whether
 * it ran commands (an answer read as nothing did not); null when the item has no event under the key.
 */
export async function saidEventOf(db: Db, item: ItemKey, eventKey: string): Promise<{ line: string | null; ran: boolean } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_events").select(["kind", "data", "line"]).where("repo", "=", item.repo).where("number", "=", item.number).where("event_key", "=", eventKey));
  if (!r) return null;
  const data = parse<{ commands?: unknown } | null>(r.data, null);
  return { line: r.line, ran: r.kind === "command" || (r.kind === "answer" && Array.isArray(data?.commands)) };
}

/** Who sent the person's command, answer or message under `eventKey` on the item; null when the item has none under the key. */
export async function saidByOf(db: Db, item: ItemKey, eventKey: string): Promise<{ kind: "command" | "answer" | "message"; by: By } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_events").select(["kind", "data"]).where("repo", "=", item.repo).where("number", "=", item.number)
    .where("event_key", "=", eventKey).where("kind", "in", ["command", "answer", "message"]));
  const by = parse<{ by?: By } | null>(r?.data, null)?.by;
  return r && by && typeof by.login === "string" ? { kind: r.kind as "command" | "answer" | "message", by } : null;
}

/**
 * Each person's latest command or answer on the items (item_events) that `counts` accepts, by item id and then lower-case login, at
 * the time the person sent it: the instructions a changes-requested review they gave before no longer holds against
 * (src/merge/changes-requested.ts).
 */
export async function latestInstructions(db: Db, items: readonly ItemKey[], counts: (kind: string, data: Record<string, unknown> | null) => boolean): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) instructionsFrom(await q.all(instructionsQuery(db, part)), counts, out);
  return out;
}

/** The command and answer lines of `pairs` that name an actor (latestInstructions' statement). */
export const instructionsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("item_events").select(["repo", "number", "actor", "at", "kind", "data"])
    .where(kx.refIn(db, "item_events", pairs)).where("kind", "in", ["command", "answer"]).where("actor", "is not", null);

/** Adds instructionsQuery's rows that `counts` accepts to `out`, as latestInstructions gives them. */
export function instructionsFrom(rows: readonly unknown[], counts: (kind: string, data: Record<string, unknown> | null) => boolean, out = new Map<string, Map<string, string>>()): Map<string, Map<string, string>> {
  for (const r of rows as { repo: string; number: number | string; actor: string | null; at: string; kind: string; data: string | null }[]) {
    const data = parse<Record<string, unknown> | null>(r.data, null);
    if (!counts(r.kind, data)) continue;
    const sent = (data?.by as { at?: unknown } | undefined)?.at;
    const at = typeof sent === "string" ? sent : r.at;
    const id = keyOf({ repo: r.repo, number: Number(r.number) }), login = String(r.actor).toLowerCase();
    const by = out.get(id) ?? out.set(id, new Map()).get(id)!;
    const was = by.get(login);
    if (was === undefined || Date.parse(at) > Date.parse(was)) by.set(login, at);
  }
  return out;
}

/** The item's history, oldest first. With `limit`, the latest that many (before the line id `before`, when given). */
export async function eventLines(db: Db, item: ItemKey, o?: { limit?: number; before?: number }): Promise<EventLine[]> {
  const q = queryDb(db);
  return eventLinesFrom(await q.all(eventLinesQuery(db, item, o)), o?.limit !== undefined);
}

/** eventLines' statement: newest first with a limit, else oldest first. */
export function eventLinesQuery(db: Db, item: ItemKey, o?: { limit?: number; before?: number }) {
  let sel = queryDb(db).k.selectFrom("item_events").select(EVENT_COLS).where("repo", "=", item.repo).where("number", "=", item.number);
  if (o?.before !== undefined) sel = sel.where("id", "<", o.before);
  return o?.limit === undefined ? sel.orderBy("id") : sel.orderBy("id", "desc").limit(o.limit);
}

/** eventLines' lines from its statement's rows (`limited`: read newest first). */
export function eventLinesFrom(rows: readonly unknown[], limited: boolean): EventLine[] {
  const lines = (rows as EventDbRow[]).map(eventLineOf);
  return limited ? lines.reverse() : lines;
}

/**
 * The whole history of each item, oldest first, by `repo#number`; an item with none is absent. 1 statement per chunk, run `alone`
 * (never fused into a `together` wave): the histories of many items can be many rows.
 */
export async function eventLinesMany(db: Db, items: readonly ItemKey[]): Promise<Map<string, EventLine[]>> {
  const out = new Map<string, EventLine[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) {
    const rows = (await q.all(q.k.selectFrom("item_events").select(EVENT_COLS).where(kx.refIn(db, "item_events", part)).orderBy("id"), { alone: true, label: "item.eventLinesMany" })) as EventDbRow[];
    for (const r of rows) {
      const line = eventLineOf(r);
      const id = keyOf(line.item);
      (out.get(id) ?? out.set(id, []).get(id)!).push(line);
    }
  }
  return out;
}

const eventLineOf = (r: EventDbRow): EventLine => ({
  id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, at: r.at, kind: r.kind as EventKind, actor: r.actor, via: r.via as Via | null,
  data: parse<unknown>(r.data, null), before: r.state_before as State | null, after: r.state_after as State, line: r.line,
});

// ---- effects

type EffectDbRow = { id: number | string; payload: string; state: string; tries: number | string; next_at: string; created_at: string; done_at: string | null; error: string | null; result: string | null };
const EFFECT_COLS = ["id", "payload", "state", "tries", "next_at", "created_at", "done_at", "error", "result"] as const;
const effectRowOf = (r: EffectDbRow): EffectRow => ({
  id: Number(r.id), effect: parse<Effect>(r.payload, null as never), state: r.state as EffectRow["state"], tries: Number(r.tries), nextAt: r.next_at,
  createdAt: r.created_at, doneAt: r.done_at, error: r.error, result: parse<unknown>(r.result, null),
});

/** Adds effects; one whose key exists is skipped. Returns the new ids. */
export async function insertEffects(db: Db, effects: Effect[], at: string): Promise<number[]> {
  if (!effects.length) return [];
  const q = queryDb(db);
  const ids: number[] = [];
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    ids.length = 0;
    for (const part of kx.batches(effects)) {
      const rows = await q.all(q.k.insertInto("effects").values(part.map((e) => ({
        repo: e.item.repo, number: e.item.number, kind: e.kind, effect_key: e.key, payload: json(e), by_login: e.as, state: "pending", next_at: at, created_at: at,
      }))).onConflict((oc) => oc.doNothing()).returning("id"));
      for (const r of rows) ids.push(Number(r.id));
    }
  });
  return ids;
}

export async function dueEffects(db: Db, now: string, limit: number): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("effects").select(EFFECT_COLS).where("state", "=", "pending").where("next_at", "<=", now).orderBy("next_at").orderBy("id").limit(limit));
  return rows.map((r) => effectRowOf(r as EffectDbRow));
}

/** Ends one send: done or failed for good, or pending again at `nextAt`. Every call counts one try. */
export async function finishEffect(db: Db, id: number, o: { state: "done" | "failed" | "pending"; at: string; nextAt?: string; error?: string; result?: unknown }): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.updateTable("effects").set((eb) => ({
      state: o.state, tries: eb("tries", "+", 1), next_at: o.state === "pending" ? (o.nextAt ?? o.at) : eb.ref("next_at"),
      done_at: o.state === "done" ? o.at : null, error: o.error ?? null, result: o.result === undefined ? null : json(o.result),
    })).where("id", "=", id));
  });
}

export async function effectsOf(db: Db, item: ItemKey): Promise<EffectRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("effects").select(EFFECT_COLS).where("repo", "=", item.repo).where("number", "=", item.number).orderBy("id"));
  return rows.map((r) => effectRowOf(r as EffectDbRow));
}

/** The effects of each item, oldest first, by `repo#number` (effectsOf over a set); an item with none is absent. 1 statement per chunk of 10,000 items. */
export async function effectsOfMany(db: Db, items: readonly ItemKey[]): Promise<Map<string, EffectRow[]>> {
  const out = new Map<string, EffectRow[]>();
  if (!items.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(items.map((i): [string, number] => [i.repo, i.number]))) effectsFrom(await q.all(effectsQuery(db, part), { label: "item.effectsOfMany" }), out);
  return out;
}

/** The effects of `pairs`, oldest first (effectsOfMany's statement). */
export const effectsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) =>
  queryDb(db).k.selectFrom("effects").select([...EFFECT_COLS, "repo", "number"]).where(kx.refIn(db, "effects", pairs)).orderBy("id");

/** Adds the rows of effectsQuery to `out`, by `repo#number`. */
export function effectsFrom(rows: readonly unknown[], out = new Map<string, EffectRow[]>()): Map<string, EffectRow[]> {
  for (const r of rows as (EffectDbRow & { repo: string; number: number | string })[]) {
    const e = effectRowOf(r);
    const key = keyOf({ repo: r.repo, number: Number(r.number) });
    const list = out.get(key);
    if (list) list.push(e);
    else out.set(key, [e]);
  }
  return out;
}
