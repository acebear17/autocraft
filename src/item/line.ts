// The one state line (design 5.1, 8.3), for every state, wait kind and question kind, through i18n. Each names what ends it. T1.9.
import type { ItemRow, Question, Wait } from "./contract.ts";
import { CI_READ_PER_REPO, delayedAfter, OFF_DEFAULT_MOVES, OFF_DEFAULT_RECHECK_MS, UPSTREAM_POLL_MS } from "./contract.ts";
import { DEPS_GIVE_UP_FAILS } from "../deps/policy.ts";
import type { Command } from "../commands/contract.ts";
import type { QueueWait } from "../merge/train/types.ts";
import type { Task } from "../task/contract.ts";
import { locale as activeLocale, setLocale, t } from "../i18n/index.ts";

/** Runs `fn` with the given locale active (the i18n module holds one process-wide locale), then restores the previous one. */
function inLocale<T>(locale: string | undefined, fn: () => T): T {
  if (!locale || locale === activeLocale()) return fn();
  const before = activeLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

/** "11-23 14:02" from an ISO time. */
const when = (iso: string): string => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
const short = (sha: string): string => sha.slice(0, 7);
const oneLine = (text: string, max = 200): string => {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const refTail = (ref: string): string => ref.slice(ref.indexOf(":") + 1);
const itemName = (k: { repo: string; number: number }): string => `${k.repo}#${k.number}`;

/** A command as one short phrase ("fix 1, 3", "review and merge"): what a yes runs. */
export function commandText(c: Command): string {
  switch (c.word) {
    case "yes": return "yes";
    case "review": return c.investigate ? "investigate" : "review";
    case "merge": return c.fullReview ? "review and merge" : "merge";
    case "implement": return `${c.investigate ? "investigate and " : c.reviewFirst ? "review and " : ""}${c.thenMerge ? "implement and merge" : "implement"}`;
    case "plan": return c.reviewFirst ? `${c.investigate ? "investigate" : "review"} and plan${c.thenMerge ? " and merge" : ""}` : c.instructions ? `plan ${oneLine(c.instructions, 80)}` : "plan";
    case "fix": return c.parts ? `fix ${c.parts.join(", ")}` : "fix-up";
    case "drop": return `drop ${c.part}`;
    case "do": return `${c.form === "push" ? "do" : "ask"} ${oneLine(c.instructions, 80)}`;
    case "answer": return `answer: ${oneLine(c.instructions, 80)}`;
    case "ask-author": return c.words ? `ask author ${oneLine(c.words, 80)}` : "ask author";
    case "weight": return `weight ${c.weight}`;
    case "ignore": return `ignore ${c.target}`;
    case "after": return `after ${c.on.map(itemName).join(", ")}`;
    case "close": return c.reason?.as === "duplicate" ? `close as duplicate of ${itemName(c.reason.of)}` : c.reason ? `close as ${c.reason.as}` : "close";
    default: return c.word;
  }
}

export function commandsText(commands: Command[]): string {
  return commands.length ? commands.map(commandText).join(", then ") : "nothing";
}

/**
 * What a yes to the question does: carrying the PR for a refused push that offers it (Cause `cannot` `carry`), else its
 * recommendation. A refused push asked before the offer, with nothing recommended, may still carry (carryOnYes reads the
 * question's rule, not its flag), so its line says that rather than "nothing".
 */
export function yesText(question: Pick<Question, "recommendation" | "cause">): string {
  const cause = question.cause;
  if (cause.kind === "cannot" && cause.carry) return t("carry it to a pull request of AutoCraft's own");
  if (cause.kind === "cannot" && (cause.rule === "fork-workflows" || cause.rule === "cannot-push") && !question.recommendation.length) return t("carry it to a pull request of AutoCraft's own when the pull request can be carried, else nothing");
  return commandsText(question.recommendation);
}

/**
 * A state sentence, its headline and its public form. `line` names the state, its details and what ends it; `head` is its first
 * clause without the details (the runner, counts in parentheses, what ends the wait). `pub` is what public surfaces (Discord, the
 * GitHub status comment and merge check) show: no internal login (a Task Runner owner's or a sign-in wait's; a wait on the author or a reviewer names that public
 * GitHub login on purpose), Task Runner, slot, quota, login-refresh, offline, pod, volume, workspace
 * environment or infrastructure detail, no retry time, and nothing that changes at every check that settles. `head` and `pub` have no closing
 * punctuation: headline() and publicLine() add it.
 */
export type Said = { line: string; head: string; pub: string };

/**
 * A sentence as the cases below build it. `pub` left out takes the default where the sentence leaves this module: a wait's
 * generic form for its kind (WAIT_PUBLIC), so a wait shows its own words publicly only when it opts in; any other state its head.
 */
type Draft = { line: string; head: string; pub?: string };

const said = (line: string, head: string, pub?: string): Draft => (pub === undefined ? { line, head } : { line, head, pub });
/** The draft with its head as its public form: for a case whose head carries no internal detail. */
const shown = (d: Draft): Draft => ({ ...d, pub: d.head });

/**
 * The public form of each wait kind, for every case that does not opt in to its own. Every Task Runner, pod (pool, volume
 * provisioner, workspace environment) and infra wait reads only as waiting to start.
 */
const WAIT_PUBLIC: Record<Wait["kind"], () => string> = {
  ci: () => t("Waiting for CI"),
  runner: () => t("Waiting to start"),
  pod: () => t("Waiting to start"),
  infra: () => t("Waiting to start"),
  github: () => t("Waiting for GitHub"),
  author: () => t("Waiting for the author"),
  item: () => t("Waiting for another item"),
  access: () => t("Waiting for a sign-in"),
  paused: () => t("Paused"),
  backoff: () => t("Retrying after a failure"),
};

/** A pod or infra wait while the volume provisioner creates no volumes (src/build/volumes.ts): the named wait, never a failure. */
const volumesSaid = (provisioner: string): Draft =>
  said(t("Waiting for build volumes: the volume provisioner {provisioner} is not creating volumes; ends when it creates them again.", { provisioner }), t("Waiting for build volumes"));

/** A merge car as people name it: "car <place>" (1 lands first) and its integration PR once open; the car's own id is not shown. */
function carName(d: Extract<Wait, { kind: "ci" }>["detail"], capital = false): string {
  const name = d.car ? `car ${d.car.index}${d.car.pr ? ` (#${d.car.pr.number})` : ""}` : "the merge car";
  return capital ? name[0]!.toUpperCase() + name.slice(1) : name;
}

/** Free text inside a headline: up to its first `;`, without parenthesised asides. */
const plain = (s: string): string => s.split(";")[0]!.replace(/\s*\([^()]*\)/g, "");

const sentence = (clause: string): string => `${clause.trim().replace(/[.:,]+$/, "")}.`;

/** The headline as a sentence. */
export const headline = (s: Said): string => sentence(s.head);

/** The public form as a sentence: what Discord and GitHub show of the state. */
export const publicLine = (s: Said): string => sentence(s.pub);

/**
 * What a task is doing, as a phrase; `runner` is the login whose Task Runner has it. `held`: why the task's call waits for a Task
 * Runner to take it (view.ts heldCallOf), which the phrase says instead of naming the runner as running it. Publicly a held call
 * and a task no Task Runner has claimed read only as queued to start (the item's label is Working, so not as waiting), and a
 * running task as what it does, without the runner or why the call waits. An update task is never claimed by a Task Runner, so
 * it always reads as what it does.
 */
function taskPhrase(task: Task, runner: string | null, held: string | null): Said {
  if (held && task.kind !== "update") return { line: t("{why}; ends when a Task Runner takes the {task} task's call.", { why: held, task: task.kind }), head: plain(held), pub: t("Queued to start") };
  const what = (() => {
    switch (task.kind) {
      case "review":
        switch (task.scope) {
          case "delta": return t("Reviewing the new commits");
          case "final": return t("Making the final check before the merge");
          case "post-merge": return t("Reviewing the merged change");
          case "pre-merge": return t("Reviewing the PR before the merge");
          case "fix-check": return t("Checking AutoCraft's fix-up");
          case "issue": return t("Reviewing the issue");
          case "investigate": return t("Investigating the bug");
          default: return t("Reviewing the PR");
        }
      case "fix": return t("Fixing the planned parts");
      case "ci-fix": return t("Fixing the failing checks");
      case "conflict": return t("Resolving the conflict with the default branch");
      case "update": return t("Updating the branch");
      case "implement": return t("Implementing the issue");
      case "plan": return t("Writing the implementation plan");
      case "do": return task.scope === "read-only" ? t("Answering a question") : t("Making the requested change");
    }
  })();
  const who = task.kind === "update" ? t("run by AutoCraft") : runner ? t("on {login}'s Task Runner", { login: runner }) : t("waiting for a Task Runner to claim it");
  return { line: t("{what} ({who}); ends when the run finishes.", { what, who }), head: what, pub: task.kind !== "update" && !runner ? t("Queued to start") : what };
}

/** The state sentence of an item, its headline and its public form. */
export function stateSaid(row: ItemRow, o: { question: Question | null; task: Task | null; runner: string | null; held?: string | null; locale?: string }): Said {
  return inLocale(o.locale, () => {
    const d = stateDraft(row, o);
    return { line: d.line, head: d.head, pub: d.pub ?? d.head };
  });
}

/** The state sentence as a draft: a state other than a wait opts in to its head unless it says otherwise. */
function stateDraft(row: ItemRow, o: { question: Question | null; task: Task | null; runner: string | null; held?: string | null }): Draft {
  switch (row.state) {
    case "idle":
      return row.goal === null
        ? said(t("Not started; begins when a maintainer gives a command."), t("Not started"))
        : said(t("Done for now; the next step starts when a maintainer gives a command."), t("Done for now"));
    case "working":
      if (o.task) return taskPhrase(o.task, o.runner, o.held ?? null);
      if (row.mergeStarted) {
        const head = short(row.mergeStarted.head);
        return said(t("Merging at {head}; ends when GitHub reports the merge.", { head }), t("Merging at {head}", { head }));
      }
      return said(t("Working; ends when the current step finishes."), t("Working"));
    case "waiting":
      return row.wait ? waitSaid(row.wait) : said(t("Waiting; ends when its condition clears."), t("Waiting"));
    case "asking":
      return o.question ? questionSaid(o.question) : said(t("Needs an answer; ends when a maintainer answers."), t("Needs an answer"));
    case "parked":
      if (row.parked?.kind === "hold" && row.updateFirst?.why) return said(t("On hold: the work asked for after the update needs its merge, and {why}; ends with the next command.", { why: row.updateFirst.why }), t("On hold"));
      return row.parked?.kind === "backlog"
        ? said(t("In the backlog (put there by {login}); ends when a maintainer starts it.", { login: row.parked.by }), t("In the backlog"))
        : said(t("On hold (held by {login}); ends when a maintainer says resume.", { login: row.parked?.by ?? "a maintainer" }), t("On hold"));
    case "merged": {
      if (!o.task) return said(t("Merged."), t("Merged"));
      const doing = taskPhrase(o.task, o.runner, o.held ?? null);
      return said(t("Merged; {what}", { what: doing.line }), t("Merged"));
    }
    case "closed":
      return said(t("Closed."), t("Closed"));
  }
}

/** "Waiting for mira's Task Runner (offline since 11-23 14:02)". Names the thing and what ends it. */
export function waitLine(wait: Wait, locale?: string): string {
  return inLocale(locale, () => waitSaid(wait).line);
}

/** A PR in the merge queue: what the close rule waits for before a car takes it (CiWait `close`), when the train told it. */
function queueSaid(close: QueueWait | undefined): Draft {
  const head = t("Waiting in the landing queue for the next car");
  if (!close) return said(t("Waiting in the landing queue for the next car; ends when a car takes it."), head);
  if (close.kind === "unreadable") {
    const line = close.until
      ? t("Waiting in the landing queue: cars are built without it because {why}; AutoCraft reads its head again at {until}; a new head ends it.", { why: close.why, until: when(close.until) })
      : t("Waiting in the landing queue: cars are built without it because {why}; a new head or a new AutoCraft release ends it.", { why: close.why });
    return said(line, t("Waiting in the landing queue: its head could not be read"));
  }
  if (close.kind === "resolution") {
    return said(t("Waiting in the landing queue: its changes conflict with #{n}'s, whose conflict resolution comes first; ends when that resolution is in a car or its task ended, and its own is asked.", { n: close.behind }), t("Waiting in the landing queue for #{n}'s conflict resolution", { n: close.behind }));
  }
  const what = close.kind === "quiet" ? t("a quiet time after the last approval") : close.kind === "hold" ? t("the oldest PR's hold limit")
    : close.kind === "pace" ? t("the pace between cars") : close.kind === "value" ? t("enough PRs to be worth a car")
    : close.kind === "repin" ? t("the repin of the car ahead") : close.kind === "red" ? t("the failed car ahead to be resolved")
    : close.kind === "publish" ? t("cars to publish again: a new AutoCraft release, a move of the default branch or a newly queued PR") : t("a running car to finish");
  return close.until
    ? said(t("Waiting in the landing queue for the next car; it waits for {what}, until {until}; ends when a car takes it.", { what, until: when(close.until) }), head)
    : said(t("Waiting in the landing queue for the next car; it waits for {what}; ends when a car takes it.", { what }), head);
}

/** A wait's sentence; publicly a case shows its own words only when it opts in, else its kind's generic form (WAIT_PUBLIC). */
function waitSaid(wait: Wait): Said {
  const d = waitDraft(wait);
  return { line: d.line, head: d.head, pub: d.pub ?? WAIT_PUBLIC[wait.kind]() };
}

function waitDraft(wait: Wait): Draft {
  switch (wait.kind) {
    // CI on GitHub is public: every CI wait shows its head.
    case "ci": {
      const d = wait.detail;
      if (d.main) {
        const checks = d.main.checks.join(", ");
        return shown(d.main.checks.length
          ? said(t("Waiting for {checks} to pass on the default branch; ends when it is green there.", { checks }), t("Waiting for {checks} to pass on the default branch", { checks: plain(checks) }))
          : said(t("Waiting for the default branch's failing checks to pass; ends when it is green there."), t("Waiting for the default branch's failing checks to pass")));
      }
      if (d.batch !== undefined && d.held && d.until) {
        const until = when(d.until);
        // Publicly without the time, which moves at every retry.
        return said(t("{car} did not land ({reason}); it is tried again at {until}.", { car: carName(d, true), reason: oneLine(d.held, 160), until }), t("{car} is tried again at {until}", { car: carName(d, true), until }),
          t("{car} is tried again", { car: carName(d, true) }));
      }
      if (d.batch !== undefined && d.reruns && !wait.ref.startsWith("queue:")) {
        return shown(said(t("Rerunning the failed CI of {car}; ends when the rerun finishes.", { car: carName(d) }), t("Rerunning the failed CI of {car}", { car: carName(d) })));
      }
      const head = short(d.head);
      const subject = wait.ref.startsWith("queue:")
        ? queueSaid(d.close)
        : d.batch !== undefined
          ? d.total === 0
            ? said(t("Waiting for CI on {car} to report; ends when the checks settle.", { car: carName(d) }), t("Waiting for CI on {car} to report", { car: carName(d) }))
            : said(t("Waiting for CI on {car} ({running} of {total} checks running); ends when the checks settle.", { car: carName(d), running: d.running, total: d.total }), t("Waiting for CI on {car}", { car: carName(d) }))
          : d.build
            ? said(t("Waiting for AutoCraft's build and test of {head} (the repo has no CI); ends when it finishes or the head changes.", { head }), t("Waiting for AutoCraft's build and test of {head}", { head }))
            : d.stuck?.length
              ? said(t("Waiting for CI on {head}: {checks} stayed pending past the settle bound, so AutoCraft restarts the head's workflow runs; ends when they report or the head changes.", { head, checks: d.stuck.join(", ") }), t("Waiting for CI on {head}: {checks} stayed pending", { head, checks: plain(d.stuck.join(", ")) }))
            : d.spent
              ? said(t("Waiting for CI on {head} to report, with no run AutoCraft can restart there; ends when a check reports or the head changes.", { head }), t("Waiting for CI on {head} to report", { head }))
            : (d.total === 0 || d.reportBy) && d.restart
              ? said(t("Waiting for CI on {head} to report after AutoCraft restarted its runs; ends when a check reports or the head changes.", { head }), t("Waiting for CI on {head} to report after AutoCraft restarted its runs", { head }))
              : d.total === 0 || d.reportBy
                ? said(t("Waiting for CI on {head} to report; ends when the checks settle or the head changes.", { head }), t("Waiting for CI on {head} to report", { head }))
                : said(t("Waiting for CI on {head} ({running} of {total} checks running); ends when the checks settle or the head changes.", { head, running: d.running, total: d.total }), t("Waiting for CI on {head}", { head }));
      const settles = d.settleBy && !d.reportBy && !d.stuck?.length ? said(`${subject.line} ${t("At {until} AutoCraft goes on with the checks it has.", { until: when(d.settleBy) })}`, subject.head) : subject;
      return shown(d.reruns ? said(`${settles.line} ${t("Rerun {n}.", { n: d.reruns })}`, settles.head) : settles);
    }
    // Every runner, pod and infra wait keeps its kind's generic public form: no login, runner state, pool or layer.
    case "runner": {
      const d = wait.detail;
      const login = d.login ?? (wait.ref.startsWith("login:") ? refTail(wait.ref) : null);
      const ends = t("ends when a runner claims the {task} task.", { task: d.task });
      const theirs = login ? t("Waiting for {login}'s Task Runner", { login }) : "";
      const repo = wait.ref.startsWith("repo:") ? refTail(wait.ref) : null;
      // No why: a runner that may take the task has room, and the task waits for its claim.
      if (d.why === undefined) {
        if (login && d.shared) {
          const held = d.sharedAtLimit ? t("Queued for {login}'s Task Runner, as the shared Task Runners are at their Max calls at once; {ends}", { login, ends })
            : d.sharedHeld ? t("Queued for {login}'s Task Runner, as the shared Task Runners' free slots are held for tasks starting on them; {ends}", { login, ends })
              : t("Queued for {login}'s Task Runner, as the shared Task Runners have no free slot; {ends}", { login, ends });
          return said(held, t("Queued for {login}'s Task Runner", { login }));
        }
        if (login) return said(t("Queued for {login}'s Task Runner; {ends}", { login, ends }), t("Queued for {login}'s Task Runner", { login }));
        return repo
          ? said(t("Queued for a Task Runner opted in for {repo}; {ends}", { repo, ends }), t("Queued for a Task Runner opted in for {repo}", { repo }))
          : said(t("Queued for a Task Runner that has opted in; {ends}", { ends }), t("Queued for a Task Runner that has opted in"));
      }
      if (d.shared && login) {
        return said(d.sharedAtLimit
          ? t("Waiting for a shared Task Runner (Max calls at once reached) or {login}'s Task Runner; {ends}", { login, ends })
          : d.sharedHeld
            ? t("Waiting for a shared Task Runner (its free slots are held for tasks starting on it) or {login}'s Task Runner; {ends}", { login, ends })
            : t("Waiting for a shared Task Runner (all slots busy) or {login}'s Task Runner; {ends}", { login, ends }), t("Waiting for a shared Task Runner"));
      }
      if (d.why === "offline" && login)
        return said(t("Waiting for {login}'s Task Runner (offline{since}); {ends}", { login, since: d.offlineSince ? t(" since {at}", { at: when(d.offlineSince) }) : "", ends }), theirs);
      if (d.why === "quota-held" && login) return said(t("Waiting for {login}'s Task Runner (holding back for its usage reserve); {ends}", { login, ends }), theirs);
      if (d.why === "login-refresh" && login) return said(t("Waiting for {login}'s Task Runner (waiting for its login to refresh); {ends}", { login, ends }), theirs);
      if (d.why === "not-ready" && login) return said(t("Waiting for {login}'s Task Runner (not ready to take work); {ends}", { login, ends }), theirs);
      if (d.why === "busy" && login) return said(t("Waiting for {login}'s Task Runner (all slots busy); {ends}", { login, ends }), theirs);
      if (d.why === "at-limit" && login) return said(t("Waiting for {login}'s Task Runner (Max calls at once reached); {ends}", { login, ends }), theirs);
      if (d.why === "reserved" && login) return said(t("Waiting for {login}'s Task Runner (its free slots are held for tasks starting on it); {ends}", { login, ends }), theirs);
      if (d.why === "version" && login) return said(t("Waiting for {login}'s Task Runner (its Task Runner is too old for workspace sessions: update it); {ends}", { login, ends }), theirs);
      if (d.why === "no-model" && login) return said(t("Waiting for {login}'s Task Runner (it offers no model this task needs); {ends}", { login, ends }), theirs);
      if (d.why === "manual-only" && login) return said(t("Waiting for {login}'s Task Runner (set to manual only); it ends when they allow this task or another runner claims it.", { login }), theirs);
      if (d.why === "not-opted-in" || !login) {
        if (d.why === "busy" && repo) return said(t("Waiting for a Task Runner opted in for {repo} (all slots busy); {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }));
        if (d.why === "at-limit" && repo) return said(t("Waiting for a Task Runner opted in for {repo} (Max calls at once reached); {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }));
        if (d.why === "reserved" && repo) return said(t("Waiting for a Task Runner opted in for {repo} (its free slots are held for tasks starting on it); {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }));
        return repo
          ? said(t("Waiting for a Task Runner opted in for {repo}; {ends}", { repo, ends }), t("Waiting for a Task Runner opted in for {repo}", { repo }))
          : said(t("Waiting for a Task Runner that has opted in; {ends}", { ends }), t("Waiting for a Task Runner that has opted in"));
      }
      return said(t("Waiting for {login}'s Task Runner; {ends}", { login, ends }), theirs);
    }
    case "pod": {
      const repo = refTail(wait.ref);
      const env = wait.detail.unhealthy;
      if (wait.detail.volumes) return volumesSaid(wait.detail.volumes);
      if (env) return said(t("Waiting for the workspace environment {env}, whose health check fails; ends when it passes.", { env }), t("Waiting for the workspace environment {env}, whose health check fails", { env }));
      return said(t("Waiting for a {pool} pod for {repo}; ends when the pod is ready.", { pool: wait.detail.pool, repo }), t("Waiting for a {pool} pod for {repo}", { pool: wait.detail.pool, repo }));
    }
    // GitHub's own answers show publicly; AutoCraft's rate and write limits, its mirror and an upstream (which may be private) do not.
    case "github": {
      const d = wait.detail;
      switch (d.what) {
        case "mergeable": return shown(d.reason
          ? said(t("Waiting for GitHub to report whether the PR can merge ({reason}); ends when it does, read every minute.", { reason: oneLine(d.reason, 120) }), t("Waiting for GitHub to report whether the PR can merge"))
          : said(t("Waiting for GitHub to report whether the PR can merge; ends when it does."), t("Waiting for GitHub to report whether the PR can merge")));
        case "refused": {
          // `subject` is the contract request of core-v2-gf7: which call GitHub refused. Without it the line names no call.
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          switch ((d as { subject?: string }).subject) {
            case "merge": return shown(said(t("GitHub refused the merge{reason}; ends when that rule clears.", { reason }), t("GitHub refused the merge")));
            case "fork-runs": return shown(said(t("GitHub refused to approve the fork's CI runs{reason}; ends when the runs start or the head changes.", { reason }), t("GitHub refused to approve the fork's CI runs")));
            case "close": return shown(said(t("GitHub refused to close the issue{reason}; ends when the issue is closed.", { reason }), t("GitHub refused to close the issue")));
          }
          return shown(said(t("GitHub refused the request for this item{reason}; ends when that rule clears.", { reason }), t("GitHub refused the request for this item")));
        }
        case "rate-limit": return said(t("Waiting for GitHub's rate limit to reset; ends when requests are allowed again."), t("Waiting for GitHub's rate limit to reset"));
        case "budget": return said(t("Waiting for GitHub's write limit ({action}) to lift; ends when it does.", { action: wait.ref.startsWith("budget:") ? refTail(wait.ref) : "write" }), t("Waiting for GitHub's write limit to lift"));
        case "log": return shown(said(t("Waiting for GitHub to provide the CI log; ends when it is readable."), t("Waiting for GitHub to provide the CI log")));
        case "changes-requested": {
          const reviewer = d.reviewer ?? t("A reviewer");
          if (d.takeoverAt && d.proof) {
            const at = `${d.takeoverAt.slice(0, 10)} ${d.takeoverAt.slice(11, 16)} UTC`;
            // Publicly without the time, which moves at every retry.
            return said(t("The check of the changes {reviewer} requested could not run; it runs again at {at}, and AutoCraft dismisses the review once each one is proven. Ends sooner when they approve, the review is dismissed, or they send a command on the item.", { reviewer, at }),
              t("{reviewer} requested changes; AutoCraft checks for them again at {at}", { reviewer, at }),
              t("{reviewer} requested changes", { reviewer }));
          }
          if (d.takeoverAt) {
            const at = `${d.takeoverAt.slice(0, 10)} ${d.takeoverAt.slice(11, 16)} UTC`;
            return shown(said(t("{reviewer} requested changes; unless the author acts first, AutoCraft makes the requested changes at {at} and dismisses the review once each one is proven. Ends sooner when they approve, the review is dismissed, or they send a command on the item.", { reviewer, at }),
              t("{reviewer} requested changes; AutoCraft takes over at {at}", { reviewer, at })));
          }
          return shown(said(t("{reviewer} requested changes; ends when they approve, the review is dismissed, or they send a command on the item.", { reviewer }), t("{reviewer} requested changes", { reviewer })));
        }
        case "carry": {
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          return shown(said(t("AutoCraft cannot push to the author's fork{reason}: it opens a pull request of its own that keeps the author's commits, and closes this one; the work goes on there.", { reason }), t("Carried to a pull request of AutoCraft's own")));
        }
        case "mirror": {
          const reason = d.reason ? ` (${oneLine(d.reason.replaceAll(";", ","), 120)})` : "";
          return d.until
            ? said(t("Waiting for the mirror to catch up with GitHub{reason}; ends when the next sync arrives, or at {until} when a person is asked.", { reason, until: when(d.until) }), t("Waiting for the mirror to catch up with GitHub"))
            : said(t("Waiting for the mirror to catch up with GitHub{reason}; ends when the next sync arrives.", { reason }), t("Waiting for the mirror to catch up with GitHub"));
        }
        case "ci-read": {
          const head = d.head ? short(d.head) : t("the head");
          const headline = t("Waiting for AutoCraft to read the checks at {head} from GitHub", { head });
          return d.until
            ? said(t("Waiting for AutoCraft to read the checks at {head} from GitHub; ends when its CI read stores them (each pass reads heads with no reading first, up to {n} PRs per repo), or at {until} when a person is asked.", { head, n: CI_READ_PER_REPO, until: when(d.until) }), headline)
            : said(t("Waiting for AutoCraft to read the checks at {head} from GitHub; ends when its CI read stores them (each pass reads heads with no reading first, up to {n} PRs per repo).", { head, n: CI_READ_PER_REPO }), headline);
        }
        case "deps": return said(t("Waiting for the mirror to read the dependency pins of the head from GitHub; ends when they are read, or after {n} failed reads, when it goes on without them.", { n: DEPS_GIVE_UP_FAILS }), t("Waiting for the mirror to read the dependency pins of the head from GitHub"));
        case "dep-default": {
          const commit = d.pin?.commit.slice(0, 7) ?? "";
          const minutes = OFF_DEFAULT_RECHECK_MS / 60_000;
          if (d.hidden || !d.pin) return shown(said(t("Waiting for the pinned commit {commit} to reach an integration branch of a private repository; ends when it does (checked each time its default branch moves, and every {minutes} minutes).", { commit, minutes }), t("Waiting for {commit} to reach an integration branch of a private repository", { commit })));
          const repo = d.pin.repo;
          const where = d.branches?.length ? t("the default branch of {repo} or {branches}", { repo, branches: d.branches.join(", ") }) : t("the default branch of {repo}", { repo });
          if (d.unchecked) return shown(said(t("Waiting for the pinned commit {commit} to reach {where}: GitHub could not say whether it is there, so it is held as not there; ends when a later check finds it there, with ignore {repo}@{commit}, or with a question to the maintainers once the default branch of {repo} has moved {n} times without an answer.", { commit, repo, where, n: OFF_DEFAULT_MOVES }), t("Waiting for {commit} to reach {where} (could not be checked)", { commit, where })));
          return shown(said(t("Waiting for the pinned commit {commit} to reach {where}; ends when it does (checked each time the default branch moves, and every {minutes} minutes), when a pull request holding it merges, or with ignore {repo}@{commit}.", { commit, repo, where, minutes }), t("Waiting for {commit} to reach {where}", { commit, where })));
        }
        case "dep-check": {
          const commit = d.pin?.commit.slice(0, 7) ?? "";
          const repo = d.hidden || !d.pin ? t("a private repository") : d.pin.repo;
          return shown(said(t("Checking whether the pinned commit {commit} is on the default branch of {repo}; ends when GitHub answers, or after {n} failed tries, when it waits as if the commit were not there.", { commit, repo, n: DEPS_GIVE_UP_FAILS }), t("Checking whether {commit} is on {repo}'s default branch", { commit, repo })));
        }
        case "upstream": {
          const other = d.item ? itemName(d.item) : refTail(wait.ref);
          const reason = d.reason ? ` (${oneLine(d.reason, 120)})` : "";
          return d.branch
            ? said(t("Waiting for the merge of {other} to reach {branch}{reason}; ends when it does. GitHub is re-read every {minutes} minutes.", { other, branch: d.branch, reason, minutes: UPSTREAM_POLL_MS / 60_000 }), t("Waiting for the merge of {other} to reach {branch}", { other, branch: d.branch }))
            : said(t("Waiting for GitHub to report on the upstream PR {other}{reason}; ends when it is merged or closed. GitHub is re-read every {minutes} minutes.", { other, reason, minutes: UPSTREAM_POLL_MS / 60_000 }), t("Waiting for GitHub to report on the upstream PR {other}", { other }));
        }
      }
      return said(t("Waiting for GitHub; ends when the data arrives."), t("Waiting for GitHub"));
    }
    case "author": {
      const d = wait.detail;
      const login = refTail(wait.ref);
      const what = d.what === "push" ? t("a push") : d.what === "reply" ? t("a reply") : t("the PR to be marked ready for review");
      return shown(said(t("Waiting for {login} ({what}); ends when they push or comment.", { login, what }), t("Waiting for {login}", { login })));
    }
    // An item names another item only as its line does: a private repository's stays hidden.
    case "item": {
      const d = wait.detail;
      const other = d.hidden ? (d.why === "blocker" ? t("a private repository's item") : t("a private repository's PR")) : d.item ? itemName(d.item) : d.batch !== undefined ? t("batch {n}", { n: d.batch }) : refTail(wait.ref);
      switch (d.why) {
        case "implementation-pr": return shown(said(t("Waiting for the implementation PR {other}; ends when it merges or closes.", { other }), t("Waiting for the implementation PR {other}", { other })));
        case "blocker": return shown(said(t("Blocked by {other}; ends when it merges, closes or moves.", { other }), t("Blocked by {other}", { other })));
        case "upstream-pr": return shown(said(t("Waiting for the upstream PR {other}; ends when it merges or closes.", { other }), t("Waiting for the upstream PR {other}", { other })));
        case "update-line": return shown(said(t("Waiting for its turn in the update line behind {other}; ends when that update finishes.", { other }), t("Waiting for its turn in the update line behind {other}", { other })));
      }
      return shown(said(t("Waiting for {other}; ends when it merges, closes or moves.", { other }), t("Waiting for {other}", { other })));
    }
    // A sign-in names a login: publicly only the generic form.
    case "access": {
      const { login, write } = wait.detail;
      return said(t("Waiting for {login} to sign in so the {write} runs as them; ends when they sign in.", { login, write }), t("Waiting for {login} to sign in so the {write} runs as them", { login, write }));
    }
    // A daily limit, a breaker or the surge breaker is AutoCraft's own quota or safety switch: publicly only "Paused".
    case "paused": {
      if (wait.detail.by === "limit") {
        const action = refTail(wait.ref);
        return said(t("Paused by the daily {action} limit; ends at {until} or when the limit is raised.", { action, until: when((wait as { until: string }).until) }), t("Paused by the daily {action} limit", { action }));
      }
      if (wait.detail.by === "source-size") {
        // Publicly without the sizes and the setting, as a daily limit shows.
        const d = wait.detail;
        // The size rounds up, so a source a few KiB over a limit of whole MiB never reads as equal to it.
        const mib = (n: number) => String(Math.round((n / 1024 ** 2) * 10) / 10);
        const mibUp = (n: number) => String(Math.ceil((n / 1024 ** 2) * 10) / 10);
        // A lower bound (a build's unpack stopped at the limit) is not rounded up, and is not said as the size.
        const vars = { head: d.head.slice(0, 7), size: d.atLeast ? mib(d.bytes) : mibUp(d.bytes), limit: mib(d.limitBytes), setting: d.setting };
        const full = d.atLeast
          ? t("Paused by the source size limit: the source at {head} is more than {size} MiB (its full size was not measured), over the {limit} MiB limit (setting {setting}); ends when the limit is raised above {size} MiB or the head moves.", vars)
          : t("Paused by the source size limit: the source at {head} is {size} MiB, over the {limit} MiB limit (setting {setting}); ends when the limit is raised above it or the head moves.", vars);
        return said(full,
          t("Paused by the source size limit ({setting})", vars), t("Paused by the source size limit"));
      }
      if (wait.detail.by === "clone-incomplete") {
        // Publicly without the object ids: they are AutoCraft's own storage, as the setting of a size limit is.
        const d = wait.detail;
        const vars = { head: d.head.slice(0, 7), n: String(d.lacks), ids: d.missing.slice(0, 3).map((m) => m.slice(0, 12)).join(", ") + (d.lacks > 3 ? ", …" : "") };
        return said(t("Paused: AutoCraft's clone of the repo lacks {n} objects of {head} ({ids}) that a fresh fetch did not bring; ends when the head moves.", vars),
          t("Paused: AutoCraft's clone lacks objects of {head}", vars), t("Paused: AutoCraft's copy of the source is incomplete"));
      }
      if (wait.detail.by === "packages") {
        // Publicly without the image reference: it names AutoCraft's own registry, as the setting of a size limit is its own.
        const d = wait.detail;
        const vars = { toolchain: d.toolchain, image: d.image, packages: d.packages.join(", ") + (d.more ? ` (and ${d.more} more)` : "") };
        return said(t("Paused: the {toolchain} build image ({image}) lacks packages the repo's CI gate installs ({packages}), and build pods cannot install packages; ends when the toolchain's image changes.", vars),
          t("Paused: the {toolchain} build image lacks {packages}", vars), t("Paused: the build image lacks packages the repo's CI gate installs ({packages})", vars));
      }
      if (wait.detail.by === "dry-run") {
        const repo = refTail(wait.ref);
        return shown(said(t("Merges of {repo} run dry: AutoCraft records what it would merge and merges nothing; ends when a maintainer turns dry run off.", { repo }), t("Merges of {repo} run dry", { repo })));
      }
      if (wait.detail.by === "switch") {
        if (wait.ref === "switch:*") return shown(said(t("Automatic work is switched off everywhere; ends when an operator switches it on."), t("Automatic work is switched off everywhere")));
        const repo = refTail(wait.ref);
        return shown(said(t("Automatic work is switched off for {repo}; ends when a maintainer switches it on.", { repo }), t("Automatic work is switched off for {repo}", { repo })));
      }
      if (wait.detail.by === "breaker" && wait.ref.startsWith("breaker:merge:")) {
        const repo = wait.ref.slice("breaker:merge:".length);
        return said(t("Merges of {repo} are paused by a breaker; ends when a maintainer resumes the merges.", { repo }), t("Merges of {repo} are paused by a breaker", { repo }));
      }
      if (wait.detail.by === "breaker") {
        const step = refTail(wait.ref);
        return said(t("The {step} breaker is open; ends when a maintainer resumes it.", { step }), t("The {step} breaker is open", { step }));
      }
      return said(t("The outside-surge breaker is open; ends when an operator resumes it."), t("The outside-surge breaker is open"));
    }
    case "backoff": {
      const until = when(wait.until);
      // A retry time moves at every retry, so the public forms below leave it out.
      if ("merge" in wait.detail) return said(t("The merge is tried again at {until} ({reason}).", { until, reason: wait.detail.merge }), t("The merge is tried again at {until}", { until }), t("The merge is tried again"));
      // Publicly without the error, which can name infrastructure.
      const unreadSaid = (u: { head: string; error: string }): Draft => {
        const head = u.head.slice(0, 7), reason = oneLine(u.error, 160);
        return said(t("The diff at {head} could not be read: {reason}; tried again at {until}.", { head, reason, until }), t("The diff at {head} could not be read: {reason}", { head, reason }), t("The diff at {head} could not be read", { head }));
      };
      if ("diff" in wait.detail) return unreadSaid(wait.detail.diff);
      if ("ci" in wait.detail) return said(t("AutoCraft CI could not run: {reason}; it runs again at {until}.", { until, reason: wait.detail.ci }), t("AutoCraft CI could not run; it runs again at {until}", { until }), t("AutoCraft CI could not run"));
      if (wait.detail.unread) return unreadSaid(wait.detail.unread);
      // Publicly without the layer.
      const layer = wait.detail.layer ? t(" in the {layer} layer", { layer: wait.detail.layer }) : "";
      return said(t("Retrying after a failure{layer}; ends at {until}.", { layer, until }), t("Retrying after a failure{layer}", { layer }));
    }
    case "infra": {
      if (wait.detail.volumes) return volumesSaid(wait.detail.volumes);
      const layer = wait.detail.layer;
      const error = wait.detail.error ? ` (${oneLine(wait.detail.error, 120)})` : "";
      const brief = t("Waiting for the {layer} layer", { layer });
      const until = wait.detail.until;
      switch (wait.detail.ends) {
        case "check":
          return said(until
            ? t("Waiting for the {layer} layer{error}; ends when it answers again, not before {until}.", { layer, error, until: when(until) })
            : t("Waiting for the {layer} layer{error}; ends when it answers again.", { layer, error }), brief);
        case "deploy":
          return said(t("Waiting for the {layer} layer{error}; ends when new code is deployed.", { layer, error }), brief);
        case "time":
          if (until) return said(t("Waiting for the {layer} layer{error}; ends at {until}, when the task is tried again.", { layer, error, until: when(until) }), brief);
      }
      return said(t("Waiting for the {layer} layer{error}; ends when its health check passes (checked hourly).", { layer, error }), brief);
    }
  }
}

function cannotWhy(rule: string | null): string {
  switch (rule) {
    case "human-review": return t("A person must review this on GitHub");
    case "repin-failed": return t("The landing queue could not repin its dependency");
    case "protected-file": return t("The fix needs a protected file only a person can change");
    case "approver-access": return t("The approver no longer has access");
    case "base-not-default": return t("The PR's base is not the default branch");
    case "cannot-push": case "fork-workflows": return t("AutoCraft cannot push to the PR's branch");
    case "ci-silent": return t("No check ran at this head");
    case "ci-stuck": return t("A check at this head stays pending");
    case "ci-unrun": return t("AutoCraft CI could not run at this head");
    case "ci-undiagnosed": return t("A failing check has no readable log");
    case "ci-unread": return t("The checks at this head could not be read");
    case "diff-unread": return t("The diff at this head could not be read");
    case "infra-repeats": return t("Its runs keep ending on infrastructure failures");
    case "package-sources": return t("The repository's packages come from sources AutoCraft does not fetch from");
    case "base-unbuildable": return t("The merge queue's base cannot be built in AutoCraft");
    case "lint-timeout": return t("Its lint keeps hitting its time limit");
    case "stale-lock": return t("Its Cargo.lock is missing or does not match its manifests");
    default: return t("Only a person can do the next step");
  }
}

export function questionLine(question: Question, locale?: string): string {
  return inLocale(locale, () => questionSaid(question).line);
}

function questionSaid(question: Question): Draft {
  const yes = yesText(question);
  const ends = t("ends when a maintainer answers.");
  const text = oneLine(question.text);
  const head = { text: plain(text), yes: plain(yes) };
  switch (question.kind) {
    case "recommendation":
      return said(t("Recommends {yes}: reply yes to run it, or say what to do instead; {ends}", { yes, ends }), t("Recommends {yes}: reply yes to run it, or say what to do instead", { yes: head.yes }));
    case "decision":
      return said(t("Needs a decision: {text} Recommended: {yes}; {ends}", { text, yes, ends }), t("Needs a decision: {text} Recommended: {yes}", head));
    case "author-work":
      return said(t("The author's new commits need a decision: {text} Recommended: {yes}; {ends}", { text, yes, ends }), t("The author's new commits need a decision: {text} Recommended: {yes}", head));
    case "failed-twice": {
      const task = question.cause.kind === "failed-twice" ? question.cause.task : "step";
      return said(t("The {task} step failed twice at this head: {text} Recommended: {yes}; {ends}", { task, text, yes, ends }), t("The {task} step failed twice at this head: {text} Recommended: {yes}", { task, ...head }));
    }
    case "cannot": {
      const why = cannotWhy(question.cause.kind === "cannot" ? question.cause.rule : null);
      return said(t("{why}: {text} Recommended: {yes}; {ends}", { why, text, yes, ends }), t("{why}: {text} Recommended: {yes}", { why, ...head }));
    }
  }
}

/** Whether a wait is past its bound (WAIT_TABLE.delayedAfter). */
export function delayed(wait: Wait, now: string, ciMedianMs: number | null): boolean {
  const bound = delayedAfter(wait);
  if (bound === null || bound === "follows-item") return false;
  const nowMs = Date.parse(now);
  if (bound === "until") {
    const at = "until" in wait ? wait.until : wait.kind === "github" ? wait.detail.until : undefined;
    const until = typeof at === "string" ? Date.parse(at) : NaN;
    return Number.isFinite(until) && nowMs >= until;
  }
  const elapsed = nowMs - Date.parse(wait.since);
  if (bound === "ci-median-x2") return ciMedianMs !== null && elapsed > 2 * ciMedianMs;
  return elapsed >= bound;
}
