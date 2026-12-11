// next(facts): the one pure, total decision for an item (design 2.7 for a PR, 2.8 for an issue). Every path returns one of
// the five Next variants (I6); nothing here reads a clock other than `facts.now` or writes anything.
import {
  AUTO_RULE, askedByPerson, autoRepinText, type AfterUpdate, type UpdateFirst, BUILD_CHECK_LOSSES, carryBranch, carryKey, ciReportBoundMs, forkApprovalKey, fruitlessRestart, INFRA_RECHECK_MS, stuckRestartKey, noCheckReported, infraRetryMs, OFF_DEFAULT_MOVES, itemId, OWN_CI_BACKOFF_MS, OWN_CI_RERUNS, proposalOf, redMainCloseKey, refs, REPIN_MANY_TARGETS, runsAs, startedByPerson, triesKey,
  type Ask, type BuildCheck, type CiWait, type CannotRule, type Cause, type LinkRule, type FailingTest, type Facts, type IssueFacts, type ItemKey, type LiveTask, type Next, type OffDefaultPin, type Part, type Pause, type RepinFacts,
  type PausedWait, type PrFacts, type RunnerFacts, type Question, type QuestionOption, type Tries, type UnbuildableBase, type Wait, type WaitKind,
} from "./contract.ts";
import {
  DIFF_UNREAD_MAX, HARNESS_KINDS, INFRA_FAILURES_MAX, WORK_TRIES_MAX, pushesOf,
  type HealthLayer, type InfraLayer, type Task, type TaskKind, type TaskScope, type TaskSpec, type TaskTrigger,
} from "../task/contract.ts";
import { unreadText } from "../task/retry.ts";
import type { Command } from "../commands/contract.ts";
import { partsMatching } from "../commands/parts.ts";
import { isBotLogin } from "../github/bots.ts";
import type { Effect } from "../effects/contract.ts";
import { CI_CHECK_NAME, CI_RERUN_ID } from "../autoci/report.ts";
import { REVIEW_READ_RETRY_MS } from "../stages/registry.ts";
import { takeoverText } from "../task/takeover-text.ts";
import { namedFailure } from "../merge/flakes.ts";

/** The next step for any item: start a task, merge, one named wait, one question, or done (invariant I6). */
export function next(facts: Facts): Next {
  return pacedHold(facts, facts.kind === "pr" ? nextPr(facts) : nextIssue(facts));
}

/**
 * A wait whose own write (a fork-run approval, a close) GitHub's write budget or rate limit holds back waits on that limit
 * (design 5.1 `github`): it names the limit and when the write is tried again, and ends with `github-budget` once a held write
 * of the limit went through (src/effects/outbox.ts).
 */
function pacedHold(f: Facts, n: Next): Next {
  if (n.type !== "wait" || !f.paced?.length) return n;
  const held = f.paced.find((p) => n.effects.some((e) => e.key === p.key));
  if (!held) return n;
  const at = held.until.slice(11, 16);
  const reason = held.ref === "rate-limit" ? `GitHub's rate limit: retry at ${at} UTC` : `GitHub write budget: retry at ${at} UTC`;
  const wait: Wait = { kind: "github", ref: held.ref, since: since(f, "github", held.ref), detail: { what: held.ref === "rate-limit" ? "rate-limit" : "budget", reason } };
  return { type: "wait", wait, effects: n.effects, why: `${n.why}; ${reason}` };
}

// ---- checks a PR and an issue share (2.7 checks 2–6a; 2.8 check 2) -------------------------------------------------------

function common(f: Facts): Next | null {
  if (f.row.parked) return { type: "done", state: "parked", why: `Parked (${f.row.parked.kind}) by ${f.row.parked.by}${f.row.updateFirst?.why ? `: ${f.row.updateFirst.why}` : ""}` };
  // A proposal (the router's reading of an unclear message) is an offer beside the workflow: it holds nothing. Any other open
  // question whose cause holds stops AutoCraft's own work; a person's pushing work goes on beside it (besideQuestion).
  const asking = f.question && f.question.state === "open" && !proposalOf(f.question) && causeHolds(f.question, f) ? f.question : null;
  if (asking) {
    const beside = besideQuestion(f, asking);
    if (beside !== "live") return beside;
  }
  // Our push the mirror has not seen yet: every later check would read the head under it (a delta review of our own push
  // read backwards, a queued task or request seeded without it, green CI at the old head merging it without our fix). Only
  // running work goes on. The mirror's next read of the PR ends it: it shows our push, or a head still under it that check 8
  // reviews as the author's move.
  // A run found GitHub's head moved on from the mirror's (ItemRow.headLeft): work started now would start at a head the PR has
  // left and fail the same way. The PR is read again, and that read or its head-moved event ends the wait.
  const left = f.kind === "pr" ? f.review.headLeft ?? null : null;
  const lagging = f.kind === "pr" && (aheadOfMirror(f) || left !== null);
  const live = lagging && !runningWork(f) ? null : liveDecision(f);
  if (live) return live;
  if (lagging && left !== null) {
    return githubWait(f, { what: "mirror", reason: `GitHub's head ${short(left)} is not in the mirror yet` }, `A run found the head at ${short(left)}, past the mirror's head ${short(f.github.head)}`);
  }
  if (lagging) {
    return githubWait(f, { what: "mirror", reason: `Our push ${short(f.row.acceptedHead)} is not in the mirror yet` }, `The accepted head ${short(f.row.acceptedHead)} is ahead of the mirror's head ${short(f.github.head)}`);
  }
  // The items a person said the work waits for (`after #N`, a `Depends on #N` line): no task starts, and no request, until each
  // has landed; one that closed without landing, or a cycle of them, asks.
  const held = f.row.goal !== null || f.row.requests.length ? holdNext(f) : null;
  if (held) return held;
  const request = f.row.requests.find((r) => afterUpdateOf(f, r)?.state !== "dropped");
  if (request) return requestNext(f, request);
  const first = updateFirstHold(f);
  if (first) return first;
  const unran = droppedWorkAsk(f);
  if (unran) return { type: "ask", ask: unran, why: "Work a person asked for did not run on the approved item" };
  if (!f.row.goal) {
    // An item with no goal has nothing else to wait on, so a queued chat holds it (idle has no live task, I5).
    const chat = queuedChat(f);
    if (chat) return liveTask(f, chat, false);
    // PRs on their way to a merge wait on this PR, which nobody started: it recommends review and merge to the repo's
    // maintainers, in the inbox of the dependants' starters and approvers (the one question an item with no goal asks, I5). A
    // draft is its author's to finish first.
    const needed = f.kind === "pr" && !f.github.draft ? f.links?.neededBy ?? [] : [];
    if (f.kind === "pr" && needed.length) return { type: "ask", ask: neededByAsk(f, needed), why: `${needed.map(itemId).join(", ")} wait on it; nobody started it` };
    return { type: "done", state: "idle", why: "No goal" };
  }
  const asked = f.row.authorAsk;
  if (asked && !(f.github.authorActiveAt && f.github.authorActiveAt > asked.at)) {
    const ref = refs.login(f.github.author);
    return wait({ kind: "author", ref, since: since(f, "author", ref), detail: { what: "reply", asked: asked.text, askedBy: asked.by.login } }, [], `${asked.by.login} asked the author; no push or comment since`);
  }
  return null;
}

/** Our push the mirror has not seen yet, or a head a run found past the mirror's (common): no new work starts. */
const mirrorLags = (f: Facts): boolean => f.kind === "pr" && (aheadOfMirror(f) || (f.review.headLeft ?? null) !== null);

/**
 * 5. The request waited behind a pushing task, which usually pushed: it starts from the current head, not the one it was asked
 * at, so the session seeds that tree and the gate's head lease holds. Work asked for after an `update` starts only on a head that
 * holds the update's merge; the step drops it with a reply when the head will not hold it (afterUpdateDropped).
 */
function requestNext(f: Facts, request: TaskSpec): Next {
  const after = afterUpdateOf(f, request);
  if (after && after.state !== "holds") {
    const reason = after.state === "unseen" ? `The update's push ${short(after.head)} is not in the mirror yet` : "The update this work waits for has not pushed yet";
    return githubWait(f, { what: "mirror", reason }, `${request.requestedBy?.login ?? "A person"} asked for ${request.kind} after an update: ${reason}`);
  }
  return startSpec(f, { ...request, headAtStart: headOf(f) }, `${request.requestedBy?.login ?? "A person"} asked for ${request.kind}`);
}

/**
 * What an item whose open question's cause holds does (check 3). A person's command is no blocker to wait on: their live pushing
 * task goes on through the checks after it ("live": the mirror's lag, then liveDecision), and with no pushing task live their
 * first request starts now when nothing holds it (the mirror's lag, the items it waits for, the update it was asked after). After
 * a person's push the question is asked again at the new head when its cause still holds (pushedAgain); a cause keyed to the old
 * head no longer holds (causeHolds). Anything else, AutoCraft's own work above all, stays `asking` until the answer.
 */
function besideQuestion(f: Facts, q: Question): Next | "live" {
  const asking: Next = { type: "done", state: "asking", why: `Question ${q.id} (${q.kind}) is open and its cause holds` };
  const pushing = f.live.pushing;
  if (pushing && askedByPerson(pushing.task)) return "live";
  // Only a pushing request starts beside the question (a read-only one leaves it to be withdrawn, keptBeside), and only when
  // no claimed or queued read-only task, or merge call, of the item is live: without a question liveDecision runs first.
  if (!pushing && !mirrorLags(f) && !liveDecision(f)) {
    const request = f.row.requests.find((r) => r.pushes && askedByPerson(r) && afterUpdateOf(f, r)?.state !== "dropped");
    const n = request ? holdNext(f) ?? requestNext(f, request) : null;
    if (n?.type === "start-task") return { ...n, why: `${n.why}, beside question ${q.id}` };
  }
  return (f.kind === "pr" ? pushedAgain(f, q) : null) ?? asking;
}

/** The opening sentence pushedAgain gives a question it asks again; an earlier one is replaced, not stacked. */
const PUSHED_SINCE = /^Since this was asked, \S+'s \S+ task pushed [0-9a-f]+; the head is now [0-9a-f]+\. /;

/**
 * The open question asked again after a person's push (ReviewFacts.personPush) that ended after it was asked, while its cause
 * holds at the new head: the same question, whose text first names the push and the head, so whoever answers sees the head
 * changed. Its new askedAt is after the push, so it is asked once per push. Null when no such push happened.
 */
function pushedAgain(f: PrFacts, q: Question): Next | null {
  const p = f.review.personPush;
  if (!p || p.at <= q.askedAt) return null;
  const said = `Since this was asked, ${p.login}'s ${p.kind} task pushed ${short(p.to)}; the head is now ${short(f.github.head)}. `;
  const ask: Ask = { kind: q.kind, text: `${said}${q.text.replace(PUSHED_SINCE, "")}`, recommendation: q.recommendation, options: q.options, cause: q.cause, inbox: q.inbox };
  return { type: "ask", ask, why: `${p.login}'s ${p.kind} task (task ${p.taskId}) pushed ${short(p.to)} after question ${q.id} was asked, and its cause still holds` };
}

/**
 * Whether the open question stays beside this next() result although the item does not ask (src/item/reduce.ts, I4): its cause
 * holds and a person's pushing work goes on beside it, live or started now (besideQuestion).
 */
export function keptBeside(f: Facts, n: Next): boolean {
  const q = f.question;
  if (!q || q.state !== "open" || proposalOf(q)) return false;
  if (!(n.type === "start-task" || n.type === "wait" || (n.type === "done" && n.state === "working"))) return false;
  const pushing = f.live.pushing;
  const person = pushing ? askedByPerson(pushing.task) : n.type === "start-task" && n.task.pushes && askedByPerson(n.task);
  return person && causeHolds(q, f);
}

/**
 * Whether the PR's head holds the merge of the update a request was asked after (PrFacts.afterUpdate); null for a request asked
 * after no update. A request whose update the facts do not know (an issue, or no reading) is dropped: nothing will merge for it.
 */
export function afterUpdateOf(f: Facts, request: TaskSpec): AfterUpdate | null {
  const key = request.trigger.afterUpdate;
  return key ? updateState(f, key) : null;
}

const updateState = (f: Facts, key: string): AfterUpdate => (f.kind === "pr" ? f.afterUpdate?.[key] : undefined) ?? { state: "dropped", why: "the update did not run" };

/**
 * Goal work a person set after their `update` (ItemRow.updateFirst): it waits for the update's push to show, goes on once the head
 * holds the merge, and holds when the head will not hold it (the step parks the item with the reason, afterUpdateHeld). Null: no
 * such work waits.
 */
function updateFirstHold(f: Facts): Next | null {
  const tie = f.row.updateFirst;
  if (!tie || tie.why !== undefined) return null;
  const after = updateState(f, tie.key);
  if (after.state === "holds") return null;
  if (after.state === "dropped") return { type: "done", state: "parked", why: `The work ${tie.by} asked for after the update holds: ${after.why}` };
  const reason = after.state === "unseen" ? `The update's push ${short(after.head)} is not in the mirror yet` : "The update this work waits for has not pushed yet";
  return githubWait(f, { what: "mirror", reason }, `${tie.by} asked for work after an update: ${reason}`);
}

/** Goal work held because its update will not reach the head (updateFirstHold), with why; null when none is. */
export function afterUpdateHeld(f: Facts): { tie: UpdateFirst; why: string } | null {
  const tie = f.row.updateFirst;
  if (!tie || tie.why !== undefined) return null;
  const after = updateState(f, tie.key);
  return after.state === "dropped" ? { tie, why: after.why } : null;
}

/**
 * The question an item approved for merge asks while work a person asked for did not run (ItemRow.droppedWork): it does not merge
 * without that work unless a person says so. A yes sends the work again as it was asked (after an update when it was asked after
 * one); `merge` merges without it. Null: nothing dropped, or no merge approval (the item comes back to a person anyway).
 */
function droppedWorkAsk(f: Facts): Ask | null {
  const dropped = f.row.droppedWork ?? [];
  if (!dropped.length || f.row.approved === null) return null;
  const quote = (w: string): string => {
    const line = w.split("\n")[0]!.trim();
    return line.length > 160 ? `${line.slice(0, 159)}…` : line;
  };
  const lines = dropped.map((d) => `The work ${d.by} asked for did not run ("${quote(d.words)}"): ${d.why}.`);
  const again: Command[] = dropped.flatMap((d): Command[] => [...(d.afterUpdate ? [{ word: "update" } as Command] : []), { word: "do", instructions: d.words, form: "push" }]);
  return {
    kind: "decision",
    text: `${lines.join(" ")} The merge waits: send it again (a yes sends it as it was asked), or reply merge to merge without it.`,
    recommendation: again,
    options: [
      { label: "Send it again", commands: again }, { label: "Merge without it", commands: [{ word: "merge", fullReview: f.row.fullReview }] },
      { label: "Hold", commands: [{ word: "hold" }] },
    ],
    cause: { kind: "decision", head: null, taskId: null, rule: "dropped-work" },
    inbox: [...new Set(dropped.map((d) => d.by))],
  };
}

/** The requests next() leaves out because their head will not hold their update's merge, each with why (afterUpdateOf). */
export function afterUpdateDropped(f: Facts): { request: TaskSpec; why: string }[] {
  return f.row.requests.flatMap((request) => {
    const after = afterUpdateOf(f, request);
    return after?.state === "dropped" ? [{ request, why: after.why }] : [];
  });
}

/**
 * Check 4, in an order that keeps `working` exactly when a run is claimed or a merge call is in flight (I2): a claimed
 * pushing task; a queued pushing task the harness starts now (its run is inserted in the same step); a merge call in flight;
 * a claimed read-only task. Only then does a queued pushing task's wait show, and last the oldest queued read-only task's
 * hold. A read-only task runs beside a queued pushing one, which a Task Runner can still claim while the row is working.
 * A queued chat (a read-only `do`) decides nothing: it waits for its asker's runner, which may be offline for hours, and an
 * approved item goes on to merge while the answer arrives on its own.
 */
function liveDecision(f: Facts): Next | null {
  const { pushing, readOnly } = f.live;
  if (pushing?.claimed) return liveTask(f, pushing.task, true);
  if (pushing && queuedHold(pushing.task, f) === "harness") return liveTask(f, pushing.task, false);
  if (f.kind === "pr" && f.merge.inFlight) return { type: "done", state: "working", why: `Merge call in flight at ${short(f.merge.inFlight.head)}` };
  const claimed = readOnly.find((t) => t.claimed);
  if (claimed) return liveTask(f, claimed.task, true);
  if (pushing) return liveTask(f, pushing.task, false);
  const oldest = oldestQueued(readOnly.filter((t) => !isChat(t.task)));
  return oldest ? liveTask(f, oldest, false) : null;
}

const aheadOfMirror = (f: PrFacts): boolean => f.review.aheadOfMirror === true;

/** A claimed task or a merge call in flight: liveDecision gives working for it. */
const runningWork = (f: Facts): boolean =>
  !!f.live.pushing?.claimed || f.live.readOnly.some((t) => t.claimed) || (f.kind === "pr" && f.merge.inFlight !== null);

const isChat = (task: Task): boolean => task.kind === "do" && !task.pushes;

function queuedChat(f: Facts): Task | null {
  return oldestQueued(f.live.readOnly.filter((t) => !t.claimed && isChat(t.task)));
}

function oldestQueued(tasks: LiveTask[]): Task | null {
  const first = [...tasks].sort((a, b) => (a.task.createdAt === b.task.createdAt ? a.task.id - b.task.id : a.task.createdAt < b.task.createdAt ? -1 : 1))[0];
  return first?.task ?? null;
}

function liveTask(f: Facts, task: Task, claimed: boolean): Next {
  if (claimed) return { type: "done", state: "working", why: `Task ${task.id} (${task.kind}) is running` };
  const hold = queuedHold(task, f);
  const why = `Task ${task.id} (${task.kind}) is queued`;
  return hold === "harness" ? { type: "start-task", task: specOf(task), hold, why } : wait(hold, [], why);
}

// ---- a pull request (2.7) ------------------------------------------------------------------------------------------------

/** The trigger of the automatic autorepin next() starts: a `do` that routes as a fix-up (design 7.1). */
export const AUTOREPIN_TRIGGER: TaskTrigger = { preset: "autorepin", routeAs: "fix" };

/** The trigger of a review takeover next() starts (src/task/takeover.ts): a `do` that routes as a fix-up, with the reviews it takes over. */
export const TAKEOVER_TRIGGER: TaskTrigger = { preset: "takeover", routeAs: "fix" };

/**
 * The red-main PR that carries no change has nothing to merge (design 4.4): once the default branch is green it is closed, and
 * waits for GitHub to show it closed. Null for any other PR, and while the default branch is not green.
 */
function noChangeClose(f: PrFacts): Next | null {
  const change = f.redMain ? f.redMainChange : undefined;
  if (change?.change !== "none" || !change.main || change.main.red) return null;
  const close: Effect = { item: f.item, as: null, key: redMainCloseKey(f.item, change.main.sha), kind: "close-red-main-pr", branch: change.branch };
  return wait(githubHold(f, { what: "mirror", subject: "close", reason: `the default branch is green at ${short(change.main.sha)}` }), [close],
    `The red-main PR carries no change and the default branch is green at ${short(change.main.sha)}: it is closed`);
}

/**
 * 18b. The red-main PR that carries no change, while the default branch is red: its own CI ended without failing its targets
 * (a CI that picks its jobs by changed paths runs none for the empty commit), so its CI fix starts from the default branch's
 * stored failures at the head they were read at (`ciAt`), whose logs the task reads.
 */
function noChangeFix(f: PrFacts, change: NonNullable<PrFacts["redMainChange"]>): Next {
  const main = change.main;
  if (!main?.at) return githubWait(f, { what: "mirror", reason: "The default branch's CI is not read yet" }, "The red-main PR carries no change and the default branch's CI is not read yet");
  const targets = f.redMain ?? [];
  const named = [...new Set(targets.flatMap((t) => (t.check ? [t.check] : [])))];
  const checks = named.length ? named : main.checks ?? [];
  const at = targets.length && change.targetsAt ? change.targetsAt : main.at;
  if (!checks.length) return githubWait(f, { what: "log", reason: `the default branch's failures at ${short(main.at)}` }, `The default branch's failures at ${short(main.at)} are not read yet`);
  return start(f, "ci-fix", null, { failingChecks: checks, failingTests: targets.map((t) => t.id), ciAt: at, redMain: true },
    `The red-main PR's CI does not fail its targets: its CI fix starts from the default branch's failures at ${short(at)} (${checks.join(", ")})`);
}

/** Design 2.7: the first check that applies decides. */
export function nextPr(f: PrFacts): Next {
  const gh = f.github;
  // 1
  if (gh.state === "merged") return { type: "done", state: "merged", why: "GitHub says merged" };
  if (gh.state === "closed") return { type: "done", state: "closed", why: "GitHub says closed" };
  // A PR AutoCraft carries (ItemRow.carry) waits while the carrying PR is opened and this one closed; its work goes on there. The
  // wait ends when the carry does: this PR closed, a new head, a hold, backlog or release, or the writer's `carry-ended` (the carry
  // refused or failed), each of which re-runs this step. Without a person's start or approval it carries nothing.
  const carry = f.row.carry;
  if (carry && carry.off === undefined && !f.row.parked && startedByPerson(f.row)) {
    const send: Effect = { item: f.item, as: null, key: carryKey(f.item, carry.head, carry.at), kind: "carry-pr", head: carry.head, at: carry.at, branch: carryBranch(f.item.number) };
    return wait(githubHold(f, { what: "carry", reason: carry.why, head: carry.head }), [send], `AutoCraft cannot push to the author's fork (${carry.why}): it carries the pull request`);
  }
  // 2–6a
  const shared = common(f);
  if (shared) return shared;
  // A red-main PR with no change is closed as soon as the default branch is green, before any other check.
  const closing = noChangeClose(f);
  if (closing) return closing;
  const goal = f.row.goal;
  const head = gh.head;
  // 7
  if (gh.draft) {
    const ref = refs.login(gh.author);
    return wait({ kind: "author", ref, since: since(f, "author", ref), detail: { what: "ready" } }, [], "Draft: waits until marked ready");
  }
  // A PR AutoCraft cannot merge gets no model call: goal merge asks for the base before any review (a delta review of later
  // commits too) or fix.
  if (goal === "merge" && gh.base !== gh.defaultBranch) {
    return { type: "ask", ask: cannotAsk(f, "base-not-default", `The PR targets ${gh.base}, not the default branch ${gh.defaultBranch}. AutoCraft merges only into the default branch: change the base on GitHub.`, []), why: "The base is not the default branch" };
  }
  // The automatic rule merges no head that changes what a person looks at first (README, brand files, CI and build
  // configuration, third-party links): its intake checks the head it takes up, this every later one, before any model call.
  // A diff neither GitHub nor git gives backs off and, at the DIFF_UNREAD_MAX-th failure at the head, asks a person.
  const sensitive = f.sensitive;
  if (sensitive !== undefined && typeof sensitive === "object" && !Array.isArray(sensitive)) {
    const text = unreadText(head, sensitive.diff);
    if (sensitive.failures >= DIFF_UNREAD_MAX) {
      return { type: "ask", ask: cannotAsk(f, "diff-unread", `${text}. The automatic merge rule checks the diff for content a person looks at first and tried ${DIFF_UNREAD_MAX} times at this head. Answer yes to try again, or review the pull request on GitHub yourself; AutoCraft goes on at a new head.`, [], text), why: `${text}, ${sensitive.failures} times` };
    }
    if (f.now < sensitive.retryAt) {
      const ref = refs.item(f.item);
      return wait({ kind: "backoff", ref, since: since(f, "backoff", ref), until: sensitive.retryAt, detail: { diff: { head, error: sensitive.diff } } }, [], `${text}; read again at ${sensitive.retryAt}`);
    }
    return githubWait(f, { what: "mirror", reason: `${text}; it is read again` }, `${text}; it is read again`);
  }
  if (sensitive === "unread") return githubWait(f, { what: "mirror", reason: `The sensitive-content check could not read ${short(head)} yet` }, "The rule-approved head's sensitive-content check is not read yet");
  if (sensitive?.length) return { type: "ask", ask: sensitiveAsk(f, sensitive), why: `The automatic rule does not merge this head: ${sensitive.join("; ")}` };
  // 8. A head the author moved back under our push removed it: the delta review judges that like any other author move.
  if (!f.review.headAccepted) {
    const undone = f.review.ownPushUndone;
    const why = undone ? `The author removed AutoCraft's push ${short(undone)}: the head is back at ${short(head)}` : `Commits after the accepted head ${short(f.row.acceptedHead)}`;
    return start(f, "review", "delta", { from: f.row.acceptedHead ?? undefined }, why);
  }
  // 9. A red-main PR's only code is AutoCraft's own gated pushes: its first task is ci-fix (design 3.3), not a review.
  const fullDue = goal === "review" || (goal === "merge" && f.row.fullReview);
  if (fullDue && !f.review.fullCovered && !f.redMain) return start(f, "review", "full", {}, "No full review covers an accepted head");
  // 10a. AutoCraft's own fix-up since the approval is checked before anything counts on it: a narrow review of its own diff and the
  // parts it targeted. Until it ends, an earlier review's cover does not reach past the fix-up (check 11, the pre-merge review). So is
  // a `do` that answered the review's recommendation, on goal review too, before check 10 asks: its check marks the parts it made
  // fixed, so the question asks from their state instead of the review's words.
  const fixCheck = goal === "merge" || goal === "review" ? f.review.fixCheck : undefined;
  if (fixCheck) {
    const { fixTask, parts, doHead } = fixCheck;
    const what = doHead ? `AutoCraft's change for the answer to the review (task ${fixTask})` : `AutoCraft's fix-up (task ${fixTask})`;
    return start(f, "review", "fix-check", { fixTask, parts, ...(doHead && { doHead }) }, `${what} of parts ${parts.join(", ")} is not checked yet`);
  }
  // 10. Asked only once no part is planned: an answer such as `fix 1` keeps goal review, and its parts are made first (12).
  const planned = f.row.parts.filter((p) => p.state === "planned").map((p) => p.n);
  // An `ask author` that others' commits followed describes the code before them: a full review judges the new head.
  if (goal === "review" && !planned.length && f.review.pushedSince && f.review.recommendation?.commands.some((c) => c.word === "ask-author")) {
    return start(f, "review", "full", {}, "Commits followed the review that asked the author: the pull request is reviewed again");
  }
  if (goal === "review" && f.review.reviewDone && !planned.length) return authorRoute(f) ?? { type: "ask", ask: recommendationAsk(f), why: "The review is done" };
  // 11
  if (goal === "merge" && !f.row.fullReview && !f.review.finalCovered && !f.redMain) {
    return start(f, "review", "final", {}, "Approved without a full review; no check covers the head's code");
  }
  // 12
  if (planned.length) return reviewHold(f) ?? start(f, "fix", null, { parts: planned }, `Parts ${planned.join(", ")} are planned and not fixed`);
  // Goal review never reaches the merge checks: once its work is made it comes back with one recommendation.
  if (goal !== "merge") return { type: "ask", ask: recommendationAsk(f), why: "The planned work is made" };
  // The automatic rule merges only a change its review read in full; a person's approval merges whatever the review left
  // unread, which is filed as a follow-up. A later review that reads every file ends it.
  const uncovered = f.row.approved?.login === AUTO_RULE ? f.review.uncovered : undefined;
  if (uncovered) {
    const reason = uncoveredReason(uncovered.files);
    const ask = sensitiveAsk(f, [reason]);
    return { type: "ask", ask: { ...ask, cause: { kind: "decision", head: f.github.head, taskId: uncovered.taskId, rule: "uncovered" } }, why: `The automatic rule does not merge this head: ${reason}` };
  }
  // A PR that needs another item first (a pin on a PR of a tracked repo, or its text) is reviewed and fixed like any other, then
  // waits here before the merge steps, and is repinned once that PR merged.
  const linked = linkNext(f);
  if (linked) return linked;
  // 13. The PR's landing (PrFacts.landing) decides where the merge of the default branch goes. On the branch: `update`, and
  // `conflict` once git cannot merge cleanly. On AutoCraft's side (the branch cannot take that merge from AutoCraft): the conflict
  // is resolved there and a car merges the head with the resolved tree (`ownSideConflict`); only when that fails is the author
  // asked. The train found the head, or its resolution, not merging onto a car's base (MergeRefused `conflict`): a resolution is
  // made onto that base on AutoCraft's side, whatever GitHub says of the default branch. A base an earlier conflict task found
  // takes no resolution (MergeFacts.unbuildable) gets no conflict task: the first time it comes back the maintainers are asked
  // (`cannot`, base-unbuildable), and after that the PR waits in the queue until the queue's base or its head moves.
  const ownSide = f.landing.to === "own-side";
  const resolved = resolutionHolds(f);
  const onto = f.merge.refused?.conflict;
  const unbuildable = onto && !resolved && f.merge.unbuildable?.base === onto.main ? f.merge.unbuildable : null;
  if (unbuildable && !unbuildable.asked) return baseUnbuildableAsk(f, unbuildable);
  if (onto && !resolved && !unbuildable) return ownSideConflict(f, onto.main);
  // An update that found the default branch not merging cleanly (Tries.unclean) counts as a conflict: GitHub's mergeability lags
  // behind the default branch, or is unknown.
  const unclean = uncleanAtDefault(f);
  if ((f.merge.mergeable === "conflicting" || unclean) && !resolved) {
    if (ownSide) return ownSideConflict(f, null);
    // When GitHub calls the PR conflicting, any unclean update starts the fix, whatever default head it fetched (the poll may not
    // have read it yet); the base check applies only when GitHub does not say conflicting.
    const uncleanUpdate = f.merge.mergeable === "conflicting" ? !!f.tries.update?.unclean : unclean;
    // A clean merge the gate refused at lint: the conflict task gets the lint problems in its trigger, never in its instruction
    // (the gate reads that as a person's words, and the problems are the merged tree's untrusted output). When GitHub calls the PR
    // conflicting, git no longer merges it cleanly: that is a conflict of files, whatever lint refused before.
    const lint = uncleanUpdate && f.merge.mergeable !== "conflicting" ? f.tries.update?.unclean : undefined;
    if (lint?.problems?.length) return start(f, "conflict", null, { lintRefused: { base: lint.base, problems: lint.problems } }, "The default branch merges cleanly, but the merged tree fails the lint checks");
    if ((f.tries.update?.work ?? 0) > 0 || uncleanUpdate) return start(f, "conflict", null, {}, "The default branch does not merge cleanly");
    return start(f, "update", null, {}, "The branch conflicts with the default branch");
  }
  // CI held with no check running past its settle bound goes on with the stored checks, and every step from here says so.
  const late = settledLate(f);
  if (late) f = late.facts;
  const ci = f.ci;
  // The pre-merge review (ReviewFacts.preMerge): the post-merge review's check of an approved PR whose code AutoCraft changed after
  // the approval, at its head, before the merge. It starts before the CI wait, so it runs while CI does; a live review holds the
  // item (liveDecision), and no path below reaches the merge until a done one covers the head.
  const pre = f.review.preMerge;
  if (pre?.due && !pre.covered && !(f.redMain && f.redMainChange?.change === "none")) {
    return start(f, "review", "pre-merge", {}, `The merge waits for the pre-merge review of ${short(head)}; it runs while CI runs`);
  }
  // A landing on AutoCraft's side means the PR's own CI tested a default branch the branch cannot take, so its car tests the PR on
  // the current one instead (19). Its own red CI starts no CI fix; a failure in the car does (18a). A resolved PR's own CI still
  // has to pass, except a fork's with no CI at its head (GitHub runs none on a conflicting PR): its car's own run tests the exact
  // commit that lands.
  const forkUnrun = resolved && f.github.fork && noCheckReported(ci);
  const own = forkUnrun ? null : ownCi(f, ownSide);
  if (own) return late ? { ...own, why: `${late.why}; ${own.why}` } : own;
  // 18c. The PR's car failed with no culprit in its log, and the train asked its triage on this PR (MergeFacts.carFix): a ci-fix of
  // the car's tip that judges the failure, and whose clear fix is kept on AutoCraft's side for this head onto the commit before its
  // merge in the car, which the rebuilt car merges in its place. Nothing is pushed to the branch, so the approval and the accepted
  // head stay. Once a ci-fix of the car was started, the PR waits in the merge queue again and the train acts on its verdict.
  const carFix = f.merge.carFix;
  if (carFix && f.merge.batch?.id === carFix.car) {
    const held = reviewHold(f);
    if (held) return held;
    const checks = [...new Set(carFix.failing.flatMap((t) => (t.check ? [t.check] : [])))];
    const trigger: TaskTrigger = {
      failingChecks: checks, failingTests: carFix.failing.map((t) => t.id), ciAt: carFix.tip,
      carFix: { car: carFix.car, tip: carFix.tip, base: carFix.base, ...(carFix.prs ? { prs: carFix.prs } : {}) },
    };
    return start(f, "ci-fix", null, trigger, `Merge car ${carFix.car} failed with no pull request named in its log: a model triages the failure on the car`);
  }
  // 18a. The PR's own CI passes, but the train ejected it at this head as a culprit of a car's failure: the car's failures are its
  // to fix, with its merge approval kept, and the head joins no car again. It ends with a new head; a ci-fix that finds the failure
  // is not the PR's, or a person's yes on its failed-twice question, sets the ejection aside (reduce.ts); or a carry takes the PR.
  // Once a ci-fix of the car ended at this head and the default branch moved past the car's base, the next ci-fix merges the head
  // with that branch's head instead (`onMain`), with tries of its own: a failure gone there sets the ejection aside, one that stays
  // is fixed there.
  const ejected = f.merge.ejected;
  if (ejected && !f.merge.batch) {
    const held = reviewHold(f);
    if (held) return held;
    const checks = [...new Set(ejected.failing.flatMap((t) => (t.check ? [t.check] : [])))];
    const trigger: TaskTrigger = {
      failingChecks: checks, failingTests: ejected.failing.map((t) => t.id), failedBatch: { id: ejected.car, summary: ejected.reason },
      ...(ejected.commit ? { ciAt: ejected.commit } : {}), ...(ejected.onMain ? { onMain: ejected.onMain } : {}), ...(f.redMain ? { redMain: true as const } : {}),
    };
    const why = ejected.onMain
      ? `Ejected from merge car ${ejected.car}, and the default branch moved past its base to ${short(ejected.onMain)}: the CI fix runs on it`
      : `Ejected from merge car ${ejected.car}${ejected.reason ? `: ${ejected.reason}` : ""}`;
    return start(f, "ci-fix", null, trigger, why);
  }
  // 18b. A red-main PR merges only a change. One with none is closed once the default branch is green (above); while it is red,
  // its CI fix starts from the default branch's failures.
  if (f.redMain) {
    const change = f.redMainChange;
    if (!change || change.change === "unread") return githubWait(f, { what: "mirror", head, reason: `Whether ${short(head)} changes anything is not read yet` }, "The red-main PR's change is not read yet");
    if (change.change === "none") return noChangeFix(f, change);
  }
  // CI is green, or red with no new failures. A writer's changes-requested review holds the PR out of the queue, and so, for a
  // while, do reviews the landing could not read.
  const held = reviewHold(f);
  if (held) return held;
  const unread = f.merge.reviewsUnread;
  if (unread) {
    // Held until a read succeeds (the sync's or the landing's reads reset the failures; the read event re-plans it at once). The
    // wait's period is the registered backoff: the planner checks again at each one, still held while the reads fail.
    const k = Math.floor(Math.max(0, Date.parse(f.now) - Date.parse(unread.at)) / REVIEW_READ_RETRY_MS) + 1;
    const until = iso(Date.parse(unread.at) + k * REVIEW_READ_RETRY_MS);
    const ref = refs.item(f.item);
    const reason = `its reviews could not be read from GitHub ${unread.failures} times in a row`;
    return wait({ kind: "backoff", ref, since: since(f, "backoff", ref), until, detail: { merge: reason } }, [], `Not merged: ${reason}; read again at ${until}`);
  }
  // A rule only a person can satisfy refuses a car's landing, so check 22 and the approver's access come before the queue.
  const as = runsAs(f.row);
  if (as && !f.merge.approverCanWrite) {
    return { type: "ask", ask: cannotAsk(f, "approver-access", `${as} no longer has write access to ${f.item.repo}. A yes approves the merge in your name.`, [{ word: "merge", fullReview: f.row.fullReview }]), why: "The approver lost write access" };
  }
  if (f.merge.humanRule) {
    // A yes on a refusal only a person can clear says it is cleared: the merge is tried again (reduce.ts answer).
    const again: Command[] = f.merge.humanRule === "human-review" || f.merge.humanRule === "repin-failed" ? [{ word: "merge", fullReview: f.row.fullReview }] : [];
    return { type: "ask", ask: cannotAsk(f, f.merge.humanRule, humanRuleText(f.merge.humanRule, f.merge.refused?.reason), again), why: `A rule only a person can satisfy: ${f.merge.humanRule}` };
  }
  const paused = f.paused.merge;
  if (paused) return wait(pausedWait(f, paused), [], `Merging is paused by ${paused.ref}`);
  // A head whose pins on tracked repos are not read yet may pin an open PR: it merges only once they are (src/deps/links.ts).
  // Past the bound of failed reads it goes on: CI built the pins the head holds (depsGaveUp, noted in the history).
  if (f.links?.depsUnread) return githubWait(f, { what: "deps", head, reason: `The dependency pins at ${short(head)} are not read yet` }, "The head's dependency manifests are not read yet");
  // 19. Every merge goes through the train: the PR waits in the repo's queue for the close rule, then in its car, which lands it
  // once the car's own CI is green on the exact commit that lands (MergeEvent `car-place`, `joined-car`).
  const batch = f.merge.batch;
  const why = batch ? `In merge car ${batch.id}`
    : unbuildable ? `The merge queue's base ${short(unbuildable.base)} takes no conflict resolution (conflict task ${unbuildable.taskId}): the PR waits in the queue until its base or the head moves`
    : resolved ? "The conflict is resolved on AutoCraft's side: the next car merges the head with it"
    : ownSide ? "The branch cannot take the default branch's merge from AutoCraft: the next car tests it on the current one"
    : ci.state === "red" && (ci.fromDefault || ci.onDefault?.newer)
      ? `CI fails only with the default branch's failures at ${short(ci.fromDefault ?? ci.onDefault?.sha ?? head)}, which it has moved past: the next car tests it on the current head`
    : "CI is green: the next car";
  return { type: "merge", head, hold: mergeHold(f), why: late ? `${late.why}; ${why}` : why };
}

/**
 * CiFacts.held past its bound: the facts with CI settled on the stored checks, and the reason. Fork runs that still wait are left
 * unapproved once their approval was sent (an approval effect's own time restarts the bound), and approved runs that never
 * reported are not waited for.
 */
function settledLate(f: PrFacts): { facts: PrFacts; why: string } | null {
  const h = f.ci.held;
  const head = short(f.github.head);
  // Stuck checks the repo does not require were left out by the facts; the ones it requires take the report bound (unreported),
  // and the ones in a failed workflow run its restart (ownCi).
  const s = f.ci.stuck;
  const left = s?.names.filter((n) => !s.required.includes(n) && !s.inFailedRun?.includes(n)) ?? [];
  const out = left.length ? `${left.join(", ")} stayed pending at ${head} past the settle bound and ${left.length > 1 ? "are" : "is"} not required: left out` : null;
  const kept = out ? { facts: f, why: out } : null;
  if (!h || f.ci.running > 0 || Date.parse(f.now) < Date.parse(h.since) + h.boundMs) return kept;
  if (!f.ci.forkRunsAwaiting && f.ci.state !== "pending") return kept;
  // No reading at the head: there are no stored checks to go on with, so the item waits for the read (ownCi).
  if (h.state === "unread") return kept;
  // Fork runs waiting with no approval sent for them yet: ownCi sends it first.
  if (f.ci.forkRunsAwaiting && !f.ci.forkRunsApprovalSent) return kept;
  const hours = Math.round(h.boundMs / 360_000) / 10;
  const what = f.ci.forkRunsAwaiting ? "fork runs still wait for approval" : "approved runs have not reported";
  const why = `No check ran at ${head} for ${hours} h after CI last started there and ${what}: AutoCraft goes on with the stored checks (${h.state})`;
  return { facts: { ...f, ci: { ...f.ci, state: h.state, forkRunsAwaiting: false, held: undefined } }, why: out ? `${out}; ${why}` : why };
}

/** Checks 14–18: the PR's own CI at its head. `ownSide`: a merge batch tests the PR instead (19), so its own red CI gets no fix. */
function ownCi(f: PrFacts, ownSide: boolean): Next | null {
  const ci = f.ci;
  const head = f.github.head;
  // 14
  if (ci.forkRunsAwaiting) {
    if (ci.forkApprovalRefused) return githubWait(f, { what: "refused", subject: "fork-runs", reason: ci.forkApprovalRefused.reason }, "GitHub refused the fork-run approval at this head");
    if (ci.touchesWorkflows) return githubWait(f, { what: "refused", subject: "fork-runs", reason: "Commits change workflow files: a person approves the fork runs on GitHub" }, "Fork runs wait; commits touch .github/");
    const approve: Effect = { item: f.item, as: runsAs(f.row), key: forkApprovalKey(f.item, head, ci.forkRunsSig), kind: "approve-runs", head };
    return wait(ciWait(f), [approve], "Fork runs wait for approval at an accepted head");
  }
  // 15. A repo with no CI: AutoCraft's build and test is the head's check (design Q5), when the head has the build it runs.
  if (ci.build?.state === "unread") return githubWait(f, { what: "mirror", head, reason: `Whether ${short(head)} has a build AutoCraft runs is not read yet` }, "The repo has no CI and the head's build is not read yet");
  if (ci.build?.state === "none") return requestBuild(f, ci.build);
  // No reading of the head's checks yet: nothing is known of its CI, so nothing is restarted; the item waits for the CI read, and
  // asks a person only once the report bound passed with none (unreadCi).
  if (ci.state === "unread") return unreadCi(f);
  if (ci.state === "pending" || ci.state === "unreported") {
    if (noCheckReported(ci)) return unreported(f);
    return wait(ciWait(f, ci.rerunsAtHead || undefined), [], ci.build ? `AutoCraft builds and tests ${short(head)}` : `CI at ${short(head)} is ${ci.state}`);
  }
  // GitHub marks CI red when one job fails, while others still run: it serves no log of a run in progress and refuses to rerun it,
  // so the comparison, a rerun and a CI fix wait until every check at the head ended (the checks' results end the wait).
  if (ci.state === "red" && ci.running > 0) return wait(ciWait(f, ci.rerunsAtHead || undefined), [], `CI at ${short(head)} failed in ${ci.failingChecks.join(", ") || "a check"}; ${ci.running} of ${ci.total} checks still run`);
  // A job stuck past the settle bound in a workflow run where another job failed: GitHub reruns no run in progress, but a restart
  // cancels it first.
  if (ci.state === "red" && ci.stuck?.inFailedRun?.length) return stuckRequired(f, ci.stuck.inFailedRun.join(", "));
  if (ci.state === "red") {
    // 16. A red-main PR's targets count as red: it exists to fix them.
    const targetsFail = f.redMain ? ci.failing.some((t) => isTarget(t, f.redMain ?? [])) : false;
    // A car tests the PR on the current default head, so its own red CI gets no fix and waits for nothing: a branch that cannot
    // take that head from AutoCraft (13), and failures that are all the default branch's at a head it has since moved past,
    // green now (fromDefault) or with its CI still running (onDefault `newer`). The car's own run decides, as for any member.
    const pastDefault = !!ci.fromDefault || !!ci.onDefault?.newer;
    const batchDecides = ((ownSide && !ci.onDefault) || pastDefault) && !targetsFail;
    if (!(ci.noNewFailures === true && !targetsFail) && !batchDecides) {
      // 17
      // A rerun the mirror has not seen yet reads as pending (15), so the failure counted here is the newest one. AutoCraft CI
      // that ended without a verdict is the only failing check: its own rule. Beside other failing checks the shared rule
      // below takes them all (a rerun of the failed runs reruns it too); a CI fix leaves it out and gives a new head, where it
      // runs again.
      const unrun = ci.ownCiUnrun;
      if (unrun && ci.failingChecks.every((c) => c === CI_CHECK_NAME)) return ownCiAgain(f, unrun);
      const unrunCheck = unrun ? CI_CHECK_NAME : null;
      if (ci.transient && ci.rerunsAtHead < 2 && ci.failingRunIds.length > 0) {
        const reruns = ci.rerunsAtHead + 1;
        const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: ci.failingRunIds };
        return wait(ciWait(f, reruns), [rerun], "CI failed transiently: rerun the failed jobs");
      }
      // Failures that are all the repo's known flakes (src/merge/flakes.ts) are rerun at once, up to their limit at a head.
      if (ci.knownFlakes && ci.rerunsAtHead < ci.knownFlakes.reruns && ci.failingRunIds.length > 0) {
        const reruns = ci.rerunsAtHead + 1;
        const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: ci.failingRunIds };
        const shown = ci.knownFlakes.entries.slice(0, 3).join(", ") + (ci.knownFlakes.entries.length > 3 ? ", …" : "");
        return wait(ciWait(f, reruns), [rerun], `Only known flakes of the repo failed (${shown}): rerun the failed jobs (${reruns} of ${ci.knownFlakes.reruns} at this head)`);
      }
      // Failed tests nothing in the log ties to the PR's changes look flaky: the failed jobs are rerun once before a CI fix.
      if (ci.flakyTests?.length && ci.rerunsAtHead === 0 && ci.failingRunIds.length > 0) {
        const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:1`, kind: "rerun-failed", head, runIds: ci.failingRunIds };
        const shown = ci.flakyTests.slice(0, 3).join(", ") + (ci.flakyTests.length > 3 ? ", …" : "");
        return wait(ciWait(f, 1), [rerun], `The failing tests (${shown}) are outside the PR's changes: rerun the failed jobs once`);
      }
      // Whether the failures are new is unknown while a log is unread (design 4.3).
      if (ci.noNewFailures === "unknown" && !targetsFail) return githubWait(f, { what: "log", reason: ci.failingChecks.join(", ") || undefined }, "A failing check's log is not read yet");
      // The failures are the default branch's, which is still red at its current head: no CI fix of this PR clears them (its
      // red-main PR does).
      if (ci.onDefault) return wait(mainWait(f, ci.onDefault), [], `CI is red with failures of the default branch, red at ${short(ci.onDefault.sha)}`);
      // 18
      const held = reviewHold(f);
      if (held) return held;
      const undiagnosed = afterUndiagnosed(f, ci.failingChecks.filter((c) => c !== unrunCheck));
      if (undiagnosed) return undiagnosed;
      const notOurs = afterNotOurs(f, ownSide);
      if (notOurs) return notOurs;
      return start(f, "ci-fix", null, {
        failingChecks: ci.failingChecks.filter((c) => c !== unrunCheck),
        failingTests: (ci.tests ?? ci.failing).filter((t) => t.check === undefined || t.check !== unrunCheck).map((t) => t.id),
        ...(f.redMain ? { redMain: true as const } : {}),
        ...(ci.build?.state === "failed" && ci.build.taskId !== null ? { buildTask: ci.build.taskId } : {}),
      }, `CI is red: ${ci.failingChecks.join(", ") || "failing checks"}`);
    }
  }
  return null;
}

/** CI fix ends at one head that found the failure not the PR's before a question, whatever their failing tests. */
const NOT_OURS_MAX = 3;

/**
 * Check 18 after a CI fix that pushed nothing while the failing checks had no readable log and the default branch does not fail
 * them (Tries.undiagnosed), for the same failing checks: the PR's own failure that AutoCraft cannot diagnose. A person is asked
 * once (`undiagnosedAsk`), and no update or CI fix of AutoCraft's own starts while that question is open (a person's update
 * still runs beside it, besideQuestion). Once it is answered, the failed jobs are
 * rerun once where they can be, then the CI fix runs again. Null: another failing set, or the answer's steps are done.
 */
function afterUndiagnosed(f: PrFacts, checks: readonly string[]): Next | null {
  const u = f.tries["ci-fix"]?.undiagnosed;
  if (!u || !sameSet(u.checks, checks)) return null;
  if (!u.answered) return { type: "ask", ask: undiagnosedAsk(f, u), why: `${u.checks.join(", ")} failed with no readable log, and the CI fix found nothing to change` };
  if (!(f.ci.rerunAfter ?? []).includes(u.taskId) && f.ci.failingRunIds.length > 0) {
    const head = f.github.head, reruns = f.ci.rerunsAtHead + 1;
    const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: f.ci.failingRunIds, afterTask: u.taskId };
    return wait(ciWait(f, reruns), [rerun], `The failing checks at ${short(head)} have no readable log: rerun the failed jobs once, as answered`);
  }
  return null;
}

/**
 * The question after an undiagnosed CI fix end (afterUndiagnosed). Its cause has no head: it is keyed by the sorted failing
 * checks (`detail`), so a default-branch move or AutoCraft's own update keeps it (causeHolds). A yes reruns the failed jobs
 * once, offered only where they can be rerun, then runs the CI fix again; no merge command overrides a red check, so there is
 * no option to merge anyway.
 */
function undiagnosedAsk(f: PrFacts, u: NonNullable<Tries["undiagnosed"]>): Ask {
  const checks = [...u.checks].sort();
  const shown = checks.slice(0, 5).join(", ") + (checks.length > 5 ? `, and ${checks.length - 5} more` : "");
  const many = checks.length > 1;
  const rerun = f.ci.failingRunIds.length > 0;
  const how = rerun
    ? "Rerun the failing checks (a yes reruns them once, then runs the CI fix again if they still fail), or hold the PR?"
    : `AutoCraft cannot rerun ${many ? "these checks" : "this check"}: rerun ${many ? "them" : "it"} on GitHub, answer with instructions, or hold the PR?`;
  return {
    kind: "cannot",
    text: `${shown} ${many ? "fail" : "fails"} on this pull request, AutoCraft found no failure of ${many ? "them" : "it"} on the default branch, and no failed step's log of ${many ? "them" : "it"} could be read. CI fix task ${u.taskId} found nothing to change, so AutoCraft cannot tell what fails. ${how}`,
    recommendation: [],
    options: [...(rerun ? [{ label: "Rerun the failing checks", commands: [{ word: "yes" } as Command] }] : []), { label: "Hold", commands: [{ word: "hold" }] }],
    cause: { kind: "cannot", head: null, rule: "ci-undiagnosed", detail: checks.join(", "), taskId: u.taskId },
  };
}

/**
 * Check 18 after a CI fix found the failure not the PR's (Tries.notOurs), which is no failed try. The default branch may have
 * fixed the failure since, so first the branch takes its merge (`update`, once per head and default-branch head after an end at
 * this head; not for a PR in a car or one whose branch cannot take it from AutoCraft); a head that holds it reruns the failed
 * jobs once after each such end. Ends at the heads AutoCraft's own updates came from count here (Tries.update `ownFrom`): that
 * update's CI ran the failed checks again, so neither another update nor a rerun follows them. Only when a further CI fix finds
 * the same tests not the PR's (or NOT_OURS_MAX ends whatever their tests) is a person asked (`notOursAsk`). Null: the CI fix runs
 * again.
 */
function afterNotOurs(f: PrFacts, ownSide: boolean): Next | null {
  const ends = f.tries["ci-fix"]?.notOurs;
  const last = ends?.at(-1);
  if (!ends || !last) return null;
  const head = f.github.head, main = f.github.defaultHead;
  // Asked before another update: once the branch took the default branch and a further CI fix found the same, a default-branch
  // move does not start the series again.
  const ask = notOursAsk(f);
  if (ask) return { type: "ask", ask, why: "The CI fix found the same failures not the PR's after an update and a rerun" };
  if (!ownSide && !f.merge.batch && last.head === undefined && !(f.tries.update?.updatedFor ?? []).includes(main)) {
    return start(f, "update", null, { notOurs: { main } }, `The CI fix found the failure at ${short(head)} is not the PR's: merge the default branch${main ? ` at ${short(main)}` : ""}, which may have fixed it`);
  }
  if (last.head === undefined && !(f.ci.rerunAfter ?? []).includes(last.taskId) && f.ci.failingRunIds.length > 0) {
    const reruns = f.ci.rerunsAtHead + 1;
    const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: f.ci.failingRunIds, afterTask: last.taskId };
    return wait(ciWait(f, reruns), [rerun], `The CI fix found the failure at ${short(head)} is not the PR's, and the branch holds the default branch: rerun the failed jobs once`);
  }
  return null;
}

/**
 * The question after CI fixes found the failure not the PR's once the branch took the default branch (an update after such an
 * end ran, at this head or before AutoCraft's own update made it) or a merge batch tests it there: the newest found the same
 * tests as the one before it, or NOT_OURS_MAX did. Its cause is `failed-twice` of ci-fix, so a yes (its Try again option) runs
 * the CI fix again with the counts reset. Its text names no default-branch head, so a default-branch move rebuilds the same
 * question; it stays while CI is red with these ends or the same checks fail (causeHolds), and ends when CI turns green, someone
 * else pushes or a person answers. Null while the steps before it are not done.
 */
function notOursAsk(f: PrFacts): Ask | null {
  const ends = f.tries["ci-fix"]?.notOurs ?? [];
  const last = ends.at(-1), before = ends.at(-2);
  if (!last || !before || f.ci.state !== "red") return null;
  const batchTests = f.landing.to === "own-side" || !!f.merge.batch;
  const updated = batchTests || (f.tries.update?.updatedFor ?? []).length > 0;
  const hasNamed = last.tests.some((id) => namedFailure({ id }));
  const same = hasNamed && sameSet(last.tests, before.tests);
  if (!updated || (!same && ends.length < NOT_OURS_MAX)) return null;
  const tests = (last.tests.length ? last.tests : f.ci.failingChecks).map((t) => t.replace(/^check:/, ""));
  const shown = tests.slice(0, 5).join(", ") + (tests.length > 5 ? `, and ${tests.length - 5} more` : "");
  const head = short(f.github.head);
  const holds = batchTests ? `A merge batch tests the PR on ${f.github.defaultBranch}` : `The branch took ${f.github.defaultBranch}`;
  const what = shown ? `the failing ${hasNamed ? "tests" : "checks"} (${shown})` : "the failing checks";
  return {
    kind: "failed-twice",
    text: `The CI fix found ${ends.length} times that ${what} at ${head} are not the PR's to fix. ${holds}, and the failed jobs ran again and failed. Try the CI fix again, or answer with instructions?`,
    recommendation: [],
    options: [{ label: "Try again", commands: [{ word: "yes" }] }, { label: "Hold", commands: [{ word: "hold" }] }],
    cause: { kind: "failed-twice", head: f.github.head, task: "ci-fix", taskId: last.taskId, ...(f.ci.failingChecks.length ? { trigger: [...f.ci.failingChecks].sort().join(", ") } : {}) },
  };
}

/**
 * Check 17 for AutoCraft CI that ended without a verdict on the code (CiFacts.ownCiUnrun) as the only failing check: it never
 * starts a CI fix. A build no environment can take waits `infra` on the pod layer and runs again an hour after its end. Otherwise
 * it runs again OWN_CI_RERUNS times at once, then once after each period of OWN_CI_BACKOFF_MS from its last end. Past those it
 * waits `infra` on the layer it failed on while that layer's health check fails and runs once more when it passes; with the layer
 * healthy only a person can find out why, so it asks `cannot` (ci-unrun). The tries count from the last answer, so a yes starts
 * the series again; a new head ends it. A build whose toolchain image lacks packages the repo's CI gate installs (`packages`) waits
 * `paused` on `packages:<repo>` while that image is the toolchain's, whatever its tries, and runs once more when it changes.
 */
function ownCiAgain(f: PrFacts, unrun: NonNullable<PrFacts["ci"]["ownCiUnrun"]>): Next {
  const ci = f.ci, head = f.github.head;
  const reruns = ci.rerunsAtHead + 1;
  const rerun: Effect = { item: f.item, as: null, key: `rerun-failed:${itemId(f.item)}:${head}:${reruns}`, kind: "rerun-failed", head, runIds: [CI_RERUN_ID] };
  if (unrun.packages) {
    const p = unrun.packages;
    const error = `AutoCraft CI could not run at ${short(head)}: the ${p.toolchain} image lacks ${p.packages.join(", ")}${p.more ? ` (and ${p.more} more)` : ""}`;
    if (imageUnchanged(f, p)) return wait(packagesWait(f, p), [], error);
    return wait(ciWait(f, reruns), [rerun], `${error}; the toolchain's image changed: run it again`);
  }
  if (unrun.noEnv) {
    const error = `AutoCraft CI could not run at ${short(head)}: ${unrun.reason}`;
    // The wait names the hour's end, after which the rerun goes: the narrow re-check (src/item/wait-check.ts) keeps it only before.
    if (Date.parse(f.now) - Date.parse(unrun.at) < INFRA_RECHECK_MS) return wait(infraWait(f, "pod", undefined, error, { until: iso(Date.parse(unrun.at) + INFRA_RECHECK_MS) }), [], error);
    return wait(ciWait(f, reruns), [rerun], `${error}; run it again`);
  }
  if (unrun.tries >= OWN_CI_RERUNS) {
    const n = unrun.tries - OWN_CI_RERUNS;
    if (n >= OWN_CI_BACKOFF_MS.length) {
      // Past the series: the layer it failed on is waited on while its health check fails, and run once more when it passes.
      const error = `AutoCraft CI could not run at ${short(head)} in ${unrun.tries + 1} tries: ${unrun.reason}`;
      if (!unrun.layerHealthy) return wait(infraWait(f, unrun.layer, undefined, error), [], error);
      if (f.row.wait?.kind === "infra" && f.row.wait.ref === unrun.layer) return wait(ciWait(f, reruns), [rerun], `${error}; the ${unrun.layer} layer's health check passes again: run it again`);
      const text = `${error}, while the ${unrun.layer} layer's health check passes. Check the build environment, then reply yes to run it again; a new head ends this.`;
      return { type: "ask", ask: cannotAsk(f, "ci-unrun", text, [], unrun.reason), why: error };
    }
    const until = iso(Date.parse(unrun.at) + OWN_CI_BACKOFF_MS[n]!);
    if (f.now < until) {
      const ref = refs.item(f.item);
      return wait({ kind: "backoff", ref, since: since(f, "backoff", ref), until, detail: { ci: unrun.reason } }, [], `AutoCraft CI could not run: ${unrun.reason}`);
    }
  }
  return wait(ciWait(f, reruns), [rerun], `AutoCraft CI could not run: ${unrun.reason}; run it again`);
}

// ---- an issue (2.8) ------------------------------------------------------------------------------------------------------

/** Design 2.8. Goal `merge` on an issue reads as implement (an approval on an issue is implement and merge). */
export function nextIssue(f: IssueFacts): Next {
  // 1
  if (f.github.state === "closed") return { type: "done", state: "closed", why: "GitHub says closed" };
  // 2
  const shared = common(f);
  if (shared) return shared;
  // 3. `review and plan`: a review that recommends implementing keeps the plan step (ItemRow.afterReview), and the plan comes back.
  if (f.row.goal === "review") {
    if (f.reviewDone && f.row.afterReview === "plan") {
      if (f.plan) return { type: "ask", ask: planAsk(f, f.plan), why: `Plan revision ${f.plan.rev} is written` };
      return start(f, "plan", null, {}, "The issue review recommends implementing it: the issue is planned");
    }
    if (f.reviewDone) return { type: "ask", ask: issueRecommendationAsk(f), why: "The issue review is done" };
    // A bug's review is its investigation: it reproduces the bug, finds the root cause and writes the failing test.
    if (f.investigates) return start(f, "review", "investigate", {}, "Goal review: the bug is investigated");
    return start(f, "review", "issue", {}, "Goal review: the issue is reviewed");
  }
  const pr = f.implementationPr;
  // 4. The implementation follows the current plan; without one the issue is planned first, and the work goes on.
  if (!pr) {
    if (!f.plan) return start(f, "plan", null, {}, "Goal implement, no current plan: the issue is planned first");
    return start(f, "implement", null, { plan: f.plan.taskId }, `Goal implement, no implementation PR: it follows plan revision ${f.plan.rev}`);
  }
  const prKey: ItemKey = { repo: f.item.repo, number: pr.number };
  // 5
  if (pr.state === "open") {
    const ref = itemId(prKey);
    return wait({ kind: "item", ref, since: since(f, "item", ref), detail: { item: prKey, why: "implementation-pr" } }, [], `Implementation PR #${pr.number} is open`);
  }
  // The PR merged and GitHub left the issue open: close it, and wait for the mirror to say so. Once the close failed for
  // good the item waits on GitHub with the reason and sends nothing again; it ends when the issue is closed.
  if (pr.state === "merged") {
    const refused = f.closeRefused;
    if (refused) return githubWait(f, { what: "refused", subject: "close", reason: refused.reason }, `GitHub refused to close the issue after #${pr.number} merged`);
    const close: Effect = { item: f.item, as: runsAs(f.row), key: implementedCloseKey(f.item, pr.number), kind: "close", reason: "completed", comment: `Implemented in #${pr.number}.` };
    return wait(githubHold(f, { what: "mirror", reason: `Closing after #${pr.number} merged` }), [close], `Implementation PR #${pr.number} merged`);
  }
  // 6
  const again: Command = { word: "implement", thenMerge: f.row.approved !== null };
  return {
    type: "ask",
    ask: {
      kind: "recommendation",
      text: `PR #${pr.number} was closed. Implement again?`,
      recommendation: [again],
      options: [{ label: "Implement again", commands: [again] }, { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
      cause: recommendationCause(null, null, pr.number),
    },
    why: `Implementation PR #${pr.number} was closed without a merge`,
  };
}

/** The key of the close effect after an issue's implementation PR merged; facts read its final failure by it. */
export function implementedCloseKey(item: ItemKey, pr: number): string {
  return `close:${itemId(item)}:implemented:${pr}`;
}


// ---- holds ---------------------------------------------------------------------------------------------------------------

/** The layers a task needs healthy: a harness kind runs no model call; every kind runs in a workspace pod (design 3.1). */
function layersOf(kind: TaskKind): InfraLayer[] {
  return HARNESS_KINDS.includes(kind) ? ["cluster", "pod", "workspace", "github"] : ["cluster", "pod", "workspace", "runner", "call"];
}

/**
 * The one computation of what holds a queued task until a run is claimed (check 4 for a live task, start-task's `hold` for
 * a new one); facts only supply its inputs. In order: a pause covering the kind (`paused`); infra failures past the last
 * retry, or the layer unhealthy (`infra`); `task.notBefore` ahead (`backoff`); an autorepin's upstream pull request still
 * open (`item`); no pod of the pool the task needs (`pod`);
 * otherwise `runner` (the requester's own runner for a person's task, else the item's route), until a runner claims it.
 * `"harness"` for a harness kind (HARNESS_KINDS) that nothing holds: the reducer claims it at once. Pure.
 *
 * Past the last infra retry the task waits `infra` on the layer it last failed on while that layer's stored health check fails.
 * Once it passes, a layer with a stored check (Facts.layerChecks) holds the task until both its backoff after the last failure
 * has ended (infraRetryMs, longer for each repeat) and its check passed after that failure (for the workspace and pod layers, a
 * workspace that got ready since also counts, readySince): the layer answers again, so the task runs again with its failure
 * count kept. A layer with no stored check (runner, call, or no checks at all) is tried again once the same backoff after the
 * last failure has ended (or once a workspace got ready, as above). The hold stands only while the newest run end was an infra
 * failure (Tries.lastLayer set): a stop or an outcome since then clears it. A call given back does not end it. New code deployed since the last failure tries again at once. A last
 * end on AutoCraft's own fault (Tries.lastFault) waits `infra` on `harness` at once while it stands, which only new code (a
 * deploy) clears.
 */
export function queuedHold(task: Task | TaskSpec, facts: Facts): Wait | "harness" {
  const f = facts;
  const id = "id" in task ? task.id : task.taskId;
  const key = triesKey({ kind: task.kind, id, trigger: task.trigger });
  const tries: Tries | undefined = key ? f.tries[key] : undefined;
  // paused: the switches and the surge breaker pause only automatic work, never a task a person asked for (owner, 11-28).
  const pause = f.paused[task.kind];
  const asked = !!task.requestedBy && task.requestedBy.login !== AUTO_RULE;
  if (pause && !(asked && (pause.by === "switch" || pause.by === "surge"))) return pausedWait(f, pause);
  // source size: the last run found the source over the repo's limit, and neither the head nor the limit moved past it since; an
  // incomplete clone: the last run found AutoCraft's clone lacks objects of the commit after a repair, and the head has not moved;
  // missing packages: the last run's toolchain image lacks packages the CI gate installs, and that image has not changed.
  const held = sourceHeld(task, tries, f) ?? cloneHeld(task, tries, f) ?? packagesHeld(tries, f);
  if (held) return held;
  // infra. AutoCraft's own fault has no backoff series: the task waits until a deploy releases it.
  const failures = Math.max("infraFailures" in task ? task.infraFailures : 0, tries?.infra ?? 0);
  if (tries?.lastFault) {
    if (f.infra.harness) return infraWait(f, "harness", id, "AutoCraft's own fault; a deploy re-checks it", { ends: "deploy" });
  } else if (failures >= INFRA_FAILURES_MAX && tries && "lastLayer" in tries) {
    // Only while the newest end was itself an infra failure: a stop or an outcome since says the layer worked (a call given back
    // is no end, triesAt).
    const layer = tries.lastLayer ?? "runner";
    if (f.infra[layer]) return infraWait(f, layer, id, "Its health check fails");
    // New code deployed since the last failure tries again at once: the failure may have been its own (owner unknown, a ref it
    // could not fetch). Its tries under the old code still do not count.
    const last = tries?.lastEndedAt;
    const newCode = last !== undefined && f.released !== undefined && f.released > last;
    if (last !== undefined && !newCode) {
      const check = f.layerChecks?.[layer];
      const error = `${failures} infra failures at this head`;
      const nowMs = Date.parse(f.now), lastMs = Date.parse(last);
      if (!check) {
        const until = lastMs + infraRetryMs(failures);
        if (nowMs < until && !readySince(f, layer, last)) return infraWait(f, layer, id, error, { ends: "time", until: iso(until) });
      } else {
        const until = lastMs + infraRetryMs(failures);
        const answered = (check.healthy && Date.parse(check.at) > lastMs) || readySince(f, layer, last);
        // Once the backoff has ended the wait names no time: only the layer's answer ends it.
        if (nowMs < until || !answered) return infraWait(f, layer, id, error, { ends: "check", ...(nowMs < until && { until: iso(until) }) });
      }
    }
  }
  const unhealthy = layersOf(task.kind).find((l) => f.infra[l]);
  if (unhealthy) return infraWait(f, unhealthy, id, "Its health check fails");
  // backoff
  if ("notBefore" in task && task.notBefore && task.notBefore > f.now) {
    const ref = refs.task(task.id);
    const unread = tries?.lastUnread !== undefined && tries.head ? { head: tries.head, error: tries.lastUnread } : undefined;
    return { kind: "backoff", ref, since: since(f, "backoff", ref), until: task.notBefore, detail: { taskId: task.id, infraFailures: task.infraFailures, layer: tries?.lastLayer, ...(unread && { unread }) } };
  }
  // item: an autorepin waits on its open upstream pull request until it merges or closes; github: on what only GitHub can say,
  // the merge reaching its `via` branch or an upstream the mirror does not have, read by the registered poll (design 7.1).
  const upstream = repinUpstream(task, f);
  if (upstream?.waits) {
    if (upstream.on === "github") {
      const ref = refs.item(upstream.item);
      return { kind: "github", ref, since: since(f, "github", ref), detail: { what: "upstream", item: upstream.item, reason: upstream.waits, ...(upstream.via ? { branch: upstream.via } : {}) } };
    }
    const ref = itemId(upstream.item);
    return { kind: "item", ref, since: since(f, "item", ref), detail: { item: upstream.item, why: "upstream-pr" } };
  }
  // pod: no usable session environment at all is a misconfiguration (infra), not a pod without room.
  if (f.pods.misconfigured) return infraWait(f, "workspace", id, f.pods.misconfigured);
  // A read-only task leaves one slot free for pushing tasks; the workspace that frees a slot re-checks both (capacity-freed).
  if (!(task.pushes ? f.pods.workspace : f.pods.readOnly ?? f.pods.workspace)) {
    const ref = refs.pool("workspace", f.item.repo);
    return { kind: "pod", ref, since: since(f, "pod", ref), detail: { pool: "workspace", ...(f.pods.unhealthy ? { unhealthy: f.pods.unhealthy } : {}), ...(f.pods.volumes ? { volumes: f.pods.volumes } : {}) } };
  }
  if (HARNESS_KINDS.includes(task.kind)) return "harness";
  return runnerWait(task, f, id);
}

/**
 * The runner wait of a model task that nothing earlier holds (queuedHold's last hold): a person's `do` goes to their own runner (or
 * a question on another user's Interactive slots, which ownRunners counts); any other task to a shared runner first, then to the
 * runner of who asked for it, then the approver's or starter's (src/runner/core-route.ts routeTasks). The wait names the person's
 * runner it falls back to, else the repo. `id`: the task's id, when it has one. Pure.
 */
export function runnerWait(task: Pick<Task, "kind" | "requestedBy">, f: Pick<Facts, "item" | "row" | "now" | "ownRunners" | "runner">, id: number | undefined): Extract<Wait, { kind: "runner" }> {
  const { own, route, first } = taskRoute(task, f);
  const ref = first ? refs.login(first) : refs.repo(f.item.repo);
  return {
    kind: "runner", ref, since: since(f, "runner", ref),
    detail: {
      task: task.kind, taskId: id, login: first ?? undefined, offlineSince: route?.offlineSince, why: route ? route.why : own ? "offline" : "not-opted-in",
      ...(route?.shared && { shared: true as const, ...(route.sharedAtLimit && { sharedAtLimit: true as const }), ...(route.sharedHeld && { sharedHeld: true as const }) }),
    },
  };
}

/**
 * The runner route a task waits on (the `runner` wait of queuedHold): a person's `do` task goes only to their own runner (or, for
 * their question, another user's Interactive slots, which ownRunner counts); any other first to the item's shared runners, then
 * to the runner of who asked for it, then the item's approver's or starter's (src/runner/core-route.ts routeTasks). `first` is the
 * person whose runner takes it or that it falls back to. request() refuses a `do` by it on a surface whose sender waits for the
 * outcome. Pure.
 */
export function taskRoute(task: Pick<Task, "kind" | "requestedBy">, f: Pick<Facts, "ownRunners" | "runner">): { own: string | undefined; route: RunnerFacts | undefined; first: string | null } {
  const own = task.requestedBy && task.requestedBy.login !== AUTO_RULE ? task.requestedBy.login : undefined;
  const mine = own ? f.ownRunners[own] : undefined;
  const item = own && task.kind === "do" ? undefined : f.runner[task.kind];
  if (!own) return { own, route: item, first: item?.first ?? null };
  // The item's route is ready on a shared runner (first null) or on the approver's or starter's, which comes after the asker's.
  if (item?.ready && (item.first === null || !mine?.ready)) return { own, route: item, first: item.first };
  return { own, route: mine && !mine.ready && item?.shared ? { ...mine, shared: true, ...(item.sharedAtLimit && { sharedAtLimit: true as const }), ...(item.sharedHeld && { sharedHeld: true as const }) } : mine, first: own };
}

function repinUpstream(task: Task | TaskSpec, f: Facts): RepinFacts | undefined {
  if (task.kind !== "do" || task.trigger.preset !== "autorepin" || !task.trigger.upstream) return undefined;
  return f.repins[itemId(task.trigger.upstream)];
}

/**
 * What a queued merge waits on until the train reports `merge-started`: `ci` on `batch:<id>` once a car holds it (MergeFacts.batch:
 * the car's checks, its rerun once made, and its place in the train), else `ci` on `queue:<repo>` with the close rule's wait the
 * train last told (MergeFacts.place). Pure.
 */
export function mergeHold(facts: PrFacts): Wait {
  const f = facts;
  // A repo whose queue runs dry keeps its items queued, so each pass can say what it would do; the switch going off ends the hold.
  if (f.merge.dryRun) {
    const ref = refs.dryRun(f.item.repo);
    return { kind: "paused", ref, since: since(f, "paused", ref), detail: { by: "dry-run", step: "merge" } };
  }
  const batch = f.merge.batch;
  const place = f.merge.place;
  if (!batch) {
    const ref = refs.queue(f.item.repo);
    return { kind: "ci", ref, since: since(f, "ci", ref), detail: { head: f.github.head, running: 0, total: 0, ...(place?.in === "queue" ? { close: place.wait } : {}) } };
  }
  const ref = refs.batch(batch.id);
  // The car did not land for AutoCraft's own check and is tried again at a time: the wait names it.
  const r = f.merge.refused;
  const held = r?.batch === batch.id && r.retryAt && f.now < r.retryAt ? { held: r.reason, until: r.retryAt } : {};
  return { kind: "ci", ref, since: since(f, "ci", ref), detail: carDetail(f.github.head, batch, held, place) };
}

/** What a car's `ci` wait reads from the car (MergeFacts.batch). */
export type CarFacts = Omit<NonNullable<PrFacts["merge"]["batch"]>, "ref">;

/**
 * The `ci` wait detail of a PR in car `batch`: the car's checks, `held` while its landing waits for a retry, its rerun once made,
 * and the PR's place when it is a place in this car. Pure.
 */
export function carDetail(head: string, batch: CarFacts, held: { held?: string; until?: string }, place: PrFacts["merge"]["place"]): CiWait["detail"] {
  const ci = batch.ci;
  const car = place?.in === "car" && place.car === batch.id ? { car: { index: place.index, of: place.of, minutesLeft: place.minutesLeft, ...(batch.pr ? { pr: batch.pr } : {}) } } : {};
  return { head, running: ci?.running ?? 0, total: ci?.total ?? 0, batch: batch.id, ...held, ...(batch.rerun ? { reruns: 1 } : {}), ...car };
}

// ---- question causes (6.2) -----------------------------------------------------------------------------------------------

/**
 * Whether an infra-repeats question ends without an answer: new code was released after it was asked, or the layer the task
 * failed on flipped back to a passing check after it. The step then runs again as a new task with its own backoff series and
 * overall bound (triesAt), which goes on with the same-error streak (Tries.sameInfra): it asks again once that streak reaches
 * INFRA_SAME_MAX. A check that merely passes again does not count: checks pass every few minutes while anything waits on the
 * layer, which would re-run the task as often. Layers without a check never recover this way.
 * A recovery ends the question only while the streak's counts are not past the bound: a question asked past it (Cause
 * `retried`) ends only on a release, a person's answer or command, or a new head, so a check flipping between failing and
 * passing does not ask and withdraw it again on every flip.
 */
function infraRepeatsCleared(c: Extract<Cause, { kind: "cannot" }>, askedAt: string, f: Facts): boolean {
  if (f.released !== undefined && f.released > askedAt) return true;
  if (c.retried) return false;
  const check = c.layer ? f.layerChecks?.[c.layer] : undefined;
  return check?.healthy === true && check.since !== undefined && check.since > askedAt;
}

/**
 * Whether a lint-timeout question ends without holding any more: an answer reset the tries after it was asked, or new code was
 * released after it, which may carry a new cap (the cap is AutoCraft's). A default-branch move alone does not end it, though
 * for a merge (its pod base is the default-branch parent) and for an issue (its base is the default head) it changes the lint's
 * base and tree: the question holds, and a time-out there after the question ended gets its own backoff before it asks again.
 * Where the lint's base stays, the lint gets one more try, and a time-out on it at the same base and head asks again at once.
 */
function lintTimeoutCleared(askedAt: string, f: Facts): boolean {
  return (f.row.triesSince !== null && f.row.triesSince > askedAt) || (f.released !== undefined && f.released > askedAt);
}

/** Whether an open question's cause still holds at these facts (check 3); a question whose cause is gone is withdrawn. */
export function causeHolds(question: Question, facts: Facts): boolean {
  if (question.state !== "open") return false;
  const f = facts;
  const c = question.cause;
  // Any cause is gone once someone else pushed past the head it was asked at, or work a person asked for beside the question
  // pushed since it was asked (ReviewFacts.personPush): that push is a new head too, though AutoCraft made it.
  const personPushed = f.kind === "pr" && f.review.personPush !== undefined && f.review.personPush.at > question.askedAt;
  if (f.kind === "pr" && c.head && f.github.head !== c.head && (!f.review.headAccepted || personPushed)) return false;
  switch (c.kind) {
    case "recommendation": {
      // The router's reading of an unclear message holds at the head it was read at, until the item ends or is held; a newer
      // message from its sender withdraws it in the reducer.
      if (c.proposal) return f.github.state === "open" && !f.row.parked && (f.kind !== "pr" || f.github.head === c.head);
      // Until someone starts the PR, or the PRs that wait on it change: none left ends it, another set asks again with its
      // names and people.
      if (c.neededBy) return !f.row.goal && f.kind === "pr" && !f.github.draft && sameSet(c.neededBy, (f.links?.neededBy ?? []).map(itemId));
      if (!f.row.goal) return false;
      if (c.pr !== undefined) return f.kind === "issue" && f.implementationPr?.number === c.pr && f.implementationPr.state === "closed";
      // A plan's question holds while that plan is the current one and the plan step stays.
      if (c.plan !== undefined) return f.kind === "issue" && f.row.goal === "review" && f.row.afterReview === "plan" && f.plan?.taskId === c.plan;
      // A newer review replaces the recommendation it asked.
      const latest = f.kind === "pr" ? f.review.lastReviewTaskId : f.review?.taskId ?? null;
      return latest === null || c.taskId === null || latest <= c.taskId;
    }
    case "decision":
      switch (c.rule) {
        // Until a push changes what the head waits on, an ignore drops it, or the item it waited on is reopened.
        case "upstream-closed": return (f.links?.waitsOn ?? []).some((l) => l.state === "closed" && itemId(l.item) === c.detail);
        // Until a link of the chain is gone (a push, an ignore, an item of it merged, closed or parked), or another PR of it asks.
        case "dependency-cycle": return !!f.links?.cycle?.asks;
        // Until a push repins it, an ignore drops it, or the commit reaches the default branch.
        case "pin-off-default": return (f.links?.offDefault ?? []).some((p) => `${p.upstream}@${p.commit}` === c.detail);
        // Until a later review, which reads the files again (next() asks once more when it too left some unread).
        case "uncovered": return f.kind === "pr" && f.review.lastReviewTaskId === c.taskId;
        // Until a person's merge, new work or answer ends the record (src/commands/apply.ts), or the merge approval goes.
        case "dropped-work": return !!f.row.droppedWork?.length && f.row.approved !== null;
        // Until none of the reviews the takeover read holds the PR any more: approved, dismissed, or overruled by the reviewer's
        // own instruction.
        case "review-objection": case "takeover-unproven": {
          const ids = new Set((c.detail ?? "").split(",").filter(Boolean));
          return f.kind === "pr" && (f.merge.changesRequested?.reviews ?? []).some((r) => ids.has(r.id));
        }
        default: return true;
      }
    case "author-work":
      return f.kind === "pr" && !f.review.headAccepted && f.github.head === c.head;
    case "failed-twice": {
      const key = triesKey({ kind: c.task, taskId: c.taskId, trigger: c.onMain ? { onMain: true } : {} });
      // Not while the default branch fails the same checks: that wait (check 17) comes first, as for any red CI it has too.
      if (c.task === "ci-fix" && f.kind === "pr" && !f.ci.onDefault && !f.ci.fromDefault && notOursAsk(f)) return true;
      // The CI fix of an ejection on the car's base (its question names the failed batch) gives way to the one on the moved default
      // branch, which has tries of its own. The PR's own red CI has no batch in its question, and that question holds as before;
      // one of the ejection's stored before `batch` was written is taken as the ejection's once the PR's own CI is green (below).
      if (c.task === "ci-fix" && !c.onMain && c.batch !== undefined && f.kind === "pr" && f.merge.ejected?.onMain) return false;
      // The PR's own red CI: the question stays while the same checks fail at its head or at one AutoCraft's own update made from
      // it, and while CI runs again there, so a default-branch move, that update or a rerun does not withdraw it. Not once new code
      // released AutoCraft's own faults after it was asked (Facts.released): that withdraws it, as the count below does at its head.
      const released = f.released !== undefined && f.released > question.askedAt;
      if (c.task === "ci-fix" && !c.onMain && c.batch === undefined && c.trigger !== undefined && f.kind === "pr" && !released && sameChecksHold(f, c.head, c.trigger)) return true;
      // A question stored before failedTwiceAsk wrote `batch` has none even when it was the ejection's. With no failures of the PR's
      // own (CI green, or red only where the train still takes it: no new failures, or the default branch's) it can only be the
      // ejection's (the line above keeps one of the PR's own red CI), so it gives way to the CI fix on the moved default branch as
      // one with `batch` does; otherwise the ejection would keep it holding below until a person answers.
      if (c.task === "ci-fix" && !c.onMain && c.batch === undefined && f.kind === "pr" && f.merge.ejected?.onMain && noOwnFailures(f.ci)) return false;
      // A fix whose fix-up checks found a part not made twice (Part.checkFailed): its tries never failed, so the question holds
      // while such a part stays planned. Only the question asked for that: another fix question goes by its tries and the release.
      if (c.task === "fix" && c.checked === true && f.row.parts.some((p) => p.state === "planned" && (p.checkFailed ?? 0) >= 2)) return true;
      return workTries(key ? f.tries[key] : undefined) >= WORK_TRIES_MAX && triggerHolds(f, c.task);
    }
    case "cannot":
      if (f.kind === "issue") return c.rule === "protected-file" || ((c.rule === "package-sources" || c.rule === "stale-lock") && f.github.defaultHead === c.head)
        || (c.rule === "infra-repeats" && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt) && !infraRepeatsCleared(c, question.askedAt, f))
        || (c.rule === "lint-timeout" && !lintTimeoutCleared(question.askedAt, f));
      switch (c.rule) {
        case "approver-access": return runsAs(f.row) !== null && !f.merge.approverCanWrite;
        case "base-not-default": return f.github.base !== f.github.defaultBranch;
        case "human-review": return f.merge.humanRule === "human-review";
        // Until a yes (reduce.ts answer) or a new head.
        case "repin-failed": return f.merge.humanRule === "repin-failed";
        // A new head withdraws it (the check above).
        case "protected-file": return true;
        // Until the head moves, the author's fork now allows the edits the refusal named, or the tries were reset after it
        // was asked (permissions-granted: the app's permissions changed, so the push is tried again).
        case "cannot-push": return f.github.head === c.head && !(f.github.maintainerCanModify && /does not allow edits by maintainers/.test(c.detail ?? ""))
          && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // Until the head moves, or the tries were reset after it was asked.
        case "fork-workflows": return f.github.head === c.head && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // Until the head or the default branch's head moves: the sources are the default branch's, which only a person changes.
        case "package-sources": return f.github.head === c.head && (c.defaultHead === undefined || f.github.defaultHead === c.defaultHead);
        // Until the head or the default branch's head moves: a person updates Cargo.lock at either.
        case "stale-lock": return f.github.head === c.head && (c.defaultHead === undefined || f.github.defaultHead === c.defaultHead);
        // While the train still refuses the head onto that base, until the head or the default branch's head moves.
        case "base-unbuildable": return f.github.head === c.head && f.merge.refused?.conflict?.main === c.base
          && (c.defaultHead === undefined || f.github.defaultHead === c.defaultHead);
        // Until the head moves, AutoCraft CI there reports or is run again by other means, or an answer reset the tries after it was asked.
        case "ci-unrun": return f.github.head === c.head && !!f.ci.ownCiUnrun && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // Keyed by the failing checks, not the head: while they still fail (or run again), across default-branch moves and
        // AutoCraft's own updates, until CI is green, other checks fail, the default branch fails them too, or someone else pushes.
        case "ci-undiagnosed": return f.review.headAccepted && sameChecksHold(f, null, c.detail ?? "");
        // While a reading at the head shows no check: until a check reports there (or AutoCraft's own build takes its place), the
        // head moves, or the reading is missing (an unread head is not one where CI never started).
        case "ci-silent": return f.github.head === c.head && noCheckReported(f.ci);
        // While the checks at the head stay unread: any reading at the head, or a new head, ends it.
        case "ci-unread": return f.github.head === c.head && f.ci.state === "unread";
        // Until the stuck checks end or start again (CiFacts.stuck), or the head moves.
        case "ci-stuck": return f.github.head === c.head && stuckHeld(f.ci).length > 0;
        // Until the head moves, or an answer reset the tries after it was asked (the read is tried again).
        case "diff-unread": return f.github.head === c.head && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt);
        // As diff-unread, and until new code or the layer's recovery (not for a `retried` question) gives the task one more try (infraRepeatsCleared).
        case "infra-repeats": return f.github.head === c.head && !(f.row.triesSince !== null && f.row.triesSince > question.askedAt) && !infraRepeatsCleared(c, question.askedAt, f);
        // Until the head moves (the check above), or a yes or new code after it was asked tries the lint again (lintTimeoutCleared).
        case "lint-timeout": return f.github.head === c.head && !lintTimeoutCleared(question.askedAt, f);
        // A rule no longer asked: every change is reviewed whatever its size, so the review runs again.
        case "too-large": return false;
      }
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * Whether a question about the failing `checks` (a question cause's comma-joined names) still holds: at the head it was asked
 * at (any head when null) or one AutoCraft's own updates made from it (Tries.update `ownFrom`), CI fails the same checks as the
 * PR's own failures, or reads pending, unreported, unread or still running (a rerun). Green CI, other failing checks, or failures
 * the default branch has too end it.
 */
function sameChecksHold(f: PrFacts, askedHead: string | null, checks: string): boolean {
  if (askedHead !== null && f.github.head !== askedHead && !(f.tries.update?.ownFrom ?? []).includes(askedHead)) return false;
  const ci = f.ci;
  if (ci.state === "pending" || ci.state === "unreported" || ci.state === "unread") return true;
  if (ci.state !== "red" || ci.noNewFailures === true || ci.onDefault || ci.fromDefault) return false;
  // The question names the checks without AutoCraft CI when that ended without a verdict (afterUndiagnosed, the CI fix's trigger).
  const failing = ci.ownCiUnrun ? ci.failingChecks.filter((c) => c !== CI_CHECK_NAME) : ci.failingChecks;
  return ci.running > 0 || joinsTo(failing, checks);
}

/**
 * Whether CI at the head shows no failure of the PR's own: green, or red only with failures that are not new (optional checks,
 * noNewFailures) or are the default branch's (onDefault, fromDefault), as sameChecksHold reads them.
 */
function noOwnFailures(ci: PrFacts["ci"]): boolean {
  return ci.state === "green" || (ci.state === "red" && (ci.noNewFailures === true || !!ci.onDefault || !!ci.fromDefault));
}

/**
 * Whether `joined` is `names` joined with ", " in some order. A check name may hold ", " itself (a matrix job such as
 * `test (ubuntu-latest, 20)`), so the string is not split.
 */
function joinsTo(names: readonly string[], joined: string): boolean {
  if (!names.length) return joined === "";
  return names.some((n, i) => {
    const rest = names.filter((_, j) => j !== i);
    return rest.length ? joined.startsWith(`${n}, `) && joinsTo(rest, joined.slice(n.length + 2)) : joined === n;
  });
}

/**
 * How a question or wait on `f` names another item: by name, unless its repo is hidden from `f`'s viewers (LinkFacts.hidden).
 * `what`: what a hidden one is called (a PR, unless it may be an issue).
 */
function otherName(f: Facts, k: ItemKey, what = "PR"): string {
  return f.links?.hidden?.includes(k.repo) ? `a private repository's ${what}` : itemId(k);
}

/**
 * The dependencies that hold the item's work (WaitLink.hold: a `Depends on #N` line of its text, or a person's `after #N`), first
 * match: one closed without landing (a PR closed unmerged, an issue closed as not planned) asks the repo's maintainers how to go
 * on, recommending going on without it; a cycle of waits through the item asks on the first item of the chain by repo and
 * number (LinkFacts.cycle.asks); an open one is waited on (`blocker`) until it lands, closes or moves, which its mirror events
 * tell the item (src/deps/links.ts tellDependants). One the mirror does not have holds nothing. Null when none holds.
 */
function holdNext(f: Facts): Next | null {
  const holds = (f.links?.waitsOn ?? []).filter((l) => l.hold);
  if (!holds.length) return null;
  const self = f.kind === "pr" ? "this PR" : "this issue";
  const head = f.kind === "pr" ? f.github.head : null;
  const closed = holds.find((l) => l.state === "closed");
  if (closed) {
    const name = otherName(f, closed.item, "item");
    const goOn: Command[] = [{ word: "ignore", target: itemId(closed.item) }];
    const text = `The work on ${self} waits for ${name}, which was closed without landing. Go on without it, or say how to go on.`;
    return {
      type: "ask",
      ask: {
        kind: "decision", text, recommendation: goOn, cause: { kind: "decision", head, taskId: null, rule: "upstream-closed", detail: itemId(closed.item) },
        options: [{ label: "Go on without it", commands: goOn }, { label: "Hold", commands: [{ word: "hold" }] }, { label: "Close", commands: [{ word: "close" }] }],
      },
      why: `${itemId(closed.item)} was closed without landing`,
    };
  }
  const open = holds.filter((l) => l.state === "open");
  const cycle = f.links?.cycle;
  const drop = cycle?.asks ? open.filter((l) => cycle.chain.some((k) => itemId(k) === itemId(l.item))) : [];
  if (cycle && drop.length) {
    const chain = [...cycle.chain, f.item].map((k) => (itemId(k) === itemId(f.item) ? self : otherName(f, k, "item"))).join(" → ");
    const text = `The work on ${self} and the items it waits for wait on each other: ${chain}. Drop one of these dependencies, or say how to go on.`;
    const goOn: QuestionOption[] = drop.map((l) => ({ label: `Go on without ${otherName(f, l.item, "item")}`, commands: [{ word: "ignore", target: itemId(l.item) }] }));
    return {
      type: "ask",
      ask: {
        kind: "decision", text, recommendation: goOn[0]!.commands,
        cause: { kind: "decision", head, taskId: null, rule: "dependency-cycle", detail: cycle.chain.map(itemId).join(" ") },
        options: [...goOn, { label: "Hold", commands: [{ word: "hold" }] }],
      },
      why: `A cycle of waits: ${cycle.chain.map(itemId).join(" → ")}`,
    };
  }
  const first = open[0];
  if (!first) return null;
  const ref = itemId(first.item);
  const hidden = f.links?.hidden?.includes(first.item.repo) ? { hidden: true as const } : {};
  const how = first.source === "after" ? "the work was sent after it" : "the text says the work depends on it";
  return wait({ kind: "item", ref, since: since(f, "item", ref), detail: { item: first.item, why: "blocker", ...hidden } }, [], `${ref} is open: ${how}`);
}

/**
 * The relations a PR on its way to a merge waits on (LinkFacts.waitsOn), first match: an item closed without a merge asks the
 * PR's maintainers for a decision (only a person can say what replaces it); a chain of waits that comes back to the PR asks
 * them which link to drop, on the first PR of the chain by repo and number (LinkFacts.cycle.asks), while the others wait on
 * their links; an open item is waited on until it merges or closes; a merged PR the current head pins a commit or branch of
 * is repinned to its merge commit by an autorepin (design 7.1), once per upstream: after it, the head no longer pins that PR
 * (the link goes at the next read), or the pin stays as it is and the normal flow goes on. An item the mirror does not have
 * holds nothing. Then every pin the head changes on a tracked repo must be on one of that repo's integration branches (its
 * default branch, or a branch its pull requests merge into; LinkFacts.offDefault) before the PR goes to the merge queue: a pin
 * whose commit a pull request holding it left behind by merging with a squash or rebase is repinned to that merge commit by
 * the same autorepin, once; a pin still off after an autorepin, or after the default branch moved OFF_DEFAULT_MOVES times, asks
 * the maintainers (only a person can say which commit to pin), as does one GitHub gave no answer for through the retry series
 * while the default branch moved OFF_DEFAULT_MOVES times; any other waits for the commit to reach an integration branch,
 * which the sync checks again when the default branch moves and each OFF_DEFAULT_RECHECK_MS, or for GitHub's answer, which the
 * sync asks again on the infra retry series (no answer through it is held as off). Only pins the PR's own diff can have set go
 * through these rules: a head whose complete file list touches no manifest only inherits its pins from its base (pinsInherited),
 * which the base update the merge brings fixes, so it has no offDefault, and an open pin-off-default question on it is
 * withdrawn. Null when nothing applies.
 */
function linkNext(f: PrFacts): Next | null {
  // The links that hold all of the PR's work are holdNext's.
  const links = (f.links?.waitsOn ?? []).filter((l) => !l.hold);
  const closed = links.find((l) => l.state === "closed");
  if (closed) {
    const ref = otherName(f, closed.item);
    const text = closed.source === "manifest"
      ? `This PR pins ${ref}, which was closed without merging. Repin it to a merged commit, or say how to go on.`
      : `This PR says it depends on ${ref}, which was closed without merging. Say how to go on.`;
    const ask = linkAsk(f, "upstream-closed", text, [{ word: "ask-author" }], itemId(closed.item));
    const goOn: QuestionOption[] = [{ label: closed.source === "body" ? "Go on without it" : "Go on with the pin as it is", commands: [{ word: "ignore", target: itemId(closed.item) }] }];
    return { type: "ask", ask: { ...ask, options: [{ label: "Ask the author", commands: [{ word: "ask-author" }] }, ...goOn, { label: "Hold", commands: [{ word: "hold" }] }, { label: "Close", commands: [{ word: "close" }] }] }, why: `${itemId(closed.item)} was closed without merging` };
  }
  const open = links.filter((l) => l.state === "open");
  const cycle = f.links?.cycle;
  if (open.length && cycle?.asks) {
    const chain = [...cycle.chain, f.item].map((k) => (itemId(k) === itemId(f.item) ? "this PR" : otherName(f, k))).join(" → ");
    const text = `This PR and the PRs it depends on wait on each other: ${chain}. Drop one of these dependencies (repin, or edit the text), or say how to go on.`;
    const drop = open.filter((l) => cycle.chain.some((k) => itemId(k) === itemId(l.item)));
    const goOn: QuestionOption[] = drop.map((l) => ({
      label: l.source === "body" ? `Go on without ${otherName(f, l.item)}` : `Go on with the pin on ${otherName(f, l.item)} as it is`,
      commands: [{ word: "ignore", target: itemId(l.item) }],
    }));
    const ask = linkAsk(f, "dependency-cycle", text, [{ word: "ask-author" }], cycle.chain.map(itemId).join(" "));
    return { type: "ask", ask: { ...ask, options: [...goOn, { label: "Ask the author", commands: [{ word: "ask-author" }] }, { label: "Hold", commands: [{ word: "hold" }] }] }, why: `A cycle of waits: ${cycle.chain.map(itemId).join(" → ")}` };
  }
  const first = open[0];
  if (first) {
    const ref = itemId(first.item);
    const how = first.source === "manifest" ? `the head pins ${first.pin && /^[0-9a-f]{40}$/.test(first.pin) ? short(first.pin) : first.pin ?? "it"}` : "its text depends on it";
    const hidden = f.links?.hidden?.includes(first.item.repo) ? { hidden: true as const } : {};
    return wait({ kind: "item", ref, since: since(f, "item", ref), detail: { item: first.item, why: "upstream-pr", ...hidden } }, [], `${ref} is open: ${how}`);
  }
  const repin = links.find((l) => l.state === "merged" && l.source === "manifest" && l.atHead && !l.repinRan);
  if (repin) {
    const spec: TaskSpec = {
      item: f.item, kind: "do", scope: "push", pushes: pushesOf("do", "push"), instruction: autoRepinText(repin.item),
      trigger: { ...AUTOREPIN_TRIGGER, upstream: repin.item }, requestedBy: null, headAtStart: f.github.head,
    };
    return startSpec(f, spec, `${itemId(repin.item)} merged: repin to its merge commit`);
  }
  const off = f.links?.offDefault ?? [];
  // A pin whose commit a squash or rebase merge left off every integration branch is repinned to that merge's commit, once.
  const squashed = off.find((p) => p.check === "off" && p.merged && !p.repinRan);
  if (squashed) {
    const up: ItemKey = { repo: squashed.upstream, number: squashed.merged!.number };
    const spec: TaskSpec = {
      item: f.item, kind: "do", scope: "push", pushes: pushesOf("do", "push"), instruction: autoRepinText(up),
      trigger: { ...AUTOREPIN_TRIGGER, upstream: up }, requestedBy: null, headAtStart: f.github.head,
    };
    return startSpec(f, spec, `${otherName(f, up)} merged without ${short(squashed.commit)}: repin to its merge commit ${short(squashed.merged!.commit)}`);
  }
  // The merged upstream PR whose repin ran on this pin: its link names the pin's commit, or the branch the pin follows; or the
  // squash-merged PR that holds the commit.
  const repinned = (p: OffDefaultPin): ItemKey | undefined =>
    links.find((l) => l.source === "manifest" && l.atHead && l.state === "merged" && l.repinRan && l.item.repo === p.upstream && l.pin !== null && (l.pin === p.commit || p.refs.includes(l.pin)))?.item
    ?? (p.merged && p.repinRan ? { repo: p.upstream, number: p.merged.number } : undefined);
  const held = off.filter((p) => p.check !== "checking");
  const stuck = held.find(repinned);
  if (stuck) {
    const name = pinRepoName(f, stuck.upstream);
    const where = pinPlaces(f, stuck);
    return pinAsk(f, stuck, `This PR pins ${name} at ${short(stuck.commit)}, which is not on ${where}, and the repin after ${otherName(f, repinned(stuck)!)} merged left it as it was. Repin it to a commit on the default branch, or say how to go on.`, `${short(stuck.commit)} of ${name} is still not on ${where} after the repin`);
  }
  const stale = held.find((p) => (p.check === "off" || p.check === "failed") && p.moves >= OFF_DEFAULT_MOVES);
  if (stale) {
    const name = pinRepoName(f, stale.upstream);
    if (stale.check === "failed") {
      return pinAsk(f, stale, `This PR pins ${name} at ${short(stale.commit)}, which GitHub could not compare with ${name}'s default branch while that branch moved ${stale.moves} times. Repin it to a commit on the default branch, or say how to go on.`, `GitHub could not compare ${short(stale.commit)} of ${name} with its default branch through ${stale.moves} moves`);
    }
    const where = pinPlaces(f, stale);
    return pinAsk(f, stale, `This PR pins ${name} at ${short(stale.commit)}, which is not on ${where}, and the default branch has moved ${stale.moves} times without it. Repin it to a commit on the default branch, or say how to go on.`, `${short(stale.commit)} of ${name} is still not on ${where} after ${stale.moves} moves of the default branch`);
  }
  const waits = held[0] ?? off[0];
  if (waits) {
    const name = pinRepoName(f, waits.upstream);
    const pin = { repo: waits.upstream, commit: waits.commit };
    const hidden = f.links?.hidden?.includes(waits.upstream) ? { hidden: true as const } : {};
    if (waits.check === "checking") {
      return githubWait(f, { what: "dep-check", pin, ...hidden, reason: `Checking whether ${short(waits.commit)} is on ${name}'s default branch` }, `GitHub has not said yet whether ${short(waits.commit)} of ${name} is on its default branch`);
    }
    const unchecked = waits.check === "failed" ? { unchecked: true as const } : {};
    const branches = !hidden.hidden && waits.branches?.length ? { branches: waits.branches } : {};
    const where = pinPlaces(f, waits, name);
    const reason = waits.check === "failed" ? `Whether ${short(waits.commit)} is on ${where} could not be checked` : `${short(waits.commit)} is not on ${where} yet`;
    return githubWait(f, { what: "dep-default", pin, ...hidden, ...unchecked, ...branches, reason }, `The head pins ${short(waits.commit)} of ${name}, which is not known to be on ${where}`);
  }
  return null;
}

/** The maintainers' question on a pin that stays off its repo's default branch (rule `pin-off-default`). */
function pinAsk(f: PrFacts, p: OffDefaultPin, text: string, why: string): Next {
  const target = `${p.upstream}@${p.commit}`;
  const ask = linkAsk(f, "pin-off-default", text, [{ word: "ask-author" }], target);
  return { type: "ask", ask: { ...ask, options: [{ label: "Ask the author", commands: [{ word: "ask-author" }] }, { label: "Go on with the pin as it is", commands: [{ word: "ignore", target }] }, { label: "Hold", commands: [{ word: "hold" }] }] }, why };
}

/**
 * The integration branches a pin is not on, as its texts name them: "<repo>'s default branch or <branch>" (`owner`) or "its
 * default branch or <branch>"; a hidden repo's branches are not named.
 */
function pinPlaces(f: PrFacts, p: OffDefaultPin, owner?: string): string {
  const others = !f.links?.hidden?.includes(p.upstream) && p.branches?.length ? ` or ${p.branches.join(", ")}` : "";
  return `${owner ? `${owner}'s` : "its"} default branch${others}`;
}

/** A tracked repo as a question or wait names it: "a private repository" outside it when it is not public (LinkFacts.hidden). */
const pinRepoName = (f: PrFacts, repo: string): string => (f.links?.hidden?.includes(repo) ? "a private repository" : repo);

/** A decision about the PR's dependency links (design 5.2), re-checked by its rule. */
function linkAsk(f: PrFacts, rule: LinkRule, text: string, recommendation: Command[], detail: string): Ask {
  return { kind: "decision", text, recommendation, cause: { kind: "decision", head: f.github.head, taskId: null, rule, detail } };
}

/**
 * The recommendation on a PR nobody started that PRs on their way to a merge wait on (LinkFacts.neededBy): review and merge
 * it. It goes to the inbox of the dependants' starters and approvers, since the PR itself has none.
 */
function neededByAsk(f: PrFacts, needed: readonly ItemKey[]): Ask {
  const names = [...new Set(needed.map((k) => otherName(f, k)))];
  const list = names.join(", ");
  const text = `${list} ${needed.length === 1 ? "waits" : "wait"} on this PR, and nobody has started it. Review and merge it?`;
  const reviewMerge: Command[] = [{ word: "merge", fullReview: true }];
  return {
    kind: "recommendation", text, recommendation: reviewMerge,
    // No head: the text and options do not depend on it, so a push must not withdraw the question and ask it again. A start or
    // merge approval still binds the head the person's surface showed (src/commands/apply.ts).
    cause: { kind: "recommendation", head: null, taskId: null, neededBy: needed.map(itemId) },
    inbox: f.links?.neededByPeople ?? [],
    options: [
      { label: "Review and merge", commands: reviewMerge }, { label: "Merge", commands: [{ word: "merge", fullReview: false }] },
      { label: "Review", commands: [{ word: "review" }] }, { label: "Hold", commands: [{ word: "hold" }] },
    ],
  };
}

/**
 * Tries.unclean while the default branch is still at the head the update could not merge (or the mirror has not read it): once it
 * moved, GitHub's mergeability and the update rules decide again. It also counts while the stored default head is still the one
 * the update was started for (`from`): the update may have fetched a newer head than the poll has read yet.
 */
function uncleanAtDefault(f: PrFacts): boolean {
  const u = f.tries.update?.unclean;
  const at = f.github.defaultHead;
  return !!u && (at === null || at === u.base || (!!u.from && at === u.from));
}

/** Whether what starts a task of this kind still holds: a failed-twice question is gone once it does not. */
function triggerHolds(f: Facts, kind: TaskKind): boolean {
  if (f.kind === "issue") return kind === "implement" ? f.implementationPr === null : true;
  switch (kind) {
    case "ci-fix": return f.ci.state === "red" || f.merge.ejected !== null || !!f.merge.carFix;
    case "conflict": return f.merge.mergeable === "conflicting" || !!f.merge.refused?.conflict || (f.kind === "pr" && uncleanAtDefault(f));
    case "update": return f.merge.mergeable === "conflicting";
    case "fix": return f.row.parts.some((p) => p.state === "planned");
    default: return true;
  }
}

// ---- builders ------------------------------------------------------------------------------------------------------------

function recommendationCause(head: string | null, taskId: number | null, pr?: number): Cause {
  return pr === undefined ? { kind: "recommendation", head, taskId } : { kind: "recommendation", head, taskId, pr };
}

/**
 * Goal review's one recommendation. Once a fix pushed the head, or the check of a `do` that answered the recommendation ended,
 * the review's own text describes code that changed, so the question is asked from the parts' state: the fixed parts (if any),
 * the listed ones, and a fix of the blocking listed parts or a merge. That holds after later commits too (ReviewFacts.fixedSince).
 */
/**
 * A review that finds the PR incomplete or wrong, so that only its author can finish it, recommends `ask author`: AutoCraft
 * asks the author at once with the review's words, and the item waits for their push (owner, 11-28, AUTO-162), which check 8
 * reviews. A reply from the author instead sends the recommendation to the maintainers as the question. Only for a review a
 * person started: the automatic rule's reviews, and a PR whose author is a bot, come to the maintainers as the question. So
 * does a recommendation a newer review follows; after a delta review of later commits, check 10 runs a full review instead.
 */
function authorRoute(f: PrFacts): Next | null {
  const rec = f.review.recommendation;
  const c = rec?.commands.length === 1 ? rec.commands[0]! : null;
  if (!rec || c?.word !== "ask-author" || f.review.recommendationTaskId !== f.review.lastReviewTaskId || !f.row.started || f.row.started.login === AUTO_RULE) return null;
  const author = f.github.author;
  if (!author || isBotLogin(author)) return null;
  const ref = refs.login(author);
  const at = since(f, "author", ref);
  if (f.github.authorActiveAt && f.github.authorActiveAt > at) return null;
  const words = c.words?.trim() || rec.text;
  const effect: Effect = {
    item: f.item, as: null, key: `ask-author:${itemId(f.item)}:review:${f.review.lastReviewTaskId ?? "none"}`, kind: "ask-author", author,
    body: `${words}\n\nAutoCraft reviews the pull request again after your next push.`,
  };
  return wait({ kind: "author", ref, since: at, detail: { what: "push", asked: words } }, [effect], "The review found the PR incomplete: its author was asked");
}

/**
 * Whether the PR's conflict resolution on AutoCraft's side (`Landing.resolution`) still holds for a merge batch: no batch found
 * that same resolution no longer merging with the default branch (`MergeFacts.refused.conflict`). A head that merged cleanly then
 * has no commit to tell one from the next, so a refusal after it counts.
 */
function resolutionHolds(f: PrFacts): boolean {
  const r = f.landing.resolution;
  if (!r) return false;
  const judged = f.merge.refused?.conflict;
  return !(judged && judged.commit === r.commit && (r.commit !== null || f.merge.refused!.at >= r.at));
}

/**
 * Check 13 for a branch that conflicts with the default branch and whose landing is on AutoCraft's side: a conflict task resolves it
 * there (its push target is AutoCraft's own branch), and a car merges the head with the resolved tree (19), which lands the PR's own
 * commits unchanged. `onto`: the car base the train found the head not merging onto (MergeRefused `conflict`); null: the default
 * branch. Two failed tries at the head ask the author (`ownSideConflictRoute`), unless both were AutoCraft's own
 * fault, which the failed-twice question names (new code tries again).
 */
function ownSideConflict(f: PrFacts, onto: string | null): Next {
  const t = f.tries.conflict;
  if (workTries(t) >= WORK_TRIES_MAX && (t?.own ?? 0) < workTries(t)) return ownSideConflictRoute(f);
  const why = onto ? `${f.landing.resolution ? "The conflict's resolution" : "The branch"} does not merge onto ${short(onto)} in the landing queue: it is resolved onto it`
    : "The branch conflicts with the default branch and cannot take its merge from AutoCraft: the conflict is resolved for a merge car";
  return start(f, "conflict", null, { batchResolve: true, ...(onto ? { base: onto } : {}) }, why);
}

/**
 * A branch that conflicts with the default branch and cannot take its merge from AutoCraft, whose conflict AutoCraft failed to
 * resolve twice at this head. A fork's author is asked to update the branch and AutoCraft waits for their push, at which the work
 * goes on. A bot author, an author who replied without pushing since this ask, or a branch in the repo itself (one GitHub refuses
 * AutoCraft's pushes on, such as a protected branch) makes it a question for the maintainers, who can resolve the conflict on GitHub.
 */
function ownSideConflictRoute(f: PrFacts): Next {
  const branch = f.github.defaultBranch;
  const workflows = f.landing.why === "fork-workflows";
  const why = workflows ? `, which has changed CI workflow files (.github/workflows) since. GitHub lets no app push workflow changes to a fork`
    : `. GitHub refuses AutoCraft's pushes to this branch`;
  const text = `${f.github.fork ? "This pull request comes from a fork, and its branch" : "This pull request's branch"} conflicts with ${branch}${why}, and AutoCraft could not resolve the conflict on its own side.`;
  const author = f.github.fork ? f.github.author : null;
  if (author && !isBotLogin(author)) {
    const ref = refs.login(author);
    const asked = `Please merge ${branch} into your branch (or rebase it on ${branch}), resolve the conflicts and push.`;
    // Only this ask's own wait counts: an earlier author wait (a review's ask) says nothing of whether they saw this one.
    const w = f.row.wait;
    const at = w && w.kind === "author" && w.ref === ref && w.detail.asked === asked ? w.since : f.now;
    if (!(f.github.authorActiveAt && f.github.authorActiveAt > at)) {
      const effect: Effect = {
        item: f.item, as: null, key: `ask-author:${itemId(f.item)}:fork-conflict:${f.github.head}`, kind: "ask-author", author,
        body: `${text}\n\n${asked} AutoCraft goes on after your next push.`,
      };
      return wait({ kind: "author", ref, since: at, detail: { what: "push", asked } }, [effect], "The fork's branch conflicts and cannot take the default branch's merge: its author was asked to update it");
    }
  }
  const who = f.github.fork ? "The author can update the branch, or a maintainer resolves the conflict on GitHub" : "A maintainer resolves the conflict on GitHub, or lets AutoCraft push to the branch";
  return {
    type: "ask", ask: cannotAsk(f, "cannot-push", `${text} ${who}; AutoCraft goes on at the new head.`, [], workflows ? "fork-workflows" : "push-denied"),
    why: "The branch conflicts and cannot take the default branch's merge from AutoCraft",
  };
}

/**
 * A PR review's recommendation comes back. After a fix since that review, the question is built from the parts: fix the blocking
 * listed ones, else merge. Otherwise it asks the stored recommendation, with the review's blocking findings it leaves out added to
 * its fix, or its bare merge turned into a fix of them, and a sentence naming them (withBlocking).
 */
function recommendationAsk(f: PrFacts): Ask {
  const cause = recommendationCause(f.github.head, f.review.lastReviewTaskId);
  const parts = f.row.parts;
  if (f.review.fixedSince || parts.some((p) => p.state === "fixed" && p.fixedAt === f.github.head)) {
    const nums = (state: Part["state"], blocking?: true) => parts.filter((p) => p.state === state && (!blocking || p.blocking)).map((p) => p.n);
    const fixed = nums("fixed"), listed = nums("listed"), blocking = nums("listed", true);
    const text = [
      fixed.length ? `Fixed: part ${fixed.join(", ")}.` : "",
      listed.length ? `Listed and not fixed: part ${listed.join(", ")}.` : "",
      blocking.length ? `Fix the blocking part ${blocking.join(", ")}?` : "Merge?",
    ].filter(Boolean).join(" ");
    return { kind: "recommendation", text, recommendation: blocking.length ? [{ word: "fix", parts: blocking }] : [{ word: "merge", fullReview: false }], cause };
  }
  const rec = f.review.recommendation;
  if (!rec) return { kind: "recommendation", text: "The review is done and the planned work is made. Merge?", recommendation: [{ word: "merge", fullReview: false }], cause };
  const { commands, added, merged } = withBlocking(rec.commands, parts, f.review.recommendationTaskId);
  const one = added.length === 1;
  const named = `blocking part${one ? "" : "s"} ${added.join(", ")}`;
  const note = !added.length ? ""
    : merged ? ` The review's ${named} ${one ? "is" : "are"} not fixed and ${one ? "blocks" : "block"} the merge: a yes fixes ${one ? "it" : "them"} instead of merging.`
    : ` The recommendation left out the review's ${named}, which ${one ? "blocks" : "block"} the merge: ${one ? "it is" : "they are"} added to the fix.`;
  return { kind: "recommendation", text: `${rec.text}${note}`, recommendation: commands, cause };
}

/**
 * The commands of a stored review recommendation with that review's blocking findings it leaves out: a part listed by the review
 * `taskId`, blocking, and no placement finding (one that belongs upstream is filed, never fixed here), that no fix or drop of the
 * recommendation names (a drop by number or by title words). They are added to its first fix that names parts. A bare merge
 * becomes a fix of them (`merged`), as after a fix; a merge that asks for a full review, and a merge beside a drop or a written-out
 * fix, get a fix of them before it: a yes never merges past a blocking finding. A fix-up (parts null) covers every listed part
 * already; a recommendation with a fix-up, or with no merge and no fix, is kept as it is.
 */
function withBlocking(commands: Command[], parts: readonly Part[], taskId: number | null): { commands: Command[]; added: number[]; merged: boolean } {
  const kept = { commands, added: [], merged: false };
  if (taskId === null) return kept;
  if (commands.some((c) => c.word === "fix" && c.parts === null)) return kept;
  const dropped = (c: Command): number[] => {
    if (c.word !== "drop") return [];
    if (typeof c.part === "number") return [c.part];
    const [p] = partsMatching(parts, c.part, ["planned", "listed"]);
    return p ? [p.n] : [];
  };
  const named = new Set(commands.flatMap((c) => (c.word === "fix" ? c.parts ?? [] : dropped(c))));
  const missed = parts.filter((p) => p.state === "listed" && p.blocking && !p.placement && p.taskId === taskId && !named.has(p.n)).map((p) => p.n);
  if (!missed.length) return kept;
  if (commands.length && commands.every((c) => c.word === "merge" && !c.fullReview)) return { commands: [{ word: "fix", parts: missed }], added: missed, merged: true };
  const at = commands.findIndex((c) => c.word === "fix" && c.parts !== null);
  if (at >= 0) {
    const fix = commands[at] as Extract<Command, { word: "fix" }>;
    const out = commands.map((c, i) => (i === at ? { word: "fix" as const, parts: [...fix.parts!, ...missed].sort((a, b) => a - b) } : c));
    return { commands: out, added: missed, merged: false };
  }
  const merge = commands.findIndex((c) => c.word === "merge");
  if (merge < 0) return kept;
  return { commands: [...commands.slice(0, merge), { word: "fix", parts: missed }, ...commands.slice(merge)], added: missed, merged: false };
}

/**
 * An issue review's recommendation comes back. When the merge is approved already (`review, implement and merge`), a yes and an
 * implement it recommends keep the merge, as planAsk's do. The merge flag of an implement, plan or merge it recommends follows
 * the issue's approval, never the review's words: a bare merge becomes an implement, and on an issue nobody approved for merging
 * a yes implements only, so it never sets a merge approval. A question built here from a review stored before this rule follows
 * it too, but a question already open is not rebuilt: it keeps its stored commands and their merge flag.
 */
function issueRecommendationAsk(f: IssueFacts): Ask {
  const review = f.review;
  const approved = f.row.approved !== null;
  const implement: Command = { word: "implement", thenMerge: false };
  const merge: Command = { word: "implement", thenMerge: true };
  const both = [{ label: "Implement", commands: [implement] }, { label: "Implement and merge", commands: [merge] }];
  const recommended = review?.recommendation?.commands.map((c): Command => {
    if (c.word === "implement") return { ...c, thenMerge: approved };
    if (c.word === "plan") {
      const { thenMerge: _, ...rest } = c;
      return approved ? { ...rest, thenMerge: true } : rest;
    }
    if (c.word === "merge") return { word: "implement", thenMerge: approved };
    return c;
  });
  // The review's text may still say to merge: it is told apart from what a yes does.
  const unapprovedMerge = !approved && review?.recommendation?.commands.some((c) => c.word === "merge" || ((c.word === "implement" || c.word === "plan") && c.thenMerge));
  const note = unapprovedMerge ? " The merge is not approved: a yes does not merge it." : "";
  return {
    kind: "recommendation",
    text: review?.recommendation ? `${review.recommendation.text}${note}` : approved ? "The issue review is done. Implement it and merge it?" : "The issue review is done. Implement it?",
    recommendation: recommended ?? [approved ? merge : implement],
    options: [...(approved ? both.reverse() : [both[0]!]), { label: "Ask the reporter", commands: [{ word: "ask-author" }] }, { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
    cause: recommendationCause(null, review?.taskId ?? null),
  };
}

/**
 * The plan of `review and plan` comes back: a yes implements it as planned, and merges it when the merge is approved already
 * (`review and plan and merge`); words that are no command change the plan.
 */
function planAsk(f: IssueFacts, plan: NonNullable<IssueFacts["plan"]>): Ask {
  const implement: Command = { word: "implement", thenMerge: false };
  const merge: Command = { word: "implement", thenMerge: true };
  const approved = f.row.approved !== null;
  const both = [{ label: "Implement", commands: [implement] }, { label: "Implement and merge", commands: [merge] }];
  return {
    kind: "recommendation",
    text: approved
      ? `Plan revision ${plan.rev} is ready (size ${plan.size}). Implement it as planned and merge it? Or reply with changes to the plan.`
      : `Plan revision ${plan.rev} is ready (size ${plan.size}). Implement it as planned? Or reply with changes to the plan.`,
    recommendation: [approved ? merge : implement],
    options: [...(approved ? both.reverse() : both), { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
    cause: { kind: "recommendation", head: null, taskId: f.review?.taskId ?? null, plan: plan.taskId },
  };
}

/** A write-maintainer decides a rule-approved PR whose head the rule may not merge: merge it in their name, release or close it. */
/** The rule reason of changed files a review did not read, naming the first of them. */
export const UNCOVERED_REASON = "has changed files its review did not read";
const UNCOVERED_NAMED = 10;
function uncoveredReason(files: readonly string[]): string {
  const more = files.length - UNCOVERED_NAMED;
  return `${UNCOVERED_REASON} (${files.slice(0, UNCOVERED_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""})`;
}

function sensitiveAsk(f: PrFacts, reasons: string[]): Ask {
  const merge: Command = { word: "merge", fullReview: false };
  return {
    kind: "decision",
    text: `The automatic merge rule approved this pull request, but it does not merge its head ${short(f.github.head)}: ${reasons.join("; ")}. Merge it?`,
    recommendation: [merge],
    options: [{ label: "Merge", commands: [merge] }, { label: "Release", commands: [{ word: "release" }] }, { label: "Close", commands: [{ word: "close" }] }],
    cause: { kind: "decision", head: f.github.head, taskId: null },
  };
}

/**
 * Check 13's question for a car base an earlier conflict task found takes no resolution (MergeFacts.unbuildable), asked once per
 * base: no conflict task starts onto it, and nothing a person answers makes one; the PR goes on once the base or its head moves.
 */
function baseUnbuildableAsk(f: PrFacts, u: UnbuildableBase): Next {
  const text = `The merge queue asks for a conflict resolution onto its base ${short(u.base)}, which cannot be built in AutoCraft (${u.detail}), as conflict task ${u.taskId} found. AutoCraft makes no resolution onto that base, so this PR does not merge onto it. AutoCraft goes on once the merge queue's base or the PR's head moves.`;
  const cause: Cause = {
    kind: "cannot", head: f.github.head, rule: "base-unbuildable", detail: u.detail, taskId: u.taskId, base: u.base,
    ...(f.github.defaultHead ? { defaultHead: f.github.defaultHead } : {}),
  };
  return { type: "ask", ask: { kind: "cannot", text, recommendation: [], cause }, why: `The merge queue's base ${short(u.base)} takes no conflict resolution (conflict task ${u.taskId})` };
}

function cannotAsk(f: PrFacts, rule: CannotRule, text: string, recommendation: Command[], detail = f.merge.refused?.reason): Ask {
  return { kind: "cannot", text, recommendation, cause: { kind: "cannot", head: f.github.head, rule, detail } };
}

/**
 * How repin-failed refusals stored before the rename to "landing queue" open (src/merge/train/repin.ts REPIN_ASK now says
 * "the landing queue could not repin"); the question reads them with the new name. The rule itself comes from the refusal's `repin`.
 */
const REPIN_ASK_BEFORE = /^the merge train could not repin\b/;

/** The phrase where the train puts it, right after the upstreams: the reason goes on to quote the build log, which may hold it too. */
const MANY_TARGETS = new RegExp(`^[^:]* for its car: the lockfile rebuild of [^:;]+ ${REPIN_MANY_TARGETS}: `);

function humanRuleText(rule: CannotRule, stored: string | undefined): string {
  const reason = rule === "repin-failed" ? stored?.replace(REPIN_ASK_BEFORE, "the landing queue could not repin") : stored;
  if (rule === "repin-failed") {
    const what = reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "The landing queue could not repin this PR's dependency pins with the rest of its car";
    if (reason && MANY_TARGETS.test(reason)) {
      return `${what}. The lockfile rebuild of this upstream fails the same way for more than one target commit, not only for this PR's, so the PR left its car. The fix is the lock command or its environment, not this PR or the other PRs that move the pin; once that is fixed, a yes tries again.`;
    }
    return `${what}. That repin failed twice, so the PR left its car. Repin the PR yourself, or a yes tries again.`;
  }
  // `human-review` is any refusal only a person can clear; the review wording only where the reason is a required review.
  if (rule === "human-review" && (!reason || /\breview/i.test(reason))) return "The repo requires a review by a person. Review it on GitHub; AutoCraft merges when it is approved.";
  return `GitHub refuses the merge for a rule only a person can satisfy${reason ? `: ${reason}` : ""}.`;
}

/** Work tries at one head: failed runs, and a nothing-to-do whose trigger held, which counts as a failed try (design 3.4). */
function workTries(t: Tries | undefined): number {
  return t ? Math.max(t.work, t.nothingToDo ? 1 : 0) : 0;
}

/**
 * Starts a task next() decided. Two failed work tries of the kind at this head ask failed-twice instead: next() never
 * starts a third try (design 3.5).
 */
function start(f: Facts, kind: TaskKind, scope: TaskScope | null, trigger: TaskTrigger, why: string): Next {
  const head = headOf(f);
  const key = triesKey({ kind, trigger });
  const t = key ? f.tries[key] : undefined;
  // A car's CI fix asks nobody: once it ends, made or not, the train goes on (src/merge/train/failure.ts).
  if (t && key !== "ci-fix:car" && workTries(t) >= WORK_TRIES_MAX) {
    const own = (t.own ?? 0) >= workTries(t);
    return { type: "ask", ask: failedTwiceAsk({ kind, scope, instruction: null, trigger, headAtStart: head }, t.lastTaskId ?? 0, undefined, own), why: `${why}; two tries failed at this head` };
  }
  return startSpec(f, { item: f.item, kind, scope, pushes: pushesOf(kind, scope), instruction: null, trigger, requestedBy: null, headAtStart: head }, why);
}

/** A task kind in words, for history lines and questions. */
export const KIND_WORDS: Record<TaskKind, string> = {
  review: "Review", fix: "Fix", "ci-fix": "CI fix", conflict: "Conflict fix", update: "Update from the default branch", implement: "Implementation", plan: "Plan", do: "The requested change",
};

/**
 * The failed-twice question (design 3.5), asked by next() before a third try and by the reducer when a task's second try
 * fails: a yes tries once more (an answer resets the counts); a do task's yes sends its instruction again, and a plan task's its
 * changes to the plan. Its Try again (Batch again) option is that yes (a do or plan task's own command), so the goal, approval and weight stay. `own`: every try
 * failed for AutoCraft's own fault, so the question also ends when new code is deployed (Tries.own).
 */
export function failedTwiceAsk(task: Pick<Task, "kind" | "scope" | "instruction" | "trigger" | "headAtStart">, taskId: number, why?: string, own = false, checked = false): Ask {
  const again: Command[] = !task.instruction ? []
    : task.kind === "do" ? [{ word: "do", instructions: task.instruction, form: task.scope === "push" ? "push" : "read-only" }]
    : task.kind === "plan" ? [{ word: "plan", instructions: task.instruction }]
    : [];
  const what = `${KIND_WORDS[task.kind]}${task.kind === "review" && task.scope ? ` (${task.scope})` : ""}`;
  const checks = task.trigger.failingChecks;
  // A ci-fix for a batch the PR failed alone in: a yes sets that batch aside and the queue tests the PR again (reduce.ts).
  const batch = task.kind === "ci-fix" ? task.trigger.failedBatch : undefined;
  const at = task.headAtStart ? short(task.headAtStart) : "the head";
  const whose = own ? " Both failures were AutoCraft's own, not the work's: a new AutoCraft version tries again by itself." : "";
  return {
    kind: "failed-twice",
    text: batch
      ? `${what} failed twice at ${at}${why ? `: ${why}` : ""}.${whose} The PR failed alone in merge batch ${batch.id}. Batch it again, or answer with instructions?`
      : `${what} failed twice at ${at}${why ? `: ${why}` : ""}.${whose} Try again, or answer with instructions?`,
    recommendation: again,
    options: [{ label: batch ? "Batch again" : "Try again", commands: again.length ? again : [{ word: "yes" }] }, { label: "Hold", commands: [{ word: "hold" }] }],
    cause: { kind: "failed-twice", head: task.headAtStart, task: task.kind, taskId, ...(checks?.length ? { trigger: checks.join(", ") } : {}), ...(task.kind === "ci-fix" && task.trigger.onMain ? { onMain: true as const } : {}), ...(batch ? { batch: batch.id } : {}), ...(checked ? { checked: true as const } : {}) },
  };
}

function headOf(f: Facts): string | null {
  return f.kind === "pr" ? f.github.head : f.github.defaultHead;
}

function startSpec(f: Facts, spec: TaskSpec, why: string): Next {
  return { type: "start-task", task: spec, hold: queuedHold(spec, f), why };
}

function specOf(task: Task): TaskSpec {
  return { item: task.item, kind: task.kind, scope: task.scope, pushes: task.pushes, instruction: task.instruction, trigger: task.trigger, requestedBy: task.requestedBy, headAtStart: task.headAtStart, taskId: task.id };
}

function wait(w: Wait, effects: Effect[], why: string): Next {
  return { type: "wait", wait: w, effects, why };
}

function githubHold(f: Facts, detail: Extract<Wait, { kind: "github" }>["detail"]): Wait {
  const ref = refs.item(f.item);
  return { kind: "github", ref, since: since(f, "github", ref), detail };
}

function githubWait(f: Facts, detail: Extract<Wait, { kind: "github" }>["detail"], why: string): Next {
  return wait(githubHold(f, detail), [], why);
}

/**
 * A writer's standing changes-requested review (MergeFacts.changesRequested) holds fix-ups, CI fixes and the merge; the merge
 * approval is kept, and conflict merges and reviews go on. The wait ends when the review is approved or dismissed, or its
 * reviewer gives a command or an answer on the item; a mirror event on the item re-checks it.
 *
 * Reviews nobody acts on are taken over (src/task/takeover.ts): the wait names when (`takeoverAt`, the repo's review_takeover_hours
 * after the latest of the reviews and the author's last activity), and comes due then (waitsDue). Once due, a branch far behind the
 * default branch takes its merge first (`update` with the takeover's trigger, which merges only past TAKEOVER_BEHIND_COMMITS), then
 * the takeover runs, once for these reviews and this clock: it makes the requested changes and proves them, and the reducer
 * dismisses the reviews or asks the maintainers. A proof a layer's failure stopped (takeover.proof) runs again on its own once the
 * infra backoff after the task's end has passed (the wait names when, `proof`): a `do` with the same trigger and `takeover.proof`,
 * which makes no classification and no session, only reads the reviews live and proves the points; its own layer failures are
 * bounded by the retry rule. It proves at the head as it is then, which AutoCraft's own merge or another's push may have moved,
 * and needs no `takeoverAt`: it finishes a takeover that started, also with the repo's hours at 0 since. After it the hold stays
 * until the reviews no longer stand.
 */
function reviewHold(f: PrFacts): Next | null {
  const cr = f.merge.changesRequested;
  if (!cr) return null;
  const reviewer = cr.by.length ? cr.by.join(", ") : undefined;
  const at = cr.takeoverAt, reviews = cr.reviews ?? [], clock = cr.clock;
  const proof = cr.takeover?.proof;
  if (clock && reviews.length && proof) {
    if (f.now < proof.at) {
      return githubWait(f, { what: "changes-requested", ...(reviewer ? { reviewer } : {}), takeoverAt: proof.at, proof: true },
        `The check of the changes ${reviewer ?? "a maintainer"} requested could not run: it runs again at ${proof.at}`);
    }
    const head = f.github.head;
    const spec: TaskSpec = {
      item: f.item, kind: "do", scope: "push", pushes: pushesOf("do", "push"), instruction: takeoverText(reviews),
      trigger: { ...TAKEOVER_TRIGGER, takeover: { reviews, clock, proof: { taskId: proof.taskId, commit: head, points: proof.points } } }, requestedBy: null, headAtStart: head,
    };
    return startSpec(f, spec, `the check of the changes ${reviewer ?? "a maintainer"} requested could not run: it runs again at ${head.slice(0, 7)}`);
  }
  if (at && clock && reviews.length && !cr.takeover?.ran) {
    if (f.now < at) {
      return githubWait(f, { what: "changes-requested", ...(reviewer ? { reviewer } : {}), takeoverAt: at },
        `${reviewer ?? "A maintainer"} requested changes; AutoCraft takes them over at ${at} unless the author acts first`);
    }
    const takeover = { reviews, clock };
    if (!cr.takeover?.updated) return start(f, "update", null, { takeover }, `${reviewer ?? "A maintainer"}'s review stood since ${clock}: the branch takes the default branch first when it is far behind`);
    const spec: TaskSpec = {
      item: f.item, kind: "do", scope: "push", pushes: pushesOf("do", "push"), instruction: takeoverText(reviews),
      trigger: { ...TAKEOVER_TRIGGER, takeover }, requestedBy: null, headAtStart: f.github.head,
    };
    return startSpec(f, spec, `${reviewer ?? "A maintainer"}'s review stood since ${clock} with no activity of the author: AutoCraft makes the requested changes`);
  }
  return githubWait(f, { what: "changes-requested", ...(reviewer ? { reviewer } : {}) }, `${reviewer ?? "A maintainer"} requested changes`);
}

function ciWait(f: PrFacts, reruns?: number, extra: Pick<CiWait["detail"], "reportBy" | "restart" | "spent" | "build"> = {}): Wait {
  const ref = refs.head(f.github.head);
  const h = f.ci.held;
  const settle = h ? { settleBy: iso(Date.parse(h.since) + h.boundMs) } : {};
  const named = stuckHeld(f.ci);
  const stuck = named.length ? { stuck: named } : {};
  return { kind: "ci", ref, since: since(f, "ci", ref), detail: { head: f.github.head, running: f.ci.running, total: f.ci.total, reruns, ...(f.ci.build ? { build: true as const } : {}), ...settle, ...stuck, ...extra } };
}

/** The wait for the default branch whose red head `sha` fails the head's `checks` too (CiFacts.onDefault); its `main-ci` and `main-moved` events re-check it. */
function mainWait(f: PrFacts, on: { sha: string; checks: string[] }): Wait {
  const ref = refs.main(f.item.repo);
  return { kind: "ci", ref, since: since(f, "ci", ref), detail: { head: f.github.head, running: f.ci.running, total: f.ci.total, main: on } };
}

/** A workspace of the repo got ready this long after a workspace or pod failure before it ends that failure's infra wait. */
export const INFRA_READY_MIN_MS = 5 * 60_000;

/**
 * Whether a workspace of the item's repo got ready at least INFRA_READY_MIN_MS after a failure on `layer` at `failedAt`: the
 * workspaces work there again, so a failure of the workspace or pod layer is tried again at once (design 3.5). The launcher
 * sends the re-check when a workspace gets ready (src/build/core-events.ts workspaceReady).
 */
function readySince(f: Facts, layer: InfraLayer, failedAt: string): boolean {
  if (layer !== "workspace" && layer !== "pod") return false;
  const at = f.pods.readyAt;
  return at !== undefined && Date.parse(at) - Date.parse(failedAt) >= INFRA_READY_MIN_MS;
}

/**
 * Check 15 while no check reported at the head (design 5.1). The item waits `ci` until the report bound (twice the repo's median
 * CI time, at least 30 minutes) counted from when the head was seen; at the bound AutoCraft cancels and reruns the head's
 * workflow runs once (`restart-ci`). With no run to restart, a restart that failed, or still no check by the next bound after
 * it, only a person can start CI (a disabled or broken workflow, path filters the head does not match): the approver is asked
 * `cannot`. A restart sent before a person's answer or command no longer counts (`triesSince`), so a yes sends one more after a
 * failed restart, after a restart that reran runs, or in a repo whose CI AutoCraft runs (its run can be rerun later). After one
 * that reran runs, that restart usually reruns nothing (ghRestartRuns leaves a run past its first attempt alone), and the
 * question then comes back without the yes. After a restart that found no run or reran none elsewhere, the question offers no
 * yes, and once it is answered (`answered`) the item only waits `ci`; a reset of `triesSince` with no such answer restarts and
 * asks once more. A check that reports, or a new head, ends each of these.
 */
function unreported(f: PrFacts): Next {
  const ci = f.ci, head = f.github.head;
  const bound = ciReportBoundMs(ci.medianMs);
  const minutes = Math.round(bound / 60_000);
  const stuck = ci.stuck?.required.length ? ci.stuck.required.join(", ") : null;
  if (stuck) return stuckRequired(f, stuck);
  const answered = f.row.triesSince;
  const last = ci.restart?.last ?? null;
  // Its question was answered and another restart is not expected to rerun anything: AutoCraft's restart (ghRestartRuns) reruns
  // only first-attempt runs that ended cancelled.
  if (last?.answered && fruitlessRestart(last)) {
    return wait(ciWait(f, undefined, { spent: true }), [], `No check reported at ${short(head)}, and its last restart reran no workflow run: a check started on GitHub or a new head ends this`);
  }
  const sent = last && !(last.state !== "pending" && answered !== null && Date.parse(last.at) < Date.parse(answered)) ? last : null;
  // Sent and not settled: the next bound counts from when it settles, so the timer comes back once more after that.
  if (sent?.state === "pending") return wait(ciWait(f, undefined, { restart: true, reportBy: iso(Date.parse(sent.at) + bound) }), [], `Restarting the workflow runs at ${short(head)}, where no check reported`);
  if (sent?.state === "failed") return silent(f, `the restart of its workflow runs failed: ${sent.error ?? "no reason given"}`, true);
  if (sent?.state === "done" && sent.runs === 0) return silent(f, "the head has no workflow run", !!sent.ours, true);
  if (sent?.state === "done" && sent.rerun === 0) return silent(f, "its workflow runs ended without reporting a check", !!sent.ours);
  const from = sent ? sent.at : ci.seenAt;
  if (!from) return wait(ciWait(f), [], `No check reported at ${short(head)} yet`);
  const due = Date.parse(from) + bound;
  if (Date.parse(f.now) < due) {
    return wait(ciWait(f, undefined, { reportBy: iso(due), ...(sent ? { restart: true as const } : {}) }), [], `No check reported at ${short(head)} yet; the ${minutes}-minute bound ends at ${iso(due).slice(11, 16)}`);
  }
  if (sent) return silent(f, `no check reported within ${minutes} minutes after its workflow runs were restarted`, true);
  const restart: Effect = { item: f.item, as: null, key: `restart-ci:${itemId(f.item)}:${head}:${(ci.restart?.sent ?? 0) + 1}`, kind: "restart-ci", head };
  return wait(ciWait(f, undefined, { restart: true, reportBy: iso(Date.parse(f.now) + bound) }), [restart], `No check reported at ${short(head)} within ${minutes} minutes: cancel and rerun its workflow runs once`);
}

/**
 * Check 15 while the checks at the head are not read (CiFacts `unread`): nothing is known of its CI, so nothing is restarted. The
 * item waits `github` on AutoCraft's CI read (`ci-read`) for the report bound (as `unreported`) counted from when the head was seen, or from a person's
 * answer or command after it (`triesSince`), so a yes waits one more bound; the wait's `until` re-plans it then. Past the bound a
 * person is asked `cannot` (ci-unread), naming the repo's last failed CI read when there is one. A reading at the head or a new
 * head ends it. Without `seenAt` no bound applies and the item only waits.
 */
function unreadCi(f: PrFacts): Next {
  const ci = f.ci, head = f.github.head, at = short(head);
  const reason = `CI at ${at} is not read yet`;
  if (!ci.seenAt) return githubWait(f, { what: "ci-read", head, reason }, `The checks at ${at} are not read yet`);
  const bound = ciReportBoundMs(ci.medianMs);
  const minutes = Math.round(bound / 60_000);
  const answered = f.row.triesSince;
  const from = Math.max(Date.parse(ci.seenAt), answered !== null ? Date.parse(answered) : -Infinity);
  const due = from + bound;
  if (Date.parse(f.now) < due) {
    return githubWait(f, { what: "ci-read", head, reason, until: iso(due) }, `The checks at ${at} are not read yet; the ${minutes}-minute bound ends at ${iso(due).slice(11, 16)}`);
  }
  const error = ci.readError ? `: the last read of the repo's checks failed with ${oneLineText(ci.readError)}` : "";
  const what = `The checks at ${at} could not be read from GitHub within ${minutes} minutes`;
  const text = `${what}${error}. AutoCraft knows nothing of CI at this head, so it neither restarts nor merges it. Look at the pull request and the repository on GitHub (does it still exist, can the app read it), then reply yes to wait ${minutes} minutes more; a reading at the head or a new head ends this.`;
  return { type: "ask", ask: cannotAsk(f, "ci-unread", text, [], ci.readError ?? reason), why: `${what}${error}` };
}

/** `s` on one line, at most 300 characters. */
function oneLineText(s: string): string {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/**
 * Check 15 when required checks, or jobs in a failed workflow run, stayed pending past the settle bound (CiFacts.stuck): the head's
 * workflow runs are restarted once (its own key, apart from the report bound's restart), and if they are still stuck past the
 * next settle bound (counted from the restart) only a person can tell why: `cannot`.
 */
function stuckRequired(f: PrFacts, stuck: string): Next {
  const ci = f.ci, head = f.github.head;
  const answered = f.row.triesSince;
  const last = ci.stuck?.restart?.last ?? null;
  const sent = last && !(last.state !== "pending" && answered !== null && Date.parse(last.at) < Date.parse(answered)) ? last : null;
  if (sent?.state === "pending") return wait(ciWait(f, undefined, { restart: true }), [], `Restarting the workflow runs at ${short(head)}, where ${stuck} stayed pending past the settle bound`);
  if (sent?.state === "failed") return stuckAsk(f, stuck, `the restart of the head's workflow runs failed: ${sent.error ?? "no reason given"}`);
  if (sent) return stuckAsk(f, stuck, "also after the head's workflow runs were restarted");
  const restart: Effect = { item: f.item, as: null, key: stuckRestartKey(f.item, head, (ci.stuck?.restart?.sent ?? 0) + 1), kind: "restart-ci", head };
  return wait(ciWait(f, undefined, { restart: true }), [restart], `${stuck} stayed pending at ${short(head)} past the settle bound: cancel and rerun its workflow runs once`);
}

/** The checks that hold a head past the settle bound (CiFacts.stuck): the required ones and those in a failed workflow run. */
function stuckHeld(ci: PrFacts["ci"]): string[] {
  return [...(ci.stuck?.required ?? []), ...(ci.stuck?.inFailedRun ?? [])];
}

function stuckAsk(f: PrFacts, stuck: string, reason: string): Next {
  const at = short(f.github.head);
  const text = `${stuck} stayed pending at ${at} past the settle bound, ${reason}. Look at it on GitHub (cancel it, or fix the runner or app that runs it), then reply yes to restart the head's workflow runs once more; the check ending or a new head ends this.`;
  return { type: "ask", ask: cannotAsk(f, "ci-stuck", text, [], `${stuck}: ${reason}`), why: `${stuck} stayed pending at ${at} past the settle bound, ${reason}` };
}

/**
 * The ci-silent question. `again`: it offers a yes that sends one more restart (after a failed restart, after one that reran
 * runs, or in a repo whose CI AutoCraft runs); after one that reran runs that restart usually reruns nothing, as only
 * first-attempt runs are cancelled or rerun. Otherwise only a check or a new head ends it. `noRun`: the head has no workflow
 * run, so there is none to rerun on GitHub.
 */
function silent(f: PrFacts, reason: string, again: boolean, noRun = false): Next {
  const at = short(f.github.head);
  const text = again
    ? `CI never started at ${at}: ${reason}. Start it on GitHub (enable or fix the workflow, or push a commit its filters run on), then reply yes to restart its workflow runs once more; a check that reports or a new head ends this.`
    : `CI never started at ${at}: ${reason}. AutoCraft has no run left to restart there. A check from a run started on GitHub (${noRun ? "" : "rerun it, or "}enable or fix the workflow) or a new head (push a commit its filters run on) ends this.`;
  return { type: "ask", ask: cannotAsk(f, "ci-silent", text, [], reason), why: `CI never started at ${at}: ${reason}` };
}

/**
 * Check 15 in a repo with no CI when nothing builds the head: a request for AutoCraft's build and test of it (design Q5). Past
 * BUILD_CHECK_LOSSES tasks that could not run, the item waits `infra` on the pod layer, and asks again an hour after the last loss.
 */
function requestBuild(f: PrFacts, b: BuildCheck): Next {
  const head = f.github.head;
  if (b.lost >= BUILD_CHECK_LOSSES && b.lostAt !== null && Date.parse(f.now) - Date.parse(b.lostAt) < INFRA_RECHECK_MS) {
    const error = `AutoCraft's build and test of ${short(head)} could not run ${b.lost} times${b.error ? `: ${b.error}` : ""}`;
    return wait(infraWait(f, "pod", undefined, error, { until: iso(Date.parse(b.lostAt) + INFRA_RECHECK_MS) }), [], error);
  }
  const request: Effect = { item: f.item, as: null, key: `build-check:${itemId(f.item)}:${head}:${b.tries + 1}`, kind: "build-check", head };
  return wait(ciWait(f, undefined, { build: true }), [request], `The repo has no CI: AutoCraft builds and tests ${short(head)}`);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** On the pod or workspace layer, a stalled volume provisioner (PodFacts.volumes) is named: the wait is for build volumes. */
function infraWait(f: Facts, layer: HealthLayer, taskId: number | undefined, error: string, o?: { ends?: "check" | "deploy" | "time"; until?: string }): Wait {
  const volumes = (layer === "pod" || layer === "workspace") && f.pods.volumes ? { volumes: f.pods.volumes } : {};
  return {
    kind: "infra", ref: layer, since: f.infra[layer] ?? since(f, "infra", layer),
    detail: { layer, taskId, error, ...volumes, ...(o?.ends !== undefined && { ends: o.ends }), ...(o?.until !== undefined && { until: o.until }) },
  };
}

/**
 * The source-size wait of a task whose newest run ended on a source over the repo's size limit (Tries.lastSource), while the
 * commit it refused is still the one the task seeds at and the limit now is below the source's size; null otherwise. Whoever asked
 * for the task waits too: no try passes the limit.
 *
 * A seed at the task's own head (`on: "pr"`) is held while that head, `task.headAtStart` (the item's head when none is set), is the
 * one refused: a post-merge review seeds at the merge commit and a read-only task a push did not cancel at its old head, neither
 * of them the PR's head now. A commit on the default branch's side (`on: "default"`: a seed at its head, or a merge build's
 * default-branch parent) is one the run read live, while the facts hold the mirror's last read: it is held while the mirror has no
 * head, shows the refused one, or has not moved since the task or the refused build (`seen`) was queued (it may lag), and ends
 * when the mirror shows another head. The setting named is the one in force now when it is known
 * (`setting`, from the repo's override or the instance value), else the one the run ended under.
 */
function sourceHeld(task: Task | TaskSpec, tries: Tries | undefined, f: Facts): PausedWait | null {
  const s = tries?.lastSource;
  if (!s || f.sourceMaxBytes === undefined || s.bytes <= f.sourceMaxBytes) return null;
  if (!seedsAt(task, s, f)) return null;
  const ref = refs.sourceSize(f.item.repo);
  return { kind: "paused", ref, since: since(f, "paused", ref), detail: { by: "source-size", head: s.head, bytes: s.bytes, limitBytes: f.sourceMaxBytes, setting: f.sourceSetting ?? s.setting, ...(s.atLeast && { atLeast: s.atLeast }) } };
}

/**
 * Whether the task still seeds at the commit a run refused (`head`, `on` as in Tries.lastSource): sourceHeld's head rule, which
 * cloneHeld shares.
 */
function seedsAt(task: Task | TaskSpec, s: { head: string; on: "pr" | "default"; seen?: string }, f: Facts): boolean {
  if (s.on === "pr") return (task.headAtStart ?? (f.kind === "pr" ? f.github.head : f.github.defaultHead)) === s.head;
  const mirror = f.github.defaultHead;
  return mirror === null || mirror === s.head || mirror === task.headAtStart || mirror === s.seen;
}

/**
 * The clone wait of a task whose newest run ended on a commit AutoCraft's clone lacks objects of after a repair (Tries.lastClone),
 * while the task still seeds at that commit (seedsAt, as sourceHeld); null otherwise. Each try would make a workspace whose seed
 * fails the same way, so only a new head ends it.
 */
function cloneHeld(task: Task | TaskSpec, tries: Tries | undefined, f: Facts): PausedWait | null {
  const c = tries?.lastClone;
  if (!c || !seedsAt(task, c, f)) return null;
  const ref = refs.clone(f.item.repo);
  return { kind: "paused", ref, since: since(f, "paused", ref), detail: { by: "clone-incomplete", head: c.head, missing: c.missing, lacks: c.lacks } };
}

/**
 * The packages wait of a task whose newest run ended because its toolchain image lacks packages the repo's CI gate installs
 * (Tries.lastPackages), while that image is still the toolchain's (imageUnchanged); null otherwise. Build pods cannot install
 * packages, so only a new image ends it: the task then runs once, and a failure on the new image holds it again.
 */
function packagesHeld(tries: Tries | undefined, f: Facts): PausedWait | null {
  const p = tries?.lastPackages;
  return p && imageUnchanged(f, p) ? packagesWait(f, p) : null;
}

/**
 * Whether toolchain `p.toolchain`'s image references now (FactsBase.toolchainImages) still include `p.image`: a task claimed by
 * an environment that gives the toolchain that image can land on it again, so with several environments (one per arch, or one not
 * yet updated) the hold stands until none gives it. False when the facts name no image (not read, or the toolchain has none any
 * more: nothing to wait for).
 */
function imageUnchanged(f: Facts, p: { toolchain: string; image: string }): boolean {
  const now = f.toolchainImages?.[p.toolchain];
  return !!now && now.includes(p.image);
}

function packagesWait(f: Facts, p: { toolchain: string; image: string; packages: string[]; more?: number }): PausedWait {
  const ref = refs.packages(f.item.repo);
  return { kind: "paused", ref, since: since(f, "paused", ref), detail: { by: "packages", toolchain: p.toolchain, image: p.image, packages: p.packages, ...(p.more && { more: p.more }) } };
}

function pausedWait(f: Facts, p: Pause): PausedWait {
  const at = since(f, "paused", p.ref);
  if (p.by === "limit") return { kind: "paused", ref: p.ref, since: at, until: p.until, detail: { by: "limit", step: p.step } };
  return { kind: "paused", ref: p.ref, since: at, detail: { by: p.by, step: p.step } };
}

/** A wait keeps its start while the row already waits on the same kind and ref, so re-running next() changes nothing. */
function since(f: Pick<Facts, "row" | "now">, kind: WaitKind, ref: string): string {
  const w = f.row.wait;
  return w && w.kind === kind && w.ref === ref ? w.since : f.now;
}

function isTarget(t: FailingTest, targets: FailingTest[]): boolean {
  return targets.some((x) => x.id === t.id || (x.location !== undefined && x.location === t.location));
}

function short(sha: string | null): string {
  return sha ? sha.slice(0, 7) : "none";
}
