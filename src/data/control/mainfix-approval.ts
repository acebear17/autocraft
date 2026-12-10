// Fix red main (control): a per-repo approval of its own beside the repo switch, a row of repo_step_approvals with step `mainfix`.
// A person gives it, so the main-fix step acts in a repo that has it whether or not the repo's automatic work is on, and its calls are the work of who gave it
// (src/data/runners/cross.ts). The table's rows of other steps are from a release before the repo switch and are not read.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "./audit.ts";
import type { SwitchedOn } from "./types.ts";

export const MAINFIX_APPROVAL_STEP = "mainfix";

/** Who approved Fix red main in each repo of `repos` (`"all"`: every repo) and when; a repo without the approval has no entry. */
export async function loadMainFixApprovals(db: Db, repos: readonly string[] | "all"): Promise<Map<string, SwitchedOn>> {
  if (repos !== "all" && !repos.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.repo_step_approvals").select(["repo", "by", "at"]).where("step", "=", MAINFIX_APPROVAL_STEP)
    .$if(repos !== "all", (b) => b.where(kx.inList(db, "repo", [...new Set(repos as readonly string[])]))).orderBy("repo"));
  return new Map(rows.map((r) => [r.repo, { by: r.by, at: r.at }]));
}

/**
 * Gives or revokes Fix red main for a tracked repo (throws for an untracked one), audited as `mainfix-approve` or `mainfix-revoke`.
 * Returns false when it was already in that state.
 */
export async function setMainFixApproval(db: Db, by: string, repo: string, approved: boolean): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    if (!await q.get(q.k.selectFrom("main.tracked_repos").select("name").where("name", "=", repo))) throw new Error(`${repo} is not tracked`);
    const at = new Date().toISOString();
    const changed = approved
      ? await q.all(q.k.insertInto("main.repo_step_approvals").values({ repo, step: MAINFIX_APPROVAL_STEP, by, at })
        .onConflict((oc) => oc.columns(["repo", "step"]).doNothing()).returning("repo"))
      : await q.all(q.k.deleteFrom("main.repo_step_approvals").where("repo", "=", repo).where("step", "=", MAINFIX_APPROVAL_STEP).returning("repo"));
    if (!changed.length) return false;
    await addAudit(db, [{ login: by, action: `mainfix-${approved ? "approve" : "revoke"}`, target: repo, at }]);
    return true;
  });
}
