// Task kind `review` (design 3.3): six scopes on a read-only session; `investigate` is the issue review of a bug, whose
// recommendation the harness builds from its verdict (src/task/investigate.ts). Findings come back as parts (the reducer numbers them:
// on an item approved for merge the blocking ones and those the full review's recommendation names for fixing are planned, the
// rest listed and filed as follow-ups at the merge); a delta
// review says whether the new commits are accepted; a full or issue review ends with one recommendation; a named question of
// scope, policy or architecture is a decision. The review's text is posted on the item in the post format.
import { isIssueReview, REVIEW_SCOPES, type FailedEnd, type Finding, type FindingClass, type KindModule, type Placement, type ReviewScope, type RunEnd, type SessionInput, type SessionReport, type StatementConflict, type Task, type TaskResult } from "../contract.ts";
import type { Command } from "../../commands/contract.ts";
import { parse } from "../../commands/parse.ts";
import { COMMAND_TEXT_MAX } from "../../commands/parsed.ts";
import { commandsOf } from "../../commands/request.ts";
import { issueDecision } from "../../commands/apply.ts";
import { RECOMMENDED } from "./report.ts";
import { t } from "../../i18n/index.ts";
import { knownOwner } from "../../owners.ts";
import { cleanLine, REVIEW_BODY_MAX, stripLinks } from "../review/post-format.ts";
import { firstNewPart, reviewPrompt } from "../review/prompts.ts";
import { reviewBeforeRun, reviewContext, reviewContextDeps } from "../review/context.ts";
import { lintReview, stripReview } from "../review/lint.ts";
import { classifyPostMerge } from "../review/classify.ts";
import { findingClassOf } from "../review/blocking-ask.ts";
import { runTask } from "../session.ts";
import { steerTracker } from "../review/steer.ts";
import { reviewPasses } from "../review/variant.ts";
import { investigationOf, investigationRecommendation } from "../investigate.ts";

export const FINDINGS_MAX = 30;
export const OPTIONS_MAX = 4;
const TITLE_CHARS = 200;
const DETAIL_CHARS = 2000;
const TEXT_CHARS = 1500;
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
    out.push({ title, detail: typeof o.detail === "string" ? o.detail.trim().slice(0, DETAIL_CHARS) : "", blocking, ...(cls && { class: cls }), ...(why && { why }), ...(file && { file }), ...(file && line && { line }), ...(first !== undefined && { n: first + i }), ...(placement && { placement }) });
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

/** The commands text of a report: a string, or a list of strings joined as one; null for anything else. */
function commandsText(v: unknown): string | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : typeof v === "string" ? v : null;
}

/** Whether a commands field carries text longer than COMMAND_TEXT_MAX (so commandsFrom would drop it). */
function tooLongCommands(v: unknown): boolean {
  const s = commandsText(v);
  return s !== null && s.length > COMMAND_TEXT_MAX;
}

/** Reason when a question's recommendation or any option's commands exceed COMMAND_TEXT_MAX; null otherwise. */
function overLongQuestionCommands(v: unknown): string | null {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  if (tooLongCommands(o.recommendation)) return `a review question's recommended commands are longer than the ${COMMAND_TEXT_MAX} characters a command takes`;
  if (Array.isArray(o.options)) {
    for (const x of o.options) {
      const p = x as Record<string, unknown> | null;
      if (p && typeof p === "object" && tooLongCommands(p.commands ?? p.command)) {
        return `a review question option's commands are longer than the ${COMMAND_TEXT_MAX} characters a command takes`;
      }
    }
  }
  return null;
}

/**
 * The commands a report names, written as a maintainer would write them ("fix 3, then merge"); a list of such texts is read as
 * one. Null when the text is not plain commands, is only a yes, or is longer than the parser's own limit (COMMAND_TEXT_MAX, the
 * one a maintainer's commands have): the text is never cut, so an `implement:` or `plan:` reaches the next task whole or not at
 * all. Shortening is only for where the recommendation is shown (closingLine).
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

/** Whether a review's text is posted on the item: a full or issue review always; others when they found something or did not accept. */
function posts(scope: ReviewScope, r: TaskResult): boolean {
  switch (scope) {
    case "full": case "issue": case "investigate": return true;
    case "final": return !!r.findings?.length;
    case "delta": return r.accepted === false || !!r.findings?.length;
    case "post-merge": return false;
  }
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
  if (r.recommendation) return t("Recommendation: {text}", { text: clean(r.recommendation.text, 600) });
  if (scope === "delta" && r.accepted === false) return t("Recommendation: a maintainer decides whether the new commits stay.");
  if ((r.findings ?? []).some((f) => f.blocking)) return t("Recommendation: fix the blocking problems above before the merge.");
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
 * The review as posted. The note line that names the model is added by src/github/write.ts; the text names no product and
 * ends with the recommendation. Model text is cleaned: no mentions, raw HTML, or links outside the repo's owner.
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
  const line = (f: Finding): string => `- ${clean(`${f.class ? `[${classWord(f.class)}] ` : ""}${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}${f.detail ? `: ${f.detail}` : ""}`, 500)}`;
  const findings = r.findings ?? [];
  const blocking = findings.filter((f) => f.blocking), later = findings.filter((f) => !f.blocking);
  const both = blocking.length > 0 && later.length > 0;
  // An investigation names where the bug goes wrong, and the test that shows it.
  const inv = r.investigation;
  const cause = inv?.rootCause ? [
    clean(t("Root cause: {text}", { text: inv.rootCause.text }), 600),
    ...inv.rootCause.locations.map((l) => `- ${clean(`${l.file}:${l.line}${l.evidence ? `: ${l.evidence}` : ""}`, 500)}`),
    ...(inv.test ? ["", clean(t("Failing test: {path}", { path: inv.test.path }), 300)] : []),
  ] : [];
  const lists = [...cause, ...(both ? [t("Blocking:")] : []), ...blocking.map(line), ...(both ? ["", t("Not blocking:")] : []), ...later.map(line)];
  const kept: string[] = [];
  let used = head.length + summary.length + foot.length + rec.length + 120;
  for (const l of lists) {
    if (used + l.length + 1 > REVIEW_BODY_MAX) { kept.push("- …"); break; }
    kept.push(l);
    used += l.length + 1;
  }
  return [head, summary, kept.join("\n"), foot, rec].filter(Boolean).join("\n\n");
}

/**
 * The run's end from the session's report. A review never pushes. `nothing-to-do` is read as a reply (a review that found
 * nothing has replied; for a delta review, unless it says otherwise, the commits are accepted). A delta review that does not
 * say whether the commits are accepted, a decision without a readable question, any recommendation or question whose commands
 * are over COMMAND_TEXT_MAX, an issue review with no recommendation whose text and commands read, or an issue review whose
 * recommendation names work beside a backlog, ask-author, hold or release, fails the try.
 */
export function reviewEnd(task: Task, report: SessionReport, input?: SessionInput): RunEnd {
  const scope = scopeOf(task);
  const repo = task.item.repo;
  const raw = report as SessionReport & Record<string, unknown>;
  const summary = typeof report.summary === "string" ? report.summary.trim().slice(0, 4000) : "";
  if (report.outcome === "failed") return { ...failed(summary || "the review could not be done"), ...(report.cannot && { cannot: report.cannot }) };
  if (report.outcome === "pushed") return failed("a review reported a push");
  const ofIssue = scope === "issue" || scope === "investigate";
  const findings = ofIssue ? [] : findingsOf(raw.findings, input ? firstNewPart(input.parts) : undefined, input?.context?.upstreams ?? []);
  const accepted = typeof raw.accepted === "boolean" ? raw.accepted : report.outcome === "nothing-to-do" ? true : undefined;
  const conflicts = conflictsOf(raw.conflicts, input?.ownerStatements ?? []);
  const uncovered = ofIssue ? [] : uncoveredOf(raw.uncovered);
  const result: TaskResult = {
    summary, ...(findings.length && { findings }), ...(scope === "delta" && accepted !== undefined && { accepted }), ...(conflicts.length && { conflicts }), ...(uncovered.length && { uncovered }),
  };
  if (scope === "full" || scope === "issue") {
    const o = raw.recommendation as Record<string, unknown> | null;
    if (!(scope === "issue" && report.outcome === "needs-decision") && o && typeof o === "object" && tooLongCommands(o.commands ?? o.command)) {
      return failed(`${scope === "issue" ? "an issue" : "a full"} review's recommended commands are longer than the ${COMMAND_TEXT_MAX} characters a command takes`, result);
    }
    const rec = recommendationOf(raw.recommendation, repo, scope);
    // An issue review whose recommendation does not read would come back as a question nobody needs (`review and implement`
    // would stop at it); a fresh review is tried instead.
    if (scope === "issue" && !rec && report.outcome !== "needs-decision") {
      const read = o && typeof o === "object" ? commandsFrom(o.commands ?? o.command, repo) : null;
      if (read && issueDecision(read).length) return failed("an issue review's recommendation had no text", result);
      return failed(`an issue review gave no recommendation whose commands read${unreadCommands(raw.recommendation)}`, result);
    }
    const mixed = scope === "issue" && rec ? mixedIssueDecision(rec.commands) : null;
    if (mixed) return failed(`an issue review recommended both implementing and ${mixed}`, result);
    if (rec) result.recommendation = rec;
  }
  if (report.outcome === "needs-decision") {
    if (ofIssue || scope === "post-merge") return failed(`a ${scope} review asked for a decision`, result);
    const q = questionOf(raw.question, repo, scope === "delta" && accepted === false ? "author-work" : "decision");
    if (!q) return failed("the review asked for a decision without a readable question", result);
    const overLong = overLongQuestionCommands(raw.question);
    if (overLong) return failed(overLong, result);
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
  // A post-merge review's blocking findings without a class are classed before the reducer reads them. A review of a pull request
  // that someone else's push kept running is steered to the new head (src/task/review/steer.ts): its result says when it covers it.
  run: async (db, task, run, deps) => {
    if (task.scope === "post-merge" || isIssueReview(task)) return await classifyPostMerge(db, task, await runTask(db, task, run, reviewKind, deps.session));
    const steer = steerTracker(db, task, run.id);
    return steeredEnd(task, await runTask(db, task, run, reviewKind, { ...deps.session, turn: steer.wrap(deps.session.turn) }), await steer.steeredTo().catch(() => null));
  },
};

/** A review's end with the newer head its steered calls took (TaskResult.steeredTo), its posted text saying so. */
export function steeredEnd(task: Task, end: RunEnd, to: string | null): RunEnd {
  if (to === null || end.end !== "outcome" || end.outcome === "failed" || end.outcome === "pushed") return end;
  const result: TaskResult = { ...end.result, steeredTo: to };
  if (end.result.reply) result.reply = reviewPost(task, result);
  return { ...end, result };
}
