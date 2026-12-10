// The reducer's writes before next() applied to the facts in memory (design R3): the step's facts follow its own writes without
// reading them back. Every write the step made before next() is in its plan; the facts are assembled again over the reads of the
// step's load, with the item's own rows changed as the writes changed them in the table.
import type { Db } from "../db/index.ts";
import type { Facts, ItemRow, Question } from "./contract.ts";
import type { Task } from "../task/contract.ts";
import { movedTask, triesRowsAfter, type TaskPatch } from "../data/task/index.ts";
import { itemInputs, reassemble, TASK_WINDOW, type FactsDeps } from "./facts.ts";

/** The writes of one reducer step before next() reads its facts again. */
export type FactsPlan = {
  /** The item's row as the step stored it, with its new version. */
  row: ItemRow;
  /** The tasks moves matched, by id, with what each move set; in the order they ran. */
  moved: { id: number; patch: TaskPatch }[];
  /** The tasks the step inserted, as the table gave them back. */
  inserted: Task[];
  /** The questions the step answered, withdrew or asked, as the table holds them now; in the order written. */
  questions: Question[];
  /** Tasks the step read in full beside its facts (a run's task), which a move may have matched when the facts do not list it. */
  known?: readonly (Task | null)[];
};

/** An empty plan on `row`. */
export const planOn = (row: ItemRow): FactsPlan => ({ row, moved: [], inserted: [], questions: [] });

const byId = <T extends { id: number }>(xs: readonly T[], x: T): T[] => {
  const i = xs.findIndex((y) => y.id === x.id);
  return i < 0 ? [...xs, x].sort((a, b) => a.id - b.id) : xs.map((y, j) => (j === i ? x : y));
};

/**
 * The facts of `prior`'s item after the writes of `plan`, assembled in memory (`reassemble`); null when they must be loaded in full:
 * a write changed what the load's shared reads depend on (src/item/facts.ts reassemble), the tries window or AutoCraft's own chain
 * cannot follow in memory (triesRowsAfter), a move matched a task the facts did not hold, or `prior` came from no load.
 */
export async function applyPlan(db: Db, prior: Facts, plan: FactsPlan, readLater?: FactsDeps["readLater"]): Promise<Facts | null> {
  const before = itemInputs(prior);
  if (!before) return null;
  let live = [...before.live], tasks = [...before.tasks];
  let history = before.history ? [...before.history] : undefined;
  const moved: Task[] = [];
  for (const m of plan.moved) {
    const was = moved.findLast((t) => t.id === m.id) ?? live.find((t) => t.id === m.id) ?? tasks.find((t) => t.id === m.id)
      ?? history?.find((t) => t.id === m.id) ?? plan.known?.find((t) => t?.id === m.id);
    if (!was) return null;
    const now = movedTask(was, m.patch);
    moved.push(now);
    live = now.state === "queued" || now.state === "running" ? byId(live, now) : live.filter((t) => t.id !== now.id);
    if (tasks.some((t) => t.id === now.id)) tasks = byId(tasks, now);
    if (history) history = byId(history, now);
  }
  for (const t of plan.inserted) {
    live = byId(live, t);
    tasks = byId(tasks, t).slice(-TASK_WINDOW);
    if (history) history = byId(history, t);
  }
  // The moves' last state of each task, for the tries rows.
  const last = [...new Map(moved.map((t) => [t.id, t])).values()];
  const triesRows = triesRowsAfter(before.triesRows, plan.row.item, { head: before.head, since: plan.row.triesSince, readSince: before.row.triesSince, moved: last, inserted: plan.inserted });
  if (!triesRows) return null;
  let question = before.question;
  let questions = before.questions ? [...before.questions] : undefined;
  for (const q of plan.questions) {
    if (q.state === "open") question = q;
    else if (question?.id === q.id) question = null;
    if (questions) questions = byId(questions, q);
  }
  return await reassemble(db, prior, {
    row: plan.row, live, question, tasks, triesRows, head: before.head, ...(questions ? { questions } : {}), ...(history ? { history } : {}),
  }, readLater);
}
