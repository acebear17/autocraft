// What the v2 handlers share: the state fields copied from a View, the redaction of text a reader may not see, the veiled shape
// of a quiet pull request, and the item cards.
import { WEIGHT_DEFAULT, type ItemKey, type ItemKind, type State, type Talk, type View, type ViewLabel } from "../../../item/contract.ts";
import type { ItemCardFacts } from "../../../data/views/core-items.ts";
import type { RowFactsData } from "../../../data/views/core-query.ts";
import { readerOf, type Reader } from "./reader.ts";
import type { Db } from "../../../db/index.ts";
import type { Req } from "../../types.ts";
import { blankIfHidden } from "../visible.ts";
import type { ItemDuplicate, ItemFacts, ItemResponse, ItemRunnerReason, ItemsRow, QuestionShape, StateFields } from "./shapes.ts";

export const refOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

export const stateFields = (v: View): StateFields => ({
  label: v.label, line: v.line, delayed: v.delayed, state: v.state, goal: v.goal, fullReview: v.fullReview, weight: v.weight, people: v.people, queue: v.queue, task: v.task,
});

export const questionShape = (q: NonNullable<View["question"]>): QuestionShape => ({
  id: q.id, askedAt: q.askedAt, kind: q.kind, text: q.text, yesRuns: q.yesRuns, yesLine: q.yesLine, options: q.options, ...(q.planFeedback ? { planFeedback: true as const } : {}),
});

const NO_CARD: ItemCardFacts = { title: "", author: null, url: null, githubState: "", draft: false, createdAt: null, updatedAt: null, head: null };
export const factsOf = (card: ItemCardFacts | undefined): ItemFacts => { const { head: _head, ...facts } = card ?? NO_CARD; return facts; };
export const NO_ROW_FACTS: RowFactsData = { priority: null, size: null, ci: null, comments: 0, reactions: 0, discord: 0, linked: null, labels: [], team: false, asksYou: false, waitsForRunner: false, duplicate: false };

/** The head of the pull request the page shows, which the page sends back with a request. */
export const headOf = (card: ItemCardFacts | undefined): string | null => card?.head ?? null;

/** A quiet pull request is veiled for a reader without internals (veilRow, veilItem). */
export const veiled = (r: Reader, i: ItemKey): boolean => r.quiet.has(refOf(i));

// ---- the veiled shape: an allow-list ------------------------------------------------------------------------------------------

/** The state each label stands for, so a veiled item's state says no more than its label. */
const STATE_OF_LABEL: Record<ViewLabel, State> = {
  "Not started": "idle", Working: "working", "Waiting for author": "waiting", Waiting: "waiting", "Needs answer": "asking",
  "On hold": "parked", Backlog: "parked", Merged: "merged", Closed: "closed",
};
const VEILED_FACTS: ItemFacts = { title: "", author: null, url: null, githubState: "", draft: false, createdAt: null, updatedAt: null };

/** What a reader without internals sees of a quiet pull request, from its key, kind and label alone: every other field is blank. */
function veiledBase(item: ItemKey, kind: ItemKind, label: ViewLabel): ItemFacts & StateFields & { item: ItemKey; kind: ItemKind; question: null; head: null } {
  return {
    item, kind, ...VEILED_FACTS, label, line: label, delayed: false, state: STATE_OF_LABEL[label], goal: null, fullReview: false, weight: WEIGHT_DEFAULT,
    people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null }, queue: null, task: null, question: null, head: null,
  };
}

/** The state fields as the reader may read them: the label in place of a line that names a repo hidden from the reader. */
export const stateFor = <T extends StateFields>(s: T, r: Reader): T => (blankIfHidden(s.line, r.hidden) === "" ? { ...s, line: s.label } : s);

/** One Items row for the reader: in full, or veiled (a quiet pull request for a reader without internals). */
export function veilRow(r: Reader, x: { v: View; card: ItemCardFacts | undefined; facts: RowFactsData | undefined }): ItemsRow {
  const { v } = x;
  if (veiled(r, v.item)) return { ...veiledBase(v.item, v.kind, v.label), ...NO_ROW_FACTS };
  return {
    item: v.item, kind: v.kind, ...factsOf(x.card), ...(x.facts ?? NO_ROW_FACTS), ...stateFor(stateFields(v), r),
    question: v.question ? questionShape(v.question) : null, head: headOf(x.card),
  };
}

/**
 * The item page's response for the reader: in full, or veiled (a quiet pull request for a reader without internals). `runners`
 * (taskRunnerReasons) names logins and goes to staff only.
 */
export function veilItem(r: Reader, x: { v: View; card: ItemCardFacts | undefined; canAct: boolean; talk: Talk | null; duplicates: ItemDuplicate[]; heldOutside: boolean; runners?: ItemRunnerReason[] }): ItemResponse {
  const { v } = x;
  if (veiled(r, v.item)) return { ...veiledBase(v.item, v.kind, v.label), parts: [], link: null, plan: null, planned: false, investigation: null, breaks: [], canAct: false, talk: null, duplicates: [], heldOutside: false, wait: null };
  return {
    item: v.item, kind: v.kind, ...factsOf(x.card), ...stateFor(stateFields(v), r),
    question: v.question ? questionShape(v.question) : null, head: headOf(x.card), parts: v.parts, link: v.link, plan: v.plan, planned: v.planned, investigation: v.investigation ?? null, breaks: (v.breaks ?? []).filter((b) => r.sees(b.consumer)), canAct: x.canAct, talk: x.talk,
    duplicates: x.duplicates.filter((d) => !veiled(r, d.item)), heldOutside: x.heldOutside, wait: waitFor(v.wait, r),
    ...(r.staff && x.runners?.length && { runners: x.runners }),
  };
}

/** The wait line as the reader may read it: the order key for staff only, and none that names a repo hidden from the reader. */
export function waitFor(w: View["wait"], r: Pick<Reader, "staff" | "sees">): ItemResponse["wait"] {
  if (!w || !r.sees(w.text)) return null;
  return { text: w.text, order: r.staff && r.sees(w.order) ? w.order : null };
}

/** The facts and state of a list entry elsewhere (Home, the merge queue) as the reader may see them: blank for a veiled item. */
export function veilEntry(r: Reader, v: View, card: ItemCardFacts | undefined): ItemFacts & StateFields {
  if (veiled(r, v.item)) {
    const { item: _i, kind: _k, question: _q, head: _h, ...rest } = veiledBase(v.item, v.kind, v.label);
    return rest;
  }
  return { ...factsOf(card), ...stateFor(stateFields(v), r) };
}

export async function reader(db: Db, req: Req): Promise<Reader> {
  return readerOf(db, req);
}

/** History lines a reader without internals does not see: a lost task and a failed effect carry raw infrastructure error text. */
export const historyFor = <T extends Pick<View["history"][number], "kind">>(history: T[], staff: boolean): T[] =>
  staff ? history : history.filter((h) => h.kind !== "run-lost" && h.kind !== "effect-failed");
