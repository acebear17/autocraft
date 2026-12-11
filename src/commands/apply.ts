// Commands to intent (design 7.1): a command sets intent on the item row, queues a task, or both. An answer is the same
// commands, applied against the open question: a yes runs its recommendation (design 6.3). Pure; the reducer writes the result.
import { t } from "../i18n/index.ts";
import { parsePinRef, parsePrRef, repinTarget } from "../task/kinds/repin-manifest.ts";
import { trackedDep } from "../owners.ts";
import { commentPieces, GITHUB_COMMENT_MAX } from "../github/note.ts";
import { scrub } from "../runner/scrub.ts";
import { AUTO_RULE, itemId, proposalOf, WEIGHT_DEFAULT, WEIGHT_MAX, WEIGHT_MIN, type By, type Facts, type Goal, type ItemKey, type ItemRow, type LiveTasks, type OffDefaultPin, type Part, type Question, type Recommendation } from "../item/contract.ts";
import type { Effect } from "../effects/contract.ts";
import { ownedBy } from "../owners.ts";
import { isIssueReview, pushesOf, type Task, type TaskKind, type TaskSpec, type TaskTrigger } from "../task/contract.ts";
import type { Command } from "./contract.ts";
import { partsMatching } from "./parts.ts";

export type Applied = {
  /** The row with the intent set; a pushing request behind a live pushing task is appended to `row.requests`. */
  row: ItemRow;
  /** Tasks to insert now (do, ask, autorepin): read-only ones always; a pushing one only when no pushing task stays live. */
  tasks: TaskSpec[];
  effects: Effect[];
  /** `all`: every live task and request (hold, backlog, close). Else the queued tasks next() started that a person's pushing task replaces. */
  cancel: "all" | number[];
  /**
   * A person's pushing task that waits behind the live pushing task (running, or queued by a person): that task's id. The
   * confirmation line says it runs after it.
   */
  queuedBehind: number | null;
  /** The one-line confirmation, the same on every surface. */
  line: string;
};

export type ApplyContext = {
  question: Question | null;
  head: string | null;
  /**
   * The pull request's head the person saw when they wrote the command (the comment's head, the dashboard's view). A start
   * accepts this head, so commits after it get a delta review (next() 8). Absent: the head in the facts (`head`), which a start
   * then accepts and a start or approval records (By.head).
   */
  seenHead?: string | null;
  live: LiveTasks;
  /** The item's author (facts.github.author): who `ask author` posts to. Without it no ask-author effect is made. */
  author?: string | null;
  /** Where a reply to the request goes on its surface (Request.replyTo of a Discord, agent or dashboard request): kept in the task's trigger. */
  replyRef?: string;
  /** The event key of the command or answer being applied: kept in the trigger of each task it asks for (TaskTrigger.said). */
  said?: string;
  /** The links the item waits on (LinkFacts.waitsOn), with the head a pin was read at: what an `ignore` names. */
  linked?: readonly Linked[];
  /** The pins not on their repo's default branch (LinkFacts.offDefault): what an `ignore <repo>@<commit>` names. */
  offDefault?: readonly OffDefaultPin[];
  /** The tracked repos: an autorepin's target is read against them (TaskTrigger.upstream). Without them it names no upstream. */
  tracked?: readonly string[];
  /** The item's review since it was started, as the facts read it (reviewedOf). Absent: none has ended. */
  reviewed?: Reviewed;
  /** The update the row's goal work waits on (ItemRow.updateFirst) will not reach the head (PrFacts.afterUpdate dropped). */
  updateDropped?: boolean;
  /** The task whose end asked the open question (Facts.asker): what an `answer` runs again. */
  asker?: Task | null;
  /**
   * The dependencies that hold the item's work and have not landed (LinkFacts.waitsOn `hold`): `after` from a person's `after`,
   * `body` from the item's text. While one holds, pushing work a person sends waits in the row's requests.
   */
  holds?: readonly { item: ItemKey; source: "after" | "body" }[];
  /**
   * An issue's open implementation PR (IssueFacts.implementationPr): instructions an `implement` gives now are handed to it
   * (Part.handedTo), and the request plans them on the PR.
   */
  implementationPr?: number | null;
  /** The issue's labels call for an investigation, whoever asked for one (IssueFacts.bug). */
  bug?: boolean;
};

/** Commands that set or change an item's goal work, which waits for an `update` earlier in the same message (ItemRow.updateFirst). */
const GOAL_WORK: ReadonlySet<Command["word"]> = new Set(["review", "merge", "fix", "implement", "plan", "drop"]);

/**
 * `ended`: a pull request's full review, or an issue review, ended since the item was started (PrFacts.review.fullCovered,
 * IssueFacts.reviewEnded); `recommendation`: what that review recommends. A fix-up or `review and implement` on an item whose
 * start stays acts on it at once: no new review runs for it.
 */
export type Reviewed = { ended: boolean; recommendation: Recommendation | null };

export function reviewedOf(f: Facts | null): Reviewed | undefined {
  if (!f) return undefined;
  return f.kind === "pr"
    ? { ended: f.review.fullCovered, recommendation: f.review.recommendation }
    : { ended: f.reviewEnded, recommendation: f.review?.recommendation ?? null };
}

/** An issue's open implementation PR (ApplyContext.implementationPr), or null. */
export function implementationPrOf(f: Facts | null): number | null {
  return f?.kind === "issue" && f.implementationPr?.state === "open" ? f.implementationPr.number : null;
}

/** Commands in an issue review's recommendation that say not to implement it now, whatever else it names. */
const STOPS_IMPLEMENT: ReadonlySet<Command["word"]> = new Set(["close", "backlog", "hold", "ask-author", "release"]);

/**
 * An issue review's recommendation as one decision: beside an `implement` or `plan`, a `close` only says the issue ends when the
 * work does, which the merged pull request does anyway, so it is dropped; a yes then never closes an issue it starts work on.
 * Everything else is kept as it is.
 */
export function issueDecision(commands: readonly Command[]): Command[] {
  const works = commands.some((c) => c.word === "implement" || c.word === "plan");
  return works ? commands.filter((c) => c.word !== "close") : [...commands];
}

/** The implement an issue review's recommendation runs, or null when it recommends anything else (`review and implement`). */
export function recommendedImplement(rec: Recommendation | null | undefined): Extract<Command, { word: "implement" }> | null {
  const commands = issueDecision(rec?.commands ?? []);
  const implement = commands.find((c): c is Extract<Command, { word: "implement" }> => c.word === "implement");
  return implement && !commands.some((c) => STOPS_IMPLEMENT.has(c.word)) ? implement : null;
}

/** The parts with instructions for the implementation added as a person's planned part, once. */
export function withInstructions(parts: readonly Part[], instructions: string | undefined): Part[] {
  if (!instructions || parts.some((p) => p.source === "person" && p.title === instructions)) return [...parts];
  return [...parts, { n: Math.max(0, ...parts.map((p) => p.n)) + 1, title: instructions, source: "person", blocking: false, state: "planned" }];
}

/** The head the person saw (`head` of a request, a command or an answer event); null when the surface did not give one. */
export function seenHeadOf(x: object): string | null {
  const head = (x as { head?: unknown }).head;
  return typeof head === "string" && head ? head : null;
}

/** Commands after which the merge no longer waits for asked work that did not run: a merge, or new work in the person's words. */
const endsDropped = (c: Command): boolean => c.word === "merge" || c.word === "answer" || c.word === "implement" || (c.word === "do" && c.form === "push");

/** Goal work a command sets: without an `after` beside it, it clears the `after` an earlier command set (ItemRow.after). */
const CLEARS_AFTER: ReadonlySet<Command["word"]> = new Set(["review", "merge", "fix", "implement", "plan", "release", "close"]);

/** Commands that leave an open question open: they change the priority, park the item, take it over, or only ask about it. */
const ASIDE: ReadonlySet<Command["word"]> = new Set(["weight", "hold", "backlog", "take", "update"]);

/** Whether the commands answer the item's open question; otherwise they apply beside it and it stays open. */
export function answersQuestion(commands: readonly Command[]): boolean {
  return commands.some((c) => !ASIDE.has(c.word) && !(c.word === "do" && c.form === "read-only"));
}

/** The work a recommendation runs before its merge: what a bare `merge` on it runs too (owner, 11-28). */
const WORK: ReadonlySet<Command["word"]> = new Set(["fix", "drop", "do", "implement", "autorepin", "update"]);

/**
 * The commands an answer runs: a yes is the recommendation's commands; a bare `merge` on a recommendation runs its work, then
 * merges. A proposal is one person's unclear words, not a review's recommendation: a bare `merge` on it is only the merge.
 * Without a question a yes runs nothing (a yes on a parked item resumes it, in applyCommands).
 */
export function expandAnswer(commands: readonly Command[], q: Question | null): Command[] {
  if (!q) return commands.filter((c) => c.word !== "yes");
  // A proposal is the router's reading of a person's own message: its instructions are their words. Any other recommendation is
  // a model's, so its instructions are chosen, not said (Command `chosen`), and it is read as one decision (issueDecision), as
  // questions stored before reviews were read that way still hold a close beside the work.
  const rec = proposalOf(q) ? q.recommendation : issueDecision(q.recommendation).map(chosen);
  const out = commands.flatMap((c) => (c.word === "yes" ? rec : [c]));
  const deciding = commands.filter((c) => c.word !== "weight" && c.word !== "after");
  if (q.kind === "recommendation" && !proposalOf(q) && deciding.length === 1 && deciding[0]!.word === "merge") return [...rec.filter((c) => WORK.has(c.word)), ...out];
  return out;
}

/** A command a yes took from a model's recommendation: its instructions, when it has any, are marked as the model's. */
function chosen(c: Command): Command {
  switch (c.word) {
    case "do": case "answer": return { ...c, chosen: true };
    case "implement": case "plan": return c.instructions ? { ...c, chosen: true } : c;
    default: return c;
  }
}

/** The instruction of a task a chosen command runs: the person's choice, never the option's words (TaskTrigger.chose). */
export const choiceLine = (login: string): string => `${login} chose the recommended option of the open question.`;

/** Task kinds whose decision question a person answers in their own words: the same task runs again with them. */
export const ANSWERED_KINDS: ReadonlySet<TaskKind> = new Set<TaskKind>(["fix", "ci-fix", "conflict", "implement", "plan", "do"]);

/** The task an `answer` to `q` runs again: the task whose end asked it, when it asked a decision and is of ANSWERED_KINDS. */
export function taskAgain(q: Question | null | undefined, asker: Task | null | undefined): Task | null {
  return q && asker && q.cause.kind === "decision" && q.taskId === asker.id && ANSWERED_KINDS.has(asker.kind) ? asker : null;
}

/**
 * The instructions a task runs again with: its own, then the person's answer as they wrote it. The question stays out
 * (TaskTrigger.asked): it is the model's text, and the gate reads the instruction as the person's.
 */
export function answeredInstruction(given: string | null, login: string, words: string): string {
  return withLine(given, `The answer of ${login} to the question this task asked:\n${words}`);
}

/** A task's own instructions, then `line`. */
const withLine = (given: string | null, line: string): string => (given?.trim() ? `${given.trim()}\n\n${line}` : line);

/**
 * What a task run again keeps of the asking task's trigger: the work it names, not who asked, how it was routed or the update it
 * waited on. An update's conflict keeps its key: it is the same update, and the work asked for after it waits on this run's merge
 * (facts.ts updateHeld).
 */
function againTrigger(trigger: TaskTrigger): TaskTrigger {
  const { said: _said, replyTo: _replyTo, questionId: _q, asked: _asked, chose: _chose, afterUpdate: _after, routeAs: _route, ...kept } = trigger;
  return kept;
}

const refText = (row: ItemRow): string => `${row.item.repo}#${row.item.number}`;

/** A link the item waits on: the other item, and the head a pin was read at (null: a text link). `after`: only a person's `after` names it. */
export type Linked = { item: ItemKey; head: string | null; after?: true };

/** The links an `ignore` may name, from the item's facts (LinkFacts.waitsOn). */
export const linkedOf = (f: Facts | null): Linked[] => (f?.links?.waitsOn ?? []).map((l) => ({ item: l.item, head: l.head, ...(l.source === "after" ? { after: true as const } : {}) }));

/** The dependencies that hold the item's work and have not landed (ApplyContext.holds), from its facts. */
export const holdsOf = (f: Facts | null): { item: ItemKey; source: "after" | "body" }[] =>
  (f?.links?.waitsOn ?? []).flatMap((l) => (l.hold && (l.state === "open" || l.state === "closed") ? [{ item: l.item, source: l.source === "after" ? "after" as const : "body" as const }] : []));

/** The pins among `pins` a target `[owner/]<repo>@<commit>` names, by the repo's name and, when written, its owner (parsePinRef). */
function pinsNamed(pins: readonly OffDefaultPin[], target: string): OffDefaultPin[] {
  const m = parsePinRef(target);
  return m ? pins.filter((p) => p.upstream.toLowerCase() === m.name.toLowerCase() && (m.owner === null || ownedBy(p.upstream, m.owner)) && p.commit.startsWith(m.commit)) : [];
}

/** The links among `linked` to the pull request a target as written names. */
function linkedNamed(linked: readonly Linked[], target: string): Linked[] {
  const ref = parsePrRef(target);
  return ref ? linked.filter((l) => l.item.repo.toLowerCase() === ref.name.toLowerCase() && l.item.number === ref.number) : [];
}

/** An autorepin target's upstream in a tracked repo and its `via` branch, for the task's trigger; none for `off` or another repo. */
function repinOf(target: string | null, tracked: readonly string[] | undefined): { upstream?: ItemKey; via?: string } {
  const r = repinTarget(target);
  const upstream = r && r !== "off" && tracked ? trackedDep(tracked, r.ref) : null;
  return upstream ? { upstream, ...(r && r !== "off" && r.via ? { via: r.via } : {}) } : {};
}
const isRepin = (s: Pick<TaskSpec, "kind" | "trigger">): boolean => s.kind === "do" && s.trigger.preset === "autorepin";
const listOf = (ns: readonly number[]): string => (ns.length === 1 ? String(ns[0]) : `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`);
const isOpen = (p: Part): boolean => p.state === "planned" || p.state === "listed";

/** The parts a part reference names: its number, or words of its title among the open parts. */
function partNamed(row: ItemRow, part: number | string): Part[] {
  if (typeof part === "number") return row.parts.filter((p) => p.n === part);
  return partsMatching(row.parts, part, ["planned", "listed"]);
}

/**
 * Whether the commands may be applied to this item at all (a merge on an issue, implement on a PR, ignore on a pull request the
 * item does not wait on, update on a PR into another branch than the default one). `linked`: the items the item waits on
 * (LinkFacts.waitsOn). `branches`: a PR's base and its repo's default branch, as the mirror has them. Pure.
 */
export function applicable(row: ItemRow, commands: Command[], linked: readonly Linked[] = [], branches?: { base: string; defaultBranch: string } | null, offDefault: readonly OffDefaultPin[] = []): { ok: true } | { ok: false; line: string } {
  const no = (line: string): { ok: false; line: string } => ({ ok: false, line });
  const ref = refText(row);
  if (row.state === "merged" || row.state === "closed") {
    if (commands.every((c) => c.word === "do" && c.form === "read-only")) return { ok: true };
    return no(row.state === "merged" ? t("{ref} is merged.", { ref }) : t("{ref} is closed.", { ref }));
  }
  const words = commands.filter((c) => c.word !== "weight");
  for (const c of commands) {
    switch (c.word) {
      case "review":
        if (c.investigate && row.kind === "pr") return no(t("{ref} is a pull request; investigate is for issues. Send review.", { ref }));
        break;
      case "implement":
        if (row.kind === "pr") return no(t("{ref} is a pull request; implement is for issues. Send merge or review.", { ref }));
        break;
      case "plan":
        if (row.kind === "pr") return no(t("{ref} is a pull request; a plan is for issues. Send review or merge.", { ref }));
        break;
      case "merge":
        if (row.kind === "issue" && row.goal === null) return no(t("{ref} is an issue: it merges through its pull request. Send implement and merge.", { ref }));
        break;
      case "autorepin":
        if (row.kind === "issue") return no(t("{ref} is an issue; autorepin is for pull requests.", { ref }));
        break;
      case "update":
        if (row.kind === "issue") return no(t("{ref} is an issue; update is for pull requests.", { ref }));
        if (branches?.base && branches.defaultBranch && branches.base !== branches.defaultBranch) {
          return no(t("{ref} merges into {base}, not the default branch {branch}; update merges only the default branch into a pull request.", { ref, base: branches.base, branch: branches.defaultBranch }));
        }
        break;
      case "ignore": {
        if (row.kind === "issue" && !linkedNamed(linked, c.target).length) return no(t("{ref} is an issue; ignore is for pull requests, and for an item the issue's work waits for.", { ref }));
        if (!linkedNamed(linked, c.target).length && !pinsNamed(offDefault, c.target).length) {
          return no(t("{ref} does not wait on {target}: ignore names a pull request of a tracked repository that it waits on, or a pin as <repo>@<commit> that is not on that repository's default branch.", { ref, target: c.target }));
        }
        break;
      }
      case "fix":
        for (const n of c.parts ?? []) if (!row.parts.some((p) => p.n === n)) return no(t("{ref} has no part {n}.", { ref, n }));
        break;
      case "drop": {
        const found = partNamed(row, c.part);
        if (!found.length) return no(typeof c.part === "number" ? t("{ref} has no part {n}.", { ref, n: c.part }) : t("No open part of {ref} matches “{words}”.", { ref, words: c.part }));
        if (found.length > 1) return no(t("“{words}” names parts {parts} of {ref}: drop them by number.", { ref, words: String(c.part), parts: listOf(found.map((p) => p.n)) }));
        if (found[0]!.state === "fixed") return no(t("Part {n} of {ref} is fixed already.", { ref, n: found[0]!.n }));
        break;
      }
      case "resume":
        if (!row.parked && words.length === 1) return no(t("{ref} is not on hold.", { ref }));
        break;
      case "take":
        if (row.started?.login !== AUTO_RULE) return no(t("Only work the automatic merge rule started can be taken: {ref} was started by {login}.", { ref, login: row.started?.login ?? t("nobody") }));
        break;
      case "release":
        if (row.goal === null && !row.parked) return no(t("Nothing is started on {ref}.", { ref }));
        break;
      default:
        break;
    }
  }
  return { ok: true };
}

/**
 * Applies one person's commands to the row; an answer's commands run against the open question. A pushing task (`do` push
 * form, `autorepin`) meets `live.pushing` by the rule of TaskSpec.pushes. Pure.
 */
export function applyCommands(row: ItemRow, commands: Command[], sender: By, o: ApplyContext): Applied {
  // A By arriving with the command names no head of its own: the surface's head (ApplyContext.seenHead) is recorded, or, from a
  // surface with none, the facts' head on the sender's own start or approval (atSeen).
  const { head: _sent, ...by } = sender;
  const r: ItemRow = { ...row, parts: row.parts.map((p) => ({ ...p })), requests: [...row.requests] };
  const tasks: TaskSpec[] = [];
  const effects: Effect[] = [];
  const replaced: number[] = [];
  let all = false;
  let queuedBehind: number | null = null;
  const lines: string[] = [];
  const who = { login: by.login };

  const list = expandAnswer(commands, o.question);
  // `after`: the work this message sets waits for those items (ItemRow.after). Goal or pushing work sent without one ends the
  // wait an earlier `after` set; a hold, backlog, weight, take or question leaves it. The reply names only the items that still
  // hold (ApplyContext.holds): one that has landed no longer held anything, so it leaves the row silently.
  const afterCmd = list.find((c): c is Extract<Command, { word: "after" }> => c.word === "after");
  const clearsAfter = !afterCmd && !!r.after?.length && list.some((c) => CLEARS_AFTER.has(c.word) || (c.word === "do" && c.form === "push") || c.word === "answer");
  if (clearsAfter) {
    const waiting = (r.after ?? []).filter((k) => (o.holds ?? []).some((h) => h.source === "after" && itemId(h.item) === itemId(k)));
    if (waiting.length) lines.push(t("No longer waits for {items}.", { items: waiting.map(itemId).join(", ") }));
    delete r.after;
  }
  // While a dependency holds the work, pushing work waits in the requests: next() starts it once each has landed.
  const held = !!afterCmd || (o.holds ?? []).some((h) => h.source === "body" || !clearsAfter);
  // A person's command lifts the automatic default weight to the person default; a weight word in it, or one given before, stays.
  if (r.weightAuto && by.login !== AUTO_RULE && !list.some((c) => c.word === "weight")) Object.assign(r, { weight: WEIGHT_DEFAULT, weightAuto: false });
  // The head a person's start, answer or `do` was written at; check 14 approves fork runs only there.
  const seen = by.login !== AUTO_RULE && r.kind === "pr" ? o.seenHead ?? o.head : null;
  if (seen && ((o.question && answersQuestion(commands)) || list.some((c) => c.word === "do"))) r.seenHead = seen;
  if (o.question && answersQuestion(commands)) lines.push(t("Answered by {login}.", who));
  if (!o.question && row.parked && commands.some((c) => c.word === "yes")) list.unshift({ word: "resume" });
  // A person's next command lifts the hold of goal work whose update did not reach the head; an update in it ties that work again.
  const heldFirst = r.updateFirst?.why !== undefined || (r.updateFirst !== null && r.updateFirst !== undefined && o.updateDropped === true);
  if (heldFirst && by.login !== AUTO_RULE) {
    if (r.parked?.kind === "hold" && r.updateFirst?.at === r.parked.at) {
      r.parked = null;
      lines.push(t("The hold after the update is lifted by {login}.", who));
    }
    r.updateFirst = null;
  }

  // The item's review that has ended already counts for this message: a start that stays keeps the facts' window (start()).
  const reviewEnded = r.goal !== null && r.started !== null && r.started.login !== AUTO_RULE && o.reviewed?.ended === true;
  // A fix-up with nothing listed yet needs a review to find what to fix: a full review before the merge, or a review on its own,
  // whose findings are planned for fixing (ItemRow.afterReview). After a full review that left nothing open, there is nothing to fix.
  const fixUpBlind = r.kind === "pr" && list.some((c) => c.word === "fix" && c.parts === null) && !r.parts.some(isOpen);
  // A yes to "the approver lost write access" approves in the answerer's name: keeping the old approver would ask it again.
  const reapproves = o.question !== null && answersQuestion(commands) && o.question.cause.kind === "cannot" && o.question.cause.rule === "approver-access";
  // A person's start or merge approval on a PR records the head their surface showed them (By.head), or, from a surface that names
  // none, the head the start accepts (the facts' head); a carry needs it at the carried head. The facts' head goes only on the
  // sender's own By: another person's earlier start or approval stays as it was, since they never acted on that head.
  const given = by.login !== AUTO_RULE && r.kind === "pr" ? o.seenHead ?? o.head : null;
  const atSeen = (b: By): By => (given && (o.seenHead || b.login === by.login) ? { ...b, head: given } : b);
  const keepApproval = (): By => atSeen(r.approved && r.approved.login !== AUTO_RULE && !reapproves ? r.approved : by);
  // Another person's start takes over the item author's own review start that nobody approved: the author may have started it from a
  // review channel, where its review runs on their own Task Runner and decides nothing (src/remote/restricted.ts).
  const lower = (s: string): string => s.toLowerCase();
  const authorsOwnReview = (): boolean => r.goal === "review" && r.approved === null && r.started !== null && !!o.author && by.login !== AUTO_RULE
    && lower(r.started.login) === lower(o.author) && lower(by.login) !== lower(o.author);
  const start = (goal: Goal): void => {
    if (r.goal === null || r.started === null || r.started.login === AUTO_RULE || authorsOwnReview()) r.started = by;
    r.started = atSeen(r.started);
    r.goal = goal;
    r.afterReview = null;
    r.parked = null;
    const accepted = o.seenHead ?? o.head;
    if (accepted) r.acceptedHead = accepted;
    if (seen) r.seenHead = seen;
  };
  let pushingPlaced = false;
  /** The key of an `update` earlier in the message: the pushing work after it waits for its merge (TaskTrigger.afterUpdate). */
  let updating: string | null = null;
  let updates = 0;
  // Pushing work the automatic rule places beside a question these commands leave open starts once it is answered: the gate
  // pushes none of AutoCraft's own work while a question is open (src/task/gate.ts itemLease). A person's runs beside it, and
  // the question is checked against the new head after its push (src/item/next.ts besideQuestion).
  const besideQuestion = by.login === AUTO_RULE && o.question && !proposalOf(o.question) && !answersQuestion(commands) ? o.question : null;
  const placePushing = (given: TaskSpec, what: string): void => {
    const spec = updating === null ? given : { ...given, trigger: { ...given.trigger, afterUpdate: updating } };
    const live = o.live.pushing;
    if (!held && !pushingPlaced && !all && !r.requests.length && (!live || (!live.claimed && live.task.requestedBy === null))) {
      if (live) replaced.push(live.task.id);
      tasks.push(spec);
      lines.push(besideQuestion ? t("Queued until question {id} is answered: {what}.", { what, id: besideQuestion.id }) : t("Queued: {what}.", { what }));
    } else {
      r.requests.push(spec);
      queuedBehind = live?.task.id ?? null;
      lines.push(held && queuedBehind === null && !r.requests.slice(0, -1).length ? t("Queued until the items it waits for have landed: {what}.", { what })
        : queuedBehind === null ? t("Queued after the work already asked for: {what}.", { what }) : t("Queued after task {id}: {what}.", { what, id: queuedBehind }));
    }
    pushingPlaced = true;
  };
  const replyTo = { via: by.via, ...(o.replyRef ? { ref: o.replyRef } : {}) };
  /** A command's words as a task takes them: the person's as its instruction, a chosen option's on the trigger only (TaskTrigger.chose). */
  const wordsOf = (c: { instructions: string; chosen?: true }): { instruction: string; chose?: string } =>
    c.chosen ? { instruction: choiceLine(by.login), chose: c.instructions } : { instruction: c.instructions };
  const doSpec = (instruction: string | null, form: "push" | "read-only", preset?: "autorepin", chose?: string, extra: TaskTrigger = {}): TaskSpec => ({
    item: row.item, kind: "do", scope: form, pushes: pushesOf("do", form), instruction,
    trigger: { ...(preset ? { preset, ...repinOf(instruction, o.tracked) } : {}), replyTo, ...(o.said ? { said: o.said } : {}), ...(chose !== undefined ? { chose } : {}), ...extra },
    requestedBy: by, headAtStart: o.head,
  });
  /**
   * A push `do` (or free words that become one) that answers a review's recommendation on a PR, in place of it: the question and the
   * parts that recommendation names for fixing that are still open (every listed and planned part for a fix-up). Its push owes a
   * fix-check of those parts (src/item/facts.ts owesCheck), whose end marks the ones it made fixed. Nothing when the answer runs a
   * `fix` of its own, or the question is a proposal of a person's own words.
   */
  const answeredParts = (): TaskTrigger => {
    const q = o.question;
    if (!q || q.state !== "open" || q.kind !== "recommendation" || proposalOf(q) || r.kind !== "pr" || !answersQuestion(commands) || list.some((c) => c.word === "fix")) return {};
    const open = r.parts.filter(isOpen).map((p) => p.n);
    const named = new Set<number>();
    for (const c of q.recommendation) if (c.word === "fix") for (const n of c.parts ?? open) if (open.includes(n)) named.add(n);
    return named.size ? { questionId: q.id, parts: [...named].sort((a, b) => a - b) } : {};
  };
  /**
   * `investigate` on an issue: the investigation of the bug is queued at once, whatever the issue's classification and whether an
   * issue review ended already; a live issue review gives way to it, and a live investigation goes on. The item's review is then
   * that investigation (IssueFacts.investigates), so its retries investigate too, until a plain review is asked for after it
   * (issueReviewAsked).
   */
  const investigation = (): void => {
    if (row.kind !== "issue") return;
    r.reviewAskedAt = null;
    const live = o.live.readOnly.filter((x) => isIssueReview(x.task) && !replaced.includes(x.task.id));
    if (live.some((x) => x.task.scope === "investigate") || tasks.some((x) => x.kind === "review" && x.scope === "investigate")) return;
    replaced.push(...live.map((x) => x.task.id));
    tasks.push({
      item: row.item, kind: "review", scope: "investigate", pushes: pushesOf("review", "investigate"), instruction: null,
      trigger: { replyTo, ...(o.said ? { said: o.said } : {}) }, requestedBy: by, headAtStart: o.head,
    });
  };
  /**
   * A plain `review`, `review and implement` or `review and plan` on an issue, or a `plan` that has the issue reviewed first (a
   * bare one, or any on an issue with no goal): the person's latest review request is the issue review, so an investigation asked
   * for before it no longer makes the item investigate (ItemRow.reviewAskedAt). Where the labels do not call for an investigation
   * (ApplyContext.bug), a live one, a person's or a retry, gives way to it, as a live issue review gives way to `investigate`, and
   * next() then starts the issue review; on a bug the live one is that review and goes on. After an issue review that has ended
   * (reviewEnded) no new review starts, so nothing changes here and a live investigation goes on.
   */
  const issueReviewAsked = (): void => {
    if (row.kind !== "issue" || reviewEnded) return;
    r.reviewAskedAt = by.at;
    if (o.bug) return;
    for (const x of o.live.readOnly) if (x.task.kind === "review" && x.task.scope === "investigate" && !replaced.includes(x.task.id)) replaced.push(x.task.id);
    for (let i = tasks.length - 1; i >= 0; i--) if (tasks[i]!.kind === "review" && tasks[i]!.scope === "investigate") tasks.splice(i, 1);
  };
  // A hold, backlog, release or close also stops a carry that has not ended (ItemRow.carry); an ended one stays at its head.
  const clearWork = (): void => {
    all = true;
    r.requests = [];
    r.updateFirst = null;
    if (r.carry && r.carry.off === undefined) r.carry = null;
  };

  for (const c of list) {
    if (updating !== null && GOAL_WORK.has(c.word)) r.updateFirst = { key: updating, by: by.login };
    switch (c.word) {
      case "yes":
        break;
      case "review":
        start("review");
        r.approved = null;
        r.fullReview = false;
        if (c.investigate && row.kind === "issue") {
          investigation();
          lines.push(t("Investigation started by {login}: AutoCraft reproduces the bug, finds its root cause and writes a failing test; it comes back with one recommendation.", who));
          break;
        }
        issueReviewAsked();
        lines.push(t("Review started by {login}; it comes back with one recommendation.", who));
        break;
      case "merge":
        if (row.kind === "issue") {
          start("implement");
          r.approved = keepApproval();
          lines.push(t("Approved for merge by {login}: the implementation merges when its review finds no blocker.", { login: r.approved.login }));
          break;
        }
        start("merge");
        r.approved = keepApproval();
        r.fullReview = c.fullReview || fixUpBlind;
        lines.push(r.fullReview
          ? t("Approved for merge by {login} if the full review finds no blocker; AutoCraft makes its fixes and merges on green CI.", { login: r.approved.login })
          : t("Approved for merge by {login}; AutoCraft makes any outstanding fixes and merges on green CI.", { login: r.approved.login }));
        break;
      case "implement": {
        // `review and implement`: the issue review runs first, and the reducer starts the implementation when it recommends one. A
        // review that has ended already is acted on now: its recommendation implements, or comes back to the person. `investigate and
        // implement` always investigates first: the implementation goes on when the investigation reproduces the bug.
        const investigates = c.investigate === true && c.reviewFirst === true && row.kind === "issue";
        const ended = c.reviewFirst === true && reviewEnded && !investigates;
        const recommended = ended ? recommendedImplement(o.reviewed?.recommendation) : null;
        const reviews = c.reviewFirst === true && !recommended;
        start(reviews ? "review" : "implement");
        if (reviews && !ended) r.afterReview = "implement";
        r.approved = c.thenMerge ? keepApproval() : null;
        r.parts = withInstructions(withInstructions(r.parts, c.instructions), recommended?.instructions);
        if (c.reviewFirst === true && !investigates) issueReviewAsked();
        if (investigates) {
          investigation();
          lines.push(c.thenMerge
            ? t("Investigation started by {login}; AutoCraft implements the fix if the investigation reproduces the bug, and the pull request merges when its review finds no blocker. Any other outcome comes back to you.", who)
            : t("Investigation started by {login}; AutoCraft implements the fix if the investigation reproduces the bug, and the pull request comes back with one recommendation. Any other outcome comes back to you.", who));
        } else if (ended && !recommended) lines.push(t("The issue review is done and recommends something other than implementing it: it comes back to you with its recommendation."));
        else if (reviews) {
          lines.push(c.thenMerge
            ? t("Review started by {login}; AutoCraft implements the issue if the review recommends it, and the pull request merges when its review finds no blocker. Any other recommendation comes back to you.", who)
            : t("Review started by {login}; AutoCraft implements the issue if the review recommends it, and the pull request comes back with one recommendation. Any other recommendation comes back to you.", who));
        } else {
          if (ended) lines.push(t("The issue review recommends implementing it."));
          lines.push(c.thenMerge
            ? t("Implementation started by {login}; the pull request merges when its review finds no blocker.", who)
            : t("Implementation started by {login}; the pull request comes back with one recommendation.", who));
        }
        if (c.instructions) {
          // Instructions after the implementation started reach its session only if it starts its prompt again (its push then
          // makes them). Otherwise the open implementation PR plans them (the part is handed to it, and the request reduces them
          // onto the PR), or the running implementation's hand-over does once its PR opens (handOver, and again at the run's end).
          // Either way a fix makes them before the merge.
          const implementing = o.live.pushing?.task.kind === "implement" && o.live.pushing.claimed ? o.live.pushing.task : null;
          const pr = row.kind === "issue" ? o.implementationPr ?? null : null;
          if (pr !== null) {
            const titles = new Set([c.instructions, recommended?.instructions].filter((x): x is string => !!x));
            r.parts = r.parts.map((p) => (p.source === "person" && p.state === "planned" && titles.has(p.title) ? { ...p, handedTo: pr } : p));
            lines.push(t("Your instructions are made on #{pr}, before it merges.", { pr }));
          } else if (implementing && row.kind === "issue") {
            lines.push(t("Task {id} is implementing the issue: your instructions are made before it merges, in the implementation if its session starts again, otherwise on its pull request once it opens.", { id: implementing.id }));
          } else lines.push(t("Your instructions are part of the implementation."));
        }
        break;
      }
      case "plan": {
        if (c.reviewFirst || r.goal === null) {
          // `review and plan`: the issue review runs first, and the issue is planned when it recommends implementing; the plan comes
          // back to the person. A review that has ended already is acted on now, as for `review and implement`. With the merge
          // approved too, a yes to the plan implements and merges it.
          const investigates = c.investigate === true && row.kind === "issue";
          const ended = reviewEnded && !investigates;
          const recommended = ended ? recommendedImplement(o.reviewed?.recommendation) : null;
          start("review");
          r.approved = c.thenMerge ? keepApproval() : null;
          r.fullReview = false;
          if (!ended || recommended) r.afterReview = "plan";
          r.parts = withInstructions(withInstructions(r.parts, c.instructions), recommended?.instructions);
          if (investigates) investigation();
          else issueReviewAsked();
          lines.push(investigates ? t("Investigation started by {login}; AutoCraft plans the fix if the investigation reproduces the bug, and comes back with the plan. Any other outcome comes back to you.", who)
            : !ended ? t("Review started by {login}; AutoCraft plans the issue if the review recommends implementing it, and comes back with the plan. Any other recommendation comes back to you.", who)
            : recommended ? t("The issue review recommends implementing it: AutoCraft plans it and comes back with the plan.")
            : t("The issue review is done and recommends something other than implementing it: it comes back to you with its recommendation."));
          if (c.thenMerge) lines.push(t("Approved for merge by {login}: a yes to the plan implements it, and the pull request merges when its review finds no blocker.", { login: r.approved!.login }));
          break;
        }
        // A change to the plan: a new revision with the person's words. A running implementation follows the plan it started with,
        // so a change now would come after its pull request: it is refused, and the person sends it on the pull request. The change
        // takes the place of an implementation AutoCraft queued, which then follows the new plan, and waits behind a running plan.
        const implementing = o.live.pushing?.task.kind === "implement" ? o.live.pushing : null;
        if (implementing?.claimed) {
          lines.push(t("Task {id} is implementing the current plan, so the plan is not changed. Send your change on its pull request once it is open.", { id: implementing.task.id }));
          break;
        }
        const words = c.instructions ? wordsOf({ instructions: c.instructions, ...(c.chosen ? { chosen: true as const } : {}) }) : null;
        const spec: TaskSpec = {
          item: row.item, kind: "plan", scope: null, pushes: false, instruction: words?.instruction ?? null,
          trigger: { replyTo: { via: by.via, ...(o.replyRef ? { ref: o.replyRef } : {}) }, ...(o.said ? { said: o.said } : {}), ...(words?.chose !== undefined ? { chose: words.chose } : {}) },
          requestedBy: by, headAtStart: o.head,
        };
        if (implementing && implementing.task.requestedBy === null) replaced.push(implementing.task.id);
        const planning = o.live.readOnly.find((x) => x.task.kind === "plan");
        // An implement or merge in the same message moves the goal on after this, so the plan does not come back.
        const back = r.goal === "review" && !list.some((x) => x.word === "implement" || x.word === "merge");
        if (held && !planning) {
          r.requests.push(spec);
          lines.push(t("The plan is written again with your changes once the items it waits for have landed."));
          break;
        }
        if (planning) {
          r.requests.push(spec);
          lines.push(back
            ? t("Queued after task {id}: the plan is written again with your changes and comes back to you.", { id: planning.task.id })
            : t("Queued after task {id}: the plan is written again with your changes; the implementation follows it.", { id: planning.task.id }));
          break;
        }
        tasks.push(spec);
        lines.push(back
          ? t("The plan is written again with your changes and comes back to you.")
          : t("The plan is written again with your changes; the implementation follows it."));
        break;
      }
      case "fix": {
        // A bare fix-up takes over the parts planned on the review's recommendation too, and leaves code that belongs upstream
        // to its follow-up: moving it is not a change to this PR.
        const named = c.parts ?? r.parts.filter((p) => (p.state === "listed" && !p.placement) || (p.state === "planned" && p.recommended)).map((p) => p.n);
        const planned: number[] = [];
        const done: number[] = [];
        for (const p of r.parts) {
          if (!named.includes(p.n)) continue;
          if (p.state === "fixed") { done.push(p.n); continue; }
          p.state = "planned";
          // A person's fix is theirs: its failure asks them, even for a part the review's recommendation planned.
          delete p.recommended;
          delete p.droppedBy;
          delete p.droppedAt;
          planned.push(p.n);
        }
        const unstarted = r.goal === null;
        const nothing = c.parts === null && !planned.length && !done.length;
        if (unstarted) start("review");
        else if (nothing && r.goal === "merge" && !(fixUpBlind && reviewEnded)) r.fullReview = true;
        if (planned.length) lines.push(t("Planned: part {parts}.", { parts: listOf(planned) }));
        if (done.length) lines.push(t("Part {parts} is fixed already.", { parts: listOf(done) }));
        if (nothing) {
          const merging = list.some((x) => x.word === "merge");
          const approved = r.approved !== null || merging;
          if (fixUpBlind && reviewEnded) {
            // The full review since the start left nothing open: no new review runs for the fix-up.
            lines.push(t("The full review found nothing left to fix."));
            if (!merging) lines.push(approved ? t("AutoCraft goes on to the merge on green CI.") : t("It comes back with one recommendation."));
          } else {
            lines.push(!fixUpBlind || approved ? t("Nothing is listed to fix yet: a full review finds what to fix first.")
              : !unstarted ? t("Nothing is listed to fix yet: the full review finds what to fix, AutoCraft fixes it, and it comes back with one recommendation.")
              : t("Fix-up started by {login}: a full review finds what to fix, AutoCraft fixes it, and it comes back with one recommendation.", who));
          }
        }
        break;
      }
      case "drop": {
        const [p] = partNamed(r, c.part);
        if (!p || p.state === "fixed") break;
        p.state = "dropped";
        p.droppedBy = by.login;
        p.droppedAt = by.at;
        lines.push(t("Dropped: part {n}.", { n: p.n }));
        break;
      }
      case "do": {
        const words = wordsOf(c);
        const spec = doSpec(words.instruction, c.form, undefined, words.chose, c.form === "push" ? answeredParts() : {});
        if (c.form === "read-only") {
          tasks.push(spec);
          lines.push(t("Asked: {what}", { what: c.instructions }));
        } else placePushing(spec, c.instructions);
        break;
      }
      case "answer": {
        // The task that asked runs again with the answer; an answer to a question no such task asked is free-form work in its words.
        const again = taskAgain(o.question, o.asker);
        const words = wordsOf(c);
        if (!again) {
          placePushing(doSpec(words.instruction, "push", undefined, words.chose, answeredParts()), c.instructions);
          break;
        }
        const instruction = c.chosen ? withLine(again.instruction, words.instruction) : answeredInstruction(again.instruction, by.login, c.instructions);
        const spec: TaskSpec = {
          item: row.item, kind: again.kind, scope: again.scope, pushes: pushesOf(again.kind, again.scope), instruction,
          trigger: {
            ...againTrigger(again.trigger), replyTo, ...(o.question ? { questionId: o.question.id, asked: o.question.text } : {}), ...(o.said ? { said: o.said } : {}),
            ...(words.chose !== undefined ? { chose: words.chose } : {}),
          },
          requestedBy: by, headAtStart: o.head,
        };
        const what = t("{kind} again with the answer of {login}", { kind: again.kind, login: by.login });
        if (spec.pushes) placePushing(spec, what);
        else {
          tasks.push(spec);
          lines.push(t("Queued: {what}.", { what }));
        }
        break;
      }
      case "update": {
        // The conflict kind is the whole merge of the default branch: nothing to do when the branch holds it, a clean merge pushed
        // with no model, or conflicts a model resolves. Its key ties the work after it to this update, not to another message's.
        const key = `${by.via}:${by.login}:${by.at}:${++updates}`;
        placePushing({ item: row.item, kind: "conflict", scope: null, pushes: pushesOf("conflict", null), instruction: null, trigger: { replyTo, update: key }, requestedBy: by, headAtStart: o.head },
          t("update {ref} with its default branch", { ref: refText(row) }));
        updating = key;
        if (heldFirst) r.updateFirst = { key, by: by.login };
        break;
      }
      case "autorepin": {
        const target = "target" in c && typeof c.target === "string" ? c.target : null;
        if (repinTarget(target) !== "off") {
          placePushing(doSpec(target, "push", "autorepin"), target ? t("autorepin {target}", { target }) : t("autorepin"));
          break;
        }
        // `autorepin off` ends the autorepins people asked for: the live one and those queued behind other work. The one AutoCraft
        // starts by itself for a merged pin is not a person's and stays.
        const live = o.live.pushing?.task;
        const ended = live && isRepin(live) && live.requestedBy !== null && !replaced.includes(live.id) ? [live.id] : [];
        replaced.push(...ended);
        const waiting = r.requests.filter(isRepin).length;
        r.requests = r.requests.filter((s) => !isRepin(s));
        lines.push(ended.length || waiting
          ? t("Autorepin turned off by {login}.", who)
          : t("Nothing to turn off: no autorepin waits on {ref}.", { ref: refText(row) }));
        break;
      }
      case "ask-author":
        r.authorAsk = { by, at: by.at, ...(c.words ? { text: c.words } : {}) };
        if (o.author) {
          // Words over GitHub's comment limit are posted whole in several comments (commentPieces); the mention starts the first.
          const [body, ...more] = commentPieces(scrub(c.words ?? t("Could you finish or fix this? AutoCraft goes on after your next push or reply.")), GITHUB_COMMENT_MAX - 1_000 - o.author.length - 2);
          effects.push({
            item: row.item, as: null, key: `ask-author:${itemId(row.item)}:${by.login}:${by.at}`, kind: "ask-author", author: o.author,
            body: body ?? "", ...(more.length && { more }),
          });
        }
        lines.push(t("Asked the author; AutoCraft waits for their push or reply."));
        break;
      case "hold":
      case "backlog":
        if (r.parked?.kind === c.word) {
          lines.push(c.word === "hold" ? t("{ref} is on hold already.", { ref: refText(row) }) : t("{ref} is in the backlog already.", { ref: refText(row) }));
          break;
        }
        r.parked = { kind: c.word, by: by.login, at: by.at };
        clearWork();
        lines.push(c.word === "hold" ? t("On hold by {login}.", who) : t("Moved to the backlog by {login}.", who));
        break;
      case "resume":
        if (!r.parked) break;
        r.parked = null;
        lines.push(t("Resumed by {login}.", who));
        break;
      case "close": {
        const reason = c.reason?.as ?? "completed";
        effects.push({
          item: row.item, as: by.login, key: `close:${itemId(row.item)}:${by.login}:${by.at}`, kind: "close", reason,
          ...(c.reason?.as === "duplicate" ? { duplicateOf: c.reason.of } : {}),
          ...(c.comment ? { comment: `${by.login}: ${c.comment}` } : {}),
        });
        // A closed item has no goal work: nothing is left for next() to start behind the close.
        r.goal = null;
        r.afterReview = null;
        r.approved = null;
        clearWork();
        lines.push(c.reason?.as === "duplicate"
          ? t("Closing as a duplicate of {of}, as {login}.", { of: `${c.reason.of.repo}#${c.reason.of.number}`, login: by.login })
          : reason === "not-planned" ? t("Closing as not planned, as {login}.", who) : t("Closing as completed, as {login}.", who));
        break;
      }
      case "ignore": {
        // The ignore names the head the link was read at, so it holds for that link whatever the PR's head is now. An item the
        // row's `after` names leaves it.
        for (const l of linkedNamed(o.linked ?? [], c.target)) {
          const after = (r.after ?? []).filter((k) => itemId(k) !== itemId(l.item));
          if (after.length !== (r.after ?? []).length) {
            if (after.length) r.after = after; else delete r.after;
            if (l.after) continue;
          }
          if (!r.ignored.some((x) => x.item?.repo === l.item.repo && x.item?.number === l.item.number && x.head === l.head)) r.ignored = [...r.ignored, { item: l.item, head: l.head }];
        }
        for (const p of pinsNamed(o.offDefault ?? [], c.target)) {
          if (!r.ignored.some((x) => x.pin?.repo === p.upstream && x.pin?.commit === p.commit && x.head === p.head)) r.ignored = [...r.ignored, { pin: { repo: p.upstream, commit: p.commit }, head: p.head }];
        }
        lines.push(t("Goes on without waiting for {target}.", { target: c.target }));
        break;
      }
      case "weight":
        r.weight = Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, Math.round(c.weight)));
        r.weightAuto = false;
        r.weightGiven = true;
        lines.push(t("Weight {n}.", { n: r.weight }));
        break;
      case "take":
        if (r.started?.login !== AUTO_RULE) break;
        r.started = by;
        // The taker's work is a person's: an approval the automatic rule gave becomes theirs, so no switch pauses it.
        if (r.approved?.login === AUTO_RULE) r.approved = by;
        lines.push(t("Taken over by {login}.", who));
        break;
      case "after": {
        const on = [...new Map(c.on.map((k) => [itemId(k), { repo: k.repo, number: k.number }])).values()];
        r.after = on;
        // An earlier `ignore` of the same item (a text link) would drop it from the wait: naming it again takes the ignore back.
        r.ignored = r.ignored.filter((x) => !(x.item && on.some((k) => itemId(k) === itemId(x.item!))));
        // The tasks AutoCraft queued for the work and no run took wait too: next() queues them again once the items have landed.
        for (const x of [o.live.pushing, ...o.live.readOnly]) if (x && !x.claimed && x.task.requestedBy === null && !replaced.includes(x.task.id)) replaced.push(x.task.id);
        lines.push(t("Waits for {items} to land before the work starts.", { items: on.map(itemId).join(", ") }));
        break;
      }
      case "release":
        r.goal = null;
        r.approved = null;
        r.started = null;
        r.fullReview = false;
        r.afterReview = null;
        r.authorAsk = null;
        r.parked = null;
        clearWork();
        lines.push(t("Released by {login}; nothing is started.", who));
        break;
    }
  }
  // Work a person asked for that did not run holds the merge (ItemRow.droppedWork) until a person merges, sends work, or answers
  // its question.
  const answersDropped = o.question?.cause.kind === "decision" && o.question.cause.rule === "dropped-work" && answersQuestion(commands);
  if (r.droppedWork?.length && by.login !== AUTO_RULE && (answersDropped || list.some(endsDropped))) {
    r.droppedWork = null;
    lines.push(t("The merge no longer waits for the work that did not run."));
  }
  // Set after the loop: a merge in the same message ("fix-up and merge") starts its goal after the fix-up. An item approved for
  // merge plans the review's blocking and recommended findings anyway (reduce.ts addFindings), and the rest are follow-ups.
  if (fixUpBlind && !reviewEnded && r.goal !== null && r.approved === null) r.afterReview = "fix-up";
  // A hold, backlog, close or release ends every pushing request of this message too; a question asked beside it still runs.
  const kept = all ? tasks.filter((x) => !x.pushes) : tasks;
  return {
    row: r, tasks: kept, effects, cancel: all ? "all" : replaced, queuedBehind: all ? null : queuedBehind,
    line: lines.join(" ") || t("Nothing changed on {ref}.", { ref: refText(row) }),
  };
}
