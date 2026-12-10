// Carrying a fork's pull request (ItemRow.carry). GitHub refuses AutoCraft's push to the author's branch for good (a workflow
// change on a fork, which no GitHub App may push; a fork that allows no edits by maintainers), a person accepted the refused head,
// and work a person started or approved needs the push (src/item/reduce.ts carries). The writer of the `carry-pr` effect pushes
// the PR's head, unchanged, to AutoCraft's own branch in the base repository (the pipeline account's fork on the legacy identity),
// opens a pull request from it that credits the author, moves the item's work there (ItemEvent `carried`) and closes the carried
// PR with a comment that links the new one. The new PR then goes through the pipeline like any other, and AutoCraft pushes to its
// branch. The carry pushes the author's code where CI runs with the repository's secrets, so it is refused when the author's own
// commits change a workflow or action, and every step re-reads the head live. A carry that cannot go on ends with ItemEvent
// `carry-ended`, which asks or answers the refusal as without a carry. Every step is safe to repeat: the open adopts the PR an
// earlier try opened at the same head, the event is applied once, and a PR that is no longer open counts as closed.
import type { Db } from "../db/index.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectRow } from "../effects/contract.ts";
import { mayHaveSent, type EffectWriters } from "../effects/outbox.ts";
import { InfraError } from "../effects/infra.ts";
import { carryEndedKey, itemId, startedByPerson, type Carried, type Carry, type ItemEvent, type ItemKey, type ItemRow } from "./contract.ts";
import { eventApplied, loadItemRow } from "../data/item/index.ts";
import { loadItems, loadRepos } from "../data/mirror/index.ts";
import { guardRepo, liveOf, type GuardedRepo, type Live } from "../github/guard.ts";
import { ghCloseCarried, ghClosePr, ghOpenPr, httpStatus, pushCarryBranch, type Writer } from "../github/write.ts";
import { forkOf } from "../github/fork.ts";
import { isRateLimited } from "../github/unsent.ts";
import { ownPrSelect } from "../github/adopt.ts";
import { pipelineActor } from "../github/pipeline-account.ts";
import { exec as realExec, failReason, fixupDir, Git, type Exec, type ExecResult } from "../github/git.ts";
import { Client, ONE_QUERY, writeItemNode, type Querier } from "../mirror.ts";
import { ownerOf, slugOf } from "../owners.ts";
import { emit } from "./events.ts";

type CarryEffect = Extract<Effect, { kind: "carry-pr" }>;
export type CarryOpened = { number: number; url: string };

/** The key of the `carried` event the carrying PR gets: once per carried PR and head. */
export const carriedKey = (from: ItemKey, head: string): string => `carried:${itemId(from)}@${head}`;

/**
 * Paths whose change in the author's commits refuses a carry: they decide which jobs the carrying branch's CI runs, with which
 * triggers and secrets. A local action a workflow references elsewhere (`uses: ./path`), a build script or a test is the author's
 * code that CI runs anyway, like every other file of the head, so listing such paths would add no protection: what guards the
 * secrets is a person accepting that exact head (src/item/reduce.ts personAccepted).
 */
export const CARRY_REFUSED_PATHS = /^\.github\/(workflows|actions)\//;

/** GitHub's side of a carry. */
export type CarryGithub = {
  /** The carried PR's head on GitHub now; null when it is not open there. */
  liveHead(db: Db, item: ItemKey): Promise<string | null>;
  /** The files the author's commits change: from their merge base with the default branch to `head`. */
  authorChanges(db: Db, item: ItemKey, head: string): Promise<string[]>;
  /**
   * The open pull requests AutoCraft may adopt on its `branch`, with their heads, whatever their base (a carrying PR someone
   * retargeted is still the carry's). A failed read throws.
   */
  openOn(db: Db, item: ItemKey, branch: string): Promise<{ pr: CarryOpened; head: string }[]>;
  /** Pushes `head` to AutoCraft's `branch`, with a lease on where the branch is (a retry finds it at `head` already). */
  push(db: Db, o: { item: ItemKey; head: string; branch: string }): Promise<void>;
  /** Opens the pull request from `branch`, or finds the one a create whose answer was lost opened at `head`. */
  open(db: Db, o: { item: ItemKey; head: string; branch: string; base: string; title: string; body: string }): Promise<CarryOpened>;
  /** Reads the PR into the mirror; true when the mirror has it with its head. */
  mirror(db: Db, pr: ItemKey): Promise<boolean>;
  /** Closes the carried PR at `head` with `text`; `not-open` when GitHub had it closed already, `moved` when it is open at another head. */
  close(db: Db, item: ItemKey, head: string, text: string): Promise<"closed" | "not-open" | { moved: string }>;
  /** Closes `pr`, AutoCraft's own carrying PR of `item`, with `text`; one that is no longer open counts as closed. */
  closeOwn(db: Db, item: ItemKey, pr: ItemKey, text: string): Promise<void>;
};

export type CarryDeps = {
  github: CarryGithub;
  /** Sends an item event (emit). */
  send: (db: Db, event: ItemEvent) => Promise<void>;
  applied: (db: Db, item: ItemKey, key: string) => Promise<boolean>;
  now: () => Date;
};

const short = (sha: string): string => sha.slice(0, 7);

/** The new PR's description: who it carries and why, then the carried PR's own description. */
export function carryBody(from: number, author: string | null, why: string, body: string | null): string {
  const by = author ? ` by @${author}` : "";
  const lines = [
    `Carries #${from}${by}, whose commits it keeps.`,
    "",
    `AutoCraft cannot push to the branch of #${from}: ${why}. This pull request holds that branch's commits unchanged on AutoCraft's side, and the work started on #${from} goes on here.`,
  ];
  if (body?.trim()) lines.push("", "---", "", body.trim());
  return lines.join("\n");
}

/** The carried PR's closing comment. */
export const closeText = (to: CarryOpened, why: string): string =>
  `Carried in #${to.number}, which keeps the commits of this pull request: AutoCraft cannot push to its branch (${why}). The work goes on there.`;

/** The carried PR's work, as the carrying PR takes it over. */
export const movedOf = (row: ItemRow): Carried => ({
  goal: row.goal, fullReview: row.fullReview, afterReview: row.afterReview, started: row.started, approved: row.approved, acceptedHead: row.acceptedHead,
  seenHead: row.seenHead, weight: row.weight, weightAuto: row.weightAuto ?? false, weightGiven: row.weightGiven ?? false, parts: row.parts, requests: row.requests, updateFirst: row.updateFirst ?? null,
  droppedWork: row.droppedWork ?? null,
});

/** The comment that closes a carrying PR the work does not stay on: it goes on in the carried PR `from`. */
export const backText = (from: number, why: string): string => `The work goes on in #${from}: ${why}.`;
/** Its text when the author pushed to the carried PR again before it was closed. */
export const pushedAgainText = (from: number): string => `The author pushed again; the work goes on in #${from}.`;
/** Its text when a person stopped the carry (a hold, backlog, release or close): the work goes on nowhere. */
export const stoppedText = (from: number, why: string): string => `AutoCraft stopped carrying #${from}: ${why}.`;
/** Its text when the carried PR was closed by someone other than this carry. */
export const closedText = (from: number): string => `#${from} was closed, and the work it carried here stops with it.`;

/**
 * Opens the carrying PR, moves the work there and closes the carried PR. Nothing is written once the PR is no longer carried by
 * this carry (its head and start), or it is not open there (a new head or a close ends the carry through its own event). A carry
 * that may not go on (the item parked, nobody's start or approval left, the author's commits change workflows, the carrying PR
 * not taking the work) ends with `carry-ended`, which asks or answers the refusal on the carried PR. A PR the mirror or the core
 * has not taken yet is retried, so the carried PR is closed only once its work is on the new one.
 *
 * One line of work, never two: a carrying PR whose carry stops after it was opened (on any later try, or this one's last) is
 * closed, and it stays open only once this carry's own close closed the carried PR. When it holds the work already while the
 * carried PR stays open and still holds this carry (the author pushed again, or the close failed for good), the work goes on in
 * the carried PR, which gets it back only if it has none (ItemEvent `carry-back`). A carry a person stopped (a hold, backlog,
 * release or close) gives nothing back.
 */
export async function writeCarry(db: Db, e: CarryEffect, effect: EffectRow, d: CarryDeps): Promise<{ skipped: string } | CarryOpened> {
  const name = itemId(e.item);
  const key = carriedKey(e.item, e.head);
  const gh = d.github;
  /** The carry this effect sends, while it goes on. */
  const ours = (r: ItemRow | null): Carry | null => {
    const c = r?.carry;
    return c && c.head === e.head && c.at === e.at && c.off === undefined ? c : null;
  };
  /** Why the carry may not go on for the row now, or null. */
  const stops = (r: ItemRow): string | null =>
    r.parked ? (r.parked.kind === "hold" ? "it is on hold" : "it is in the backlog") : !startedByPerson(r) ? "nobody started or approved it any more" : null;
  /**
   * This carry's open PRs on its branch: one that took this carry (its `carried` event applied), at whatever head AutoCraft
   * pushed there since, first; then one at the carried head an earlier try opened. An open PR at another head that took no
   * carry of this head is an earlier carry's.
   */
  const ownOn = async (open: { pr: CarryOpened; head: string }[]): Promise<CarryOpened[]> => {
    const took: CarryOpened[] = [];
    const atHead: CarryOpened[] = [];
    for (const p of open) {
      if (await d.applied(db, { repo: e.item.repo, number: p.pr.number }, key)) took.push(p.pr);
      else if (p.head === e.head) atHead.push(p.pr);
    }
    return [...took, ...atHead];
  };
  /**
   * Closes the carrying PR of this carry when the carry stops (`why`) before this carry's own close closed the carried PR. One
   * that took the work while the carried PR stays open and still holds this carry gives the work back there; a carry a person
   * stopped, or a carried PR someone else closed, gives nothing back.
   */
  const unwind = async (why: string, opened?: CarryOpened): Promise<void> => {
    const prs = opened ? [opened] : await ownOn(await gh.openOn(db, e.item, e.branch));
    for (const pr of prs) {
      const to: ItemKey = { repo: e.item.repo, number: pr.number };
      const taken = (await d.applied(db, to, key)) ? await loadItemRow(db, to) : null;
      if (!taken?.carriedFrom || itemId(taken.carriedFrom.item) !== name) {
        await gh.closeOwn(db, e.item, to, `AutoCraft did not carry #${e.item.number}: ${why}.`);
        continue;
      }
      const live = await gh.liveHead(db, e.item);
      const now = await loadItemRow(db, e.item);
      const holds = !!now && ours(now) !== null && stops(now) === null;
      if (live !== null && holds) {
        await d.send(db, { kind: "carry-back", item: e.item, at: d.now().toISOString(), key: `carry-back:${itemId(to)}@${e.head}@${e.at}`, to, head: e.head, since: e.at, moved: movedOf(taken) });
      }
      const text = live === null ? closedText(e.item.number) : live !== e.head ? pushedAgainText(e.item.number) : holds ? backText(e.item.number, why) : stoppedText(e.item.number, why);
      await gh.closeOwn(db, e.item, to, text);
    }
  };
  /** A skip; a carrying PR an earlier try may have opened is unwound first. */
  const skip = async (why: string): Promise<{ skipped: string }> => {
    if (mayHaveSent(effect)) await unwind(why);
    return { skipped: why };
  };
  const end = async (why: string): Promise<{ skipped: string }> => {
    await d.send(db, { kind: "carry-ended", item: e.item, at: d.now().toISOString(), key: carryEndedKey(e.item, e.head, e.at), head: e.head, since: e.at, why });
    return { skipped: `${name} is not carried: ${why}` };
  };
  const row = await loadItemRow(db, e.item);
  const carry = ours(row);
  if (!row || !carry) return await skip(`${name} is not carried at ${short(e.head)} any more`);
  const stop = stops(row);
  if (stop) {
    if (mayHaveSent(effect)) await unwind(stop);
    return await end(stop);
  }
  const pr = (await loadItems(db, [e.item], "full")).get(name);
  if (!pr || pr.kind !== "pr" || pr.state !== "OPEN") return await skip(`${name} is not open`);
  if (pr.head_oid !== e.head) return await skip(`the head of ${name} moved to ${short(pr.head_oid ?? "")}`);
  // The carried PR's author as GitHub names it; none named credits no one (never AutoCraft itself).
  const author = pr.author ?? null;
  const base = pr.base_ref ?? (await loadRepos(db, { names: [e.item.repo] })).get(e.item.repo)?.default_branch ?? "main";
  /** Why GitHub no longer has the PR open at the carried head, or null while it does: a push or a close ends the carry by its own event. */
  const moved = async (): Promise<string | null> => {
    const live = await gh.liveHead(db, e.item);
    return live === e.head ? null : live === null ? `${name} is no longer open on GitHub` : `the head of ${name} moved to ${short(live)}`;
  };
  // The last try that fails leaves no carrying PR open beside the carried one.
  const last = effect.tries + 1 > EFFECT_BACKOFF_MS.length;
  let made: CarryOpened | undefined;
  try {
    // The author's own commits may not change what CI runs with the repository's secrets on AutoCraft's branch.
    const ci = (await gh.authorChanges(db, e.item, e.head)).filter((f) => CARRY_REFUSED_PATHS.test(f));
    if (ci.length) return await end(`the author's commits change ${ci.slice(0, 3).join(", ")}${ci.length > 3 ? ` and ${ci.length - 3} more` : ""}, which AutoCraft's branch would run with the repository's secrets`);
    const open = await gh.openOn(db, e.item, e.branch);
    // A PR that took this carry already is this carry's at whatever head AutoCraft pushed there since.
    let opened = (await ownOn(open))[0];
    if (!opened) {
      // Any other open carrying PR is an earlier carry's, with that carry's work: this one is not pushed over it.
      if (open.length) return await end(`AutoCraft's branch ${e.branch} holds an open pull request at another head (#${open[0]!.pr.number})`);
      const before = await moved();
      if (before) return await skip(before);
      await gh.push(db, { item: e.item, head: e.head, branch: e.branch });
      const after = await moved();
      if (after) return await skip(after);
      opened = await gh.open(db, { item: e.item, head: e.head, branch: e.branch, base, title: pr.title?.trim() || `Carries #${e.item.number}`, body: carryBody(e.item.number, author, carry.why, pr.body) });
    }
    made = opened;
    const to: ItemKey = { repo: e.item.repo, number: opened.number };
    if (!(await gh.mirror(db, to))) throw new InfraError("github", `${itemId(to)} is not in the mirror yet`);
    if (!(await d.applied(db, to, key))) {
      // A hold, backlog or release while the PR was pushed and opened stops the carry: the work is read as it is now.
      const now = await loadItemRow(db, e.item);
      const gone = (now && stops(now)) ?? (!now || !ours(now) ? `${name} is not carried at ${short(e.head)} any more` : null);
      if (gone) {
        await unwind(gone, opened);
        return now && ours(now) ? await end(gone) : { skipped: gone };
      }
      await d.send(db, { kind: "carried", item: to, at: d.now().toISOString(), key, from: e.item, author, moved: movedOf(now!) });
      if (!(await d.applied(db, to, key))) throw new InfraError("github", `${itemId(to)} does not carry the work of ${name} yet`);
    }
    // The carried PR closes only once the carrying PR holds its work: an event applied there that moved nothing would lose it.
    const taken = (await loadItemRow(db, to))?.carriedFrom;
    if (!taken || itemId(taken.item) !== name) {
      const why = `${itemId(to)} did not take its work`;
      await unwind(why, opened);
      return await end(why);
    }
    const closed = await gh.close(db, e.item, e.head, closeText(opened, carry.why));
    if (typeof closed === "object") {
      // The author pushed again: the work goes on in the carried PR, and the carrying PR closes.
      await unwind(closed.moved, opened);
      return { skipped: closed.moved };
    }
    return opened;
  } catch (x) {
    // A rate limit counts no try: the outbox keeps the row pending and the carry goes on with the PR it opened, so nothing unwinds.
    if (last && !isRateLimited(x)) await unwind(`the carry failed: ${x instanceof Error ? x.message : String(x)}`, made);
    throw x;
  }
}

/** The writer, for installEffectWriters. */
export function carryWriters(deps?: Partial<CarryDeps>): Pick<EffectWriters, "carry-pr"> {
  const d: CarryDeps = { github: deps?.github ?? githubOf(), send: deps?.send ?? ((db, ev) => emit(db, ev)), applied: deps?.applied ?? eventApplied, now: deps?.now ?? (() => new Date()) };
  return { "carry-pr": (db, e, row) => writeCarry(db, e, row, d) };
}

// ---- GitHub ---------------------------------------------------------------------------------------------------------------

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/(\d+)$/;

/** A failed write: GitHub's refusal is final, anything else is retried by the outbox. */
function failed(what: string, r: ExecResult): Error {
  const why = `${what}: ${oneLine(r.stderr || r.stdout) || `exit code ${r.code}`}`;
  const status = httpStatus(r);
  return status !== null && status >= 400 && status < 500 && status !== 429 ? new Error(why) : new InfraError("github", why);
}

/**
 * The repo grant of the PR's merge, which the carry serves: it passes the switches while a person started or approved the PR.
 * `orOwn`: a read that also serves closing AutoCraft's own carrying PR falls back to the close-own grant, which passes them always.
 */
async function grantOf(db: Db, item: ItemKey, o: { orOwn?: true } = {}): Promise<GuardedRepo> {
  const row = await loadItemRow(db, item);
  const g = await guardRepo(db, item.repo, "merge", "pipeline", undefined, { members: [{ ok: !!row && startedByPerson(row) }] });
  if (!("refused" in g)) return g;
  const own = o.orOwn ? await ownGrant(db, item.repo) : null;
  if (own) return own;
  throw new Error(g.refused);
}

/** The close-own grant, or null when refused. */
async function ownGrant(db: Db, repo: string): Promise<GuardedRepo | null> {
  const g = await guardRepo(db, repo, "close-own", "pipeline");
  return "refused" in g ? null : g;
}

/** The commit `branch` of `remote` (owner/name) points at, or null when it does not exist. */
async function branchAt(run: Exec, remote: string, branch: string): Promise<string | null> {
  const r = await run("gh", ["api", `repos/${remote}/git/ref/heads/${branch}`, "--jq", ".object.sha"]);
  if (r.code === 0) return r.stdout.trim() || null;
  if (httpStatus(r) === 404) return null;
  throw failed(`${remote}: the branch ${branch} could not be read`, r);
}

/** GitHub through src/github/write.ts: the head is fetched into the cached bare clone and pushed to AutoCraft's own branch. */
export function githubOf(o: { exec?: Exec; root?: string; querier?: () => Querier; live?: (db: Db) => Live } = {}): CarryGithub {
  const run = o.exec ?? realExec;
  const root = o.root ?? fixupDir();
  let client: Querier | undefined;
  const querier = o.querier ?? (() => (client ??= new Client(1000, undefined, { waits: false })));
  const liveFor = o.live ?? ((db: Db) => liveOf(db, querier()));
  const w = (db: Db): Writer => ({ db, login: "carry" });
  /** AutoCraft's remote for the repo's branches (the base repository on the app identity) and its owner. */
  const remoteOf = async (db: Db, g: GuardedRepo, repo: string): Promise<{ fork: string; owner: string }> => {
    const fork = await forkOf(w(db), g, run, (await pipelineActor(db, repo, run)).login, repo);
    return { fork, owner: fork.split("/")[0]! };
  };
  const gitOf = async (repo: string, head: string, item: ItemKey): Promise<Git> => {
    const git = new Git(run, root, repo);
    await git.init();
    if (!(await git.fetchCommit(ownerOf(repo), repo, head))) throw new InfraError("github", `${itemId(item)}: the head ${short(head)} could not be fetched`);
    return git;
  };
  const list = async (db: Db, item: ItemKey, branch: string): Promise<{ pr: CarryOpened; head: string }[]> => {
    const repo = item.repo;
    const { owner } = await remoteOf(db, await grantOf(db, item, { orOwn: true }), repo);
    const sel = await ownPrSelect(db, repo, [owner], null, { withHead: true });
    const r = await run("gh", ["pr", "list", "--repo", slugOf(repo), "--state", "open", "--head", branch, "--json", sel.json, "--jq", sel.jq]);
    if (r.code !== 0) throw new InfraError("github", `${itemId(item)}: the open pull requests of ${branch} could not be listed: ${oneLine(r.stderr || r.stdout)}`);
    return r.stdout.trim().split("\n").flatMap((line) => {
      const [url = "", head = ""] = line.split("\t");
      const m = PR_URL.exec(url);
      return m ? [{ pr: { number: Number(m[1]), url }, head }] : [];
    });
  };

  return {
    async liveHead(db, item) {
      const read = await liveFor(db)(item.repo, item.number);
      return read && read.state === "OPEN" ? read.head : null;
    },

    async authorChanges(db, item, head) {
      const repo = item.repo;
      const git = await gitOf(repo, head, item);
      const main = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch ?? "main";
      // A failed fetch or git read is retried; only a head with no merge base with the default branch is the head's own.
      let mainHead: string;
      try {
        mainHead = await git.fetchBase(ownerOf(repo), repo, main);
      } catch (x) {
        throw x instanceof InfraError ? x : new InfraError("github", `${itemId(item)}: ${main} could not be fetched: ${x instanceof Error ? x.message : String(x)}`);
      }
      const base = await git.git(["merge-base", mainHead, head]);
      // A merge-base killed at its time limit also exits 1 with no output: it reaches the infra error below, not this one.
      if (base.code === 1 && !base.signal && !base.stdout.trim()) throw new Error(`${itemId(item)}: the head ${short(head)} has no merge base with ${main}`);
      if (base.code !== 0) throw new InfraError("github", `${itemId(item)}: git merge-base failed: ${failReason(base)}`);
      const diff = await git.git(["diff", "--no-renames", "--name-only", "-z", base.stdout.trim(), head]);
      if (diff.code !== 0) throw new InfraError("github", `${itemId(item)}: git diff failed: ${oneLine(diff.stderr) || `exit code ${diff.code}`}`);
      return diff.stdout.split("\0").filter(Boolean);
    },

    openOn: list,

    async push(db, c) {
      const repo = c.item.repo;
      const g = await grantOf(db, c.item);
      const { fork } = await remoteOf(db, g, repo);
      const at = await branchAt(run, fork, c.branch);
      if (at === c.head) return;
      const git = await gitOf(repo, c.head, c.item);
      const push = await pushCarryBranch(w(db), g, git, { repo, number: c.item.number, remote: fork, branch: c.branch, sha: c.head, expect: at }, { fork });
      if (push.code !== 0) throw failed(`${itemId(c.item)}: the carry branch was not pushed`, push);
    },

    async open(db, c) {
      const repo = c.item.repo;
      const g = await grantOf(db, c.item);
      const { owner } = await remoteOf(db, g, repo);
      const pr = await ghOpenPr(w(db), g, run, "carry-pr", { repo, target: itemId(c.item), base: c.base, head: `${owner}:${c.branch}`, title: c.title, body: c.body },
        { by: "fixed" }, { branch: c.branch, head: c.head, carries: c.item.number });
      const url = pr.stdout.trim().split("\n").pop() ?? "";
      const m = PR_URL.exec(url);
      if (pr.code === 0 && m) return { number: Number(m[1]), url };
      // A create whose answer was lost may have opened it.
      const again = (await list(db, c.item, c.branch)).find((p) => p.head === c.head);
      if (again) return again.pr;
      throw failed(`${itemId(c.item)}: the carrying pull request was not opened`, pr);
    },

    async mirror(db, pr) {
      const has = async () => !!(await loadItems(db, [pr], "pr")).get(itemId(pr))?.head_oid;
      if (await has()) return true;
      const sentAt = new Date();
      const data = await querier().query(ONE_QUERY, { owner: ownerOf(pr.repo), name: pr.repo, number: pr.number }) as { repository?: { issueOrPullRequest?: Parameters<typeof writeItemNode>[2] } };
      await writeItemNode(db, pr.repo, data.repository?.issueOrPullRequest, sentAt);
      return await has();
    },

    async close(db, item, head, text) {
      const g = await grantOf(db, item);
      const closed = await ghCloseCarried(w(db), g, run, liveFor(db), { repo: item.repo, number: item.number, head }, { by: "fixed" }, text);
      if ("refused" in closed) return { moved: closed.refused };
      if (closed.code === 0) return "closed";
      const state = await run("gh", ["pr", "view", String(item.number), "--repo", slugOf(item.repo), "--json", "state", "--jq", ".state"]);
      if (state.code !== 0 || state.stdout.trim() === "OPEN") throw failed(`${itemId(item)}: the carried pull request was not closed`, closed);
      return "not-open";
    },

    async closeOwn(db, item, pr, text) {
      // Closing AutoCraft's own carrying PR is cleanup: the close-own grant passes whatever the switches say.
      const g = await ownGrant(db, item.repo);
      if (!g) throw new InfraError("github", `${itemId(pr)}: no grant to close AutoCraft's own pull request`);
      const closed = await ghClosePr(w(db), g, run, { repo: pr.repo, number: pr.number }, { by: "fixed" }, text, { carries: item.number });
      if (closed.code === 0) return;
      const state = await run("gh", ["pr", "view", String(pr.number), "--repo", slugOf(pr.repo), "--json", "state", "--jq", ".state"]);
      if (state.code !== 0 || state.stdout.trim() === "OPEN") throw failed(`${itemId(pr)}: the carrying pull request was not closed`, closed);
    },
  };
}
