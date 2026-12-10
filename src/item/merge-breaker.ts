// A repo's merge breaker (design 5.1 paused): `merge:<repo>` pauses every merge of the repo (facts.ts pausesOf) but the
// red-main PR's. Nothing trips it now. A bug a review finds in code that landed, or a red default branch, never does: a post-merge review's blocking findings get follow-up issues,
// fixed through ordinary pull requests (src/effects/followups.ts). It is kept for a future trigger. Operators and the repo's maintainers resume an open one.
import { loadTrips, resumeTrips } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";

/** The breaker key of a repo's merges (stage_trips.stage); its paused wait's ref is `breaker:merge:<repo>`. */
export const mergeBreakerKey = (repo: string): string => `merge:${repo}`;
export const isMergeBreakerKey = (key: string): boolean => key.startsWith("merge:") && key.length > "merge:".length;

/** The evidence of a trip a post-merge review made (`postmerge:<repo>#<number>@<task>`), from when its findings paused merges. */
const fromPostMerge = (e: string): boolean => /^postmerge:.+#[1-9][0-9]*@[1-9][0-9]*$/.test(e);

/**
 * Resumes each active merge breaker whose evidence is all from post-merge reviews, which no longer pause merges: the trips
 * they left before. A trip with any other evidence stays. The resume re-checks the evidence it judged, so a trip that gained
 * other evidence meanwhile stays. Returns the keys lifted; once those trips are gone it finds nothing.
 */
export async function liftPostMergeTrips(db: Db): Promise<string[]> {
  const trips = [...(await loadTrips(db, { active: true })).values()]
    .filter((t) => isMergeBreakerKey(t.stage) && t.evidence.length > 0 && t.evidence.every(fromPostMerge));
  const lifted: string[] = [];
  for (const t of trips) {
    const done = await db.write(async () => {
      const now = (await loadTrips(db, { active: true, keys: [t.stage] })).get(t.stage);
      if (!now || JSON.stringify(now.evidence) !== JSON.stringify(t.evidence)) return false;
      return (await resumeTrips(db, [t.stage], "pipeline")).length > 0;
    });
    if (done) lifted.push(t.stage);
  }
  return lifted;
}
