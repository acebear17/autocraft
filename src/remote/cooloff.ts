// Cool-off of the user-local mode, per Task Runner credential: a runner that keeps losing leases (no heartbeat, past a time limit),
// keeps giving its bound calls back (offline, not ready: src/runner/core-route.ts giveBackCheck) or keeps failing calls (`ok: false` replies in a row) gets no calls for a while, so a broken runner stops holding and failing calls
// other runners could run, while the same person's other runners keep claiming. It binds that credential, so a new credential starts
// without one; an operator ends it (`autocraft-server remote cooloff clear`). The rules live in the runners module (noteDrops, noteFailure); this file names them for feature code.
import type { Db } from "../db/index.ts";
import * as runners from "../data/runners/index.ts";

export { COOLOFF_MS, DROP_DEDUPE_MS, DROP_LIMIT, DROP_REASON, DROP_WINDOW_MS, FAILURE_COOLOFF_MS, FAILURE_LIMIT, FAILURE_REASON, FAILURE_WINDOW_MS, noteDrops, noteFailure } from "../data/runners/index.ts";

/** An accepted reply ends the credential's run of failures. */
export const noteSuccess = async (db: Db, tokenId: number): Promise<void> => await runners.noteSuccess(db, [tokenId]);

/** When the credential may claim again and why it may not now, or null when it is not cooling off. */
export async function cooloffOf(db: Db, tokenId: number, nowMs: number): Promise<{ until: number; reason: string } | null> {
  const c = (await runners.loadCooloffs(db, [tokenId], nowMs)).get(tokenId);
  return c ? { until: Date.parse(c.until), reason: c.reason } : null;
}

/** Ends the cool-off of one runner credential, or of every runner of a login; returns the tokens that were cooling off. */
export async function clearCooloff(db: Db, target: { tokenId: number } | { login: string }, by: string, nowMs: number = Date.now()): Promise<number[]> {
  return await runners.clearCooloff(db, target, by, nowMs);
}
