// The repos the support work runs in, one rule per kind of work. Automatic work runs where the repo's switch is on; the
// cleanup work (status comments, the self-evaluation) runs in every tracked repo. Work a person started or approved is
// the item core's and runs in every tracked repo whatever its switch says.
import type { Db } from "../db/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { trackedNames } from "../repos.ts";

/** `work`, `cards` and `builds`: the repo's switch is on; `cleanup`: every tracked repo. */
export type ScopeFor = "work" | "cards" | "cleanup" | "builds";

/** The repos in scope for `o.for` (`work` when omitted). */
export async function scopeRepos(db: Db, o: { for?: ScopeFor } = {}): Promise<Set<string>> {
  if (o.for === "cleanup") return new Set(await trackedNames(db));
  // The process's held reading of the tracked repos serves this while it is current (src/data/control/held.ts).
  return new Set([...await loadTrackedRepos(db)].filter(([, r]) => r.on).map(([name]) => name));
}
