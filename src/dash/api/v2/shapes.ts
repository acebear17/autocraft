// Response shapes of the dashboard API on the new core (design 8.3). Every state field comes from `view()` (src/item/view.ts), so
// "why isn't this moving" is `line` on every page. Pages that showed jobs, lanes and plans read `tasks` and `task_runs`.
// Types only; the web app (T2.11) reads this file. It imports contract types and nothing from the old core.
import type { Command, RequestResult } from "../../../commands/contract.ts";
import type { EventKind, Goal, ItemKey, ItemKind, Part, QuestionKind, QuestionOption, State, Talk, Via, View, ViewInvestigation, ViewLabel, ViewPlan, WaitKind } from "../../../item/contract.ts";
import type { InfraLayer, Outcome, TaskKind, TaskState } from "../../../task/contract.ts";
import type { Rates } from "../../../../web/src/api/types.ts";
import type { CarFeedEntry, CarWait } from "../../../merge/car-feed.ts";
import type { CarLanding, NextCarLanding } from "../../../merge/landing.ts";

/** The state fields every surface shows, copied from `View`. */
export type StateFields = Pick<View, "label" | "line" | "delayed" | "state" | "goal" | "fullReview" | "weight" | "people" | "queue" | "task">;

/**
 * A person's question as the pages draw it; `yesLine` is the sentence of what a yes runs. `planFeedback`: the open question of a
 * plan (View `question.planFeedback`): text that is no command changes the plan at once, and no Task Runner reads it.
 */
export type QuestionShape = { id: number; askedAt: string; kind: QuestionKind; text: string; yesRuns: Command[]; yesLine: string; options: QuestionOption[]; planFeedback?: true };

/** The mirror's facts about the item that the core row does not hold. */
export type ItemFacts = { title: string; author: string | null; url: string | null; githubState: string; draft: boolean; createdAt: string | null; updatedAt: string | null };

// ---- Items (list) ----------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/items?label=&repo=&kind=&mine=1&q=&cursor=&limit=` */
export type ItemsQuery = {
  label?: ViewLabel; repo?: string; kind?: ItemKind; /** Items where the caller started, approved or has an open question. */ mine?: boolean;
  /**
   * The search (src/core/item-query.ts): qualifiers such as `is:pr label:bug sort:created` filter and sort, the other words match
   * titles. With item references in it (repo#n, owner/repo#n, GitHub links) the list is those items, its qualifiers still applied.
   */
  q?: string;
  cursor?: string; limit?: number;
};

/** The facts a list row shows beside its title. `team` is true for an author on the repo's team; `asksYou` for an open question in the reader's inbox; `waitsForRunner` when the item's live work waits because no Task Runner can take it. A quiet row's `labels` and `linked` are empty. */
export type RowFacts = {
  priority: string | null; size: string | null; ci: "green" | "red" | "pending" | null; comments: number; reactions: number; discord: number;
  linked: number | null; labels: string[]; team: boolean; asksYou: boolean; waitsForRunner: boolean; duplicate: boolean;
};

/**
 * One row. A quiet pull request is veiled for a reader without internals: only `item`, `kind` and `label` say anything (the
 * line is the label, every other field blank).
 */
export type ItemsRow = ItemFacts & StateFields & RowFacts & {
  item: ItemKey; kind: ItemKind; question: QuestionShape | null; /** The mirror head of a pull request, to send back as `head` of a request; null for an issue. */ head: string | null;
};
export type ItemsResponse = {
  rows: ItemsRow[];
  /** The count of tracked items per label. */
  counts: Record<ViewLabel, number>;
  /** The count of items per quick view and common search, by preset id (QUICK_VIEWS, COMMON_SEARCHES). */
  presets: Record<string, number>;
  /** The terms of `q` that were not applied: unknown qualifiers, and the ones the reader may not use. */
  unknown: string[];
  /** The repos the reader sees, for the Repository filter. */
  repos: string[];
  /** Pass as `cursor` for the next page; null on the last. */
  next: string | null;
};

// ---- Item (one) ------------------------------------------------------------------------------------------------------------------

export type ItemRunShape = {
  id: number; try: number; runner: string | null; claimedAt: string; endedAt: string | null;
  /**
   * "outcome", "infra", "stopped" (the session was stopped at its progress limits), "fault" (AutoCraft's own fault), "unread"
   * (the PR's diff could not be read), "source-size" (the source is over the repo's size limit), "clone-incomplete" (AutoCraft's
   * clone lacks objects of the seed's commit, and a repair did not bring them), "packages-missing" (the toolchain image of a gate
   * build lacks packages the repo's CI gate installs) or "cancelled" (the task was cancelled while the run ran) once ended.
   */
  end: "outcome" | "infra" | "stopped" | "fault" | "unread" | "source-size" | "clone-incomplete" | "packages-missing" | "cancelled" | null; outcome: Outcome | null; layer: InfraLayer | null;
  /** `cost`: what its turns reported, in USD; `costUnreported`: its turns that reported no cost (absent: none), shown as not reported, never as $0. */
  turns: number; cost: number; costUnreported?: number;
  /** Staff only: the failure reason or infra error text. */
  error: string | null;
};
export type ItemTaskShape = {
  id: number; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; outcome: Outcome | null;
  requestedBy: string | null; createdAt: string; endedAt: string | null; tries: number; infraFailures: number; notBefore: string | null;
  /** The task's result summary; staff only. */
  summary: string | null;
  /** Staff only: a person's words for a do task. */
  instruction: string | null;
  /** Staff only: the owner statements a review says the change goes against, each with its reason. */
  conflicts: { statement: string; reason: string }[];
  runs: ItemRunShape[];
};
export type ItemQuestionShape = QuestionShape & { state: "open" | "answered" | "withdrawn"; answeredBy: string | null; answerText: string | null; withdrawnWhy: string | null };

/**
 * `GET /api/v2/items/:repo/:n`: the item's state, its open question and what the reader may do. Its log (tasks, runs, questions,
 * history) is `GET /api/v2/items/:repo/:n/events`. A quiet pull request is veiled for a reader without internals, as a row is.
 */
export type ItemResponse = ItemFacts & StateFields & {
  item: ItemKey;
  /** A pull request's head now; send it back as `head` with a request so the start accepts the head the page showed. */
  head: string | null;
  kind: ItemKind;
  question: QuestionShape | null;
  parts: Part[];
  link: ItemKey | null;
  /** An issue's newest plan (View.plan); null when it has none or is veiled. */
  plan: ViewPlan | null;
  /** A started issue whose plan waits for implement or for changes to it (View.planned). */
  planned: boolean;
  /** An issue's newest investigation of its bug (View.investigation); null when it has none or is veiled. */
  investigation: ViewInvestigation | null;
  /**
   * A pull request's downstream consumers that its newest full review found the change breaks, with their uses (View.breaks); those
   * the reader cannot see are left out, and it is empty when there are none or the item is veiled.
   */
  breaks: { consumer: string; uses: number }[];
  /** The reader may answer and command in this repo. */
  canAct: boolean;
  /** For a reader who may act: whether a model can read what they write here now (own, opted-in, busy, none), and whether a change can run. */
  talk: Talk | null;
  /** The items the duplicate check found to be duplicates of this one, the one kept as the main item first; empty when veiled. */
  duplicates: ItemDuplicate[];
  /** The outside-author budget holds the item: its author is over the daily limit or it came in during a surge, and no operator released it. */
  heldOutside: boolean;
  /**
   * What the item's work waits on now (View.wait): the waiting task's place in its resource's queue, a build task no environment takes
   * and why (no place), or, for a running task, what runs for it (a model call, a build task) or that nothing live does. `text` the
   * line, `order` the dispatcher's order key for staff (null for other readers, and empty when the line has no order). Null when
   * nothing it waits for has a queue and no run's activity is known, or the item is veiled.
   */
  wait: { text: string; order: string | null } | null;
  /** Staff only, for an item with a queued model task: for each Task Runner login its route considers, whether it takes the task now and why not. */
  runners?: ItemRunnerReason[];
};

/**
 * One Task Runner login's answer for a queued task of the item (src/runner/core-route.ts runnerReasons): `place` where it stands in
 * the task's route, `takes` whether routing binds the task to it now, `why` the reason code when not, `text` the whole answer in
 * one line with the numbers its room comes from.
 */
export type ItemRunnerReason = {
  task: number; kind: TaskKind; since: string; login: string; place: "shared" | "interactive" | "asker" | "approver" | "starter" | "own";
  takes: boolean; why: string | null; text: string;
};

/** A duplicate of an item; `main`: the duplicate check keeps it as the main item of the pair. */
export type ItemDuplicate = { item: ItemKey; kind: ItemKind; title: string; state: "open" | "closed" | "merged"; draft: boolean; main: boolean };

// ---- Item events and chat log -----------------------------------------------------------------------------------------------

/** Who an entry is from, for the Events filter: a person's words, AutoCraft's work and writes, GitHub, or bookkeeping (folded). */
export type EventGroup = "people" | "autocraft" | "github" | "bookkeeping";

/** One try of a task as the Events view unfolds it. */
export type EventRunShape = ItemRunShape & {
  /** The model the run's last call went to; null for a harness run. */
  model: string | null;
  /** From claim to end; null while it runs. */
  durationMs: number | null;
  /** Staff only: the agent run of the try's latest model call, whose transcript (live while it runs) is at `/agents/<id>/transcript`. */
  agentRun: number | null;
  /** Staff only, while the try runs: the Task Runner's latest progress line of that call. */
  progress: string | null;
  /** While the try runs: its workspace is installing the dependencies (`packages`, also beside the model call) or being made or seeded (`workspace`). */
  preparing: "packages" | "workspace" | null;
  /** While the try runs: the tool calls its session has made in the workspace so far; `turns` counts only finished model turns. */
  toolCalls?: number;
};

export type EventTaskShape = {
  id: number; kind: TaskKind; scope: string | null; state: TaskState; outcome: Outcome | null; requestedBy: string | null; requestedVia: Via | null;
  endedAt: string | null;
  /** Staff only: the task's result summary. */
  summary: string | null;
  /** Staff only: AutoCraft's reply, for a task that replied. */
  reply: string | null;
};

/**
 * One entry of an item's log. `line` is the sentence people read (English, as `item_events.line`); `cost` is what the entry's runs
 * reported they spent, null for none; `costUnreported`: the turns of its runs that reported no cost (absent: none). `id` is unique across sources: `e<n>` history line, `t<n>` task, `q<n>` question,
 * `w<n>` GitHub write, `c<id>` GitHub comment or review, `a<id>` GitHub timeline event.
 */
export type ItemEntry = { id: string; at: string; group: EventGroup; actor: string | null; line: string; cost: number | null; costUnreported?: number } & (
  /** A person's command, answer, message or note: their words on the surface they used, and AutoCraft's confirmation line, refusal or reply. */
  | {
    kind: "said"; via: Via | null; text: string; reply: string; /** The question it answered. */ answers: number | null;
    /** The event key, which a request's result names as `said`. */
    key: string | null;
    /** A message a model reads after the request returned, whose reply (then `reply`) has not come yet. */
    waiting: boolean;
    /** A note (`@login …`): the people it names; nothing runs. Null for commands, answers and messages. */
    to: string[] | null;
    /** Work it asked for waits for a Task Runner, and the reader may withdraw it (the sender, or an operator). */
    withdrawable?: true;
    /** Who withdrew it. */
    withdrawnBy?: string;
  }
  /** Any other history line of the core. */
  | { kind: "event"; event: EventKind; via: Via | null }
  | { kind: "task"; task: EventTaskShape; runs: EventRunShape[] }
  /** A question AutoCraft asked; the answer is its own `said` entry. */
  | { kind: "question"; question: ItemQuestionShape }
  /**
   * A write AutoCraft made on GitHub and who it was made as: `person` as the login `as`, `app` as the GitHub App, `box` as the
   * instance's own account. `error`: staff only.
   */
  | { kind: "write"; action: string; identity: "person" | "app" | "box"; as: string | null; state: "started" | "done" | "failed"; url: string | null; error: string | null }
  /** A comment, review, label change or force push on GitHub, from the mirror. `review`: a review's verdict. */
  | { kind: "github"; what: string; review: string | null; url: string | null }
);

/** `GET /api/v2/items/:repo/:n/events?before=&limit=`: the item's log, oldest first. Empty for a reader who may not see the item's text. */
export type ItemEventsResponse = {
  item: ItemKey;
  entries: ItemEntry[];
  /** Pass as `before` to read the entries before these; null when there are none. */
  older: string | null;
  /** What every run of the item reported it cost; `costUnreported`: their turns that reported no cost (absent: none). */
  cost: number;
  costUnreported?: number;
};

// ---- Home --------------------------------------------------------------------------------------------------------------------------

/** `GET /api/v2/home`: what needs the caller, what is stuck, and the work in flight. */
export type HomeResponse = {
  counts: Record<ViewLabel, number>;
  /** Open questions in the caller's inbox, oldest first. */
  inbox: (ItemFacts & StateFields & { item: ItemKey; question: QuestionShape })[];
  /** Notes written to the caller that they have not read (opening the item reads them), oldest first. */
  notes: (ItemFacts & StateFields & { item: ItemKey; note: { from: string; text: string; at: string } })[];
  /** Waiting items past their wait's bound, oldest wait first. */
  delayed: (ItemFacts & StateFields & { item: ItemKey })[];
  /** Per tracked repo: the queue length, what is queued and running. */
  repos: { repo: string; queued: number; working: number; asking: number; waiting: number }[];
  /** Runs now: who runs what. */
  running: { taskId: number; item: ItemKey; kind: TaskKind; runner: string | null; since: string }[];
  /** Logins with runs on their Task Runners now, with the number of runs; read by pages of the release before `runnerCount`, which the next release drops. */
  runners: { login: string; runs: number }[];
  /** The connected Task Runners (live credentials with a fresh status, each of a person's counted) and the runs on Task Runners now; absent from servers of before it. */
  runnerCount?: { connected: number; runs: number };
};

// ---- Queue --------------------------------------------------------------------------------------------------------------------------

export type QueueEntryShape = ItemFacts & {
  item: ItemKey; place: number;
  /** The login the merge runs as; null: the app identity. */
  approver: string | null;
  weight: number; head: string;
  /** The car the entry is in, when it is in one. */
  batch: number | null;
  redMain: boolean;
  /** Why it rides in a car of its own on top of the train (src/merge/train/risk.ts), one line each; empty: it does not. */
  alone: string[];
  line: string; label: ViewLabel; delayed: boolean;
  /** Staff only: why the last merge call was refused. */
  refused: string | null;
};
/**
 * A car of a repo's merge train, bottom first: car `index` of `of`, its integration PR once open, its members in build order, and
 * about how many minutes of CI it has left (rounded up to 5; null before its CI started). `phase`: building, running (CI runs),
 * green (it lands next), failed (`failedJob` failed), culprit (failed, and the train asks which PR caused it). `ciEndsAt`: when its
 * CI is expected to end; null before its CI started.
 */
export type QueueCarShape = {
  id: number; index: number; of: number; state: string; phase: "building" | "running" | "green" | "failed" | "culprit" | "fixing";
  pr: number | null; prUrl: string | null; members: number[]; minutesLeft: number | null; ciEndsAt: string | null; failedJob: string | null;
  /** When the car was made, and when its CI started (null before). */
  openedAt: string; ciStartedAt: string | null;
  /** The checks on its tip, required ones first, then the others, optional ones last. */
  checks: QueueCheckShape[];
  /** What it waits on now, from its phase and checks (never a stored note), and the same in English for the CLI and MCP. */
  wait: CarWait; waitText: string;
  /** Its timeline, oldest first. A PR the viewer may not see is left out. */
  feed: CarFeedEntry[];
  /** When it is expected to land (src/merge/landing.ts); null: it is red and does not land as it is. */
  lands: CarLanding | null;
  /** Why it rides alone: its one PR was risky when it was packed; null: not so (or its PR is veiled). */
  alone: string | null;
};
/**
 * A check or status on a car's tip. `state`: pending (not started, or waiting for approval), running, passed, failed (also cancelled
 * and timed out) or skipped. `role`: the rules require it, the repo marks it optional, or neither. `url`: its log or details; the
 * train's own CI links to its log page.
 */
export type QueueCheckShape = {
  name: string; role: "required" | "optional" | "other"; state: "pending" | "running" | "passed" | "failed" | "skipped";
  startedAt: string | null; completedAt: string | null; url: string | null;
};
/**
 * What the queued PRs in no car wait for before the next car starts: `now` (the next pass starts it), `quiet` (approvals still
 * arrive) or `hold` (the oldest PR's hold limit) until `until`, `pace` (time between car starts) until `until`, `value` (stacking on
 * the running cars does not pay yet), `slots` (every CI run in use).
 */
export type QueueWaitShape = { kind: "now" | "quiet" | "hold" | "pace" | "value" | "slots" | "repin" | "red" | "publish"; until: string | null };
/** A PR ejected from a car in the last day, with the one-line reason. */
export type QueueEjectedShape = { item: ItemKey; title: string; at: string; reason: string | null };
/** A car that landed: its integration PR, its members and when the default branch moved to its tip. */
export type QueueLandedShape = { id: number; pr: number | null; prUrl: string | null; members: { item: ItemKey; title: string }[]; at: string; feed: CarFeedEntry[] };
/**
 * `GET /api/v2/queue?repo=`: each tracked repo's merge order, its cars, what the PRs in no car wait for (null: none waits), the PRs
 * ejected in the last day and the last landed cars. A repo with nothing queued comes with every list empty.
 */
export type QueueResponse = {
  repos: {
    repo: string; entries: QueueEntryShape[]; cars: QueueCarShape[]; wait: QueueWaitShape | null;
    /** When the next car of the PRs in no car leaves and lands; null when none waits. */
    next: NextCarLanding | null;
    ejected: QueueEjectedShape[]; landed: QueueLandedShape[];
  }[];
};

// ---- Agents (the Work queue) ---------------------------------------------------------------------------------------------------

export type AgentTask = {
  id: number; item: ItemKey; kind: TaskKind; scope: string | null; pushes: boolean; state: TaskState; title: string | null;
  requestedBy: string | null; createdAt: string; notBefore: string | null; runner: string | null; claimedAt: string | null; turns: number; cost: number;
  /** The newest run's turns that reported no cost (absent: none). */
  costUnreported?: number;
  /** How the newest run or task ended; null while live. */
  outcome: Outcome | null; layer: InfraLayer | null; endedAt: string | null;
};
/** `GET /api/v2/agents`: queued and running tasks, then the newest ended ones. */
export type AgentsResponse = { queued: AgentTask[]; running: AgentTask[]; recent: AgentTask[]; byRunner: { login: string; running: number; cost24h: number; /** Turns of the last 24 h that reported no cost (absent: none). */ costUnreported24h?: number }[] };

// ---- Requests ----------------------------------------------------------------------------------------------------------------------

/**
 * `POST /api/v2/request`: the text a person typed (an answer, a command, free words) for the selected items; request() reads it as on
 * every surface. `head` is the head of the pull request the page showed, `questionId` the question it showed.
 */
export type RequestBody = { items: ItemKey[]; text: string; head?: string; questionId?: number };
export type RequestReply = { result: RequestResult; /** The item's view after the request, when the request named one item. */ item: ItemResponse | null };

/**
 * `POST /api/v2/items/:repo/:n/withdraw` with `{ key }`, the `said` entry's key: the sender (or an operator) withdraws a message
 * whose work waits for a Task Runner. `line` says what was cancelled; a refusal (work already running) is a 409 with its reason.
 */
export type WithdrawReply = { line: string; item: ItemResponse | null };

/** `GET /api/v2/enabled`: whether the new core is on (setting core_v2); the web shows the v2 pages only then. */
export type V2Enabled = { on: boolean };

export type { State, Goal };

// ---- Stats ---------------------------------------------------------------------------------------------------------------------------

/** One task kind's tasks of the last 7 days: how many ended, and how. `infraFailures` counts the tries lost to infrastructure. */
export type StatsTaskKind = { kind: TaskKind; done: number; pushed: number; replied: number; nothing: number; needsDecision: number; failed: number; cancelled: number; infraFailures: number };
/** `GET /api/v2/stats`: the work of the last 7 days over the repos the reader sees. The item numbers of the Stats page are in `GET /api/progress`. */
export type StatsResponse = { now: string; days: number; kinds: StatsTaskKind[]; queued: number; running: number; /** Staff only: the reported cost of the runs; null for other readers. */ cost: number | null; /** Staff only: their turns that reported no cost (absent: none). */ costUnreported?: number };

/**
 * `GET /api/v2/stats/headline?days=7|30`: the period's UTC days from `from`, today last, over the repos the reader sees. `perDay`: PRs
 * merged each day, by AutoCraft (a person started or approved it) and by others. `reviewed`: PRs with a review task that ended in the
 * period; `implemented`: issues whose implement task pushed in the period; `backlog`: open items now; `backlogChange`: items created
 * minus items closed in the period.
 */
export type HeadlineResponse = {
  now: string; days: number; from: string; perDay: { day: string; ours: number; others: number }[];
  merged: number; mergedOurs: number; reviewed: number; implemented: number; backlog: number; backlogChange: number;
};

/** Calls, tokens and reported spend in USD of a group of model calls; `unpriced` counts the calls that reported no cost. */
export type SpendTotals = { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; usd: number; unpriced: number };
/** One UTC day's spend, with each model's and each step's share (those with spend only, most first). */
export type SpendDay = { day: string; usd: number; calls: number; models: { model: string; usd: number }[]; steps: { step: string; usd: number }[] };
/**
 * `GET /api/v2/stats/cost?days=7|30|90`, operators and maintainers: the model calls that ended since `from` (the start of the UTC day
 * `days - 1` days ago) over the repos the reader sees, per day (split by model and by step), model, step and repo, most spend first.
 * `repo` is null for calls without items.
 */
export type CostResponse = {
  now: string; days: number; from: string; total: SpendTotals; perDay: SpendDay[];
  models: ({ model: string } & SpendTotals)[]; steps: ({ step: string; title: string } & SpendTotals)[]; repos: ({ repo: string | null } & SpendTotals)[];
};
/** `GET /api/v2/stats/rates?window=24h|7d`: model calls per step per UTC hour or day; steps with no call are left out. */
export type RatesResponse = Rates;

// ---- GitHub side of an item ------------------------------------------------------------------------------------------------------

export type GithubComment = { id: string; kind: string | null; author: string | null; at: string | null; body: string; /** A review's verdict. */ reviewState: string | null };
/** `GET /api/v2/items/:repo/:n/github`: the item's text and conversation as GitHub shows them, from the mirror. Empty text for a reader who may not see the item's text. */
export type ItemGithubResponse = { item: ItemKey; url: string | null; author: string | null; body: string; /** The mirror's CI summary of the head; pull requests only. */ ci: string | null; /** The path of the head's AutoCraft CI log, in a public repo whose CI AutoCraft runs. */ ciLog: string | null; comments: GithubComment[] };

// ---- Overview ------------------------------------------------------------------------------------------------------------------

/**
 * A count and the dashboard list behind it: `link` is a page path with its query (`/items?q=wait%3Aci`), null when no list shows
 * exactly these.
 */
export type OverviewCount = { n: number; link: string | null };
/** The oldest item of a group and since when it is there. */
export type OverviewOldest = { item: ItemKey; since: string } | null;
/** Call slots: reported now (`total`, `busy`) and the average in use over the last hour and day, from the runner model calls in each window. */
export type OverviewSlots = { total: number; busy: number; avg1h: number; avg24h: number };
/** A wait kind of item_state (src/item/contract.ts). */
export type OverviewWaitKind = WaitKind;
/** Why a train rebuild superseded a car (src/data/merge/types.ts RebuildReason); `other`: no reason stored (cars superseded before it was; cars that did not land and cut-over cars are not counted). */
export type OverviewRebuildReason = "outside" | "left" | "ejected" | "silent" | "below" | "other";

/** One piece of a monitor finding's evidence: its stable id, time and line, the item it is about and its dashboard page (null: none). */
export type MonitorEvidence = { id: string; at: string; note: string; ref: ItemKey | null; link: string | null };
/**
 * One current problem (src/eval/monitor.ts): a detector's group with its rule. `impact` ranks it: the items it blocks (at least 1)
 * times its age in hours. `blocked` lists at most 50 of the `blockedCount` items; `firstSeen` is its oldest evidence, from which
 * the age counts; `lastSeen` its newest evidence; `count` its pieces of evidence, of which the newest 10 are
 * in `evidence`. `folded`: the findings it causes (items behind a stalled car, asks after a failing step), folded under it.
 * `outside`, on a folded finding only: the items it blocks that the finding it is folded under (the top one) does not, at most 50 of `count`.
 */
export type MonitorFinding = {
  key: string; detector: string; rule: string; summary: string; impact: number; blocked: ItemKey[]; blockedCount: number; ageMs: number;
  firstSeen: string; lastSeen: string; count: number; evidence: MonitorEvidence[]; link: string | null; folded: MonitorFinding[];
  outside?: { items: ItemKey[]; count: number };
};
/** A read of the monitor that failed: the stall, rate, question and train records, the health checks, the Task Runner waits, the reader's own items, the Task Runners that can take their work or, for staff, the comment-to-command latency or the per-path costs. */
export type MonitorUnread = "records" | "health" | "runner-waits" | "your-work" | "task-runners" | "commands" | "paths";
/** One repo's merge train: its last landing (7 days), its open cars, since when its oldest red car is red, and the PRs ejected in 24 hours. */
export type MonitorTrain = { repo: string; link: string; lastLanding: string | null; cars: number; oldestRed: string | null; ejections: number };
/** Capacity (staff only): Task Runners and call slots, model calls waiting and the oldest wait, build and workspace pod room. */
export type MonitorCapacity = {
  runners: number; slots: { total: number; busy: number }; waiting: number; oldestWait: string | null;
  buildPods: { inUse: number; slots: number }; workspacePods: { inUse: number; slots: number };
};
/**
 * Commands in GitHub comments (staff only): those settled since `since` (the monitor's `since`, else 24 hours before now), `n`
 * of them, and the seconds from each comment's creation to its command being settled, p50 and p90 (null with none). Commands
 * settled unanswered as ignored (no bound AutoCraft login, a deleted or changed comment) or expired are not counted.
 */
export type MonitorCommands = { since: string; n: number; p50Seconds: number | null; p90Seconds: number | null };
/**
 * One path's cost and queue age over the monitor's window (staff only; src/db/path-meter.ts): its rounds, the units they handled,
 * their database statements, round trips and time, those per unit (null with no unit), the largest p95 queue age and oldest
 * waiting unit of any minute, the latest minute's queue age (null when its latest minute is over 3 minutes old), its target and
 * round-trip budget per unit (null: none), and whether the latest minute was over the target.
 */
export type MonitorPath = {
  path: string; rounds: number; units: number; statements: number; roundTrips: number; dbMs: number;
  perUnit: { statements: number | null; roundTrips: number | null; dbMs: number | null };
  queueP95Ms: number; oldestMs: number; latestAgeMs: number | null; targetMs: number | null; budget: number | null; overTarget: boolean;
};
/** A process role's latest minute (staff only): its event-loop use (0 to 1) and an idle `SELECT 1` round trip (null: none taken), the largest of its processes. */
export type MonitorProcess = { role: string; minute: string; loopUse: number; idleRttMs: number | null };
/**
 * A sync lane of the periodic process (src/sync/lanes.ts) from its `lane:<name>` path: its queue age in its latest minute (null
 * when that minute is over 3 minutes old), the oldest since `since`, its target and whether the latest is over it.
 */
export type MonitorLane = { lane: string; latestAgeMs: number | null; oldestMs: number; targetMs: number | null; overTarget: boolean };
/**
 * The MCP `monitor` tool's read (`repo`, `since`; src/dash/api/v2/monitor.ts): the current problems across the repos the reader sees, ranked by impact (no model call), each
 * repo's train line, the reader's own work with what each item waits on now and the Task Runners that can take it, and, for staff,
 * the capacity line, the comment-to-command latency, and the per-path cost and queue age and process health lines. Findings tied to no repo (health), rate drops, Task Runner waits, the capacity line, `commands`, `paths` and `processes` are staff only (`commands` is null when its read failed). `unread`: what could not be read for this answer, so problems may be missing.
 */
export type MonitorResponse = {
  now: string; repo: string | null; since: string | null; findings: MonitorFinding[]; trains: MonitorTrain[]; unread: MonitorUnread[]; capacity: MonitorCapacity | null;
  commands: MonitorCommands | null;
  /** Staff only (null otherwise, or when the read failed): each path's cost and queue age since `since`, else over the last 15 minutes, most database time first. */
  paths: MonitorPath[] | null;
  /** Staff only (null otherwise, or when the read failed): each process role's latest event-loop use and idle round trip. */
  processes: MonitorProcess[] | null;
  /** Staff only (null otherwise, or when the read failed): each sync lane's queue age, from its path in `paths`. */
  lanes: MonitorLane[] | null;
  you: MonitorYou;
};
/** One of the reader's open items: its state, since when it is in it, and what its work waits on now (or the state sentence). */
export type MonitorWork = { item: string; state: string; since: string | null; now: string };
/**
 * The reader's own open work (`items`, the last changed of `total`: the working, waiting and asking items they started, approved or
 * hold and those with a live task they asked for; with `capped`, `total` is at least that, as only the newest 200 are read) and the
 * Task Runners that can take it (`room`): other users' ready runners whose settings take work a person starts in the reader's repos
 * (only the one repo asked for, when the monitor has one; `shared`, tried first), the reader's own (`own`, the fallback), the model calls
 * waiting in those repos and the oldest. `shared.users` names each user's runners for staff only.
 */
export type MonitorYou = {
  items: MonitorWork[]; total: number; capped: boolean;
  room: {
    shared: { runners: number; slots: number; free: number; nearQuota: number; users?: { login: string; runners: number; slots: number; free: number; nearQuota: number }[] };
    own: { connected: number; runners: number; slots: number; free: number; nearQuota: number };
    waiting: number; oldestWait: string | null;
  } | null;
};

/**
 * `GET /api/v2/overview`: whether AutoCraft is healthy or stuck, in one read over the repos the reader sees. Parts that only
 * operators and maintainers see are null for other readers: the Task Runner counts and slots, the GitHub write budget and the
 * Service part.
 */
export type OverviewResponse = {
  now: string;
  capacity: {
    /** Staff only: the connected Task Runners of maintainers and operators. */
    runners: OverviewCount | null;
    /** Staff only. */
    slots: OverviewSlots | null;
    /** Staff only: the same per model family (the harness each runner reports: claude, codex). */
    families: ({ harness: string; runners: number } & OverviewSlots)[] | null;
    /** Model calls queued for a slot, and since when the oldest waits. */
    waiting: OverviewCount & { oldest: string | null };
  };
  flow: {
    /** The hours an item may stay in its state before it counts as not moving. */
    stuckHours: number;
    /** Working, waiting, needing an answer (`asking`) and held: how many, the oldest and how many did not move for `stuckHours`. */
    states: { state: "working" | "waiting" | "asking" | "held"; count: OverviewCount; oldest: OverviewOldest; stuck: OverviewCount }[];
    /** The waiting items per wait kind, most first. */
    waits: { kind: OverviewWaitKind; count: OverviewCount; oldest: OverviewOldest; stuck: OverviewCount }[];
    /** Working, waiting and asking items that did not move for `stuckHours` (held ones are left out: a person holds them). */
    stuck: OverviewCount;
  };
  throughput: {
    /** The last 24 hours, oldest first: PRs merged that AutoCraft carried (a person started or approved it) and the others. */
    hours: { hour: string; ours: number; others: number }[];
    merged: { ours: OverviewCount; others: OverviewCount };
    /** Per repo with a merge in the day, most first. */
    repos: { repo: string; ours: number; others: number; link: string }[];
    /** Approval to merge of the day's merges that were approved first, in minutes. */
    approvalToMerge: { n: number; p50: number | null; p90: number | null };
    /** Tasks that ended done (not failed) in the day: reviews, fix-ups (fix, CI fix, conflict) and implementations. */
    finished: { reviews: number; fixups: number; implementations: number; link: string };
  };
  /** Per repo with a merge queue. */
  train: {
    repo: string; link: string; queued: number;
    /** Cars whose CI runs, and about how many minutes the last of them has left (null: none runs). */
    inCi: number; minutesLeft: number | null;
    /** Cars rebuilt in the last day, per reason. */
    rebuilt: { reason: OverviewRebuildReason; n: number }[];
    /** Car CI jobs queued for more than `jobWaitMinutes` that never started. */
    waitingJobs: { car: number; pr: number | null; name: string; since: string; url: string | null }[];
  }[];
  /** The minutes after which a car's queued CI job counts as waiting for a runner. */
  jobWaitMinutes: number;
  queues: {
    /** Item tasks queued and running. */
    tasks: { queued: OverviewCount; running: OverviewCount };
    /** Pipeline jobs queued and running against the job ceiling (staff only; null when the runner stored none). */
    jobs: { queued: number; running: number; ceiling: number | null };
    /** Pending GitHub writes and the oldest. */
    effects: { n: number; oldest: string | null };
    /** Staff only: the last hour's GitHub writes per identity and owner against the hourly budget, most used first. */
    writeBudget: { identity: string; owner: string; used: number; limit: number }[] | null;
    /** Jobs that failed in the last hour, per step, most first. */
    failedJobs: { step: string; n: number; link: string }[];
    /** Tripped breakers, oldest first; `reason` is blank where it names a repo hidden from the reader. */
    breakers: { key: string; reason: string; since: string; link: string }[];
  };
  /** Staff only. */
  service: {
    /** The runner copies: whether one holds the leader lease, and its fresh standbys; null on SQLite, where none is elected. */
    runnerPods: { leader: boolean; standbys: number } | null;
    /** From the runner's latest scale reading; null when it stored none or sampled none (SQLite). */
    database: { connections: number; max: number } | null;
    writerWaitP50Ms: number | null;
    scaleAt: string | null;
    buildPods: { inUse: number; slots: number; link: string };
    workspacePods: { inUse: number; slots: number; link: string };
    /** When the runner copy that leads now took the lease: its start, which a deploy and a failover move. */
    runnerStarted: string | null;
  } | null;
};
