// Each user's "Interactive slots" for their user-local helpers (runners user settings, `interactive_slots`): the calls all
// their helpers may hold on the interactive lane together (claimCall with `interactiveLane`). Only calls on the interactive
// lane (remote_calls.lane) use these slots, and they use no other slot. No row means the default: 1 for an operator and for a
// shared runner (a user whose settings take everything: not Manual only, every repo, every task, every item), 0 for others. So the
// chat router's reading (read.ts) finds a shared runner first, and the sender's own runner stays its fallback. Discord calls
// (discord.*) run in the Interactive slots of any maintainer's or operator's Task Runner whose settings take them, a shared
// runner's first (src/remote/calls.ts claimOrder); one whose data includes a private repo needs write permission on it
// (enqueueCall), as every other call.
import type { Db } from "../db/index.ts";
import { INTERACTIVE_SLOTS_MAX, laneOf, loadUserSettings, saveUserSettings, type UserSettings } from "../data/runners/index.ts";

export { INTERACTIVE_SLOTS_MAX };
export const INTERACTIVE_SLOTS_KEY = "interactive_slots";
/** The first helper version that runs the interactive lane; older ones are offered interactive calls in their ordinary claims. */
export const INTERACTIVE_HELPER = "1.4.0";
/** Whether a call runs on the interactive lane. */
export const interactive = (r: { lane: string | null; prompt_id: string }): boolean => laneOf(r) === "interactive";

/** The settings that make a user's runners shared runners: they take everything. */
export type SharedSettings = Pick<UserSettings, "manualOnly" | "repos" | "skipTasks" | "taskItems">;
/** Whether the settings take everything: not Manual only, every repo, every task and every item. */
export const takesEverything = (s: SharedSettings): boolean => !s.manualOnly && !s.repos.length && !s.skipTasks.length && s.taskItems === "all";

/** The slots of loaded settings: the stored number, else 1 for an operator or a shared runner and 0 for others. */
export const slotsOf = (s: SharedSettings & Pick<UserSettings, "interactiveSlots">, role: string): number =>
  s.interactiveSlots ?? (role === "operator" || takesEverything(s) ? 1 : 0);

/**
 * The slots that take other people's questions (a read-only `do`, src/runner/core-route.ts): the stored number, else 1 for a shared
 * runner. An operator's default slot serves Discord calls alone.
 */
export const questionSlotsOf = (s: SharedSettings & Pick<UserSettings, "interactiveSlots">): number => s.interactiveSlots ?? (takesEverything(s) ? 1 : 0);

export async function userInteractiveSlots(db: Db, login: string, role: string): Promise<number> {
  return slotsOf((await loadUserSettings(db, [login])).get(login.toLowerCase())!, role);
}

/** A count from a request body, checked: a whole number from 0 to INTERACTIVE_SLOTS_MAX; throws with the reason for a bad one. */
export function parseInteractiveSlots(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > INTERACTIVE_SLOTS_MAX) throw new Error(`interactiveSlots must be a whole number from 0 to ${INTERACTIVE_SLOTS_MAX}`);
  return raw;
}

/** Stores the user's slots; a change is audited. */
export async function setUserInteractiveSlots(db: Db, login: string, role: string, slots: number): Promise<number> {
  return slotsOf(await saveUserSettings(db, login, { interactiveSlots: slots }, login), role);
}
