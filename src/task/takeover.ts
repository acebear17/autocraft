// The review takeover (a `do` with preset `takeover`, TaskTrigger.takeover): a writer's changes-requested review that stood for the
// repo's review_takeover_hours with no activity of the author (src/item/next.ts reviewHold) is made by AutoCraft. The harness reads
// the reviews live (their body and the reviewer's unresolved threads), a model reading (takeover.classify) splits them into concrete
// changes or calls them an objection to the scope or design; changes become the session's instruction, and so the push check's
// scope, and the session runs as any `do` does. After a push, or when the changes were there already, a second reading
// (takeover.proof) checks each change against the pull request's own change since the reviewed commit (treeAt: the commits a merge
// of the pull request's base branch brought in are left out), with the head's files when that diff is cut and the places the session reported
// as claims to check, and names where each change was made; the harness checks that every place it names exists at the head. The
// reducer dismisses the reviews when every point is proven, and asks the maintainers otherwise (src/item/reduce.ts takeoverEnds);
// an objection asks them and changes nothing.
import { CancelledError, StoppedError } from "../agents/call.ts";
import type { Db } from "../db/index.ts";
import { loadItems, loadRepos, refKey } from "../data/mirror/index.ts";
import { loadTask } from "../data/task/index.ts";
import { InfraError, infraLayerOf } from "../effects/infra.ts";
import { exec, fixupDir, Git, GitKilledError } from "../github/git.ts";
import { Client } from "../mirror.ts";
import { ownerOf } from "../owners.ts";
import { t } from "../i18n/index.ts";
import { readReviewTexts, type ReviewText } from "../merge/changes-requested.ts";
import type { StandingReview } from "../item/contract.ts";
import type { InfraLayer, KindModule, RunEnd, Task, TakeoverPoint, TakeoverResult, TaskResult, TaskRun } from "./contract.ts";
import type { GateDeps } from "./gate.ts";
import { runTask, type SessionDeps } from "./session.ts";
import { askTaskRunner } from "./push-check.ts";
import {
  pathsIn, PROOF_CLAIMS_MAX, PROOF_DIFF_CAP, PROOF_FILES_MAX, readClassification, readProof, reportedPlaces, reviewersOf, takeoverInstruction,
  type TakeoverClass, type TakeoverClassifyInput, type TakeoverProofInput,
} from "./takeover-text.ts";

/**
 * The head's tree as the proof reads it: the pull request's own change since the reviewed commit (treeAt), a file's line count
 * and a file's text at the head (null: the file cannot be read as text there: it is missing, is not a regular file, is binary or too
 * large, or git could not read it).
 */
export type TakeoverTree = { diff: string; lines(path: string): Promise<number | null>; text(path: string): Promise<string | null> };

/** GitHub, git, the two readings and the session, so tests can replace them. */
export type TakeoverDeps = {
  /** The reviews `ids` of the task's PR as GitHub has them now. */
  read(db: Db, task: Task, ids: readonly string[]): Promise<ReviewText[]>;
  /** takeover.classify; null when the reply is no answer. */
  classify(db: Db, task: Task, input: TakeoverClassifyInput): Promise<TakeoverClass | null>;
  /** takeover.proof: one verdict per point, in order; null when the reply is no answer. */
  prove(db: Db, task: Task, input: TakeoverProofInput): Promise<TakeoverPoint[] | null>;
  /** The tree at `head`, with the pull request's change since `from` (the reviewed commit; null: its whole change), as treeAt reads it. */
  tree(db: Db, task: Task, from: string | null, head: string): Promise<TakeoverTree>;
  /** The session's run of the task with its instruction made from the points (runTask). */
  session(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: SessionDeps): Promise<RunEnd>;
};

const errorText = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 300);

export const takeoverDeps: TakeoverDeps = {
  async read(_db, task, ids) {
    try {
      return await readReviewTexts(new Client(1000, undefined, { waits: false }), task.item.repo, task.item.number, ids);
    } catch (e) {
      throw new InfraError("github", `the reviews of ${task.item.repo}#${task.item.number} could not be read: ${errorText(e)}`, { cause: e });
    }
  },
  async classify(db, task, input) {
    return readClassification((await askTaskRunner(db, task, "takeover.classify", [input], "review takeover's reading")).text);
  },
  // The proof runs after the session's push, and takeoverRun keeps its failure as the result's error instead of ending the try: a
  // call given back would not be retried and would leave every point unproven, so it waits for the runner instead (askTaskRunner).
  async prove(db, task, input) {
    return readProof((await askTaskRunner(db, task, "takeover.proof", [input], "review takeover's proof", { giveBack: false })).text, input.points.length);
  },
  async tree(db, task, from, head) {
    const { repo } = task.item;
    // The pull request's own change is measured from the branch it targets, which is not always the default branch.
    const base = (await loadItems(db, [task.item], "pr")).get(refKey(repo, task.item.number))?.base_ref
      ?? (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
    if (!base) throw new InfraError("github", `the base branch of ${repo}#${task.item.number} is not in the mirror yet`);
    return await treeAt(new Git(exec, fixupDir(), repo), ownerOf(repo), repo, base, from, head);
  },
  session: (db, task, run, kind, deps) => runTask(db, task, run, kind, deps),
};

/**
 * The tree at `head` as the proof reads it, with the pull request's own change since the commit `reviewed` was made at. A merge of
 * the pull request's base branch into the branch since the review brings that branch's commits into reviewed..head, so the diff
 * starts instead from the reviewed commit merged with the merge base of `head` and the base branch's tip: what the base branch
 * brought in is on both sides and drops out. When that merge conflicts, or no reviewed commit is named, it is the pull request's
 * whole change (merge base to head), the diff GitHub shows. When `head` and the base branch have no merge base, or git cannot
 * merge, the diff is reviewed..head (the base branch's tip with no reviewed commit) instead of the run failing. A commit or the base
 * branch that cannot be fetched is the github layer's.
 */
export async function treeAt(g: Git, org: string, repo: string, branch: string, reviewed: string | null, head: string): Promise<TakeoverTree> {
  await g.init();
  for (const sha of [head, ...(reviewed ? [reviewed] : [])]) {
    if (!(await g.fetchCommit(org, repo, sha))) throw new InfraError("github", `${repo}@${sha.slice(0, 8)} could not be fetched`);
  }
  let tip: string;
  try {
    tip = await g.fetchBase(org, repo, branch);
  } catch (e) {
    if (e instanceof InfraError) throw e;
    throw new InfraError("github", `the base branch of ${repo} could not be fetched: ${errorText(e)}`, { cause: e });
  }
  // A git that fails here (histories with no common ancestor, a merge it cannot make) does not end the proof: the diff is then the
  // nearest range there is. A killed command is no answer about the commits and goes up.
  const soft = async <T>(f: () => Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof GitKilledError) throw e;
      return null;
    }
  };
  const mb = await soft(async () => (await g.must(["merge-base", tip, head])).trim());
  let from = mb ?? reviewed ?? tip;
  if (mb && reviewed) {
    const m = await soft(() => g.mergeTreeOf(reviewed, mb));
    if (m?.clean) from = m.tree;
  }
  const files = new Map<string, Promise<string | null>>();
  const text = (path: string): Promise<string | null> =>
    files.get(path) ?? files.set(path, g.file(head, path).then((f) => (f.ok ? f.content : null))).get(path)!;
  return {
    diff: from === head ? "" : await g.diffText(from, head),
    async lines(path) {
      const c = await text(path);
      if (c === null) return null;
      return c.endsWith("\n") ? c.split("\n").length - 1 : c.split("\n").length;
    },
    text,
  };
}

/** A review as the readings get it. */
const inputOf = (r: ReviewText): TakeoverClassifyInput["reviews"][number] => ({ reviewer: r.login, body: r.body, threads: r.threads });

/**
 * The commit the reviews were made at, which the proof's diff starts from: the oldest standing review's. Null when GitHub names
 * none (the proof then reads the pull request's whole change, treeAt).
 */
function reviewedCommit(texts: readonly ReviewText[]): string | null {
  const dated = [...texts].filter((r) => r.commit).sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  return dated[0]?.commit ?? null;
}

/** The paths the reviews' threads are on. */
const threadsOf = (texts: readonly ReviewText[]): string[] => [...new Set(texts.flatMap((r) => r.threads.map((x) => x.path)))];

/** What a session reported, as the proof reads places from it. */
const reportText = (r: TaskResult | null | undefined): string => [r?.summary, r?.reply].filter((x): x is string => !!x).join("\n");

/** The decision an objection asks: the maintainers settle it, and the hold stays. */
function objectionEnd(reviews: StandingReview[], why: string): RunEnd {
  const who = reviewersOf(reviews);
  const text = t("{who} requested changes that AutoCraft does not make on its own: {why}. The review stands and the pull request waits for it; ask the author, or answer with instructions.", { who, why });
  const takeover: TakeoverResult = { reviews, classification: "objection", why, points: [], commit: null };
  return {
    end: "outcome", outcome: "needs-decision",
    result: {
      summary: t("The review of {who} objects to the scope or design: nothing was changed.", { who }), takeover,
      question: { kind: "decision", text, recommendation: [], options: [{ label: t("Ask the author"), commands: [{ word: "ask-author" }] }, { label: t("Hold"), commands: [{ word: "hold" }] }] },
    },
  };
}

/**
 * Checks each verdict's places at the head: a point stays proven only when every place it names is a line of a file there. The
 * points get their text.
 */
async function checked(points: readonly string[], verdicts: readonly TakeoverPoint[], tree: TakeoverTree, head: string): Promise<TakeoverPoint[]> {
  const counts = new Map<string, Promise<number | null>>();
  const count = (path: string): Promise<number | null> => counts.get(path) ?? counts.set(path, tree.lines(path)).get(path)!;
  return await Promise.all(verdicts.map(async (v, i): Promise<TakeoverPoint> => {
    const point = { ...v, text: points[i]! };
    if (!v.proven) return point;
    for (const e of v.evidence) {
      const n = await count(e.path);
      if (n === null || e.line > n) return { ...point, proven: false, why: t("{path}:{line} does not exist at {head}", { path: e.path, line: String(e.line), head: head.slice(0, 7) }) };
    }
    return point;
  }));
}

/** What the proof of `points` at `head` found: each point with its verdict, or every point unproven with why the proof could not run. */
type Proved = { points: TakeoverPoint[]; error?: string; infra?: { layer: InfraLayer; error: string } };

/** What the proof is told beside the diff: the paths the standing reviews' threads are on, and what the session reported at the head. */
type ProofContext = { threads: readonly string[]; report: string };

/**
 * The proof (takeover.proof) of `points` at `head`, with the pull request's change since `from` (TakeoverDeps.tree). The places the
 * session's report names (`report`) that are lines at the head go in as claims, with their files; when the diff is past
 * PROOF_DIFF_CAP, the files the threads and the points name go in too, so a change the cut hides is read in the head's code. A
 * reply with no answer, or an error no layer classes, leaves every point unproven with the reason (`error`); a layer's failure, or
 * a stop or cancel of the job (the runner layer's), leaves them unproven with that layer (`infra`), or, with `rethrow`, goes up as
 * the run's infra end.
 */
async function prove(db: Db, task: Task, d: TakeoverDeps, from: string | null, head: string, points: string[], ctx: ProofContext, rethrow: boolean): Promise<Proved> {
  const unproven = points.map((text): TakeoverPoint => ({ text, proven: false, evidence: [] }));
  try {
    const tree = await d.tree(db, task, from, head);
    const reported = await Promise.all(reportedPlaces(ctx.report).map(async (p) => ({ ...p, n: await tree.lines(p.path) })));
    const claims = reported.flatMap(({ path, line, n }) => (n !== null && line <= n ? [{ path, line }] : [])).slice(0, PROOF_CLAIMS_MAX);
    // The files the threads and the points name come first: they are what a cut diff hides. Files past PROOF_FILES_MAX are named to the proof.
    const named = tree.diff.length > PROOF_DIFF_CAP ? [...ctx.threads, ...points.flatMap(pathsIn)] : [];
    const wanted = (await Promise.all([...new Set([...named, ...claims.map((c) => c.path)])].map(async (path) => {
      const content = await tree.text(path);
      return content === null ? [] : [{ path, content }];
    }))).flat();
    const files = wanted.slice(0, PROOF_FILES_MAX), left = wanted.slice(PROOF_FILES_MAX).map((f) => f.path);
    const input: TakeoverProofInput = {
      ref: `${task.item.repo}#${task.item.number}`, head, points, diff: tree.diff,
      ...(claims.length > 0 && { claims }), ...(files.length > 0 && { files }), ...(left.length > 0 && { filesLeftOut: left }),
    };
    const verdicts = await d.prove(db, task, input);
    return verdicts ? { points: await checked(points, verdicts, tree, head) } : { points: unproven, error: t("the proof gave no answer") };
  } catch (e) {
    // A stop or cancel says nothing about the points; the executor ends a run it interrupts on the runner layer too.
    const layer = e instanceof StoppedError || e instanceof CancelledError ? "runner" : infraLayerOf(e);
    if (layer && rethrow) throw e;
    return layer ? { points: unproven, infra: { layer, error: errorText(e) } } : { points: unproven, error: errorText(e) };
  }
}

/**
 * One run of a review takeover. The reviews are read live first: one that no longer requests changes is not taken over (nothing to
 * do when none does). The classification's objection ends the run needs-decision; its changes run the session with them as its
 * instruction. A pushed or nothing-to-do end is proved: TaskResult.takeover carries each point with its verdict, the places
 * checked at the head, and the commit. A proof with no answer, or one that failed outside any layer, leaves every point unproven
 * with the reason (`error`), and the reducer asks the maintainers. A layer's failure during the proof (GitHub, a Task Runner, the
 * call), or a stop of the job, still ends the run with the session's outcome, so its push is kept, and marks the proof `infra`: the
 * reducer asks nothing, and next() starts a proof-only run at the PR's head after the infra backoff (TaskTrigger.takeover.proof).
 * That run makes no reading of the reviews and no session; it ends nothing-to-do with its proof, and a layer's failure in it is
 * the run's infra end, which the retry rule backs off and bounds. A reading of the reviews with no answer fails the try (the retry
 * rule asks after the second); a GitHub or runner failure before the session is infra.
 */
export async function takeoverRun(db: Db, task: Task, run: TaskRun, kind: KindModule, deps: { session: SessionDeps; gate: GateDeps }, d: TakeoverDeps = takeoverDeps): Promise<RunEnd> {
  const tk = task.trigger.takeover;
  const start = task.headAtStart;
  if (!tk || !start) return { end: "outcome", outcome: "failed", why: "a review takeover needs its reviews and the pull request's head", own: true };
  const texts = await d.read(db, task, tk.reviews.map((r) => r.id));
  const standing = texts.filter((x) => x.state === "CHANGES_REQUESTED");
  const reviews = tk.reviews.filter((r) => standing.some((x) => x.id === r.id));
  if (!reviews.length) return { end: "outcome", outcome: "nothing-to-do", result: { summary: t("The review no longer requests changes: nothing to take over.") } };
  if (tk.proof) {
    const { taskId, commit, points } = tk.proof;
    // The session's report counts only when it was made at the commit this run proves.
    const first = await loadTask(db, taskId);
    const report = first && (first.pushedHead ?? first.headAtStart) === commit ? reportText(first.result) : "";
    const p = await prove(db, task, d, reviewedCommit(standing), commit, points, { threads: threadsOf(standing), report }, true);
    const takeover: TakeoverResult = { reviews, classification: "changes", points: p.points, commit, ...(p.error !== undefined && { error: p.error }) };
    const at = commit.slice(0, 7);
    const summary = p.error === undefined
      ? t("The requested changes at {commit} were checked again.", { commit: at })
      : t("The requested changes at {commit} could not be checked again: {error}", { commit: at, error: p.error });
    return { end: "outcome", outcome: "nothing-to-do", result: { summary, takeover } };
  }
  const ref = `${task.item.repo}#${task.item.number}`;
  const title = (await loadItems(db, [task.item], "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
  const cls = await d.classify(db, task, { ref, title, reviews: standing.map(inputOf) });
  if (!cls) return { end: "outcome", outcome: "failed", why: t("the reading of the review gave no answer") };
  if (cls.kind === "objection") return objectionEnd(reviews, cls.why);
  const end = await d.session(db, { ...task, instruction: takeoverInstruction(reviews, cls.points) }, run, kind, deps.session);
  if (end.end !== "outcome" || (end.outcome !== "pushed" && end.outcome !== "nothing-to-do")) return end;
  const head = end.pushedHead ?? start;
  const p = await prove(db, task, d, reviewedCommit(standing), head, cls.points, { threads: threadsOf(standing), report: reportText(end.result) }, false);
  const takeover: TakeoverResult = {
    reviews, classification: "changes", points: p.points, commit: head,
    ...(p.error !== undefined && { error: p.error }), ...(p.infra && { infra: p.infra }),
  };
  const result: TaskResult = { ...end.result, takeover };
  return { ...end, result };
}
