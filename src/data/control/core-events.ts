// The item core's re-checks for control writes (design 2.6): a repo or the global switch, a breaker, a daily limit, a source
// size limit. Each
// re-runs the items paused on it (wait `paused`). The item core is loaded on first use: it reads these modules itself.
import type { Db } from "../../db/index.ts";
import type { RecheckEvent } from "../../item/contract.ts";
import { OUTSIDE_SURGE_KEY } from "./trips.ts";

async function send(db: Db, events: RecheckEvent[]): Promise<void> {
  if (!events.length) return;
  try {
    const { emit } = await import("../../item/events.ts");
    await emit(db, ...events);
  } catch (e) {
    // The sweep re-runs every waiting item: a lost re-check is a delay.
    console.error(`core: control re-check not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Repo switches that changed; `null` for the global pipeline switch (ref `switch:*`). */
export async function switchesChanged(db: Db, repos: (string | null)[]): Promise<void> {
  const at = new Date().toISOString();
  await send(db, repos.map((repo): RecheckEvent => ({ kind: "switch-changed", repo, at, keys: [{ kind: "paused", ref: `switch:${repo ?? "*"}` }] })));
}

/** Breakers (stage_trips keys: `<stage>`, `<stage>:<repo>`, or the outside-surge key) that tripped or were resumed. */
export async function breakersChanged(db: Db, keys: string[]): Promise<void> {
  const at = new Date().toISOString();
  await send(db, [...new Set(keys)].map((key): RecheckEvent => ({
    kind: "breaker-changed", ref: `breaker:${key}`, at,
    // A repo's merge breaker (`merge:<repo>`) also stops the merges already queued: their rows wait `ci` on the repo's queue.
    keys: [{ kind: "paused", ref: key === OUTSIDE_SURGE_KEY ? "surge" : `breaker:${key}` }, ...(key.startsWith("merge:") ? [{ kind: "ci" as const, ref: `queue:${key.slice("merge:".length)}` as const }] : [])],
  })));
}

/** The source size limit (`source_max_mib`) of these repos changed: the items held by a source over it are re-checked. */
export async function sourceLimitChanged(db: Db, repos: string[]): Promise<void> {
  const at = new Date().toISOString();
  await send(db, [...new Set(repos)].map((repo): RecheckEvent => ({ kind: "source-limit-changed", repo, at, keys: [{ kind: "paused", ref: `source-size:${repo}` }] })));
}

/** Daily limits of steps that were set or whose count was reset. */
export async function limitsChanged(db: Db, steps: string[]): Promise<void> {
  const at = new Date().toISOString();
  await send(db, [...new Set(steps)].map((step): RecheckEvent => ({ kind: "limit-changed", ref: `limit:${step}`, at, keys: [{ kind: "paused", ref: `limit:${step}` }] })));
}
