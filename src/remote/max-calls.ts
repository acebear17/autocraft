// Each Task Runner's "Max calls at once" (remote_helpers.max_calls): the most calls the runner holds leases on outside the own
// lane (claimCall), and the calls it runs at once (ClaimReply.maxCalls). Unset means DEFAULT_MAX_CALLS.
import type { Db } from "../db/index.ts";
import { runnerChanged } from "./core-events.ts";
import { DEFAULT_MAX_CALLS, MAX_CALLS_MAX, saveRunnerMaxCalls } from "../data/runners/index.ts";
import { addAudit } from "../data/control/index.ts";

export { DEFAULT_MAX_CALLS, MAX_CALLS_MAX };

/** A limit from a request body, checked: a whole number from 1 to MAX_CALLS_MAX; throws with the reason for a bad one. */
export function parseMaxCalls(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_CALLS_MAX) throw new Error(`maxCalls must be a whole number from 1 to ${MAX_CALLS_MAX}`);
  return raw;
}

/**
 * Stores the limit of `login`'s runner `tokenId`; a change is audited, and the items waiting on the user's runners are re-checked.
 * False when the user has no such live runner.
 */
export async function setRunnerMaxCalls(db: Db, login: string, tokenId: number, max: number, now: number = Date.now()): Promise<boolean> {
  const out = await saveRunnerMaxCalls(db, { tokenId, login, max, now });
  if (!out) return false;
  if (out.was !== max) {
    await addAudit(db, [{ login, action: "max-calls", target: login, details: { id: tokenId, maxCalls: max, was: out.was } }]);
    await runnerChanged(db, login);
  }
  return true;
}
