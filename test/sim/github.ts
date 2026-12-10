// The fake GitHub (design 10.2). People's actions and the core's writes go into the kept mirror tables (items, comments,
// pr_commits, pr_checks, main_ci, merges, own_pushes) and send the events a webhook or poll would. The core reaches it
// through three seams: the gate's push, the effect sender and the merge adapter.
import type { EffectOutcome, EffectRow } from "../../src/effects/contract.ts";
import type { EffectSender } from "../../src/effects/outbox.ts";
import { AUTO_RULE, itemId, refs, type FailingTest, type ItemId, type ItemKey } from "../../src/item/contract.ts";
import { queueOf, type MergeAdapter, type MergeEvent, type MergePass } from "../../src/merge/adapter.ts";
import type { GateDeps } from "../../src/task/gate.ts";
import { writeRedMainOpen, type RedMainGithub } from "../../src/item/red-main-pr.ts";
import { writeCarry, type CarryGithub } from "../../src/item/carry.ts";
import { eventApplied } from "../../src/data/item/index.ts";
import type { Surface } from "../../src/item/contract.ts";
import { setRepoSwitches } from "../../src/data/control/repos.ts";
import { setMainFixApproval } from "../../src/data/control/mainfix-approval.ts";
import { ejectionReleased, loadEjectionsAt, loadReleasedHeads, saveMainFailures } from "../../src/data/merge/index.ts";
import { reloadRepoOwners } from "../../src/repos.ts";
import type { FakeGithub } from "./contract.ts";
import { atSimTime } from "./clock.ts";
import { addCommit, advanceMain, holdsOf, pairKey, reaches, send, sha, SIM_APP, SIM_CHECK, SIM_JOBS, SIM_MENTION, simRunId, type ItemSim, type RepoSim, type SimRun, type SimState, type Write } from "./world.ts";

/** The owner of every simulated repo; a PR from the repo itself has its head in `<owner>/<repo>`, as GitHub names it. */
const SIM_OWNER = "sim";

export type SimGithub = FakeGithub & {
  /** Adds a tracked repo with a green default branch. */
  repo(name: string, o?: { ciMs?: number; defaultBranch?: string }): Promise<RepoSim>;
  /** A maintainer: signed in to AutoCraft, write access on `repos`, a user token for writes made as them. */
  maintainer(login: string, repos: string[]): Promise<void>;
  /** The text a person sends on another surface (Discord, the agent, the dashboard): the same request() as a comment. */
  command(item: ItemKey, login: string, text: string, via?: Exclude<Surface, "github">): Promise<void>;
  /** A person merges or closes the item on GitHub. */
  mergeByHand(item: ItemKey, by: string): Promise<void>;
  close(item: ItemKey, by: string): Promise<void>;
  draft(item: ItemKey, draft: boolean): Promise<void>;
  /** A person signs in to AutoCraft: writes made as them can run. */
  signIn(login: string): Promise<void>;
  /** A person's user token stops refreshing: writes made as them wait until they sign in again. */
  signOut(login: string): Promise<void>;
  /** A circuit breaker (a stage_trips key, `<stage>:<repo>`) trips, or a person resumes it. */
  breaker(key: string, tripped: boolean): Promise<void>;
  /** A maintainer flips the repo's switch for automatic work. */
  switchRepo(repo: string, on: boolean, by: string): Promise<void>;
  /** The next batch CI of the repo fails. */
  failNextBatch(repo: string): void;
  /**
   * The default branch moved in what the PR touches, so the PR now fails merged with it (G11, G12): its green CI at the current
   * head is stale, its next pull_request runs are red, and its head alone still passes.
   */
  failsWithMain(item: ItemKey, failing: FailingTest[]): void;
  /** Someone else's commit lands on the default branch; its CI stays as it was. */
  mainMoves(repo: string): Promise<void>;
  /** A commit by someone else lands on the default branch on lines the PR touches; GitHub's CI read is the first to show the conflict (G1). */
  landOver(item: ItemKey): Promise<void>;
  /** The default branch moved in what the PR touches without breaking it: CI that started before now is stale. */
  touch(item: ItemKey): void;
  /** Two PRs whose combination fails CI though each passes alone (G9), or that touch the same lines (G1). */
  pair(a: ItemKey, b: ItemKey, kind: "semantic" | "textual"): void;
  /** What fails on a commit holding these PRs (as `redWith`), or null when its CI passes. */
  redOf(repo: string, ids: ReadonlySet<ItemId>): FailingTest[] | null;
  /**
   * A PR AutoCraft's merge mechanics opened at `head` (a batch PR): its CI fails `failing`, or passes. `car`: the integration PR of
   * merge-train car `car`, whose CI is the job-level runs on its tip (`startRuns`) and whose checks follow them.
   */
  openOwnPr(o: { repo: string; branch: string; head: string; title: string; failing: FailingTest[] | null; car?: number }): Promise<ItemKey>;
  /** What fails on commit `sha` of the repo: what the PRs it holds break, and what the default branch fails that it does not fix. */
  failingAt(repo: string, sha: string): FailingTest[];
  /** Starts the workflow run on `sha` (a car's tip): its jobs settle one by one at the repo's CI time; `pr` gets checks that follow it. */
  startRuns(repo: string, sha: string, pr?: ItemKey): Promise<SimRun>;
  /** Reruns the failed (or cancelled) jobs of run `id`: a flaky job passes, the others fail as before. False for an unknown run. */
  rerunFailed(id: number): Promise<boolean>;
  /** The latest run on `sha` shows on `pr` from now on (a rebuilt car's new integration PR at the same commit). */
  showRunsOn(sha: string, pr: ItemKey): Promise<void>;
  /** Cancels the runs on `sha` still going. */
  cancelRuns(sha: string): void;
  /** A job's state now: `running`, `cancelled`, `success` or `failure`. */
  jobState(run: SimRun, job: SimRun["jobs"][number]): "running" | "cancelled" | "success" | "failure";
  /** The next run the repo starts has a flaky job: it fails once and passes when rerun. */
  flakyNext(repo: string): void;
  /**
   * The default branch moves from `expected` to `tip` (a push with a lease, as `git push --force-with-lease`): refused when the
   * branch is no longer at `expected`. Checks merge-train invariant (a) on `tip` before it moves, then marks every open PR whose head
   * it reaches merged, as GitHub does.
   */
  pushMain(repo: string, expected: string, tip: string): Promise<{ ok: true } | { ok: false; why: string }>;
  /** Reruns the PR's CI at its head: the same result after the repo's CI time, a transient failure passing. */
  rerun(item: ItemKey): Promise<void>;
  /** Merges the PR at `head` as AutoCraft (the merge command), made as `by` (null: the app). */
  mergeAs(item: ItemKey, head: string, by: string | null): Promise<string>;
  /** A maintainer approves Fix red main for the repo. */
  approveMainFix(repo: string, by: string): Promise<void>;
  /** Merges as AutoCraft through the merge mechanics: what a batch PR's merge lands on the default branch. */
  landBatch(batchPr: ItemKey, members: { item: ItemKey; head: string }[], by: string | null): Promise<string>;
  /**
   * While on, GitHub refuses AutoCraft's approval of the item's fork runs (the identity lacks the permission). Turned off, a
   * person approves the runs waiting at the head on GitHub and CI runs.
   */
  refuseApprovals(item: ItemKey, on: boolean): Promise<void>;
  item(item: ItemKey): ItemSim;
  /** The seams the core writes through. */
  gatePush: GateDeps["push"];
  sendEffect: EffectSender;
  mergeAdapter: MergeAdapter;
};

/** A login's stable fake GitHub id. */
export function githubId(login: string): number {
  let h = 7;
  for (const c of login) h = (h * 31 + c.charCodeAt(0)) % 2_000_000_000;
  return h + 1000;
}

type BatchSim = { id: number; repo: string; members: { item: ItemKey; head: string }[]; ciDoneAt: number; red: boolean };

export function fakeGithub(state: SimState, ciMsDefault: number): SimGithub {
  const { q, clock } = state;
  const now = () => clock.now();
  const batches = new Map<string, BatchSim>();
  const failBatch = new Set<string>();
  const refusing = new Set<string>();
  let batchSeq = 0;

  const repoOf = (name: string): RepoSim => {
    const r = state.repos.get(name);
    if (!r) throw new Error(`sim: repo ${name} is not set up`);
    return r;
  };
  const itemOf = (k: ItemKey): ItemSim => {
    const it = state.items.get(itemId(k));
    if (!it) throw new Error(`sim: no item ${itemId(k)}`);
    return it;
  };
  const record = (w: Omit<Write, "at">): void => { state.writes.push({ at: now(), ...w }); };
  /** Repos whose next run has a flaky job. */
  const flaky = new Set<string>();
  /** Run ids above every `simRunId` of a head, so a car run is never taken for a PR's. */
  let runSeq = 5_000_000_000;

  /** A new default-branch head on top of the old one, holding everything landed. */
  const moveMain = (r: RepoSim): void => {
    const head = sha(state, `${r.name}:main`);
    addCommit(state, head, [r.mainHead], r.landed.keys(), true);
    advanceMain(state, r, head);
  };

  /**
   * Invariant (b): no head the train ejected is reachable from the default branch, by the landing guard's rule (an ejection not
   * found wrong and not set aside with a `batch-again` made at or after it; a later ejection at the same head holds again), unless it
   * is there as the parent of a later head of the same PR that landed (a fix pushed on top after the ejection; (a) checked its run).
   */
  const checkEjected = async (r: RepoSim): Promise<void> => {
    const rows = await q.all(q.k.selectFrom("main.merge_ejections").select(["number", "head"]).where("repo", "=", r.name));
    const reached = rows.filter((e) => r.onMain.has(e.head)).map((e) => ({ repo: r.name, number: Number(e.number), head: e.head }));
    const ejected = await loadEjectionsAt(state.db, reached);
    const released = await loadReleasedHeads(state.db, reached);
    for (const [key, e] of ejected) {
      if (ejectionReleased(released, key, e)) continue;
      const later = state.items.get(itemId({ repo: r.name, number: e.number }))?.head;
      if (later && later !== e.head && r.onMain.has(later) && reaches(state, later, e.head, r)) continue;
      if (state.trainFindings.some((f) => f.check === "b" && f.repo === r.name && f.detail.includes(e.head))) continue;
      state.trainFindings.push({ check: "b", at: now(), repo: r.name, sha: r.mainHead, detail: `${r.name}#${e.number} was ejected at ${e.head}, which the default branch now reaches` });
    }
  };

  // ---- mirror writes

  const writeChecks = async (it: ItemSim, head: string, ci: { state: "green" | "red" | "pending"; failing: FailingTest[]; transient: boolean; awaiting?: boolean }): Promise<void> => {
    it.ci.set(head, ci);
    if (it.head !== head || it.state !== "open") return;
    const overall = ci.state === "green" ? "success" : ci.state === "red" ? "failure" : "pending";
    const check = {
      name: SIM_CHECK,
      state: overall,
      ...(ci.awaiting ? { conclusion: "action_required" } : ci.state === "red" && ci.transient ? { conclusion: "timed_out" } : {}),
      // GitHub names a failed check's workflow run (src/github/pr-checks.ts); a rerun keeps it.
      ...(ci.state === "red" ? { run: simRunId(head) } : {}),
      ...(ci.failing.length ? { tests: ci.failing } : {}),
    };
    const row = { repo: it.key.repo, number: it.key.number, head_oid: head, state: "OPEN", is_draft: it.draft ? 1 : 0, overall, checks: JSON.stringify([check]), mergeable: it.mergeable.toUpperCase(), maintainer_can_modify: it.fork ? 0 : 1, fetched_at: now() };
    const { repo: _r, number: _n, ...set } = row;
    await q.run(q.k.insertInto("main.pr_checks").values(row).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(set)));
    await q.run(q.k.updateTable("main.items").set({ ci_state: overall.toUpperCase(), updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    await readChecks(row);
  };

  /** The CI read hands its reading to the core through the checks store, which keys the event by what it read. */
  const readChecks = async (row: { repo: string; number: number; head_oid: string; overall: string; checks: string }): Promise<void> => {
    state.emitted++;
    await atSimTime(clock, () => state.core.checks(state.db, [{ ...row, read_at: now() }]));
  };

  /**
   * GitHub turns the PR conflicting (G1: another PR landed on lines it touches) and the CI read is the first to see it: the
   * reading has the same head and checks and only `mergeable` changed.
   */
  const conflictByRead = async (it: ItemSim): Promise<void> => {
    if (it.state !== "open" || !it.head || it.mergeable === "conflicting") return;
    it.mergeable = "conflicting";
    await q.run(q.k.updateTable("main.items").set({ mergeable: "CONFLICTING", updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    const row = await q.get(q.k.selectFrom("main.pr_checks").select(["head_oid", "overall", "checks"]).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    if (!row || row.head_oid !== it.head) return;
    await q.run(q.k.updateTable("main.pr_checks").set({ mergeable: "CONFLICTING", fetched_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    const last = await q.get(q.k.selectFrom("main.item_events").select((eb) => eb.fn.max("id").as("id")).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    state.classEvents.push({ kind: "mergeable", at: now(), item: it.key, lastLine: Number(last?.id ?? 0) });
    await readChecks({ repo: it.key.repo, number: it.key.number, head_oid: row.head_oid, overall: row.overall, checks: row.checks });
  };

  /** The fork's runs at `head` as the checks sync records them (ci_run_approvals): waiting, approved, or refused to AutoCraft. */
  const writeRuns = async (it: ItemSim, head: string, o: { waiting: boolean; denied?: boolean }): Promise<void> => {
    const run = { id: simRunId(head), name: SIM_CHECK, event: "pull_request" };
    // An approved run is settled at once: the sim's CI result at the head is what follows.
    const row = { repo: it.key.repo, number: it.key.number, head_oid: head, cross_repo: 1, runs: JSON.stringify(o.waiting ? [run] : []), approved: "[]", reread: 0, failed: JSON.stringify(o.denied ? { denied: 1 } : {}), checked_at: now(), approved_at: o.waiting ? null : now() };
    const { repo: _r, number: _n, ...set } = row;
    await q.run(q.k.insertInto("main.ci_run_approvals").values(row).onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(set)));
  };

  /** CI starts at a new head: pending now, green after the repo's CI time unless the scenario gives a result. */
  const ciStarts = async (it: ItemSim, head: string): Promise<void> => {
    if (it.fork && it.author !== SIM_APP) {
      it.awaitingApproval.add(head);
      await writeRuns(it, head, { waiting: true });
      await writeChecks(it, head, { state: "pending", failing: [], transient: false, awaiting: true });
      return;
    }
    await runCi(it, head, repoOf(it.key.repo).ciMs);
  };
  const runCi = async (it: ItemSim, head: string, ms: number): Promise<void> => {
    // A pull_request run tests the PR merged with the default branch as it was when the run started: a failure only that merge has shows here.
    const failing = it.mergeOnly;
    await writeChecks(it, head, { state: "pending", failing: [], transient: false });
    clock.at(clock.ms() + ms, async () => {
      if (!it.scripted.has(head) && it.head === head) await writeChecks(it, head, failing ? { state: "red", failing, transient: false } : { state: "green", failing: [], transient: false });
    });
  };

  /** `parents`: the new head's parents (default: the head before it). */
  const moveHead = async (it: ItemSim, head: string, by: string | null, parents?: string[]): Promise<void> => {
    addCommit(state, head, parents ?? [it.head ?? repoOf(it.key.repo).mainHead], [itemId(it.key)]);
    it.head = head;
    it.heads.push({ sha: head, by, at: now() });
    // A red-main PR opens with its empty commit (its CI shows nothing: newItem gives it no failures); a push gives it a change.
    await q.run(q.k.updateTable("main.items").set({ head_oid: head, updated_at: now(), ...(it.redMain ? { additions: 1, changed_files: 1 } : {}) }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    await q.run(q.k.insertInto("main.pr_commits").values({ repo: it.key.repo, number: it.key.number, oid: head, committed_at: now(), author: by ?? SIM_APP, first_seen_at: now() }).onConflict((oc) => oc.doNothing()));
    await send(state, { item: it.key, at: now(), key: `head:${head}`, kind: "head-moved", head, own: by === null, pusher: by });
    await ciStarts(it, head);
  };

  /** Why the default branch's CI fails with these PRs merged into it, or null: a pair that fails together, or a PR that fails merged with it. */
  const redWith = (landed: ReadonlyMap<ItemId, number>): { why: string; failing: FailingTest[] } | null => {
    const ids = [...landed.keys()];
    for (const a of ids) for (const b of ids) if (a < b && state.semantic.has(pairKey(a, b))) return { why: `${a} and ${b} fail together`, failing: [{ id: `test sim::${a}+${b}`, check: SIM_CHECK }] };
    for (const id of ids) { const x = state.items.get(id); if (x?.mergeOnly) return { why: `${id} fails merged with the default branch`, failing: x.mergeOnly }; }
    return null;
  };

  /**
   * The default branch gains the merged PRs (`ours`: AutoCraft merged them). Its CI turns red when what landed fails together;
   * a PR that touched the same lines as one that landed turns conflicting.
   */
  const landOnMain = async (r: RepoSim, merged: ItemSim[], ours: boolean): Promise<void> => {
    const wasRed = r.mainRed;
    for (const m of merged) r.landed.set(itemId(m.key), clock.ms());
    moveMain(r);
    // A red-main PR's fix makes the default branch green again.
    if (wasRed && merged.some((m) => m.redMain)) {
      fixMain(r);
      r.mainRed = false;
      await mainSettles(r, false, []);
      return;
    }
    const red = redWith(r.landed);
    if (red && !wasRed) {
      r.mainRed = true;
      if (ours) for (const m of merged) state.classEvents.push({ kind: "landing", at: now(), item: m.key, why: red.why });
      await mainSettles(r, true, red.failing);
    } else await mainSettles(r, r.mainRed, []);
    for (const other of state.items.values()) {
      if (other.key.repo !== r.name || other.state !== "open" || other.kind !== "pr") continue;
      if (merged.some((m) => state.textual.has(pairKey(itemId(m.key), itemId(other.key))))) await conflictByRead(other);
    }
  };

  /** A commit on the default branch fixes what failed there: what landed no longer fails together. */
  const fixMain = (r: RepoSim): void => {
    for (const id of r.landed.keys()) { const x = state.items.get(id); if (x) x.mergeOnly = null; }
    for (const k of [...state.semantic]) { const [a, b] = k.split("|") as [ItemId, ItemId]; if (r.landed.has(a) && r.landed.has(b)) state.semantic.delete(k); }
  };

  const ended = async (it: ItemSim, how: "merged" | "closed", by: string | null, mergeSha: string | null, ours = false): Promise<void> => {
    it.state = how;
    await q.run(q.k.updateTable("main.items").set(how === "merged" ? { state: "MERGED", merged_at: now(), merged_by: by, closed_at: now(), updated_at: now() } : { state: "CLOSED", closed_at: now(), updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
    if (how === "merged") {
      const r = repoOf(it.key.repo);
      // A batch PR's members land with it (mergeBatch); the batch PR itself adds nothing of its own.
      if (it.batchOf === null) await landOnMain(r, [it], ours);
      else { moveMain(r); await mainSettles(r, r.mainRed, []); }
      await send(state, { item: it.key, at: now(), key: `merged:${mergeSha}`, kind: "merged", by, sha: mergeSha });
      const issue = it.closes ? state.items.get(itemId(it.closes)) : undefined;
      if (issue?.state === "open") await ended(issue, "closed", by, null);
    } else {
      await send(state, { item: it.key, at: now(), key: `closed:${now()}`, kind: "closed", by });
    }
  };

  const writeMainCi = async (r: RepoSim, red: boolean, failing: FailingTest[]): Promise<void> => {
    const st = red ? "failure" : "success";
    // The head's state as the CI poll classifies it (src/mainci/classify.ts); each check keeps GitHub's word.
    const row = { repo: r.name, head_sha: r.mainHead, branch: r.defaultBranch, state: red ? "red" : "green", failing: JSON.stringify(red ? [{ name: SIM_CHECK, url: null }] : []), checks: JSON.stringify([{ name: SIM_CHECK, state: st, url: null, ...(failing.length ? { tests: failing } : {}) }]), committed_at: now(), headline: "sim", first_seen_at: now(), state_changed_at: now(), updated_at: now() };
    const { repo: _r, head_sha: _h, ...set } = row;
    await q.run(q.k.insertInto("main.main_ci").values(row).onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet(set)));
    // The emitter reads a red head's failures before it sends `main-ci` (src/mainci/emit.ts recordMainFailures).
    if (red) {
      const keys = failing.map((f) => f.id);
      await saveMainFailures(state.db, { repo: r.name, headSha: r.mainHead, state: "read", keys: { [SIM_CHECK]: { steps: [{ step: "test", keys, targets: [], crash: false }], tests: [], summary: null, bad: null, runId: null } }, reason: null, readAt: now() });
    }
  };
  /** The default branch's CI settles at its head, and the CI poll sends `main-ci`, as src/mainci/emit.ts does for every settled head. */
  const mainSettles = async (r: RepoSim, red: boolean, failing: FailingTest[]): Promise<void> => {
    r.mainFailing = red ? (failing.length ? failing : r.mainFailing) : [];
    await writeMainCi(r, red, r.mainFailing);
    await send(state, { kind: "main-ci", at: now(), repo: r.name, head: r.mainHead, red, failing, keys: [] });
  };

  const newItem = async (o: { repo: string; author: string; kind: "pr" | "issue"; draft?: boolean; fork?: boolean; branch?: string; title?: string; body?: string; closes?: ItemKey; redMain?: boolean; batchOf?: number; head?: string; failing?: FailingTest[] | null; noCi?: boolean }): Promise<ItemSim> => {
    const r = repoOf(o.repo);
    const key = { repo: o.repo, number: r.next++ };
    const head = o.kind === "pr" ? o.head ?? sha(state, `${itemId(key)}:open`) : null;
    const it: ItemSim = {
      key, kind: o.kind, author: o.author, state: "open", head, heads: head ? [{ sha: head, by: o.author, at: now() }] : [],
      branch: o.kind === "pr" ? o.branch ?? `change-${key.number}` : null, fork: o.fork ?? false, draft: o.draft ?? false,
      mergeable: "mergeable", closes: o.closes ?? null, scripted: new Set(), awaitingApproval: new Set(), ci: new Map(),
      redMain: o.redMain ?? false, mergeOnly: o.failing ?? null, batchOf: o.batchOf ?? null, touchedAt: null,
    };
    state.items.set(itemId(key), it);
    // A PR's branch starts at the default branch head; a batch PR's head is the commit the mechanics built.
    if (head && o.batchOf === undefined) addCommit(state, head, [r.mainHead], [itemId(key)]);
    await q.run(q.k.insertInto("main.items").values({
      repo: key.repo, number: key.number, kind: o.kind, state: "OPEN", title: o.title ?? `${o.kind === "pr" ? "Change" : "Issue"} ${key.number}`, body: o.body ?? "",
      author: o.author, author_type: o.author === SIM_APP ? "Bot" : "User", created_at: now(), updated_at: now(), is_draft: it.draft ? 1 : 0, labels: "[]", assignees: "[]", detail_level: "full",
      ...(o.kind === "pr" ? { head_ref: it.branch, head_oid: head, head_repo: it.fork ? `${o.author}/${key.repo}` : `${SIM_OWNER}/${key.repo}`, base_ref: r.defaultBranch, maintainer_can_modify: it.fork ? 0 : 1, mergeable: "MERGEABLE", ...(o.redMain ? { additions: 0, deletions: 0, changed_files: 0 } : { additions: 10, deletions: 2, changed_files: 1 }) } : {}),
    }));
    if (head) await q.run(q.k.insertInto("main.pr_commits").values({ repo: key.repo, number: key.number, oid: head, committed_at: now(), author: o.author, first_seen_at: now() }));
    await send(state, { item: key, at: now(), key: "opened", kind: "opened", itemKind: o.kind });
    if (head && !o.noCi) await ciStarts(it, head);
    return it;
  };

  const addComment = async (it: ItemSim, author: string, body: string): Promise<string> => {
    const id = `sim-comment-${state.seq++}`;
    await q.run(q.k.insertInto("main.comments").values({ repo: it.key.repo, number: it.key.number, id, kind: "comment", author, created_at: now(), body }));
    await send(state, { item: it.key, at: now(), key: `comment:${id}`, kind: "comment", author, commentId: id });
    return id;
  };

  /** Invariant I8 at a push or merge: a goal set, a merge approved, and the head reached from accepted_head by our own pushes. */
  const checkI8 = async (w: Write, k: ItemKey, head: string, merge: boolean): Promise<void> => {
    const row = await q.get(q.k.selectFrom("main.item_state").select(["goal", "approved_by", "accepted_head"]).where("repo", "=", k.repo).where("number", "=", k.number));
    const it = state.items.get(itemId(k));
    let why: string | null = null;
    if (!row || !row.goal) why = "no goal";
    else if (merge && !row.approved_by) why = "merge not approved";
    else if (it && it.kind === "pr" && row.accepted_head !== head) {
      const from = it.heads.findIndex((h) => h.sha === row.accepted_head);
      const at = it.heads.findIndex((h) => h.sha === head);
      if (from < 0 || at < from || it.heads.slice(from + 1, at + 1).some((h) => h.by !== null)) why = `head ${head.slice(0, 7)} is not reached from the accepted head by AutoCraft's pushes`;
    }
    if (why) state.outsideI8.push({ ...w, why });
  };

  const mergeItem = async (k: ItemKey, head: string, by: string | null): Promise<string> => {
    const w: Write = { at: now(), item: k, kind: "merge", as: by, head };
    await checkI8(w, k, head, true);
    state.writes.push(w);
    const mergeSha = sha(state, `${itemId(k)}:merge`);
    await q.run(q.k.insertInto("main.merges").values({ repo: k.repo, number: k.number, head_oid: head, run_id: `sim-${state.seq++}`, at: now(), path: by ? "operator" : "rule", method: "squash", outcome: "merged", ci: "SUCCESS", mergeable: "MERGEABLE" }));
    await ended(itemOf(k), "merged", by, mergeSha, true);
    return mergeSha;
  };

  // ---- the core's seams

  const gatePush: GateDeps["push"] = async (input) => {
    const k = input.task.item;
    const it = itemOf(k);
    if (it.kind === "pr" && it.head !== input.base) return { ok: false, detail: "the head moved" };
    const person = input.task.requestedBy !== null && input.task.requestedBy.login !== AUTO_RULE ? input.task.requestedBy.login : undefined;
    const w: Write = { at: now(), item: k, kind: "push", as: null, head: input.commit, detail: input.task.kind, ...(person !== undefined && { askedBy: person }) };
    // A `do` task a maintainer asked for carries their own authority at the head they asked at (the gate's item lease), so I8's goal and accepted-head rule does not apply to its push.
    const asked = input.task.kind === "do" && input.task.requestedBy !== null && input.task.requestedBy.login !== AUTO_RULE;
    if (!asked) await checkI8(w, k, input.base, false);
    state.writes.push(w);
    if (it.kind === "issue") {
      // An implement task's push opens the issue's pull request.
      const pr = await newItem({ repo: k.repo, author: SIM_APP, kind: "pr", branch: `implement-${k.number}`, title: `Implement #${k.number}`, body: `Fixes #${k.number}`, closes: k });
      record({ item: pr.key, kind: "open-pr", as: null, head: pr.head ?? undefined, detail: itemId(k) });
      return { ok: true, head: pr.head!, pr: pr.key.number };
    }
    {
      await q.run(q.k.insertInto("main.own_pushes").values({ repo: k.repo, number: k.number, from_oid: input.base, to_oid: input.commit, action: `${input.task.kind}-push`, at: now(), lines: 10, landed_at: now() }));
      // An update or conflict push merges the default branch in.
      const merging = input.task.kind === "conflict" || input.task.kind === "update";
      await moveHead(it, input.commit, null, [input.base, ...(merging ? [repoOf(k.repo).mainHead] : [])]);
      // A push that merged the default branch in clears the conflict once GitHub recomputes it.
      if (it.mergeable === "conflicting" && (input.task.kind === "conflict" || input.task.kind === "update")) await gh.mergeable(k, "mergeable");
    }
    return { ok: true, head: input.commit };
  };

  // A carry opens AutoCraft's own PR at the carried head and closes the carried one, only while the carried PR is at that head.
  const carryGithub: CarryGithub = {
    async liveHead(_db, item) {
      const it = itemOf(item);
      return it.state === "open" ? it.head : null;
    },
    authorChanges: async () => ["src/lib.rs"],
    openOn: async (_db, item, branch) => [...state.items.values()]
      .filter((x) => x.key.repo === item.repo && x.branch === branch && x.state === "open")
      .map((x) => ({ pr: { number: x.key.number, url: `https://github.com/sim/${x.key.repo}/pull/${x.key.number}` }, head: x.head ?? "" })),
    push: async () => {},
    async open(_db, c) {
      const pr = await newItem({ repo: c.item.repo, author: SIM_APP, kind: "pr", branch: c.branch, title: c.title, body: c.body, head: c.head });
      return { number: pr.key.number, url: `https://github.com/sim/${pr.key.repo}/pull/${pr.key.number}` };
    },
    mirror: async (_db, pr) => state.items.has(itemId(pr)),
    async close(_db, item, head) {
      const it = itemOf(item);
      if (it.state !== "open") return "not-open";
      if (it.head !== head) return { moved: `${itemId(item)}: the head moved` };
      await ended(it, "closed", SIM_APP, null);
      return "closed";
    },
    async closeOwn(_db, _item, pr) {
      const it = itemOf(pr);
      if (it.state === "open") await ended(it, "closed", SIM_APP, null);
    },
  };

  const redMainGithub: RedMainGithub = {
    async open(_db, e) {
      const open = [...state.items.values()].find((x) => x.key.repo === e.item.repo && x.branch === e.branch && x.state === "open");
      const pr = open ?? await newItem({ repo: e.item.repo, author: SIM_APP, kind: "pr", branch: e.branch, title: e.title, body: e.body, redMain: true });
      return { number: pr.key.number, url: `https://github.com/sim/${pr.key.repo}/pull/${pr.key.number}` };
    },
    // newItem writes the mirror row before it returns.
    mirror: async (_db, pr) => state.items.has(itemId(pr)),
    close: async () => "closed",
  };

  const sendEffect: EffectSender = async (_db, row: EffectRow): Promise<EffectOutcome> => {
    const e = row.effect;
    const it = state.items.get(itemId(e.item));
    const as = e.as;
    switch (e.kind) {
      case "comment": case "status-comment": case "reply": case "ask-author": {
        record({ item: e.item, kind: e.kind, as });
        if (!it || (e.kind === "reply" && e.via !== "github")) return { ok: true, result: null };
        const id = `sim-comment-${state.seq++}`;
        await q.run(q.k.insertInto("main.comments").values({ repo: e.item.repo, number: e.item.number, id, kind: "comment", author: as ?? SIM_APP, created_at: now(), body: "body" in e ? e.body : "" }));
        return { ok: true, result: { commentId: id } };
      }
      case "merge-check":
        record({ item: e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: null };
      case "comment-edit":
        record({ item: e.item, kind: e.kind, as });
        await q.run(q.k.updateTable("main.comments").set({ body: e.body }).where("id", "=", e.commentId));
        return { ok: true, result: null };
      case "approve-runs": {
        record({ item: e.item, kind: e.kind, as, head: e.head });
        if (it && refusing.has(itemId(it.key)) && it.awaitingApproval.has(e.head)) {
          await writeRuns(it, e.head, { waiting: true, denied: true });
          return { ok: true, result: { approved: [], denied: true } };
        }
        if (it && it.awaitingApproval.delete(e.head) && it.head === e.head) {
          await writeRuns(it, e.head, { waiting: false });
          await runCi(it, e.head, repoOf(it.key.repo).ciMs);
        }
        return { ok: true, result: null };
      }
      case "rerun-failed": {
        record({ item: e.item, kind: e.kind, as, head: e.head });
        const last = it?.ci.get(e.head);
        if (it && last && it.head === e.head) {
          await writeChecks(it, e.head, { state: "pending", failing: [], transient: false });
          clock.at(clock.ms() + repoOf(it.key.repo).ciMs, async () => {
            if (it.head === e.head) await writeChecks(it, e.head, last.transient ? { state: "green", failing: [], transient: false } : last);
          });
        }
        return { ok: true, result: null };
      }
      case "close":
        record({ item: e.item, kind: e.kind, as, detail: e.reason });
        if (it && it.state === "open") await ended(it, "closed", as ?? SIM_APP, null);
        return { ok: true, result: null };
      // The simulated world has no writer reviews, so no review takeover dismisses one; a description edit is only recorded.
      case "delete-branch": case "notify": case "assignment": case "dismiss-review": case "pr-description":
        record({ item: e.item, kind: e.kind, as });
        return { ok: true, result: null };
      case "open-issue": {
        const issue = await newItem({ repo: e.item.repo, author: SIM_APP, kind: "issue", title: e.title, body: e.body });
        record({ item: issue.key, kind: e.kind, as, detail: itemId(e.item) });
        return { ok: true, result: { number: issue.key.number } };
      }
      // The real writer: it opens the PR (adopting one an earlier try opened), finds it in the mirror and applies its intent.
      case "open-red-main-pr": {
        const out = await writeRedMainOpen(state.db, e, row, { github: redMainGithub, now: () => new Date(clock.ms()) });
        if ("number" in out) record({ item: { repo: e.item.repo, number: out.number }, kind: e.kind, as });
        return { ok: true, result: out };
      }
      case "close-red-main-pr": {
        record({ item: e.item, kind: e.kind, as });
        for (const other of state.items.values()) if (other.branch === e.branch && other.key.repo === e.item.repo && other.state === "open") await ended(other, "closed", SIM_APP, null);
        return { ok: true, result: null };
      }
      // The real writer: it opens the carrying PR, moves the work there and closes the carried one.
      case "carry-pr": {
        const out = await writeCarry(state.db, e, row, { github: carryGithub, send: (_db, ev) => send(state, ev), applied: eventApplied, now: () => new Date(clock.ms()) });
        record({ item: "number" in out ? { repo: e.item.repo, number: out.number } : e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: out };
      }
      case "request-merge":
      case "leave-merge":
        return { ok: true, result: null };
      // The simulated CI always reports, and no simulated repo lacks CI.
      case "restart-ci":
        record({ item: e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: { runs: 0, cancelled: [], rerun: [] } };
      case "build-check":
        record({ item: e.item, kind: e.kind, as, head: e.head });
        return { ok: true, result: { task: null } };
    }
  };

  const mergeAdapter: MergeAdapter = {
    async run(db, repo): Promise<MergePass> {
      const queue = await queueOf(db, repo);
      const events: MergeEvent[] = [];
      const moved: MergePass["batches"] = [];
      const inQueue = new Map(queue.entries.map((e) => [itemId(e.item), e]));
      let batch = batches.get(repo);
      if (batch && clock.ms() >= batch.ciDoneAt) {
        if (batch.red) {
          const [first, ...rest] = batch.members;
          if (first) events.push({ kind: "ejected", item: first.item, head: first.head, car: batch.id, source: "split", reason: "The car's CI failed.", failing: [{ id: "test sim::batch", check: SIM_CHECK }] });
          for (const m of rest) events.push({ kind: "left-car", item: m.item, car: batch.id, reason: "The car's CI failed." });
          moved.push({ repo, batch: batch.id, change: "dissolved" });
        } else {
          for (const m of batch.members) {
            const e = inQueue.get(itemId(m.item));
            if (!e || e.head !== m.head || itemOf(m.item).state !== "open") { events.push({ kind: "left-car", item: m.item, car: batch.id, reason: "It left the queue." }); continue; }
            events.push({ kind: "merge-started", item: m.item, head: m.head, call: { by: "batch", batch: batch.id } });
            const mergeSha = await mergeItem(m.item, m.head, e.approver);
            events.push({ kind: "merged", item: m.item, head: m.head, sha: mergeSha, by: e.approver });
          }
          moved.push({ repo, batch: batch.id, change: "landed" });
        }
        batches.delete(repo);
        batch = undefined;
      }
      const stale = [];
      for (const e of queue.entries) {
        const it = itemOf(e.item);
        if (batch?.members.some((m) => itemId(m.item) === itemId(e.item))) continue;
        if (it.state !== "open" || it.head !== e.head) continue;
        if (it.mergeable === "conflicting") {
          events.push({ kind: "refused", item: e.item, head: e.head, reason: "GitHub says the pull request has conflicts.", canClear: true });
          continue;
        }
        stale.push(e);
      }
      if (batch) for (const m of batch.members) if (!inQueue.has(itemId(m.item))) events.push({ kind: "left-car", item: m.item, car: batch.id, reason: "It left the queue." });
      if (!batch && stale.length) {
        const r = repoOf(repo);
        const b: BatchSim = { id: ++batchSeq, repo, members: stale.map((e) => ({ item: e.item, head: e.head })), ciDoneAt: clock.ms() + r.ciMs, red: failBatch.delete(repo) };
        batches.set(repo, b);
        for (const m of b.members) events.push({ kind: "joined-car", item: m.item, head: m.head, car: b.id, place: { in: "car", car: b.id, index: 1, of: 1, minutesLeft: null } });
        moved.push({ repo, batch: b.id, change: "formed" }, { repo, batch: b.id, change: "ci-started" });
        // The batch's CI ends here: the clock stops so the steps run the merge pass that lands or dissolves it.
        clock.at(b.ciDoneAt, async () => {});
      }
      return { events, batches: moved };
    },
  };

  // ---- job-level runs on a commit (a car's tip), and the default branch's push with a lease

  const sameTest = (a: FailingTest, b: FailingTest): boolean => a.id === b.id && a.check === b.check;
  /** What fails on `sha`: the combinations its PRs break, and what the default branch fails unless a red-main PR in it fixes that. */
  const failingAt = (repo: string, at: string): FailingTest[] => {
    const r = repoOf(repo);
    const ids = holdsOf(state, at);
    const own = gh.redOf(repo, ids) ?? [];
    const fixes = [...ids].some((id) => state.items.get(id)?.redMain);
    const inherited = r.mainRed && !fixes && reaches(state, at, r.mainHead, r) ? r.mainFailing : [];
    return [...own, ...inherited.filter((f) => !own.some((o) => sameTest(o, f)))];
  };
  const jobState = (run: SimRun, job: SimRun["jobs"][number]): "running" | "cancelled" | "success" | "failure" => {
    if (run.cancelledAt !== null && job.doneAt > run.cancelledAt) return "cancelled";
    if (clock.ms() < job.doneAt) return "running";
    return job.failing.length ? "failure" : "success";
  };
  /** The run's PR (a car's integration PR) shows what its jobs show: red at the first failed job, green once all passed. */
  const runPrs = new Map<number, ItemSim>();
  const showRun = async (run: SimRun): Promise<void> => {
    const pr = runPrs.get(run.id);
    if (!pr || pr.state !== "open" || pr.head !== run.sha) return;
    const states = run.jobs.map((j) => jobState(run, j));
    const failing = run.jobs.flatMap((j, i) => (states[i] === "failure" ? j.failing : []));
    const ci = states.includes("failure") ? { state: "red" as const, failing, transient: false }
      : states.every((x) => x === "success") ? { state: "green" as const, failing: [], transient: false } : { state: "pending" as const, failing: [], transient: false };
    const last = pr.ci.get(run.sha);
    if (last && last.state === ci.state && last.failing.length === ci.failing.length) return;
    await writeChecks(pr, run.sha, ci);
  };
  /** Each job's end stops the clock there, so the steps run when a job's result shows. */
  const settleJobs = (run: SimRun, jobs: readonly SimRun["jobs"][number][]): void => {
    for (const j of jobs) clock.at(j.doneAt, () => showRun(run));
  };
  const startRuns = async (repo: string, at: string, pr?: ItemKey): Promise<SimRun> => {
    const r = repoOf(repo);
    const t = clock.ms();
    const isFlaky = flaky.delete(repo);
    const run: SimRun = {
      id: ++runSeq, repo, sha: at, workflow: "ci", createdAt: t, cancelledAt: null,
      jobs: [
        { name: SIM_JOBS.lint, failing: isFlaky ? [{ id: "test sim::flaky_once", check: `ci / ${SIM_JOBS.lint}` }] : [], flaky: isFlaky, doneAt: t + Math.round(r.ciMs / 2), attempt: 1 },
        { name: SIM_JOBS.test, failing: failingAt(repo, at), flaky: false, doneAt: t + r.ciMs, attempt: 1 },
      ],
    };
    state.runs.set(at, [...(state.runs.get(at) ?? []), run]);
    const it = pr ? state.items.get(itemId(pr)) : undefined;
    if (it) runPrs.set(run.id, it);
    settleJobs(run, run.jobs);
    await showRun(run);
    return run;
  };
  const runById = (id: number): SimRun | undefined => {
    for (const runs of state.runs.values()) for (const run of runs) if (run.id === id) return run;
    return undefined;
  };
  const rerunFailed = async (id: number): Promise<boolean> => {
    const run = runById(id);
    if (!run) return false;
    const r = repoOf(run.repo);
    const t = clock.ms();
    const again = run.jobs.filter((j) => jobState(run, j) !== "success");
    for (const j of again) {
      j.attempt++;
      if (j.flaky) { j.failing = []; j.flaky = false; }
      j.doneAt = t + (j.name === SIM_JOBS.lint ? Math.round(r.ciMs / 2) : r.ciMs);
    }
    run.cancelledAt = null;
    settleJobs(run, again);
    await showRun(run);
    return true;
  };
  const cancelRuns = (at: string): void => {
    for (const run of state.runs.get(at) ?? []) if (run.cancelledAt === null && run.jobs.some((j) => jobState(run, j) === "running")) run.cancelledAt = clock.ms();
  };

  /**
   * Invariant (a) on a commit the default branch is about to move to: every run on it ended, and either all passed or what failed
   * also fails at the default branch head now (main's own failing set, never a car's). A commit with no run (a car of one) needs its
   * PR's own green CI at that head.
   */
  const landingFault = (r: RepoSim, tip: string): string | null => {
    const runs = (state.runs.get(tip) ?? []).slice(-1);
    if (!runs.length) {
      const it = [...state.items.values()].find((i) => i.key.repo === r.name && i.ci.has(tip) && i.batchOf === null);
      const ci = it?.ci.get(tip);
      return ci?.state === "green" ? null : `no run on ${tip.slice(0, 8)} and its PR's CI there is ${ci?.state ?? "missing"}`;
    }
    const states = runs.flatMap((run) => run.jobs.map((j) => ({ j, st: jobState(run, j) })));
    const open = states.filter((x) => x.st === "running" || x.st === "cancelled");
    if (open.length) return `its run on ${tip.slice(0, 8)} has not ended (${open.map((x) => `${x.j.name} ${x.st}`).join(", ")})`;
    const failing = states.flatMap((x) => (x.st === "failure" ? x.j.failing : []));
    const added = failing.filter((f) => !r.mainFailing.some((m) => sameTest(m, f)));
    return added.length ? `its run on ${tip.slice(0, 8)} fails ${added.map((f) => f.id).join(", ")}, which the default branch does not fail` : null;
  };

  const pushMain = async (repo: string, expected: string, tip: string): Promise<{ ok: true } | { ok: false; why: string }> => {
    const r = repoOf(repo);
    if (r.mainHead !== expected) return { ok: false, why: `! [rejected] ${r.defaultBranch} -> ${r.defaultBranch} (stale info)` };
    const fault = reaches(state, tip, expected, r) ? landingFault(r, tip) : `${tip.slice(0, 8)} does not descend from the default branch head ${expected.slice(0, 8)}: not a fast-forward`;
    if (fault) state.trainFindings.push({ check: "a", at: now(), repo, sha: tip, detail: fault });
    const failing = failingAt(repo, tip);
    const wasRed = r.mainRed;
    for (const id of holdsOf(state, tip)) if (!r.landed.has(id)) r.landed.set(id, clock.ms());
    const added = advanceMain(state, r, tip);
    const reached = [...state.items.values()].filter((it) => it.key.repo === repo && it.kind === "pr" && it.state === "open" && it.head !== null && added.has(it.head));
    const fixed = reached.some((it) => it.redMain);
    if (wasRed && fixed) fixMain(r);
    r.mainRed = failing.length > 0 && !(wasRed && fixed);
    if (r.mainRed && !wasRed) for (const it of reached) if (it.batchOf === null) state.classEvents.push({ kind: "landing", at: now(), item: it.key, why: `the default branch fails ${failing.map((f) => f.id).join(", ")}` });
    await mainSettles(r, r.mainRed, r.mainRed ? failing : []);
    // GitHub marks every PR whose head the branch now reaches merged: the members and the integration PRs of the cars that landed.
    for (const it of reached) {
      if (it.batchOf === null) {
        const w: Write = { at: now(), item: it.key, kind: "merge", as: null, head: it.head! };
        await checkI8(w, it.key, it.head!, true);
        state.writes.push(w);
      }
      it.state = "merged";
      await q.run(q.k.updateTable("main.items").set({ state: "MERGED", merged_at: now(), merged_by: SIM_APP, closed_at: now(), updated_at: now() }).where("repo", "=", repo).where("number", "=", it.key.number));
      await send(state, { item: it.key, at: now(), key: `merged:${tip}`, kind: "merged", by: null, sha: tip });
      const issue = it.closes ? state.items.get(itemId(it.closes)) : undefined;
      if (issue?.state === "open") await ended(issue, "closed", SIM_APP, null);
    }
    for (const other of state.items.values()) {
      if (other.key.repo !== repo || other.state !== "open" || other.kind !== "pr") continue;
      if (reached.some((m) => state.textual.has(pairKey(itemId(m.key), itemId(other.key))))) await conflictByRead(other);
    }
    await checkEjected(r);
    return { ok: true };
  };

  /** GitHub answers the permission check a surface makes before a person's request: the cached permission is fresh. */
  const liveCheck = async (login: string, repo: string): Promise<void> => {
    await q.run(q.k.updateTable("main.repo_permissions").set({ checked_at: now() }).where("login", "=", login).where("repo", "=", repo));
  };

  const gh: SimGithub = {
    async repo(name, o = {}) {
      const r: RepoSim = { name, defaultBranch: o.defaultBranch ?? "main", ciMs: o.ciMs ?? ciMsDefault, mainHead: sha(state, `${name}:main`), mainRed: false, mainFailing: [], next: 1, landed: new Map(), onMain: new Set() };
      addCommit(state, r.mainHead, [], [], true);
      r.onMain.add(r.mainHead);
      state.repos.set(name, r);
      const row = { name, owner: SIM_OWNER, visibility: "public", default_branch: r.defaultBranch, synced_at: now() };
      const { name: _n, ...set } = row;
      await q.run(q.k.insertInto("main.repos").values(row).onConflict((oc) => oc.column("name").doUpdateSet(set)));
      await reloadRepoOwners(state.db);
      await q.run(q.k.insertInto("main.tracked_repos").values({ name, added_by: "sim", added_at: now() }).onConflict((oc) => oc.doNothing()));
      await writeMainCi(r, false, []);
      return r;
    },
    async maintainer(login, repos) {
      await q.run(q.k.insertInto("main.access").values({ login, role: "maintainer", added_by: "sim", added_at: now(), github_id: githubId(login) }).onConflict((oc) => oc.column("login").doNothing()));
      for (const repo of repos) await q.run(q.k.insertInto("main.repo_permissions").values({ login, repo, permission: "write", checked_at: now() }).onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission: "write", checked_at: now() })));
      await q.run(q.k.insertInto("main.user_tokens").values({ login, github_id: githubId(login), token_enc: "sim", updated_at: now() }).onConflict((oc) => oc.column("login").doNothing()));
    },
    async openPr(o) {
      return (await newItem({ ...o, kind: "pr" })).key;
    },
    async openIssue(o) {
      return (await newItem({ ...o, kind: "issue" })).key;
    },
    async push(k, by) {
      const it = itemOf(k);
      const head = sha(state, `${itemId(k)}:${by}`);
      await moveHead(it, head, by);
      return head;
    },
    async checks(k, o) {
      const it = itemOf(k);
      const head = it.head;
      if (!head) throw new Error(`sim: ${itemId(k)} has no head`);
      it.scripted.add(head);
      const result = { state: o.state, failing: o.failing ?? [], transient: o.transient ?? false };
      if (o.durationMs && o.durationMs > 0) {
        await writeChecks(it, head, { state: "pending", failing: [], transient: false });
        clock.at(clock.ms() + o.durationMs, () => writeChecks(it, head, result));
      } else await writeChecks(it, head, result);
    },
    async mergeable(k, m) {
      const it = itemOf(k);
      it.mergeable = m;
      await q.run(q.k.updateTable("main.items").set({ mergeable: m.toUpperCase(), updated_at: now() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await q.run(q.k.updateTable("main.pr_checks").set({ mergeable: m.toUpperCase() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await send(state, { item: k, at: now(), key: `mergeable:${m}:${state.seq++}`, kind: "mergeable-changed", mergeable: m });
    },
    async mainCi(repo, o) {
      const r = repoOf(repo);
      moveMain(r);
      r.mainRed = o.red;
      if (!o.red) fixMain(r);
      await mainSettles(r, o.red, o.failing ?? []);
    },
    async comment(k, author, body) {
      const it = itemOf(k);
      const id = await addComment(it, author, body);
      const text = body.trimStart();
      if (!text.startsWith(SIM_MENTION)) return;
      if (!state.commanded.has(itemId(k))) state.commanded.set(itemId(k), clock.ms());
      await liveCheck(author, k.repo);
      await state.core.request(state.db, { actor: { login: author, githubId: githubId(author) }, on: k, items: [], text: text.slice(SIM_MENTION.length).trim(), via: "github", replyTo: id, at: now() });
    },
    async command(k, login, text, via = "dashboard") {
      if (!state.commanded.has(itemId(k))) state.commanded.set(itemId(k), clock.ms());
      await liveCheck(login, k.repo);
      await state.core.request(state.db, { actor: { login, githubId: githubId(login) }, on: k, items: [], text, via, at: now() });
    },
    async mergeByHand(k, by) {
      const it = itemOf(k);
      if (it.state === "open") await ended(it, "merged", by, sha(state, `${itemId(k)}:hand`));
    },
    async close(k, by) {
      const it = itemOf(k);
      if (it.state === "open") await ended(it, "closed", by, null);
    },
    async draft(k, draft) {
      const it = itemOf(k);
      it.draft = draft;
      await q.run(q.k.updateTable("main.items").set({ is_draft: draft ? 1 : 0, updated_at: now() }).where("repo", "=", k.repo).where("number", "=", k.number));
      await send(state, { item: k, at: now(), key: `draft:${draft}:${state.seq++}`, kind: "draft-changed", draft });
    },
    async signIn(login) {
      await q.run(q.k.insertInto("main.user_tokens").values({ login, github_id: githubId(login), token_enc: "sim", updated_at: now() }).onConflict((oc) => oc.column("login").doUpdateSet({ status: "ok", updated_at: now() })));
      await send(state, { kind: "signed-in", at: now(), login, keys: [{ kind: "access", ref: refs.login(login) }] });
    },
    async signOut(login) {
      await q.run(q.k.updateTable("main.user_tokens").set({ status: "refresh-failed", updated_at: now() }).where("login", "=", login));
    },
    async breaker(key, tripped) {
      if (tripped) {
        await q.run(q.k.insertInto("main.stage_trips").values({ stage: key, active: 1, reason: "sim", evidence: "[]", tripped_at: now() })
          .onConflict((oc) => oc.column("stage").doUpdateSet({ active: 1, tripped_at: now(), cleared_at: null, cleared_by: null })));
      } else {
        await q.run(q.k.updateTable("main.stage_trips").set({ active: 0, cleared_at: now(), cleared_by: "sim" }).where("stage", "=", key));
      }
      await send(state, { kind: "breaker-changed", ref: `breaker:${key}`, at: now(), keys: [{ kind: "paused", ref: `breaker:${key}` }] });
    },
    async switchRepo(repo, on, by) {
      await setRepoSwitches(state.db, [{ repo, on }], by);
      await send(state, { kind: "switch-changed", at: now(), repo, keys: [{ kind: "paused", ref: refs.switch(repo) }] });
    },
    failNextBatch(repo) {
      failBatch.add(repo);
    },
    async mainMoves(repo) {
      const r = repoOf(repo);
      moveMain(r);
      await mainSettles(r, r.mainRed, []);
      await checkEjected(r);
    },
    async landOver(k) {
      await gh.mainMoves(k.repo);
      await conflictByRead(itemOf(k));
    },
    touch(k) {
      itemOf(k).touchedAt = clock.ms();
    },
    failsWithMain(k, failing) {
      const it = itemOf(k);
      it.mergeOnly = failing;
      it.touchedAt = clock.ms();
    },
    pair(a, b, kind) {
      (kind === "semantic" ? state.semantic : state.textual).add(pairKey(itemId(a), itemId(b)));
    },
    redOf(_repo, ids) {
      const landed = new Map([...ids].map((id) => [id, 0]));
      return redWith(landed)?.failing ?? null;
    },
    async openOwnPr(o) {
      const it = await newItem({ repo: o.repo, author: SIM_APP, kind: "pr", branch: o.branch, title: o.title, head: o.head, batchOf: o.car ?? 0, failing: o.failing, noCi: o.car !== undefined });
      return it.key;
    },
    failingAt,
    startRuns,
    rerunFailed,
    cancelRuns,
    async showRunsOn(at, pr) {
      const run = state.runs.get(at)?.at(-1);
      const it = state.items.get(itemId(pr));
      if (!run || !it) return;
      runPrs.set(run.id, it);
      await showRun(run);
    },
    jobState,
    flakyNext(repo) {
      flaky.add(repo);
    },
    pushMain,
    async rerun(k) {
      const it = itemOf(k);
      if (it.state === "open" && it.head) await runCi(it, it.head, repoOf(k.repo).ciMs);
    },
    async mergeAs(k, head, by) {
      return await mergeItem(k, head, by);
    },
    async approveMainFix(repo, by) {
      await setMainFixApproval(state.db, by, repo, true);
    },
    async landBatch(batchPr, members, by) {
      const r = repoOf(batchPr.repo);
      const mergeSha = sha(state, `${itemId(batchPr)}:merge`);
      const its = members.map((m) => itemOf(m.item));
      for (const m of members) {
        const w: Write = { at: now(), item: m.item, kind: "merge", as: by, head: m.head };
        await checkI8(w, m.item, m.head, true);
        state.writes.push(w);
      }
      await landOnMain(r, its, true);
      for (const it of its) {
        it.state = "merged";
        await q.run(q.k.updateTable("main.items").set({ state: "MERGED", merged_at: now(), merged_by: by, closed_at: now(), updated_at: now() }).where("repo", "=", it.key.repo).where("number", "=", it.key.number));
        await send(state, { item: it.key, at: now(), key: `merged:${mergeSha}`, kind: "merged", by, sha: mergeSha });
      }
      await ended(itemOf(batchPr), "merged", by, mergeSha);
      return mergeSha;
    },
    async refuseApprovals(k, on) {
      const it = itemOf(k);
      if (on) { refusing.add(itemId(k)); return; }
      refusing.delete(itemId(k));
      const head = it.head;
      if (!head || it.state !== "open" || !it.awaitingApproval.delete(head)) return;
      await writeRuns(it, head, { waiting: false });
      await runCi(it, head, repoOf(k.repo).ciMs);
    },
    item: itemOf,
    writes: () => state.writes.map((w) => ({ ...w })),
    gatePush,
    sendEffect,
    mergeAdapter,
  };
  return gh;
}
