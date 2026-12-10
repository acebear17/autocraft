// Task kind `review` (design 3.3): eight scopes on a read-only session; `investigate` is the issue review of a bug, whose
// recommendation the harness builds from its verdict (src/task/investigate.ts). Findings come back as parts (the reducer numbers them:
// on an item approved for merge the blocking ones, those the full review's recommendation names for fixing and the pre-merge
// review's non-blocking ones in files the PR changes are planned, the rest listed and filed as follow-ups at the merge); a delta
// review says whether the new commits are accepted; a full or issue review ends with one recommendation; a named question of
// scope, policy or architecture is a decision. The review's text is posted on the item in the post format.
import { isIssueReview, REVIEW_SCOPES, type Break, type FailedEnd, type Finding, type FindingClass, type KindModule, type Placement, type ReviewScope, severityOf, type RunEnd, type SessionInput, type SessionReport, type StatementConflict, type Task, type TaskResult } from "../contract.ts";
import type { Command } from "../../commands/contract.ts";
import { parse } from "../../commands/parse.ts";
import { COMMAND_TEXT_MAX } from "../../commands/parsed.ts";
import { commandsOf } from "../../commands/request.ts";
import { issueDecision } from "../../commands/apply.ts";
import { RECOMMENDED } from "./report.ts";
import { t, tk } from "../../i18n/index.ts";
import { knownOwner } from "../../owners.ts";
import { cleanLine, stripLinks } from "../review/post-format.ts";
import { splitDiff } from "../review/diff.ts";
import { firstNewPart, reviewPrompt } from "../review/prompts.ts";
import { reviewBeforeRun, reviewContext, reviewContextDeps } from "../review/context.ts";
import { lintReview, stripReview } from "../review/lint.ts";
import { classifyPostMerge } from "../review/classify.ts";
import { findingClassOf } from "../review/blocking-ask.ts";
import { runTask } from "../session.ts";
import { steerTracker } from "../review/steer.ts";
import { RunRows } from "../run-rows.ts";
import { carriedReview, reviewPasses } from "../review/variant.ts";
import { investigationOf, investigationRecommendation } from "../investigate.ts";

export const FINDINGS_MAX = 30;
export const OPTIONS_MAX = 4;
const TITLE_CHARS = 200;
/** Model prose a result keeps (a finding's detail, the summary, recommendation and question text): well above what a model writes, so the post shows it whole. */
export const PROSE_CHARS = 20_000;
const DETAIL_CHARS = PROSE_CHARS;
const TEXT_CHARS = PROSE_CHARS;
const WHY_CHARS = 300;

const scopeOf = (task: Task): ReviewScope => ((REVIEW_SCOPES as readonly unknown[]).includes(task.scope) ? task.scope as ReviewScope : "full");
const failed = (why: string, result?: TaskResult): FailedEnd => ({ end: "outcome", outcome: "failed", why, ...(result && { result }) });
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "");

/**
 * A report's class: a class word read loosely (findingClassOf), null for "does not block", `unknown` for a word that names no
 * class, undefined when absent.
 */
export function classOf(v: unknown): FindingClass | null | "unknown" | undefined {
  if (v === null) return null;
  if (typeof v !== "string" || !v.trim()) return undefined;
  const c = findingClassOf(v);
  return c === undefined ? "unknown" : c;
}

/**
 * A finding's placement: an upstream the task listed (matched without case), with where its follow-up is filed ("here" unless
 * the report says "upstream"). Undefined for anything else.
 */
function placementOf(v: unknown, upstreams: readonly string[]): Placement | undefined {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || typeof o.upstream !== "string") return undefined;
  const want = o.upstream.trim().toLowerCase().replace(/^.*\//, "");
  const upstream = upstreams.find((u) => u.toLowerCase() === want);
  if (!upstream) return undefined;
  const at = o.issue_in ?? o.issueIn;
  return { upstream, issueIn: typeof at === "string" && at.trim().toLowerCase() === "upstream" ? "upstream" : "here" };
}

/**
 * The findings a report lists, kept to the shape and sizes a part has; one without a title is dropped. With `first`, the first
 * new part number the prompt gave, each keeps the number its place in the report's list gives it (`n`). A class makes a finding
 * blocking and null makes it not. A class word that names none keeps the finding blocking with no class, so the post-merge
 * classifier or a person reads it; with no class at all, `blocking: true` keeps it blocking with no class. A placement that
 * names one of `upstreams` (the task's list) makes a finding without a blocking class a placement finding, which never blocks.
 * A severity is kept when it is high, medium or low (case aside).
 */
export function findingsOf(v: unknown, first?: number, upstreams: readonly string[] = []): Finding[] {
  if (!Array.isArray(v)) return [];
  const out: Finding[] = [];
  for (const [i, x] of v.entries()) {
    if (out.length >= FINDINGS_MAX) break;
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object") continue;
    const title = text(o.title, TITLE_CHARS);
    if (!title) continue;
    const file = text(o.file, 300).replace(/^\/?work\/src\//, "").replace(/^\.?\//, "");
    const line = typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    const named = classOf(o.class);
    // A finding with a blocking class stays blocking: its placement is dropped.
    const placement = named && named !== "unknown" ? undefined : placementOf(o.placement, upstreams);
    const read = placement ? null : named;
    const cls = read === "unknown" ? undefined : read;
    const blocking = read === "unknown" || (read === undefined ? o.blocking === true : read !== null);
    const why = cls ? text(o.why, WHY_CHARS) : "";
    // A fix-check names the part a finding says the fix did not make (reviewEnd keeps it only for a part the fix targeted).
    const part = typeof o.part === "number" && Number.isInteger(o.part) && o.part > 0 ? o.part : undefined;
    const severity = severityOf(o.severity);
    out.push({ title, detail: typeof o.detail === "string" ? o.detail.trim().slice(0, DETAIL_CHARS) : "", blocking, ...(cls && { class: cls }), ...(why && { why }), ...(file && { file }), ...(file && line && { line }), ...(first !== undefined && { n: first + i }), ...(placement && { placement }), ...(part !== undefined && { part }), ...(severity && { severity }) });
  }
  return out;
}

/** The most uncovered files a report keeps, and the characters of each path. */
export const UNCOVERED_MAX = 500;
const PATH_CHARS = 300;

/** The changed files a report says the review did not read: distinct paths, without a leading /work/src/. */
export function uncoveredOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const x of v) {
    if (out.size >= UNCOVERED_MAX) break;
    const path = text(x, PATH_CHARS).replace(/^\/?work\/src\//, "").replace(/^\.?\//, "");
    if (path) out.add(path);
  }
  return [...out];
}

export const CONFLICT_REASON_CHARS = 300;

/**
 * The owner statements a report says the change goes against: entries naming a statement the prompt listed (by its number, from
 * 1), one per statement, each with a reason. Anything else is left out.
 */
export function conflictsOf(v: unknown, statements: readonly string[]): StatementConflict[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<number>(), out: StatementConflict[] = [];
  for (const x of v) {
    const o = x as Record<string, unknown> | null;
    const n = o && typeof o === "object" ? o.statement : undefined;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > statements.length || seen.has(n)) continue;
    const reason = text(o!.reason, CONFLICT_REASON_CHARS);
    if (!reason) continue;
    seen.add(n);
    out.push({ statement: statements[n - 1]!, reason });
  }
  return out;
}

/** The most consumers a review's `breaks` keeps. */
export const BREAKS_MAX = 20;

/**
 * The consumers a report says the change breaks: entries naming a consumer the task listed (without case, an `owner/` prefix
 * dropped), with a positive whole number of uses, one per consumer, at most BREAKS_MAX. Anything else is left out.
 */
export function breaksOf(v: unknown, consumers: readonly string[]): Break[] {
  if (!Array.isArray(v) || !consumers.length) return [];
  const out = new Map<string, Break>();
  for (const x of v) {
    if (out.size >= BREAKS_MAX) break;
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || typeof o.consumer !== "string") continue;
    const want = o.consumer.trim().toLowerCase().replace(/^.*\//, "");
    const consumer = consumers.find((c) => c.toLowerCase() === want);
    const uses = o.uses;
    if (!consumer || out.has(consumer) || typeof uses !== "number" || !Number.isSafeInteger(uses) || uses < 1) continue;
    out.set(consumer, { consumer, uses });
  }
  return [...out.values()];
}

/** The commands text of a report: a string, or a list of strings joined as one; null for anything else. */
function commandsText(v: unknown): string | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : typeof v === "string" ? v : null;
}

/**
 * The commands a report names, written as a maintainer would write them ("fix 3, then merge"); a list of such texts is read as
 * one. Null when the text is not plain commands, is only a yes, or is longer than the parser's own limit (COMMAND_TEXT_MAX, the
 * one a maintainer's commands have): the text is never cut, so an `implement:` or `plan:` reaches the next task whole or not at
 * all. The recommendation's text is shown whole (closingLine).
 */
export function commandsFrom(v: unknown, repo: string): Command[] | null {
  const s = commandsText(v);
  if (!s?.trim() || s.length > COMMAND_TEXT_MAX) return null;
  const p = parse(s, { repo, titles: true });
  if (p.kind === "ambiguous") return null;
  const c = commandsOf(p, { repo, parts: null });
  return c.length && !c.some((x) => x.word === "yes") ? c : null;
}

/**
 * The report's recommendation: its text and the commands a yes runs. An issue review's is read as one decision (issueDecision:
 * no close beside the work it recommends).
 */
function recommendationOf(v: unknown, repo: string, scope: ReviewScope): TaskResult["recommendation"] | undefined {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return undefined;
  const read = commandsFrom(o.commands ?? o.command, repo);
  const commands = read && scope === "issue" ? issueDecision(read) : read;
  const words = text(o.text, TEXT_CHARS);
  return commands?.length && words ? { text: words, commands } : undefined;
}

/** The commands a recommendation gave, quoted for a failure's reason (": `…`"), or nothing when it gave none. */
function unreadCommands(v: unknown): string {
  const o = v as Record<string, unknown> | null;
  const c = o && typeof o === "object" ? o.commands ?? o.command : undefined;
  const s = Array.isArray(c) ? c.filter((x) => typeof x === "string").join(", ") : typeof c === "string" ? c : "";
  const one = s.replace(/\s+/g, " ").replace(/`/g, "'").trim();
  return one ? `: \`${one.length > 200 ? `${one.slice(0, 200)}…` : one}\`` : "";
}

/** The plain decisions of a scope, as a person writes them: the options of a recommendation whose commands did not read. */
const PLAIN_DECISIONS: Record<"issue" | "full", readonly [label: string, commands: string][]> = {
  issue: [[tk("Ask the reporter"), "ask author"], [tk("Implement it"), "implement"], [tk("Backlog it"), "backlog"], [tk("Close it"), "close"]],
  full: [[tk("Ask the author"), "ask author"], [tk("Fix up, then merge"), "fix-up, then merge"], [tk("Close it"), "close"]],
};

/**
 * The question a full or issue review comes back with when its recommendation has text but its commands do not read: the text and
 * the commands as written (quoted as unreadCommands quotes them), with the scope's plain decisions as options, read with the same
 * reader as a model's commands (commandsFrom). A yes runs nothing.
 */
function unreadQuestion(scope: "issue" | "full", repo: string, words: string, recommendation: unknown): NonNullable<TaskResult["question"]> {
  const quoted = unreadCommands(recommendation);
  const o = recommendation as Record<string, unknown> | null;
  const given = o && typeof o === "object" ? o.commands ?? o.command : undefined;
  // Commands given as objects, or a list with any, have nothing to quote but were still given.
  const gave = Array.isArray(given) ? given.length > 0 : typeof given === "string" ? given.trim() !== "" : given != null;
  const said = quoted || gave ? t("Its commands did not read as commands{commands}.", { commands: quoted }) : t("It gave no commands.");
  const options = PLAIN_DECISIONS[scope].flatMap(([label, written]) => {
    const commands = commandsFrom(written, repo);
    return commands ? [{ label: t(label), commands }] : [];
  });
  const text = scope === "issue"
    ? t("The issue review recommends: {text} {said} What should happen with this issue?", { text: words, said })
    : t("The review recommends: {text} {said} What should happen with this pull request?", { text: words, said });
  return { kind: "decision", text, recommendation: [], options, unread: words };
}

/** Commands of an issue review's recommendation that start work on the issue. */
const ISSUE_WORK: ReadonlySet<Command["word"]> = new Set(["implement", "plan"]);
/** Commands that say not to work on an issue now: beside work in one recommendation, a yes could not run both. */
const ISSUE_NOT_NOW: ReadonlySet<Command["word"]> = new Set(["backlog", "ask-author", "hold", "release"]);

/** The command that an issue review's recommendation names beside the work it recommends and that contradicts it, if any. */
function mixedIssueDecision(commands: readonly Command[]): Command["word"] | null {
  if (!commands.some((c) => ISSUE_WORK.has(c.word))) return null;
  return commands.find((c) => ISSUE_NOT_NOW.has(c.word))?.word ?? null;
}

/**
 * The report's question with the options whose commands read plainly; at most OPTIONS_MAX. Its recommendation is the report's own,
 * else the option marked recommended (report.ts RECOMMENDED).
 */
function questionOf(v: unknown, repo: string, kind: "decision" | "author-work"): TaskResult["question"] | undefined {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return undefined;
  const q = text(o.text, TEXT_CHARS);
  if (!q) return undefined;
  const read = (Array.isArray(o.options) ? o.options : []).flatMap((x) => {
    const p = x as Record<string, unknown> | null;
    if (!p || typeof p !== "object") return [];
    const written = text(p.label, 120), commands = commandsFrom(p.commands ?? p.command, repo);
    if (!written || !commands) return [];
    const marked = p.recommended === true || RECOMMENDED.test(written);
    return [{ label: written.replace(RECOMMENDED, "") || written, commands, marked }];
  }).slice(0, OPTIONS_MAX);
  const recommendation = commandsFrom(o.recommendation, repo) ?? read.find((x) => x.marked)?.commands ?? [];
  return { kind, text: q, recommendation, options: read.map(({ label, commands }) => ({ label, commands })) };
}

/**
 * Whether a review's text is posted on the item: a full or issue review always; others when they found something or did not
 * accept. A post-merge review files its findings as issues, and the check of AutoCraft's own fix-up says nothing on the item.
 */
function posts(scope: ReviewScope, r: TaskResult): boolean {
  switch (scope) {
    case "full": case "issue": case "investigate": return true;
    case "final": case "pre-merge": return !!r.findings?.length;
    case "delta": return r.accepted === false || !!r.findings?.length;
    case "post-merge": case "fix-check": return false;
  }
}

/**
 * The findings a scope keeps. A pre-merge review marks each non-blocking finding in a file the PR's diff changes (`inPr`): it is
 * fixed before the merge (src/item/reduce.ts addFindings). A fix-check keeps the blocking findings and any finding that names a part
 * the fix targeted (whatever its class: a recommended part not made does not block), and a finding's `part` only when the fix
 * targeted that part.
 */
function scopedFindings(scope: ReviewScope, task: Task, findings: Finding[], diff: string | null | undefined): Finding[] {
  if (scope === "pre-merge") {
    const changed = new Set(diff ? splitDiff(diff).map((f) => f.path) : []);
    return findings.map((f) => (!f.blocking && f.file && changed.has(f.file) ? { ...f, inPr: true as const } : f));
  }
  if (scope === "fix-check") {
    const targeted = new Set(task.trigger.parts ?? []);
    const names = (f: Finding): boolean => f.part !== undefined && targeted.has(f.part);
    return findings.filter((f) => f.blocking || names(f)).map(({ part, ...f }) => (part !== undefined && targeted.has(part) ? { ...f, part } : f));
  }
  return findings.map(({ part: _p, ...f }) => f);
}

function verdictLine(scope: ReviewScope, task: Task, r: TaskResult): string {
  if (scope === "issue") return t("Issue review.");
  if (scope === "investigate") {
    switch (r.investigation?.verdict) {
      case "confirmed": return t("Bug investigation: reproduced.");
      case "cannot-reproduce": return t("Bug investigation: could not reproduce.");
      case "already-fixed": return t("Bug investigation: already fixed.");
      case "not-a-bug": return t("Bug investigation: not a bug.");
      default: return t("Bug investigation.");
    }
  }
  if (scope === "delta" && r.accepted === false) return t("The commits after {from} need a maintainer's decision.", { from: short(task.trigger.from) || t("the reviewed head") });
  if ((r.findings ?? []).some((f) => f.blocking)) return t("Blocking problems found:");
  return r.findings?.length ? t("Nothing found that blocks the merge. Other findings:") : t("No blocking problems found.");
}

function closingLine(scope: ReviewScope, r: TaskResult, clean: (s: string, max?: number) => string): string {
  if (r.recommendation) return t("Recommendation: {text}", { text: clean(r.recommendation.text) });
  if (r.question?.unread) return t("Recommendation: {text}", { text: clean(r.question.unread) });
  if (scope === "delta" && r.accepted === false) return t("Recommendation: a maintainer decides whether the new commits stay.");
  if ((r.findings ?? []).some((f) => f.blocking)) return t("Recommendation: fix the blocking problems above before the merge.");
  // A pre-merge review's non-blocking findings in the PR's files are fixed in one fix-up before the merge (reduce.ts addFindings).
  if (scope === "pre-merge" && (r.findings ?? []).some((f) => f.inPr && !f.placement)) return t("Recommendation: AutoCraft fixes the findings in this pull request's files before the merge.");
  return t("Recommendation: merge after CI passes.");
}

function classWord(c: FindingClass): string {
  switch (c) {
    case "regression": return t("regression");
    case "security": return t("security");
    case "data-loss": return t("data loss");
    case "off-purpose": return t("not what the PR says");
  }
}

/**
 * The review as posted. The note line that names the model is added by src/github/write.ts; the text names no product (but the label
 * line of a review run on its author's own Task Runner, restrictedLabel) and ends with the recommendation. Model text is cleaned: no mentions, raw HTML, or links outside the repo's owner.
 */
export function reviewPost(task: Task, r: TaskResult): string {
  const scope = scopeOf(task);
  const owner = knownOwner(task.item.repo) ?? undefined;
  const clean = (s: string, max?: number): string => cleanLine(stripLinks(s.replace(/\s+/g, " "), owner), max);
  const head = verdictLine(scope, task, r);
  const summary = clean(r.summary);
  const foot = !task.headAtStart ? ""
    : r.steeredTo ? t("Reviewed at {head}, with the commits pushed up to {to}.", { head: short(task.headAtStart), to: short(r.steeredTo) })
    : t("Reviewed at {head}.", { head: short(task.headAtStart) });
  const rec = closingLine(scope, r, clean);
  const line = (f: Finding): string => `- ${clean(`${f.class ? `[${classWord(f.class)}] ` : ""}${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}${f.detail ? `: ${f.detail}` : ""}`)}`;
  const findings = r.findings ?? [];
  const blocking = findings.filter((f) => f.blocking), later = findings.filter((f) => !f.blocking);
  const both = blocking.length > 0 && later.length > 0;
  // An investigation names where the bug goes wrong, and the test that shows it.
  const inv = r.investigation;
  const cause = inv?.rootCause ? [
    clean(t("Root cause: {text}", { text: inv.rootCause.text })),
    ...inv.rootCause.locations.map((l) => `- ${clean(`${l.file}:${l.line}${l.evidence ? `: ${l.evidence}` : ""}`)}`),
    ...(inv.test ? ["", clean(t("Failing test: {path}", { path: inv.test.path }))] : []),
  ] : [];
  const lists = [...cause, ...(both ? [t("Blocking:")] : []), ...blocking.map(line), ...(both ? ["", t("Not blocking:")] : []), ...later.map(line)];
  // Every line is posted whole; a body over GitHub's comment limit is split into several comments (src/item/reduce.ts postReply).
  return [restrictedLabel(task), head, summary, lists.join("\n"), foot, rec].filter(Boolean).join("\n\n");
}

/**
 * The first line of a review that ran on its author's own restricted Task Runner (src/remote/restricted.ts): what it is, so nobody
 * takes it for AutoCraft's own review; empty for any other.
 */
export function restrictedLabel(task: Pick<Task, "restricted">): string {
  return task.restricted ? t("_Automated AutoCraft review, run on the author's own Task Runner. AutoCraft does not use it for any decision; a maintainer's review runs on AutoCraft's own Task Runners._") : "";
}

/**
 * The run's end from the session's report. A review never pushes. `nothing-to-do` is read as a reply (a review that found
 * nothing has replied; for a delta review, unless it says otherwise, the commits are accepted). A delta review that does not
 * say whether the commits are accepted, a decision without a readable question, an issue review, or a full review of an item
 * whose goal is review, that does not ask for a decision and has no recommendation whose text and commands read (one whose
 * commands are over COMMAND_TEXT_MAX says so), or an issue review whose recommendation names work beside a backlog, ask-author,
 * hold or release, fails the try; except that such a review whose recommendation has text but commands that do not read comes
 * back as a maintainer's question that shows both (unreadQuestion). A full review's `nothing-to-do` with no finding may leave the
 * recommendation out.
 */
export function reviewEnd(task: Task, report: SessionReport, input?: SessionInput): RunEnd {
  const scope = scopeOf(task);
  const repo = task.item.repo;
  const raw = report as SessionReport & Record<string, unknown>;
  const summary = typeof report.summary === "string" ? report.summary.trim().slice(0, PROSE_CHARS) : "";
  if (report.outcome === "failed") return { ...failed(summary || "the review could not be done"), ...(report.cannot && { cannot: report.cannot }) };
  if (report.outcome === "pushed") return failed("a review reported a push");
  const ofIssue = scope === "issue" || scope === "investigate";
  const findings = ofIssue ? [] : scopedFindings(scope, task, findingsOf(raw.findings, input ? firstNewPart(input.parts) : undefined, input?.context?.upstreams ?? []), input?.diff);
  const accepted = typeof raw.accepted === "boolean" ? raw.accepted : report.outcome === "nothing-to-do" ? true : undefined;
  const conflicts = conflictsOf(raw.conflicts, input?.ownerStatements ?? []);
  const uncovered = ofIssue ? [] : uncoveredOf(raw.uncovered);
  const breaks = scope === "full" ? breaksOf(raw.breaks, input?.consumers ?? []) : [];
  const result: TaskResult = {
    summary, ...(findings.length && { findings }), ...(scope === "delta" && accepted !== undefined && { accepted }), ...(conflicts.length && { conflicts }), ...(uncovered.length && { uncovered }),
    ...(breaks.length && { breaks }),
  };
  if (scope === "full" || scope === "issue") {
    const rec = recommendationOf(raw.recommendation, repo, scope);
    // An issue review with no recommendation, or one without text, would come back as a question nobody needs (`review and
    // implement` would stop at it), and a goal review's full review would come back as a plain merge no review recommended; a fresh
    // review is tried instead. One with text whose commands do not read asks a maintainer, with the text. Any other goal asks no
    // question from it, and a clean review that left it out has nothing to recommend.
    const clean = report.outcome === "nothing-to-do" && !findings.length && raw.recommendation == null;
    const needed = scope === "issue" || (input?.standing?.goal === "review" && !clean);
    if (!rec && needed && report.outcome !== "needs-decision") {
      const what = scope === "issue" ? "an issue review" : "a full review";
      const o = raw.recommendation as Record<string, unknown> | null;
      const written = o && typeof o === "object" ? commandsText(o.commands ?? o.command) : null;
      if (written && written.length > COMMAND_TEXT_MAX) return failed(`${what}'s recommended commands are longer than the ${COMMAND_TEXT_MAX} characters a command takes`, result);
      const read = o && typeof o === "object" ? commandsFrom(o.commands ?? o.command, repo) : null;
      if (read && (scope === "issue" ? issueDecision(read) : read).length) return failed(`${what}'s recommendation had no text`, result);
      // Its text still says what the review recommends: a maintainer decides from it, as a fresh review would likely write the same.
      const words = o && typeof o === "object" ? text(o.text, TEXT_CHARS) : "";
      if (words) {
        result.question = unreadQuestion(scope, repo, words, raw.recommendation);
        result.reply = reviewPost(task, result);
        return { end: "outcome", outcome: "needs-decision", result };
      }
      return failed(`${what} gave no recommendation whose commands read${unreadCommands(raw.recommendation)}`, result);
    }
    const mixed = scope === "issue" && rec ? mixedIssueDecision(rec.commands) : null;
    if (mixed) return failed(`an issue review recommended both implementing and ${mixed}`, result);
    if (rec) result.recommendation = rec;
  }
  if (report.outcome === "needs-decision") {
    if (ofIssue || scope === "post-merge" || scope === "pre-merge" || scope === "fix-check") return failed(`a ${scope} review asked for a decision`, result);
    const q = questionOf(raw.question, repo, scope === "delta" && accepted === false ? "author-work" : "decision");
    if (!q) return failed("the review asked for a decision without a readable question", result);
    result.question = q;
    if (posts(scope, result)) result.reply = reviewPost(task, result);
    return { end: "outcome", outcome: "needs-decision", result };
  }
  if (scope === "delta" && accepted === undefined) return failed("the review of the new commits did not say whether they are accepted", result);
  // An investigation's recommendation is the harness's, built from its verdict; one it cannot read fails the try.
  if (scope === "investigate") {
    const read = investigationOf(raw.investigation);
    if (!read.ok) return failed(read.why, result);
    result.investigation = read.investigation;
    result.recommendation = investigationRecommendation(read.investigation, knownOwner(repo) ?? undefined);
  }
  if (posts(scope, result)) result.reply = reviewPost(task, result);
  return { end: "outcome", outcome: "replied", result };
}

export const reviewKind: KindModule & { context: typeof reviewContext } = {
  kind: "review",
  seed: (task) => (scopeOf(task) === "issue" || scopeOf(task) === "investigate" ? { at: "default-head", ref: null } : { at: "head", ref: task.headAtStart }),
  prompt: (input) => reviewPrompt(scopeOf(input.task), input, input.context?.text ?? null),
  scopeSentence: () => null,
  end: reviewEnd,
  beforeRun: (db, task, inputs) => reviewBeforeRun(db, task, { ...reviewContextDeps, prDiff: inputs.prDiff }),
  context: reviewContext,
  lint: (db, task, report, o) => lintReview(db, task, report, o),
  strip: stripReview,
  // A full review under a variant other than the baseline (setting review_variant) runs its passes first.
  passes: async (db, c) => await reviewPasses(db, c, reviewKind),
  carryPasses: carriedReview,
  // A post-merge review's blocking findings without a class are classed before the reducer reads them. A review of a pull request
  // that someone else's push kept running is steered to the new head (src/task/review/steer.ts): its result says when it covers it.
  run: async (db, task, run, deps) => {
    if (task.scope === "post-merge" || isIssueReview(task)) return await classifyPostMerge(db, task, await runTask(db, task, run, reviewKind, deps.session));
    // The steering reads the run's steer record through the rows the run keeps: one look for each read.
    const rows = deps.session.rows ?? new RunRows(db, task.id, run.id);
    const steer = steerTracker(db, task, run.id, () => rows.steerRecord());
    return steeredEnd(task, await runTask(db, task, run, reviewKind, { ...deps.session, rows, turn: steer.wrap(deps.session.turn) }), await steer.steeredTo().catch(() => null));
  },
};

/** A review's end with the newer head its steered calls took (TaskResult.steeredTo), its posted text saying so. */
export function steeredEnd(task: Task, end: RunEnd, to: string | null): RunEnd {
  if (to === null || end.end !== "outcome" || end.outcome === "failed" || end.outcome === "pushed") return end;
  const result: TaskResult = { ...end.result, steeredTo: to };
  if (end.result.reply) result.reply = reviewPost(task, result);
  return { ...end, result };
}
