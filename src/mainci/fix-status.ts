// What AutoCraft is doing about a red default branch, in words for the Main CI page: the repo's red-main PR (src/item/red-main.ts)
// and that PR's state line. Read-only.
import { loadMainFixApprovals } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";
import { itemId } from "../item/contract.ts";
import { redMainState, type RedMainState } from "../item/red-main.ts";
import { views } from "../item/view.ts";

/**
 * The text of each head, by repo and head joined by a NUL; null when the repo has no red-main PR and nothing is to be done. Only
 * repos with the Fix red main approval or a red head can have a red-main PR open, so only theirs are read.
 */
export async function autocraftTexts(db: Db, heads: { repo: string; headSha: string; state: string }[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!heads.length) return out;
  const approved = await loadMainFixApprovals(db, [...new Set(heads.map((h) => h.repo))]);
  const repos = [...new Set(heads.filter((h) => approved.has(h.repo) || h.state === "red").map((h) => h.repo))];
  const states = new Map<string, RedMainState>(await Promise.all(repos.map(async (r) => [r, await redMainState(db, r)] as const)));
  const lines = await views(db, [...states.values()].flatMap((s) => (s.pr ? [s.pr] : [])));
  for (const h of heads) {
    const s = states.get(h.repo);
    const k = `${h.repo}\0${h.headSha}`;
    if (s?.pr) {
      const line = lines.get(itemId(s.pr))?.line;
      out.set(k, line ? `fix PR #${s.pr.number}: ${line}` : `opened fix PR #${s.pr.number}`);
    } else if (s?.opening) out.set(k, "opening a fix PR");
    else out.set(k, h.state === "red" && approved.has(h.repo) ? "fix PR not opened yet" : null);
  }
  return out;
}
