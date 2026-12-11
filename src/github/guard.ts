// The grants: the only way to get a `Guarded` value, which every write in src/github/write.ts requires. Each grant is made right
// before its write: the item core's grants read the item row (src/data/item), repo grants read the repo's switch and the global
// switch, and merges read GitHub live so the head has not moved.
import type { Querier } from "../mirror.ts";
import { refreshChecks } from "./pr-checks.ts";
import { isRateLimited } from "./unsent.ts";
import { loadRepoGuards, loadTrackedRepos, setting, SETTINGS } from "../data/control/index.ts";
import type { Identity } from "./identity.ts";
import { botRepo } from "../discord/filing-repos.ts";
import type { Db } from "../db/index.ts";
import { loadItemRow } from "../data/item/index.ts";
import { ejectionReleased, loadEjectionsAt, loadReleasedHeads } from "../data/merge/index.ts";
import { listQuietPrs, loadQuiet } from "../data/security/index.ts";
import { loadTask } from "../data/task/index.ts";
import { AUTO_RULE, runsAs, TERMINAL_STATES, type ItemRow } from "../item/contract.ts";
import type { TaskKind } from "../task/contract.ts";
import type { AskKind } from "./write.ts";
import { repoOffText } from "../core/scope.ts";
import { loadTriage, triageRefusal, type Triaged } from "../triage/select.ts";

/** Who asks for a write: the pipeline itself, or an operator (a job they requested, or a command they ran). */
export type By = "pipeline" | { operator: string };

/** Writes from the command line are an operator's. */
export const CLI_BY: By = { operator: "cli" };

/** The writer behind a job: the runner's own jobs are the pipeline's, every other requester is an operator. */
export const byOfJob = (requestedBy: string): By => (requestedBy === "pipeline" ? "pipeline" : { operator: requestedBy });

/** The kinds of write a PR grant is made for; src/github/write.ts lets each grant make only its own kind's writes. */
export type ActionKind = "approve-ci" | "merge" | "fixup" | "conflict" | "cifix" | "label" | "act" | "implement" | "dismiss-review";

/** An action as a grant names it: its kind, and the bucket where the kind has several. */
export type Want<K extends ActionKind = ActionKind> = { kind: K; bucket?: string; source?: string };

/**
 * The kinds of GitHub write of a repo grant. `close-own`: closing one of AutoCraft's own pull requests (a batch's that ended),
 * cancelling that batch's open CI runs, and putting a merge check success of AutoCraft's own back in progress, which is cleanup,
 * so no switch holds it; src/github/write.ts lets such a grant make only those.
 */
export type RepoWrite = "merge" | "push" | "comment" | "ci" | "labels" | "fix-issue" | "main-fix" | "status" | "close-own";

/** A repo's switch, the global switch and the repo's Fix red main approval. */
export type RepoGate = { on: boolean; pipelineOn: boolean; mainFix: boolean };

/** What a repo-level write is: a kind of write, or null for none of them. */
export type RepoNeed = RepoWrite | null;

declare const guarded: unique symbol;

/** A PR write the grant let through: the action, the head it holds at, and the PR. */
export type Guarded<K extends ActionKind = ActionKind> = { readonly [guarded]: true; readonly scope: "pr"; readonly action: Want<K>; readonly head: string; readonly repo: string; readonly number: number; /** Who the write is made as (src/github/identity.ts). */ readonly as: Identity };
/** An item write (an implementation's branch and PR). */
export type GuardedItem = { readonly [guarded]: true; readonly scope: "item"; readonly action: Want; readonly repo: string; readonly number: number; readonly as: Identity };
/** A repo-level write (a label set, a fork, an issue, a batch branch): the repo's switch and the global switch held. Only `guardRepo` makes one. */
export type GuardedRepo = { readonly [guarded]: true; readonly scope: "repo"; readonly need: RepoNeed; readonly repo: string; readonly as: Identity };
/** "Submit for me" on Discord: one new issue, and its label, in `owner/repo` as the GitHub App. Only guardBotFiling makes one. */
export type GuardedFiling = { readonly [guarded]: true; readonly scope: "filing"; readonly owner: string; readonly repo: string; readonly as: "app" };
/** What an item or repo write accepts. A PR grant is left out, so a merge or CI grant must not type-check there. */
export type Grant = GuardedItem | GuardedRepo;
export type Refused = { refused: string; code?: string };
export type Ref = { repo: string; number: number };

export type LiveRead = { state: "OPEN" | "MERGED" | "CLOSED"; head: string; draft: boolean; mergeable: string };
export type Live = (repo: string, number: number) => Promise<LiveRead | null>;

/** The live read of the merge step: fetches the PR's checks (and stores them), which carry head, state, draft and mergeable. */
export function liveOf(db: Db, q: Querier): Live {
  return async (repo, number) => {
    const [c] = await refreshChecks(db, q, repo, [number]);
    return c ? { state: c.state as LiveRead["state"], head: c.head_oid, draft: c.is_draft, mergeable: c.mergeable ?? "UNKNOWN" } : null;
  };
}

const short = (s: string | null): string => (s ?? "none").slice(0, 7);

const make = <K extends ActionKind>(ref: Ref, a: Want<K>, head: string, as: Identity = "app"): Guarded<K> => ({ scope: "pr", action: a, head, repo: ref.repo, number: ref.number, as }) as unknown as Guarded<K>;

/**
 * Why a repo-level write of kind `need` is refused, or null: the pipeline's own writes need the global switch, and those of a kind
 * (automatic work) the repo's switch. A write a person asked for, one with no kind, a security fix's and Fix red main's in a repo that
 * has its approval need no repo switch. Cleaning up AutoCraft's own work (`close-own`) needs neither.
 */
export function gateRepo(a: RepoGate, need: RepoNeed, by: By, repo: string): string | null {
  if (need === "close-own") return null;
  if (by === "pipeline" && !a.pipelineOn) return "The pipeline is off";
  if (by !== "pipeline" || need === null || (need === "main-fix" && a.mainFix) || a.on) return null;
  return need === "main-fix" ? `Fix red main is not approved for ${repo}` : repoOffText(repo);
}

/** The repo's switch, the global switch and the repo's Fix red main approval, read now (never from a settings snapshot). */
export async function repoGate(db: Db, repo: string): Promise<RepoGate> {
  return (await loadRepoGuards(db, [repo])).get(repo) ?? { on: false, pipelineOn: false, mainFix: false };
}

/**
 * Lets a repo-level write through: for automatic work (a `need` of a kind) the repo's switch and, for the pipeline's own writes, the
 * global switch. `members`: the verdicts of the items the write serves; a "merge", "fix-issue", "status", "comment" or "labels" write
 * passes without the repo's switch and the global switch when every one of them passes, so what people started or approved one by one
 * runs in a repo that is off or while the pipeline is off. `login`: the person pressing a button right now, who acts as themselves.
 */
export async function guardRepo(db: Db, repo: string, need: RepoNeed, by: By, login?: string, o: { members?: readonly { ok: boolean }[]; reads?: Pick<GuardReads, "repoGate"> } = {}): Promise<GuardedRepo | Refused> {
  const members = o.members ?? [];
  const started = (need === "merge" || need === "fix-issue" || need === "status" || need === "comment" || need === "labels") && members.length > 0 && members.every((m) => m.ok);
  // What people started or approved is not automatic work: neither the global switch nor the repo's refuses it.
  if (started) return { scope: "repo", need, repo, as: login ? `user:${login}` : "app" } as unknown as GuardedRepo;
  const a = o.reads ? await o.reads.repoGate(repo) : await repoGate(db, repo);
  const why = gateRepo(a, need, by, repo);
  if (why === null) return { scope: "repo", need, repo, as: login ? `user:${login}` : "app" } as unknown as GuardedRepo;
  return { refused: `${repo}: ${why}`, code: by === "pipeline" && !a.pipelineOn ? "pipeline-off" : "repo-off" };
}

/**
 * Lets the Discord bot's issue for a reporter through: a repo the bot offers (public and tracked, or filing-only), with its owner.
 * Filing for a reporter is the reporter's own issue, not AutoCraft's work, so the repo's switch does not apply.
 */
export async function guardBotFiling(db: Db, repo: string): Promise<GuardedFiling | Refused> {
  const r = await botRepo(db, repo);
  return r ? ({ scope: "filing", owner: r.owner, repo: r.name, as: "app" } as unknown as GuardedFiling) : { refused: `${repo}: not open for filing from Discord` };
}

/** The item core's merge queue row of a PR: the head next() queued it at and who approved it (src/item/contract.ts runsAs). */
async function queuedAt(db: Db, ref: Ref): Promise<{ head: string; as: Identity } | null> {
  const row = await loadItemRow(db, ref);
  if (!row?.mergeQueued) return null;
  const login = runsAs(row);
  return { head: row.mergeQueued.head, as: login ? `user:${login}` : "app" };
}

/**
 * A live read that the PR is open at `head`, or why not. With `limits`, a read GitHub's rate limit held back throws instead of
 * becoming a refusal: for a caller that keeps its write pending or ends its pass at the limit.
 */
async function liveAt(ref: Ref, head: string, live: Live, what = "head", limits = false): Promise<Refused | null> {
  const name = `${ref.repo}#${ref.number}`;
  let read: LiveRead | null;
  try {
    read = await live(ref.repo, ref.number);
  } catch (e) {
    // A read GitHub's rate limit held back says nothing about the PR: for these callers it is not a refusal, the pass or write waits for the limit.
    if (limits && isRateLimited(e)) throw e;
    return { refused: `${name}: live read failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 200)}` };
  }
  if (!read) return { refused: `${name}: GitHub returned no such PR` };
  if (read.state !== "OPEN") return { refused: `${name}: no longer open on GitHub (${read.state.toLowerCase()})` };
  return read.head === head ? null : { refused: `${name}: ${what} moved from ${short(head)} to ${short(read.head)}` };
}

/**
 * The item core's grant for the merge of a PR in its merge queue (src/merge/adapter.ts): the core is on (setting core_v2), the PR is
 * queued at `head` (item_state.merge_head, which next() sets only while every merge rule holds), the merge train did not eject it
 * at that head as a culprit (an ejection not found wrong and not set aside at or after it, as the item core reads it), and it is still open there
 * on GitHub. It is made as the approver, or as the app for the automatic merge rule.
 */
export async function guardQueuedMerge(db: Db, ref: Ref, head: string, live: Live): Promise<Guarded<"merge"> | Refused> {
  const name = `${ref.repo}#${ref.number}`;
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return { refused: `${name}: the item core is off` };
  const queued = await queuedAt(db, ref);
  if (!queued || queued.head !== head) return { refused: `${name}: not in the merge queue at ${short(head)}` };
  // Held across passes and restarts: an ejected head lands only once the ejection is found wrong or set aside at or after it; a
  // later ejection at the same head holds it again.
  const key = `${name}@${head}`;
  const ejection = (await loadEjectionsAt(db, [{ ...ref, head }])).get(key);
  if (ejection && !ejectionReleased(await loadReleasedHeads(db, [ref]), key, ejection)) {
    return { refused: `${name}: ejected from a merge car at ${short(head)}` };
  }
  const moved = await liveAt(ref, head, live, "head", true);
  return moved ?? make(ref, { kind: "merge" }, head, queued.as);
}

/** The item core's grant for the merge of a batch PR at its tip: every member passes guardQueuedMerge at its batched head. Made as the app. */
export async function guardQueuedBatch(db: Db, batch: Ref & { head: string }, members: { number: number; head: string }[], live: Live): Promise<Guarded<"merge"> | Refused> {
  for (const m of members) {
    const r = await guardQueuedMerge(db, { repo: batch.repo, number: m.number }, m.head, live);
    if ("refused" in r) return r;
  }
  return await liveAt(batch, batch.head, live, "the batch branch", true) ?? make(batch, { kind: "merge" }, batch.head);
}

/**
 * A merge train landing: the default branch moves by fast-forward to a commit that holds `land` (src/github/write.ts ghFastForward).
 * Only `guardLand` makes one.
 */
export type GuardedLand = GuardedRepo & { readonly land: readonly { number: number; head: string }[] };

/**
 * The item core's grant to land merge train cars (a car with the cars below it, or a car of one): every member passes
 * guardQueuedMerge at the head it was built with. Made as the app, since one push lands PRs that several people approved. A refusal
 * names the first member that does not pass (`number`).
 */
export async function guardLand(db: Db, repo: string, members: readonly { number: number; head: string }[], live: Live): Promise<GuardedLand | (Refused & { number?: number })> {
  if (!members.length) return { refused: `${repo}: nothing to land` };
  for (const m of members) {
    const r = await guardQueuedMerge(db, { repo, number: m.number }, m.head, live);
    if ("refused" in r) return { ...r, number: m.number };
  }
  return { scope: "repo", need: "merge", repo, as: "app", land: members.map((m) => ({ number: m.number, head: m.head })) } as unknown as GuardedLand;
}

/**
 * The item core's grant to approve the fork runs GitHub holds on a batch PR at its tip: every member passes guardQueuedMerge at its
 * batched head, where it was reviewed, and the batch branch is still at its tip. Made as the app.
 */
export async function guardBatchRuns(db: Db, batch: Ref & { head: string }, members: { number: number; head: string }[], live: Live): Promise<Guarded<"approve-ci"> | Refused> {
  for (const m of members) {
    const r = await guardQueuedMerge(db, { repo: batch.repo, number: m.number }, m.head, live);
    if ("refused" in r) return r;
  }
  return await liveAt(batch, batch.head, live, "the batch branch", true) ?? make(batch, { kind: "approve-ci" }, batch.head);
}

/**
 * The item core's grants for an implement task to open its PR (src/task/kinds/implement.ts): the core is on (setting core_v2),
 * the task is the issue's running implement task, and the issue still holds goal implement (or merge, which on an issue reads
 * as implement and merge), not parked. The item grant pushes the implementation's own branch and opens its PR; the repo grant
 * finds or makes the fork. Both are made as the app: AutoCraft authors the change, and only merges and closes go as the approver.
 */
export async function guardImplementTask(db: Db, ref: Ref, taskId: number): Promise<{ item: GuardedItem; repo: GuardedRepo } | Refused> {
  const name = `${ref.repo}#${ref.number}`;
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return { refused: `${name}: the item core is off` };
  const row = await loadItemRow(db, ref);
  if (!row || row.kind !== "issue") return { refused: `${name}: not an issue the item core holds` };
  if (TERMINAL_STATES.includes(row.state)) return { refused: `${name}: the issue is ${row.state}` };
  if (row.parked) return { refused: `${name}: the issue is parked (${row.parked.kind} by ${row.parked.by})` };
  if (row.goal !== "implement" && row.goal !== "merge") return { refused: `${name}: the issue's goal is no longer implement` };
  const task = await loadTask(db, taskId);
  if (!task || task.item.repo !== ref.repo || task.item.number !== ref.number || task.kind !== "implement") return { refused: `${name}: task ${taskId} is not its implement task` };
  if (task.state !== "running") return { refused: `${name}: implement task ${taskId} is ${task.state}` };
  const item = { scope: "item", action: { kind: "implement", bucket: "build" }, repo: ref.repo, number: ref.number, as: "app" } as unknown as GuardedItem;
  const repo = { scope: "repo", need: "fix-issue", repo: ref.repo, as: "app" } as unknown as GuardedRepo;
  return { item, repo };
}

/**
 * The grants for triage label writes on items of one batch (src/labels), from one reading of their triage state: for each item, every
 * label of `add`, the planned write, is still due at the current classification run (src/triage/select.ts) and may be written for
 * `by` (the global switch for the pipeline's own jobs; the repo's switch unless a person started or approved the item). Read just
 * before the batch's write, which goes out in one request. Made as the app. Keyed by `repo#number`.
 */
export async function guardLabelsAll(db: Db, items: readonly { ref: Ref; add: readonly string[] }[], by: By, run: string): Promise<Map<string, GuardedItem | Refused>> {
  const out = new Map<string, GuardedItem | Refused>();
  if (!items.length) return out;
  const names = items.map((i) => `${i.ref.repo}#${i.ref.number}`);
  const repos = [...new Set(items.map((i) => i.ref.repo))];
  const triaged = new Map((await loadTriage(db, { refs: names, run, ...(repos.length === 1 && { repo: repos[0] }) })).map((t) => [`${t.facts.repo}#${t.facts.number}`, t]));
  items.forEach(({ ref, add }, k) => {
    const name = names[k]!, t = triaged.get(name);
    out.set(name, labelGrant(name, ref, t, by, add));
  });
  return out;
}

function labelGrant(name: string, ref: Ref, t: Triaged | undefined, by: By, add: readonly string[]): GuardedItem | Refused {
  if (!t) return { refused: `${name}: not an open item the pipeline tracks`, code: "untracked" };
  const due = t.actions.find((a) => a.kind === "label");
  if (!due) return { refused: `${name}: no labels are due for it any more`, code: "unplanned" };
  // Every planned label must still be due: a type or priority label a person set since, or a changed rating, drops it.
  const now = (due.params?.add as string[] | undefined) ?? [];
  const stale = add.filter((a) => !now.some((d) => d.toLowerCase() === a.toLowerCase()));
  if (stale.length) return { refused: `${name}: ${stale.join(", ")} no longer due`, code: "unplanned" };
  const why = triageRefusal(t.facts, due, by);
  if (why) return { refused: `${name}: ${why}` };
  return { scope: "item", action: { kind: "label" }, repo: ref.repo, number: ref.number, as: "app" } as unknown as GuardedItem;
}

/** guardLabelsAll for one item. */
export async function guardLabels(db: Db, ref: Ref, by: By, run: string, add: readonly string[]): Promise<GuardedItem | Refused> {
  return (await guardLabelsAll(db, [{ ref, add }], by, run)).get(`${ref.repo}#${ref.number}`)!;
}

/**
 * What guardCoreEffect reads: the core switch, the item's row and the repo's gate. The outbox reads them once for a round of
 * due effects (src/effects/outbox.ts OutboxBatch) and its writers pass them on; `guardReads` reads them for one write.
 */
export type GuardReads = { core(): Promise<boolean>; itemRow(ref: Ref): Promise<ItemRow | null>; repoGate(repo: string): Promise<RepoGate> };

/** The reads of one write: each read now, once; a read that failed is made again when asked again. */
export function guardReads(db: Db): GuardReads {
  const rows = new Map<string, Promise<ItemRow | null>>(), gates = new Map<string, Promise<RepoGate>>(), cores = new Map<string, Promise<boolean>>();
  const once = <T>(m: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
    const known = m.get(key);
    if (known) return known;
    const p = load();
    m.set(key, p);
    // Not awaited on purpose: the caller awaits `p` and sees its error; this only forgets the failed read.
    void p.catch(() => { if (m.get(key) === p) m.delete(key); });
    return p;
  };
  return {
    core: () => once(cores, "core", () => setting(db, SETTINGS.coreV2.name).then((v) => SETTINGS.coreV2.read(v) as boolean)),
    itemRow: (ref) => once(rows, `${ref.repo}#${ref.number}`, () => loadItemRow(db, ref)),
    repoGate: (repo) => once(gates, repo, () => repoGate(db, repo)),
  };
}

/**
 * The item core's grants for an effect its reducer queued (src/effects/writers.ts): the core is on (setting core_v2) and the
 * item has an item core row. Work a person started, approved or commanded (a write made as a person) passes in a repo that is off; the automatic rule's work needs
 * the repo's switch and the global switch on, read now. Made as `as` (a close or a merge-related write made as the person),
 * else the app. `reads`: the outbox round's reads of these (GuardReads), else they are read now.
 */
export async function guardCoreEffect(db: Db, ref: Ref, as: string | null, reads: GuardReads = guardReads(db)): Promise<{ item: GuardedItem; repo: GuardedRepo } | Refused> {
  const name = `${ref.repo}#${ref.number}`;
  if (!(await reads.core())) return { refused: `${name}: the item core is off` };
  const row = ref.number === 0 ? null : await reads.itemRow(ref);
  if (ref.number !== 0 && !row) return { refused: `${name}: not an item the item core holds` };
  // A write made as a person (`as`: the approver, or whoever gave the command, e.g. a close) is that person's work too.
  const person = [row?.started?.login, row?.approved?.login, as].some((l) => !!l && l !== AUTO_RULE);
  if (!person) {
    const gate = await reads.repoGate(ref.repo);
    if (!gate.pipelineOn) return { refused: `${name}: the pipeline is off` };
    if (!gate.on) return { refused: `${name}: the repo's switch is off` };
  }
  const id: Identity = as ? `user:${as}` : "app";
  const item = { scope: "item", action: { kind: "act" }, repo: ref.repo, number: ref.number, as: id } as unknown as GuardedItem;
  const repo = { scope: "repo", need: "comment", repo: ref.repo, as: id } as unknown as GuardedRepo;
  return { item, repo };
}

/**
 * The item core's grant to file an item's follow-up issue in `repo`, the repo the follow-up's effect names (chosen by
 * src/effects/followups.ts placementRepos), by guardCoreEffect's rule for the item; a quiet pull request files none. A repo
 * that is not the item's (a placement finding's upstream) passes only while it is tracked, its switch and the global switch
 * let the pipeline's own writes through (guardRepo) and it has no quiet pull request; otherwise the filing is refused.
 */
export async function guardCoreFiling(db: Db, ref: Ref, as: string | null, repo: string, reads?: GuardReads): Promise<GuardedRepo | Refused> {
  const g = await guardCoreEffect(db, ref, as, reads);
  if ("refused" in g) return g;
  if ((await loadQuiet(db, [`${ref.repo}#${ref.number}`])).size) return { refused: `${ref.repo}#${ref.number}: a quiet pull request files no follow-up` };
  if (repo === ref.repo) return g.repo;
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) return { refused: `${repo}: not a tracked repo, so ${ref.repo}#${ref.number}'s follow-up is not filed there` };
  if ((await listQuietPrs(db, { repo })).size) return { refused: `${repo}: it has a quiet pull request, so ${ref.repo}#${ref.number}'s follow-up is not filed there` };
  return await guardRepo(db, repo, "comment", "pipeline", as ?? undefined);
}

/** The item core's grant for a run write of a PR at `head` (fork-run approval, a rerun of failed jobs): guardCoreEffect's rule. */
export async function guardCoreRuns<K extends "approve-ci" | "cifix">(db: Db, ref: Ref, kind: K, head: string, as: string | null, reads?: GuardReads): Promise<Guarded<K> | Refused> {
  const g = await guardCoreEffect(db, ref, as, reads);
  return "refused" in g ? g : make(ref, { kind } as Want<K>, head, g.item.as);
}

/**
 * The item core's grant to dismiss a writer's changes-requested review on a PR at `head`, after a review takeover proved the changes
 * it asked for (src/effects/writers.ts `dismiss-review`): guardCoreEffect's rule for the item, and a live read that the PR is still
 * open at `head`. Made as `as`, else the app.
 */
export async function guardCoreDismiss(db: Db, ref: Ref, head: string, live: Live, as: string | null, reads?: GuardReads): Promise<Guarded<"dismiss-review"> | Refused> {
  const g = await guardCoreEffect(db, ref, as, reads);
  if ("refused" in g) return g;
  return await liveAt(ref, head, live, "head", true) ?? make(ref, { kind: "dismiss-review" }, head, g.item.as);
}

/** The write kind and bucket a pushing task's push goes as: a fix or a person's change is a fix-up, a CI fix a CI fix, a merge of the default branch a conflict push. */
const TASK_PUSH: Partial<Record<TaskKind, Want<AskKind>>> = {
  fix: { kind: "fixup", bucket: "fix" }, do: { kind: "fixup", bucket: "fix" }, "ci-fix": { kind: "cifix", bucket: "work" },
  conflict: { kind: "conflict", bucket: "merge" }, update: { kind: "conflict", bucket: "merge" },
};

/** The write action a task's push is audited as, by kind. */
export const TASK_PUSH_ACTION: Partial<Record<TaskKind, string>> = { fix: "fixup-push", do: "fixup-push", "ci-fix": "cifix-push", conflict: "conflict-push", update: "conflict-push" };

/**
 * The item core's grant for a task's push to a PR's branch (src/task/gate.ts, design 3.2 step 6): the core is on (setting core_v2),
 * the task is the PR's running pushing task and started at `head`, the PR is held by the item core, not parked or ended, and it is
 * still open at `head` on GitHub. Made as the app: AutoCraft authors the change. The gate's lease has checked the item's own
 * conditions (I4, I8) right before; this grant is what write.ts takes.
 */
export async function guardTaskPush(db: Db, ref: Ref, taskId: number, head: string, live: Live): Promise<Guarded<AskKind> | Refused> {
  const name = `${ref.repo}#${ref.number}`;
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return { refused: `${name}: the item core is off` };
  const row = await loadItemRow(db, ref);
  if (!row || row.kind !== "pr") return { refused: `${name}: not a pull request the item core holds` };
  if (TERMINAL_STATES.includes(row.state)) return { refused: `${name}: the pull request is ${row.state}` };
  if (row.parked) return { refused: `${name}: the pull request is parked (${row.parked.kind} by ${row.parked.by})` };
  const task = await loadTask(db, taskId);
  if (!task || task.item.repo !== ref.repo || task.item.number !== ref.number) return { refused: `${name}: task ${taskId} is not its task` };
  const want = TASK_PUSH[task.kind];
  if (!want || !task.pushes) return { refused: `${name}: a ${task.kind} task does not push` };
  if (task.state !== "running") return { refused: `${name}: ${task.kind} task ${taskId} is ${task.state}` };
  if (task.headAtStart !== head) return { refused: `${name}: ${task.kind} task ${taskId} started at ${short(task.headAtStart)}, not ${short(head)}` };
  return await liveAt(ref, head, live) ?? make(ref, want, head);
}
