// The assignment rule (owner: an item that stops for a person is unassigned, because somebody else may pick it up): the
// pipeline's account is assigned when AutoCraft takes up work on an item and unassigned when the item stops for a person
// (a question, a hold or backlog, the author). Only our own assignment is ever removed (src/github/claim.ts).
import { itemId, type ItemKey, type ItemRow, type State, type Wait } from "../item/contract.ts";
import type { Effect } from "./contract.ts";

type Placed = { state: State; wait: Wait | null; goal: ItemRow["goal"] };

/** AutoCraft works the item: a task or merge runs, or it waits on something other than the author. */
export const worked = (r: Placed): boolean => r.goal !== null && (r.state === "working" || (r.state === "waiting" && r.wait?.kind !== "author"));
/** The item waits on a person: an open question, a hold or backlog, the author. */
export const forPerson = (r: Placed): boolean => r.state === "asking" || r.state === "parked" || (r.state === "waiting" && r.wait?.kind === "author");

/** The assignment effect of a reducer step that moved the item from `before` to `after`; null when it changes neither way. */
export function assignmentEffect(item: ItemKey, before: Placed | null, after: Placed, at: string): Effect | null {
  if (worked(after) && !(before && worked(before))) return { item, as: null, key: `assign:${itemId(item)}:${at}`, kind: "assignment", assign: true };
  if (forPerson(after) && before && worked(before)) return { item, as: null, key: `unassign:${itemId(item)}:${at}`, kind: "assignment", assign: false };
  return null;
}
