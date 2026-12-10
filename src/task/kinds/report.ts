// A session's report read into a run's end, for the kinds that push (fix, ci-fix). The report is the model's JSON, so every
// field is checked here before the reducer sees it: a question's commands must be commands, a follow-up needs a title, and
// `cannot` is honoured only for the one rule a task can find (a protected file, design 5.2).
import type { Command } from "../../commands/contract.ts";
import { parse } from "../../commands/parse.ts";
import { commandsOf } from "../../commands/request.ts";
import { severityOf, type CannotBlock, type DescriptionChange, type DescriptionEdit, type FailedEnd, type FollowUp, type OutcomeEnd, type SessionReport, type TaskResult } from "../contract.ts";

const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const ints = (v: unknown): v is number[] => Array.isArray(v) && v.every((n) => Number.isInteger(n) && n > 0);

/** One command as the session wrote it: text a maintainer would type ("drop 2"), read by the parser, or a command object. */
function commandsOfOne(v: unknown, repo: string): Command[] {
  if (str(v)) {
    const p = parse(v, { repo, titles: true });
    return p.kind === "ambiguous" ? [] : commandsOf(p, { repo, parts: null });
  }
  if (!v || typeof v !== "object") return [];
  const c = v as Record<string, unknown>;
  switch (c.word) {
    case "yes": case "review": case "hold": case "backlog": case "resume": case "take": case "release": case "update": return [{ word: c.word }];
    case "merge": return [{ word: "merge", fullReview: c.fullReview === true }];
    case "fix": return c.parts === null || ints(c.parts) ? [{ word: "fix", parts: c.parts }] : [];
    case "drop": return Number.isInteger(c.part) || str(c.part) ? [{ word: "drop", part: c.part as number | string }] : [];
    case "do": return str(c.instructions) ? [{ word: "do", instructions: c.instructions, form: c.form === "read-only" ? "read-only" : "push" }] : [];
    case "ask-author": return [{ word: "ask-author", ...(str(c.words) && { words: c.words }) }];
    default: return [];
  }
}

/**
 * The commands of a list the session wrote, or of one command written alone; an entry that is not a command makes the whole
 * list unreadable (null).
 */
export function commandsFrom(v: unknown, repo: string): Command[] | null {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : str(v) || typeof v === "object" ? [v] : null;
  if (!list) return null;
  const out: Command[] = [];
  for (const x of list) {
    const c = commandsOfOne(x, repo);
    if (!c.length) return null;
    out.push(...c);
  }
  return out;
}

type Question = NonNullable<TaskResult["question"]>;

/** A label's mark that the option is the recommended one ("Recommended: merge main first", "(recommended) …"). */
export const RECOMMENDED = /^\(?recommended\)?\s*[:.\-–—]?\s*/i;

/**
 * `doOptions`: the options are the model's own next instructions, the recommended one first, as the do prompt asks: an option
 * whose commands do not read is `do <label>` in the task's form, and with nothing marked the first option is the recommendation.
 * `again`: the options are instructions for the asking task itself, the recommended one first: an option whose commands do not read
 * is `answer <label>`, which runs the task again with it (apply.ts taskAgain), and with nothing marked the first option is the
 * recommendation.
 */
export type QuestionRead = { doOptions?: "push" | "read-only"; again?: true };

/** Commands that end the item's work for good: a yes runs them only when the model marked their option (questionOf). */
const FINAL: ReadonlySet<Command["word"]> = new Set(["merge", "close"]);
const final = (commands: readonly Command[]): boolean => commands.some((c) => FINAL.has(c.word));

/**
 * The report's question, checked. Maintainers answer in words (owner, 11-24), so a question is read whenever it has text: given
 * as plain text it is a decision with no options. An option's commands are its own, else its label read as plain commands, else
 * (`doOptions`) `do <label>`, else (`again`) `answer <label>`; a label reads as merge or close only on the marked option. When every option reads, the options are kept, so a later yes runs what they say; otherwise the
 * question lists the options' labels in its text and the maintainer answers in words. The recommendation, which a yes runs, is the
 * report's own when it reads, else the option marked recommended (a `recommended` flag or a label that starts with Recommended),
 * else (`doOptions`, `again`) the first option unless it merges or closes. Null only when the question has no text.
 */
export function questionOf(r: SessionReport, repo: string, o: QuestionRead = {}): Question | null {
  const raw: unknown = r.question;
  if (str(raw)) return { kind: "decision", text: raw.trim(), recommendation: [], options: [] };
  const q = raw as Record<string, unknown> | undefined;
  if (!q || typeof q !== "object") return null;
  const text = str(q.text) ? q.text.trim() : str(q.question) ? q.question.trim() : null;
  if (!text) return null;
  const kind = q.kind === "author-work" ? "author-work" : "decision";
  const own = commandsFrom(q.recommendation, repo);
  let readable = true;
  const labels: string[] = [];
  const options: Question["options"] = [];
  let marked: Command[] | null = null;
  let first: Command[] | null = null;
  for (const [i, x] of (Array.isArray(q.options) ? q.options as unknown[] : []).entries()) {
    const option = x && typeof x === "object" ? x as Record<string, unknown> : null;
    const written = str(x) ? x.trim() : option && str(option.label) ? option.label.trim() : null;
    if (!written) { readable = false; continue; }
    const label = written.replace(RECOMMENDED, "") || written;
    labels.push(label);
    const isMarked = option?.recommended === true || RECOMMENDED.test(written);
    const commands = optionCommands(option?.commands, label, repo, o, isMarked);
    if (commands === null) { readable = false; continue; }
    options.push({ label, commands });
    if (i === 0) first = commands;
    if (!marked && isMarked) marked = commands;
  }
  const fallback = (o.doOptions || o.again) && first && !final(first) ? first : null;
  const recommendation = own?.length ? own : marked ?? fallback ?? own ?? [];
  if (readable) return { kind, text, recommendation, options };
  return { kind, text: labels.length ? `${text}\n\n${labels.map((l) => `- ${l}`).join("\n")}` : text, recommendation, options: [] };
}

/**
 * An option's commands: its own when they read and run something, else its label's (see questionOf), which merge or close only on
 * the option the model marked (`marked`); null when none read.
 */
function optionCommands(v: unknown, label: string, repo: string, o: QuestionRead, marked: boolean): Command[] | null {
  const own = commandsFrom(v, repo);
  if (own?.length) return own;
  const said = commandsFrom(label, repo);
  if (said?.length) return final(said) && !marked ? null : said;
  if (o.doOptions) return [{ word: "do", instructions: label, form: o.doOptions }];
  if (o.again) return [{ word: "answer", instructions: label }];
  return own;
}

/** How much of an unread question's text the failed end's reason quotes. */
const ASKED_CHARS = 300;

/**
 * The failed end of a decision whose question cannot be read (it has no text). The question as the model sent it goes on the
 * result, so the stored run and the next try's note show what it asked.
 */
export function unreadQuestionEnd(r: SessionReport, result: TaskResult): FailedEnd {
  const raw = r.question as { text?: unknown } | undefined;
  const asked = (typeof raw?.text === "string" && raw.text.trim() ? raw.text : r.summary).replace(/\s+/g, " ").trim().slice(0, ASKED_CHARS);
  return {
    end: "outcome", outcome: "failed", why: `the session asked for a decision without a readable question; it asked: ${asked}`,
    result: { ...result, unreadQuestion: r.question ?? null },
  };
}

/**
 * The report's follow-ups: each with a title, its body, and where given its file (cut to 300 characters, without a leading
 * /work/src/), its line (a positive integer, only with a file) and its severity (high, medium or low, case aside).
 */
export function followUpsOf(r: SessionReport): FollowUp[] | undefined {
  const list = (Array.isArray(r.followUps) ? r.followUps : []).filter((f) => f && str(f.title)).map((f): FollowUp => {
    const o = f as unknown as Record<string, unknown>;
    const file = str(o.file) ? o.file.trim().slice(0, 300).replace(/^\/?work\/src\//, "").replace(/^\.?\//, "") : "";
    const line = typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    const severity = severityOf(o.severity);
    return { title: f.title.trim(), body: str(f.body) ? f.body : "", ...(file && { file }), ...(file && line && { line }), ...(severity && { severity }) };
  });
  return list.length ? list : undefined;
}

/**
 * The report's `cannot` a failed end keeps: only a protected file the change needs, with its path or reason, the one person-only
 * blocker a task finds. Any other rule, or one with no detail, is a plain failed try.
 */
export function protectedCannot(r: SessionReport): CannotBlock | undefined {
  const c = r.cannot as CannotBlock | undefined;
  return c && c.rule === "protected-file" && str(c.detail) ? { rule: c.rule, detail: c.detail.trim() } : undefined;
}

/** A failed try; `cannot` only for a protected file the change needs (protectedCannot). */
export function failedOf(r: SessionReport): FailedEnd {
  const cannot = protectedCannot(r);
  return { end: "outcome", outcome: "failed", why: r.summary.trim(), result: { summary: r.summary }, ...(cannot && { cannot }) };
}

const MENTION = /(?<![\w`])@(?=[A-Za-z0-9])[\w-]*/g;
const REFERENCE = /(?<![A-Za-z0-9])(?:GH-(\d+)|(?:[\w.-]+\/[\w.-]+)?#(\d+))(?![A-Za-z0-9])/gi;

/**
 * Model text AutoCraft authors on GitHub: no mention pings anyone (its `@` is dropped) and no reference closes or links another
 * item (it becomes "issue 12"). What `keep` already holds
 * (the text an edit replaces) stays as it is, so rewording a line that links or closes an issue keeps its link.
 */
export function plainText(s: string, keep = ""): string {
  const mentions = new Set(keep.match(MENTION)), refs = new Set([...keep.matchAll(REFERENCE)].map((m) => m[0]));
  return s
    .replace(MENTION, (m) => (mentions.has(m) ? m : m.slice(1)))
    .replace(REFERENCE, (m, gh: string | undefined, n: string | undefined) => (refs.has(m) ? m : `issue ${gh ?? n}`));
}

/** A description change's limits: its title, the number of edits, and each edit's texts. */
export const DESCRIPTION_LIMITS = { title: 256, edits: 10, text: 10_000 } as const;

/**
 * The report's change to the pull request's title or description (`description`), checked, for a fix whose trigger's parts are
 * `parts`: the parts it names are among them; the title is trimmed and cut; each edit has the exact text it replaces (`old`, kept as
 * written so it still matches the body) and its replacement, at most DESCRIPTION_LIMITS.edits, and an edit with a text longer than
 * DESCRIPTION_LIMITS.text is dropped, not cut. The new title and texts are
 * model text AutoCraft writes on GitHub, so they mention and link nobody (plainText), except what the edit's `old` already holds. Undefined when no named part is the task's, or
 * when it changes nothing.
 */
export function descriptionOf(r: SessionReport, parts: readonly number[] | undefined): DescriptionChange | undefined {
  const d = r.description;
  if (!d || typeof d !== "object" || Array.isArray(d)) return undefined;
  const o = d as Record<string, unknown>;
  const named = ints(o.parts) ? o.parts : Number.isInteger(o.parts) && (o.parts as number) > 0 ? [o.parts as number] : [];
  const own = [...new Set(named.filter((n) => (parts ?? []).includes(n)))];
  if (!own.length) return undefined;
  const title = str(o.title) ? plainText(o.title).replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_LIMITS.title) : "";
  const edits: DescriptionEdit[] = [];
  for (const e of Array.isArray(o.edits) ? o.edits as unknown[] : []) {
    if (edits.length >= DESCRIPTION_LIMITS.edits) break;
    if (!e || typeof e !== "object") continue;
    const x = e as Record<string, unknown>;
    if (!str(x.old) || typeof x.new !== "string") continue;
    // An edit with a text too long is dropped: a cut `old` would replace only its start and leave the rest in the body.
    const now = plainText(x.new, x.old);
    if (x.old.length > DESCRIPTION_LIMITS.text || now.length > DESCRIPTION_LIMITS.text) continue;
    if (x.old !== now) edits.push({ old: x.old, new: now });
  }
  if (!title && !edits.length) return undefined;
  return { parts: own.sort((a, b) => a - b), ...(title && { title }), edits };
}

/** The end of a pushing kind's report: `pushed`, `nothing-to-do`, a checked decision, or a failed try. */
export function pushingEnd(r: SessionReport, repo: string, pushed: Omit<TaskResult, "summary">, quiet: Omit<TaskResult, "summary"> = {}): OutcomeEnd | FailedEnd {
  const followUps = followUpsOf(r);
  const base = { summary: r.summary, ...(followUps && { followUps }) };
  switch (r.outcome) {
    case "pushed": return { end: "outcome", outcome: "pushed", result: { ...base, ...pushed } };
    // A pushing kind that answered in words did not do its work: the reducer counts it as a try while the trigger holds,
    // instead of starting the same task again.
    case "replied":
    case "nothing-to-do": return { end: "outcome", outcome: "nothing-to-do", result: { ...base, ...quiet } };
    case "needs-decision": {
      const question = questionOf(r, repo, { again: true });
      if (!question) return unreadQuestionEnd(r, base);
      return { end: "outcome", outcome: "needs-decision", result: { ...base, question } };
    }
    case "failed": return failedOf(r);
  }
}
