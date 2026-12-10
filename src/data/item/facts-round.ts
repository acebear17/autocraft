// The conditional rows of item facts (src/item/facts.ts gather) in one statement per round (one per COLUMNS columns when a round
// asks for more): after the per-item rows
// (facts-query.ts), the facts know which rarer rows their items need (a red head's stored failures, an own CI run and its build
// task, the questions behind an answered restart, a car's lines, a dependant's files) and read them all at once. Each asked
// set is one column, the statement of the loader that reads it alone, decoded by that loader's own decode, so the maps are the
// ones the loaders give. A key that was asked and has no row is recorded as asked (`asked`), so the caller tells "none" from
// "not read".
import type { SelectQueryBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { EventLine, ItemKey, ItemRow, Question } from "../../item/contract.ts";
import type { Task } from "../../task/contract.ts";
import { eventLinesFrom, eventLinesQuery, eventsAppliedFrom, eventsAppliedQuery, instructionsFrom, instructionsQuery, itemRowsFrom, itemRowsQuery, questionsFrom, questionsQuery } from "./index.ts";
import { rowsOf } from "./facts-query.ts";
import { ciTimesFrom, ciTimesQuery } from "./ci-duration.ts";
import { ownFaultQuery, tasksAllQuery, tasksFrom } from "../task/index.ts";
import { buildTasksFrom, buildTasksQuery, ciRunsAtFrom, ciRunsAtQuery, stepTasksFrom, stepTasksQuery, type CiRunRow, type TaskRecord } from "../build/index.ts";
import { failuresFrom, failuresKey, mainFailuresQuery, prHeadFailuresQuery, requiredCheckNamesFrom, requiredCheckNamesQuery, type MainFailures, type PrHeadFailures } from "../merge/index.ts";
import { batchViews, toBatchView } from "../merge/read.ts";
import { jobsFrom, jobsQuery } from "../jobs/queue.ts";
import type { JobRow } from "../jobs/types.ts";
import type { BatchView } from "../merge/types.ts";
import { itemsFrom, itemsQuery } from "../mirror/items.ts";
import { checksFrom, checksQuery } from "../mirror/checks.ts";
import { filesQuery, rowsByRef } from "../mirror/activity.ts";
import { mainCiFrom, mainCiQuery } from "../mirror/mainci.ts";
import type { FileRow, ItemOf, MainHeadSummary, PrChecksView } from "../mirror/types.ts";

/** What one round reads; each set left out or empty reads nothing. */
export type RoundAsks = {
  /** Stored failures of PR heads (loadPrHeadFailures). */
  prHeadFailures?: readonly (readonly [string, string])[];
  /** Stored failures of default-branch heads (loadMainFailures). */
  mainFailures?: readonly (readonly [string, string])[];
  /** The stored default-branch heads of repos (loadMainCi). */
  mainCi?: readonly string[];
  /** Whether a run ended on AutoCraft's own fault after this time (ownFaultAfter). */
  ownFault?: { after: string | null };
  /** AutoCraft CI runs at heads (loadCiRunsAt), with the build tasks they name (loadTasks). */
  ciRuns?: readonly { repo: string; number: number; head: string }[];
  /** Build tasks by id (loadTasks). */
  tasks?: readonly number[];
  /** Every question of the items (questionsOf). */
  questions?: readonly ItemKey[];
  /** Every task of the items (tasksOf). */
  history?: readonly ItemKey[];
  /** Repos' CI times (ciTimesMsOf). */
  ciTimes?: readonly string[];
  /** Repos' required check names (loadRequiredCheckNames). */
  required?: readonly string[];
  /** A step's build tasks of the items (loadStepTasks). */
  stepTasks?: { step: string; items: readonly ItemKey[]; perItem: number };
  /** Merge batches by id (loadBatches). */
  batches?: readonly number[];
  /** Stored checks of PRs (loadChecks). */
  checks?: readonly ItemKey[];
  /** The newest history lines of items (eventLines with a limit). */
  eventLines?: { items: readonly ItemKey[]; limit: number };
  /** Each person's latest instruction on the items (latestInstructions). */
  instructions?: { items: readonly ItemKey[]; counts: (kind: string, data: Record<string, unknown> | null) => boolean };
  /** Mirror rows by preset (loadItems). */
  cards?: readonly ItemKey[];
  prs?: readonly ItemKey[];
  /** Item rows (loadItemRows). */
  itemRows?: readonly ItemKey[];
  /** Files at the PRs' heads (loadFiles). */
  files?: readonly ItemKey[];
  /** Event keys applied to their items (eventApplied). */
  applied?: readonly { item: ItemKey; key: string }[];
  /** Job rows by id (loadJobs). */
  jobs?: readonly number[];
};

/** What one round read, by the keys its loaders give; `asked` holds every asked key (`<set>:<key>`), with or without a row. */
export type RoundRows = {
  asked: Set<string>;
  prHeadFailures: Map<string, PrHeadFailures>;
  mainFailures: Map<string, MainFailures>;
  mainCi: Map<string, MainHeadSummary[]>;
  ownFault: boolean | null;
  ciRuns: Map<string, CiRunRow>;
  tasks: Map<number, TaskRecord>;
  questions: Map<string, Question[]>;
  history: Map<string, Task[]>;
  ciTimes: Map<string, number[]>;
  required: Map<string, Set<string>>;
  stepTasks: Map<string, TaskRecord[]>;
  batches: Map<number, BatchView>;
  checks: Map<string, PrChecksView>;
  eventLines: Map<string, EventLine[]>;
  instructions: Map<string, Map<string, string>>;
  cards: Map<string, ItemOf<"card">>;
  prs: Map<string, ItemOf<"pr">>;
  itemRows: Map<string, ItemRow>;
  files: Map<string, FileRow[]>;
  applied: Set<string>;
  jobs: Map<number, JobRow>;
};

export const emptyRound = (): RoundRows => ({
  asked: new Set(), prHeadFailures: new Map(), mainFailures: new Map(), mainCi: new Map(), ownFault: null, ciRuns: new Map(), tasks: new Map(), questions: new Map(),
  history: new Map(), ciTimes: new Map(), required: new Map(), stepTasks: new Map(), batches: new Map(), checks: new Map(), eventLines: new Map(), instructions: new Map(),
  cards: new Map(), prs: new Map(), itemRows: new Map(), files: new Map(), applied: new Set(), jobs: new Map(),
});

const ref = (k: ItemKey): string => `${k.repo}#${k.number}`;
const pairsOf = (keys: readonly ItemKey[]): [string, number][] => [...new Map(keys.map((k) => [ref(k), [k.repo, k.number] as [string, number]])).values()];
/** The most columns of one statement. */
const COLUMNS = 400;

/** Whether `asks` reads anything. */
export function roundAsks(asks: RoundAsks): boolean {
  return Object.values(asks).some((v) => (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? ("items" in v ? (v as { items: readonly unknown[] }).items.length > 0 : true) : false));
}

/** Reads `asks` into `into` (a fresh RoundRows by default): one statement for up to COLUMNS columns, each alone (its JSON is not wrapped again by a Postgres wave). */
export async function loadFactsRound(db: Db, asks: RoundAsks, into: RoundRows = emptyRound()): Promise<RoundRows> {
  const cols: { name: string; query: SelectQueryBuilder<any, any, any>; decode: (rows: Record<string, any>[]) => void }[] = [];
  const add = (name: string, query: SelectQueryBuilder<any, any, any>, decode: (rows: Record<string, any>[]) => void): void => { cols.push({ name: `c${cols.length}_${name}`, query, decode }); };
  const mark = (set: string, keys: Iterable<string>): void => { for (const k of keys) into.asked.add(`${set}:${k}`); };
  if (asks.prHeadFailures?.length) {
    add("prHeadFailures", prHeadFailuresQuery(db, asks.prHeadFailures), (r) => { for (const [k, v] of failuresFrom<PrHeadFailures>(r)) into.prHeadFailures.set(k, v); });
    mark("prHeadFailures", asks.prHeadFailures.map(([repo, sha]) => failuresKey(repo, sha)));
  }
  if (asks.mainFailures?.length) {
    add("mainFailures", mainFailuresQuery(db, asks.mainFailures), (r) => { for (const [k, v] of failuresFrom<MainFailures>(r)) into.mainFailures.set(k, v); });
    mark("mainFailures", asks.mainFailures.map(([repo, sha]) => failuresKey(repo, sha)));
  }
  if (asks.mainCi?.length) {
    const repos = [...new Set(asks.mainCi)];
    add("mainCi", mainCiQuery(db, { repos }), (r) => { mainCiFrom(r, into.mainCi); });
    mark("mainCi", repos);
  }
  if (asks.ownFault) add("ownFault", ownFaultQuery(db, asks.ownFault.after), (r) => { into.ownFault = r.length > 0; });
  if (asks.ciRuns?.length) {
    add("ciRuns", ciRunsAtQuery(db, asks.ciRuns), (r) => { ciRunsAtFrom(r, into.ciRuns); });
    // The build tasks the runs name, read in the same statement: the facts ask for a run's task once they have the run.
    add("ciRunTasks", buildTasksQuery(db, ciRunsAtQuery(db, asks.ciRuns).clearSelect().select("c.task_id as id").where("c.task_id", "is not", null).$narrowType<{ id: number }>()), (r) => {
      buildTasksFrom(r, into.tasks);
      for (const t of r) into.asked.add(`tasks:${Number(t.id)}`);
    });
    mark("ciRuns", asks.ciRuns.map((h) => `${h.repo}#${h.number}@${h.head}`));
  }
  if (asks.tasks?.length) {
    add("tasks", buildTasksQuery(db, [...new Set(asks.tasks)]), (r) => { buildTasksFrom(r, into.tasks); });
    mark("tasks", asks.tasks.map(String));
  }
  if (asks.questions?.length) {
    add("questions", questionsQuery(db, pairsOf(asks.questions)), (r) => { questionsFrom(r, into.questions); });
    mark("questions", asks.questions.map(ref));
  }
  if (asks.history?.length) {
    add("history", tasksAllQuery(db, pairsOf(asks.history)), (r) => { tasksFrom(r, into.history); });
    mark("history", asks.history.map(ref));
  }
  for (const repo of new Set(asks.ciTimes ?? [])) {
    add("ciTimes", ciTimesQuery(db, repo), (r) => { into.ciTimes.set(repo, ciTimesFrom(r)); });
    mark("ciTimes", [repo]);
  }
  for (const repo of new Set(asks.required ?? [])) {
    add("required", requiredCheckNamesQuery(db, repo), (r) => { into.required.set(repo, requiredCheckNamesFrom(r)); });
    mark("required", [repo]);
  }
  if (asks.stepTasks?.items.length) {
    const { step, items, perItem } = asks.stepTasks;
    add("stepTasks", stepTasksQuery(db, step, pairsOf(items).map(([repo, number]) => ({ repo, number }))), (r) => { for (const [k, v] of stepTasksFrom(r, perItem)) into.stepTasks.set(k, v); });
    mark("stepTasks", items.map(ref));
  }
  if (asks.batches?.length) {
    const ids = [...new Set(asks.batches)];
    add("batches", batchViews(db).where(kx.inList(db, "b.id", ids, "bigint")), (r) => { for (const b of r) { const v = toBatchView(b); into.batches.set(v.id, v); } });
    mark("batches", ids.map(String));
  }
  if (asks.checks?.length) {
    add("checks", checksQuery(db, pairsOf(asks.checks).map(([repo, number]) => ({ repo, number }))), (r) => { checksFrom(r, into.checks); });
    mark("checks", asks.checks.map(ref));
  }
  if (asks.eventLines?.items.length) {
    const limit = asks.eventLines.limit;
    for (const k of new Map(asks.eventLines.items.map((i) => [ref(i), i])).values()) {
      add("eventLines", eventLinesQuery(db, k, { limit }), (r) => { into.eventLines.set(ref(k), eventLinesFrom(r, true)); });
      mark("eventLines", [ref(k)]);
    }
  }
  if (asks.instructions?.items.length) {
    const { items, counts } = asks.instructions;
    add("instructions", instructionsQuery(db, pairsOf(items)), (r) => { instructionsFrom(r, counts, into.instructions); });
    mark("instructions", items.map(ref));
  }
  for (const [set, keys] of [["cards", asks.cards], ["prs", asks.prs]] as const) {
    if (!keys?.length) continue;
    add(set, itemsQuery(db, pairsOf(keys).map(([repo, number]) => ({ repo, number })), set === "cards" ? "card" : "pr"), (r) => { itemsFrom(r, into[set] as Map<string, never>); });
    mark(set, keys.map(ref));
  }
  if (asks.itemRows?.length) {
    add("itemRows", itemRowsQuery(db, pairsOf(asks.itemRows)), (r) => { itemRowsFrom(r, into.itemRows); });
    mark("itemRows", asks.itemRows.map(ref));
  }
  if (asks.files?.length) {
    add("files", filesQuery(db, pairsOf(asks.files).map(([repo, number]) => ({ repo, number }))), (r) => { for (const [k, v] of rowsByRef<FileRow>(r)) into.files.set(k, v); });
    mark("files", asks.files.map(ref));
  }
  if (asks.applied?.length) {
    add("applied", eventsAppliedQuery(db, asks.applied), (r) => { for (const k of eventsAppliedFrom(r)) into.applied.add(k); });
    mark("applied", asks.applied.map((a) => `${ref(a.item)}:${a.key}`));
  }
  if (asks.jobs?.length) {
    const ids = [...new Set(asks.jobs)];
    add("jobs", jobsQuery(db, ids), (r) => { jobsFrom(r, into.jobs); });
    mark("jobs", ids.map(String));
  }
  const q = queryDb(db);
  for (const part of kx.chunks(cols, COLUMNS)) {
    const raw = ((await q.get(q.k.selectNoFrom(part.map((c) => kx.jsonRows(db, c.query).as(c.name))), { alone: true, label: "item.loadFactsRound" })) ?? {}) as Record<string, unknown>;
    for (const c of part) c.decode(rowsOf(raw[c.name]));
  }
  return into;
}
