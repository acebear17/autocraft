// The 10-item smoke scenario (core-v2 plan, T1.13 and T2.7): one item per main path through the core, in two repos with
// two maintainers. Each act names what the item should go through; `SMOKE_EXPECT` says where each should end once the core
// runs on real wiring.
import type { ItemKey, State, WaitKind } from "../../src/item/contract.ts";
import type { Scenario, SimWorld } from "./contract.ts";
import { SIM_MENTION } from "./world.ts";

const MIN = 60_000;
export const SMOKE_REPOS = ["app", "lib"];
export const SMOKE_MAINTAINERS = ["mira", "tomas"];
const AUTHOR = "contributor";

/** Where each smoke item should end, in act order: a state, and for waiting the wait kind. */
export const SMOKE_EXPECT: { name: string; state: State; wait?: WaitKind }[] = [
  { name: "merge, green CI", state: "merged" },
  { name: "review and merge, green CI", state: "merged" },
  { name: "merge, red CI: ci-fix pushes, then green", state: "merged" },
  { name: "merge, conflicting: conflict task merges the default branch", state: "merged" },
  { name: "review: the recommendation asks, the answer yes merges", state: "merged" },
  { name: "merge, then hold", state: "parked" },
  { name: "issue: implement and merge, its PR (an 11th item) merges and closes it", state: "closed" },
  { name: "merge, the approver's runner offline, back later", state: "merged" },
  { name: "merge, transient CI failure: rerun, then green", state: "merged" },
  { name: "review and merge, a blocking finding, a workspace failure on the next pod start: backoff, the fix, then merged", state: "merged" },
];

/** The 10-item smoke scenario: T1.13 runs it against stubs, T2.7 on real wiring. */
export function smokeScenario(): Scenario {
  const items: ItemKey[] = [];
  const say = (i: number, who: string, text: string) => async (w: SimWorld) => { await w.github.comment(items[i]!, who, `${SIM_MENTION} ${text}`); };
  const [mira, tomas] = SMOKE_MAINTAINERS as [string, string];
  return {
    name: "smoke",
    repos: SMOKE_REPOS,
    maintainers: SMOKE_MAINTAINERS,
    settleMs: 6 * 60 * MIN,
    steps: [
      { atMs: 0, act: async (w) => {
        await w.runners.connect(mira, { slots: 4 });
        await w.runners.connect(tomas, { slots: 2, optIn: { repos: "all" } });
        for (let i = 0; i < 10; i++) {
          const repo = SMOKE_REPOS[i % 2]!;
          items.push(i === 6 ? await w.github.openIssue({ repo, author: AUTHOR }) : await w.github.openPr({ repo, author: AUTHOR }));
        }
        // 3: CI fails at the opening head; the ci-fix task's push turns it green.
        await w.github.checks(items[2]!, { state: "red", failing: [{ id: "test lib::parses", check: "ci / test" }] });
        // 4: a conflict with the default branch.
        await w.github.mergeable(items[3]!, "conflicting");
        // 9: a time-out on the first CI run.
        await w.github.checks(items[8]!, { state: "red", transient: true, durationMs: 5 * MIN });
        w.runners.script(items[9]!, "review", [{ outcome: "replied", summary: "One blocking finding.", findings: [{ title: "Off-by-one in the parser", detail: "The loop skips the last byte.", blocking: true, file: "src/lib.rs", line: 12 }], accepted: true }]);
      } },
      { atMs: 1 * MIN, act: say(0, mira, "merge") },
      { atMs: 1 * MIN, act: say(1, tomas, "review and merge") },
      { atMs: 2 * MIN, act: say(2, mira, "merge") },
      { atMs: 2 * MIN, act: say(3, tomas, "merge") },
      { atMs: 3 * MIN, act: say(4, mira, "review") },
      { atMs: 3 * MIN, act: say(5, tomas, "merge") },
      { atMs: 4 * MIN, act: say(5, tomas, "hold") },
      { atMs: 4 * MIN, act: say(6, mira, "implement and merge") },
      { atMs: 5 * MIN, act: async (w) => { await w.runners.disconnect(tomas); await say(7, tomas, "review and merge")(w); } },
      { atMs: 5 * MIN, act: say(8, mira, "merge") },
      // 10: the next workspace start fails.
      { atMs: 5 * MIN, act: async (w) => { w.pods.fail("workspace", "workspace", 1); await say(9, mira, "review and merge")(w); } },
      // 5: the review's recommendation is asked by now; a yes runs it.
      { atMs: 60 * MIN, act: say(4, mira, "yes") },
      // 8: the approver's runner comes back.
      { atMs: 90 * MIN, act: async (w) => { await w.runners.connect(tomas); } },
    ],
  };
}
