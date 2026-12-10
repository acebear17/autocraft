// The Repos page's mock reads: the tracked repos with their counts, so each role sees what it may act on.
import type { Api } from "../client";
import type { MaintainRepo, User } from "../types";
import { mayFlipMock, repoOnMock } from "./repoSwitchMock";

const REPOS: Omit<MaintainRepo, "on" | "trips">[] = [
  { name: "photocraft", canRun: false, open: 186, started: 9, waiting: 3, mergedWeek: 31 },
  { name: "designcraft", canRun: false, open: 94, started: 3, waiting: 1, mergedWeek: 12 },
  { name: "wordcraft", canRun: false, open: 41, started: 0, waiting: 0, mergedWeek: 6 },
  { name: "deckcraft", canRun: false, open: 32, started: 1, waiting: 0, mergedWeek: 3 },
];

/** Repos whose merge breaker is paused; the Pipeline mock resumeTrip clears one. */
export const pausedBreakers = new Set(["merge:designcraft"]);

export function createMaintainMock(me: User): Pick<Api, "maintain"> {
  const repos = structuredClone(REPOS);
  return {
    maintain: {
      async repos(): Promise<MaintainRepo[]> {
        const mine = repos.map((r) => ({ ...r, on: repoOnMock(r.name), canRun: mayFlipMock(me, r.name), trips: pausedBreakers.has(`merge:${r.name}`) ? [{ key: `merge:${r.name}`, text: "Merges paused by an operator while the release branch is cut.", canResume: mayFlipMock(me, r.name) }] : [] }));
        return new Promise((res) => setTimeout(() => res(structuredClone(mine)), 60));
      },
      async asked() {
        return { count: 1, questions: 0, notes: 1 };
      },
    },
  };
}
