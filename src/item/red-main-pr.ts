// The GitHub writes of the red-main PR (design 4.4), as the outbox's writers of `open-red-main-pr` and `close-red-main-pr`
// (installed with the other writers through installEffectWriters). Both are safe to repeat: the open adopts the PR an
// earlier try opened, and the close counts a PR that is no longer open as done. T2.6.
import type { Db } from "../db/index.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import type { EffectWriters } from "../effects/outbox.ts";
import { InfraError } from "../effects/infra.ts";
import { itemId, type ItemKey } from "./contract.ts";
import { eventApplied, loadItemRow } from "../data/item/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadMainFixApprovals } from "../data/control/index.ts";
import { mainIsRed, redMainHead, redMainIntentKey, sendRedMainIntent, type RedMainOpened } from "./red-main.ts";
import { guardRepo, type GuardedRepo } from "../github/guard.ts";
import type { By } from "../github/guard.ts";
import { ghClosePr, ghDeleteOwnBranch, ghOpenPr, httpStatus, pushOwnBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { ownPrSelect } from "../github/adopt.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { exec as realExec, fixupDir, Git, type Exec, type ExecResult } from "../github/git.ts";
import { Client, ONE_QUERY, writeItemNode, type Querier } from "../mirror.ts";
import { ownerOf, slugOf } from "../owners.ts";

type OpenEffect = Extract<Effect, { kind: "open-red-main-pr" }>;
type CloseEffect = Extract<Effect, { kind: "close-red-main-pr" }>;

/** The audit login of these writes. */
const ACTOR = "red-main";
/** The repo grant's caller: the repo's Fix red main approval is a person's standing instruction, checked by the writers. */
const BY: By = { operator: ACTOR };
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;

/** GitHub's side of the two writes. */
export type RedMainGithub = {
  /**
   * The open red-main PR from `branch`, adopted when an earlier try opened it, else made: the branch with one empty commit
   * on `head`, dated `at` (the effect's time, so every try makes the same commit), then the PR.
   */
  open(db: Db, e: OpenEffect, head: string, at: string): Promise<RedMainOpened>;
  /** Reads the PR into the mirror; true when the mirror has it with its head. */
  mirror(db: Db, pr: ItemKey): Promise<boolean>;
  /** Closes the PR with a comment and deletes its branch; `not-open` when GitHub had it closed or merged already (the branch is deleted all the same). */
  close(db: Db, e: CloseEffect, headRepo: string | null): Promise<"closed" | "not-open">;
};

export type RedMainWriteDeps = { github: RedMainGithub; now: () => Date };

/**
 * Opens the PR, reads it into the mirror and applies its intent. The default branch turning green, or the approval being
 * revoked, before the write is sent ends it with nothing written. A PR the mirror or the core has not taken yet is retried
 * (the next try adopts the PR), so the effect is done only once the PR carries its intent.
 */
export async function writeRedMainOpen(db: Db, e: OpenEffect, row: EffectRow, d: RedMainWriteDeps): Promise<{ skipped: string } | RedMainOpened> {
  const repo = e.item.repo;
  const head = redMainHead(e.branch);
  if (!head) throw new Error(`${e.branch} is not a red-main branch`);
  if (!(await mainIsRed(db, repo, d.now().getTime()))) return { skipped: "the default branch is not red any more" };
  const approval = (await loadMainFixApprovals(db, [repo])).get(repo);
  if (!approval) return { skipped: "Fix red main is not approved for the repository any more" };
  const at = d.now().toISOString();
  const pr = await d.github.open(db, e, head, row.createdAt);
  const key: ItemKey = { repo, number: pr.number };
  if (!(await d.github.mirror(db, key))) throw new InfraError("github", `${itemId(key)} is not in the mirror yet`);
  await sendRedMainIntent(db, key, approval.by, at);
  if (!(await eventApplied(db, key, redMainIntentKey(key)))) throw new InfraError("github", `${itemId(key)} does not carry its intent yet`);
  return pr;
}

/** Closes the PR and deletes its branch, unless the default branch is red again or the PR is merging or merged. */
export async function writeRedMainClose(db: Db, e: CloseEffect, _row: EffectRow, d: RedMainWriteDeps): Promise<{ skipped: string } | { closed: boolean }> {
  if (await mainIsRed(db, e.item.repo, d.now().getTime())) return { skipped: "the default branch is red again" };
  const row = await loadItemRow(db, e.item);
  if (row?.state === "merged" || row?.mergeStarted) return { skipped: "the pull request is merging or merged" };
  const it = (await loadItems(db, [e.item], "pr")).get(itemId(e.item));
  if (it?.state === "MERGED") return { skipped: "the pull request is merged" };
  return { closed: (await d.github.close(db, e, it?.head_repo ?? null)) === "closed" };
}

/** The two writers, for installEffectWriters. */
export function redMainWriters(deps?: Partial<RedMainWriteDeps>): Pick<EffectWriters, "open-red-main-pr" | "close-red-main-pr"> {
  const d: RedMainWriteDeps = { github: deps?.github ?? githubOf(), now: deps?.now ?? (() => new Date()) };
  return {
    "open-red-main-pr": (db, e, row) => writeRedMainOpen(db, e, row, d),
    "close-red-main-pr": (db, e, row) => writeRedMainClose(db, e, row, d),
  };
}

// ---- GitHub ---------------------------------------------------------------------------------------------------------------

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

/** A failed write: GitHub's refusal is final, anything else is retried by the outbox. */
function failed(what: string, r: ExecResult): Error {
  const why = `${what}: ${oneLine(r.stderr || r.stdout) || `exit code ${r.code}`}`;
  const status = httpStatus(r);
  return status !== null && status >= 400 && status < 500 && status !== 429 ? new Error(why) : new InfraError("github", why);
}

async function grantOf(db: Db, repo: string): Promise<GuardedRepo> {
  const g = await guardRepo(db, repo, "main-fix", BY);
  if ("refused" in g) throw new Error(g.refused);
  return g;
}

/** GitHub through src/github/write.ts: commits in the cached bare clone, pushes to the pipeline's fork (the repo itself on the app identity). */
export function githubOf(o: { exec?: Exec; root?: string; querier?: () => Querier } = {}): RedMainGithub {
  const run = o.exec ?? realExec;
  const root = o.root ?? fixupDir();
  let client: Querier | undefined;
  const querier = o.querier ?? (() => (client ??= new Client(1000, undefined, { waits: false })));
  const w = (db: Db): Writer => ({ db, login: ACTOR });

  return {
    async open(db, e, head, at) {
      const repo = e.item.repo;
      const g = await grantOf(db, repo);
      const who = await pipelineActor(db, repo, run);
      const fork = await forkOf(w(db), g, run, who.login, repo);
      const owner = fork.split("/")[0]!;
      const sel = await ownPrSelect(db, repo, [owner], e.base);
      const find = async (): Promise<RedMainOpened | null> => {
        const r = await run("gh", ["pr", "list", "--repo", slugOf(repo), "--state", "open", "--head", e.branch, "--json", sel.json, "--jq", sel.jq]);
        const url = r.code === 0 ? r.stdout.trim().split("\n")[0] ?? "" : "";
        const m = PR_URL.exec(url);
        return m ? { number: Number(m[1]), url } : null;
      };
      const found = await find();
      if (found) return found;

      const git = new Git(run, root, repo);
      if (!(await git.fetchCommit(ownerOf(repo), repo, head))) throw new InfraError("github", `${repo}: the default-branch head ${head.slice(0, 12)} could not be fetched`);
      const tree = (await git.must(["rev-parse", `${head}^{tree}`])).trim();
      const date = new Date(Date.parse(at) || Date.now()).toISOString();
      const env = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      const commit = (await git.must(["commit-tree", tree, "-p", head, "-F", "-"], { input: `${e.title}\n`, env })).trim();
      const push = await pushOwnBranch(w(db), g, git, "red-main-push", { repo, remote: fork, branch: e.branch, sha: commit }, { head, fork });
      if (push.code !== 0) throw failed(`${repo}: the red-main branch was not pushed`, push);
      const pr = await ghOpenPr(w(db), g, run, "red-main-pr", { repo, target: `${repo}:${e.branch}`, base: e.base, head: `${owner}:${e.branch}`, title: e.title, body: e.body },
        { by: "fixed" }, { branch: e.branch, head });
      const url = pr.stdout.trim().split("\n").pop() ?? "";
      const m = PR_URL.exec(url);
      if (pr.code === 0 && m) return { number: Number(m[1]), url };
      // A create whose answer was lost may have opened it.
      const again = await find();
      if (again) return again;
      throw failed(`${repo}: the red-main pull request was not opened`, pr);
    },

    async mirror(db, pr) {
      const has = async () => !!(await loadItems(db, [pr], "pr")).get(itemId(pr))?.head_oid;
      if (await has()) return true;
      const sentAt = new Date();
      const data = await querier().query(ONE_QUERY, { owner: ownerOf(pr.repo), name: pr.repo, number: pr.number }) as { repository?: { issueOrPullRequest?: Parameters<typeof writeItemNode>[2] } };
      await writeItemNode(db, pr.repo, data.repository?.issueOrPullRequest, sentAt);
      return await has();
    },

    async close(db, e, headRepo) {
      const repo = e.item.repo;
      const g = await grantOf(db, repo);
      const closed = await ghClosePr(w(db), g, run, { repo, number: e.item.number }, { by: "fixed" },
        "The default branch is green again, so this pull request is no longer needed.", { branch: e.branch });
      if (closed.code !== 0) {
        // A try whose close went through and whose branch delete failed finds the PR closed.
        const state = await run("gh", ["pr", "view", String(e.item.number), "--repo", slugOf(repo), "--json", "state", "--jq", ".state"]);
        if (state.code !== 0 || state.stdout.trim() === "OPEN") throw failed(`${itemId(e.item)}: the red-main pull request was not closed`, closed);
      }
      const remote = headRepo && headRepo.includes("/") ? headRepo : await forkOf(w(db), g, run, (await pipelineActor(db, repo, run)).login, repo);
      const del = await ghDeleteOwnBranch(w(db), g, run, { repo, remote, branch: e.branch }, { pr: e.item.number });
      if (del.code !== 0) throw failed(`${itemId(e.item)}: the red-main branch was not deleted`, del);
      return closed.code === 0 ? "closed" : "not-open";
    },
  };
}
