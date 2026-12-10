// The registry of model steps: per prompt id, the parser, retries, lint and (for Jev) the Haiku fallback.
// A caller names a step and passes the input; src/agents/step.ts runs it. The prompts' text stays in src/prompts.
import { refOf, parseHaikuReply, jevVerdict, type Item, type JevAnswers, type Verdict } from "../classify/parse.ts";
import { jevAreaChoice, parseAreaReply, settles, type AreaAnswer } from "../areas/parse.ts";
import type { Area, AreaItem } from "../areas/types.ts";
import { askKey, parsePairReply, type DupeAsk, type DupePair, type PairAnswer } from "../dupes/pair.ts";
import { carryTexts, lintComparison, parseIssueComparison, parsePrComparison, type CompareIssues, type ComparePrs, type IssueComparison, type PrComparison } from "../dupes/group.ts";
import { jevImpact, parseHaikuImpacts, SURE, type Impact, type JevImpactAnswers } from "../priority/score.ts";
import { renderAreaJev, renderClassifyJev, renderReferenceJev, type ClassifyExtras } from "../prompts/index.ts";
import type { ReferenceLintInput } from "../replylint.ts";
import type { ClaudeStep, JevStep, TieredStep } from "./step.ts";
import { parseRefereeReply, type Referee } from "../classify/parse.ts";
import { lintEvalReply, parseEvalReply, type EvalFinding, type EvalInput } from "../eval/prompt.ts";
import { parseGroomReply as parseGroomConfirmReply, type GroomInput as GroomConfirmInput, type GroomReply } from "../groom/prompt.ts";
import { lintGroomReply, parseGroomReply, type GroomAction, type GroomInput } from "../eval/groom-prompt.ts";
import { referenceProblems, type SemanticDeps } from "../reference-lint.ts";
import { dropTexts } from "../replylint.ts";
import { wholeReplyJson } from "../core/reply-json.ts";

/** The part of `xs` whose key is in `missing`, or undefined when none is: the `rest` of a batch parse. */
export function leftOf<T>(xs: T[], key: (x: T) => string, missing: string[]): T[] | undefined {
  const r = xs.filter((x) => missing.includes(key(x)));
  return r.length ? r : undefined;
}

const probability = (p: unknown): number | null => (typeof p === "number" && p >= 0 && p <= 1 ? p : null);
const single = <V,>(v: V | null) => (v === null ? null : { value: v });

// Classify: Jev per item, Haiku per batch (the two run as separate passes of the classify pipeline).
export const CLASSIFY_HAIKU: ClaudeStep<Item[], Verdict[]> = {
  provider: "claude", id: "classify.haiku",
  parse: async (text, todo) => {
    const { verdicts, missing } = parseHaikuReply(text, todo.map(refOf));
    return { value: verdicts, rest: leftOf(todo, refOf, missing) };
  },
};
/** A classify.jev request: the item, and the questions of priority.jev and areas.jev due for it (renderClassifyJev). */
export type ClassifyAsk = { item: Item } & ClassifyExtras;
/** The verdict, and an answer (null: none valid) for each extra question asked. */
export type ClassifyAnswer = { verdict: Verdict; impact?: JevImpact | null; area?: AreaAnswer | null };
export const CLASSIFY_JEV: JevStep<ClassifyAsk, ClassifyAnswer> = {
  provider: "jev", id: "classify.jev",
  request: (x) => ({ item: x.item, body: renderClassifyJev(x.item, x) }),
  // The verdict decides whether the reply counts; an extra answer that is not valid is left to its own step.
  parse: (answers, x, ctx) => {
    const verdict = answers ? jevVerdict(refOf(x.item), answers as JevAnswers) : null;
    if (!verdict) return null;
    return { value: { verdict, ...(x.impact && { impact: jevImpact(answers as JevImpactAnswers) }), ...(x.areas && { area: ctx.code === 0 ? jevAreaChoice(answers, x.areas) : null }) } };
  },
};

// Priority: Jev's level, Haiku where Jev is under SURE or gave none.
export type JevImpact = { impact: Impact; p: number };
export type HaikuImpactValue = { impact: Impact; reason: string };
export const PRIORITY: TieredStep<Item, JevImpact, HaikuImpactValue> = {
  jev: {
    provider: "jev", id: "priority.jev",
    request: (item) => ({ item }),
    parse: (answers) => single(jevImpact(answers as JevImpactAnswers | undefined)),
  },
  haiku: {
    provider: "claude", id: "priority.haiku",
    parse: async (text, ask) => {
      const { answers, missing } = parseHaikuImpacts(text, ask.map(refOf));
      return { value: answers.map((a): [string, HaikuImpactValue] => [a.ref, { impact: a.impact, reason: a.reason }]), rest: leftOf(ask, refOf, missing) };
    },
  },
  ref: refOf,
  repo: (x) => x.repo,
  item: (x) => x,
  sure: (v) => v.p >= SURE,
  onJevFailure: "haiku",
};

// Areas: Jev's choice settles from AREA_SURE; Haiku decides below it, and alone while Jev is unavailable.
export type AreasCtx = { repo: string; areas: Area[] };
type AreasBatch = { repo: string; areas: Area[]; items: AreaItem[] };
export const AREAS: TieredStep<AreaItem, AreaAnswer, string | null, AreasCtx, AreasBatch> = {
  jev: {
    provider: "jev", id: "areas.jev",
    request: (x, c) => ({ item: x, body: renderAreaJev(x, c.areas) }),
    // An answer from a failed `jev ask` is not used.
    parse: (answers, _x, ctx, c) => single(ctx.code === 0 ? jevAreaChoice(answers, c.areas) : null),
  },
  haiku: {
    provider: "claude", id: "areas.haiku",
    toPrompt: (b) => [b],
    size: (b) => b.items.length,
    parse: async (text, b) => {
      const { answers, missing } = parseAreaReply(text, b.items.map(refOf), b.areas);
      const left = leftOf(b.items, refOf, missing);
      return { value: [...answers], rest: left && { ...b, items: left } };
    },
  },
  batch: (items, c) => ({ repo: c.repo, areas: c.areas, items }),
  ref: refOf,
  repo: (x) => x.repo,
  item: (x) => x,
  sure: (a) => settles(a.top),
  onJevFailure: "haiku-when-unavailable",
};

// Duplicate pairs: Jev's probability, Haiku for the unsure pairs (the bands are in src/dupes/pair.ts).
// One request per item: Jev's yes-probability for each candidate, by pair ref. A candidate without a valid answer is asked again.
export const DUPES_JEV: JevStep<DupeAsk, Record<string, number>> = {
  provider: "jev", id: "dupes.jev",
  request: (ask) => ({ item: ask }),
  parse: (answers, ask) => {
    const a = answers as Record<string, { noul?: unknown } | undefined> | undefined;
    const value: Record<string, number> = {};
    const left: DupeAsk["candidates"] = [];
    for (const c of ask.candidates) {
      const p = probability(a?.[askKey(c)]?.noul);
      if (p === null) left.push(c); else value[c.ref] = p;
    }
    if (!left.length) return { value };
    return Object.keys(value).length ? { value, rest: { ...ask, candidates: left } } : null;
  },
};
export const DUPES_HAIKU: ClaudeStep<DupePair[], PairAnswer[]> = {
  provider: "claude", id: "dupes.haiku",
  parse: async (text, pairs) => {
    const { answers, missing } = parsePairReply(text, pairs.map((p) => p.ref));
    return { value: answers, rest: leftOf(pairs, (p) => p.ref, missing) };
  },
};

// Dupe comparison: one call for a group of PRs (with a lint and fix turn) or of issues.
export type PrCompareInput = { numbers: number[]; input: ComparePrs };
export type IssueCompareInput = { numbers: number[]; input: CompareIssues };
export const COMPARE_PRS: ClaudeStep<PrCompareInput, PrComparison, ReferenceCtx> = {
  provider: "claude", id: "dupes.compare-prs.opus",
  toPrompt: (x) => [x.input],
  size: () => 1,
  // A long summary or why, and a carry point that quotes the reference pages, go back to the model as a fix turn (src/replylint.ts);
  // a reply that is not a valid comparison is asked for again.
  lint: { fields: ["summary", "why", "carry"], make: (x, c) => async (text, stage) => {
    const own = lintComparison(text, x.numbers);
    return own === null ? null : [...own, ...await referenceProblems(carryTexts(text, x.numbers), c?.dir, c?.semantic, { stage, otherProblems: own.length })];
  } },
  // Anything the fix turn did not clear is cut to its first sentence, or left out for a flagged carry point; the call is never repeated for it.
  parse: async (text, x, ctx) => single(parsePrComparison(text, x.numbers, true, dropTexts(ctx.problems))),
};
export const COMPARE_ISSUES: ClaudeStep<IssueCompareInput, IssueComparison> = {
  provider: "claude", id: "dupes.compare-issues.sonnet",
  toPrompt: (x) => [x.input],
  size: () => 1,
  // An over-long summary fails the reply until the last attempt, which cuts it; when no attempt is valid, the first lenient reading is used.
  parse: async (text, x, ctx) => single(parseIssueComparison(text, x.numbers, ctx.last)),
  fallback: (text, x) => parseIssueComparison(text, x.numbers, true),
};

// Reference lint: does a public text refer to outside documentation? Jev's probability, Haiku for the rest.
export const REFERENCE_JEV: JevStep<ReferenceLintInput, number> = {
  provider: "jev", id: "lint.reference.jev",
  request: (x) => ({ item: { ref: x.ref }, body: renderReferenceJev(x.text) }),
  parse: (answers) => single(probability((answers as { refers?: { noul?: unknown } } | undefined)?.refers?.noul)),
};
export const REFERENCE_HAIKU: ClaudeStep<ReferenceLintInput[], boolean> = {
  provider: "claude", id: "lint.reference.haiku",
  parse: async (text, input) => {
    // An unreadable reply is asked for again.
    const arr = wholeReplyJson(text);
    const o = Array.isArray(arr) ? arr[0] as { ref?: unknown; refers?: unknown } | undefined : undefined;
    return o && o.ref === input[0]!.ref && typeof o.refers === "boolean" ? { value: o.refers } : null;
  },
};


// ---- Opus and workspace steps ------------------------------------------------------------------
// A sandboxed call's checkout, reference folder, progress callback and shared workspace come in through StepOpts
// (they are AskOptions); the lint and parse of public texts get the reference folder and semantic check in `ctx`.

/** What the reference lint of a public-text reply needs: the repo's reference folder (absent: no check) and the semantic check. */
export type ReferenceCtx = { dir: string | undefined; semantic: SemanticDeps | undefined };

/** The self-evaluation's investigation of one candidate group: evidence without path:line goes back as one fix turn. */
export const EVAL_INVESTIGATE: ClaudeStep<EvalInput, EvalFinding> = {
  provider: "claude", id: "eval.investigate",
  toPrompt: (x) => [x], size: () => 1,
  lint: { fields: ["evidence"], make: () => (text) => lintEvalReply(text) },
  parse: async (text) => { const r = parseEvalReply(text); return r === null ? null : { value: r }; },
};

/** What the grooming's confirm parse needs: the check that every evidence place exists in the checkout (src/groom/confirm.ts). */
export type GroomCtx = { holds: (reply: GroomReply) => Promise<boolean> };
/** The grooming's check of one issue: a reply whose evidence names a place the checkout does not have is no answer, and asked again. */
export const GROOM_CONFIRM: ClaudeStep<GroomConfirmInput, GroomReply, GroomCtx> = {
  provider: "claude", id: "groom.confirm",
  toPrompt: (x) => [x], size: () => 1,
  parse: async (text, _x, _ctx, c) => {
    const r = parseGroomConfirmReply(text);
    return r === null || !await c.holds(r) ? null : { value: r };
  },
};

/** The self-evaluation's grooming of its open issues: actions naming an issue or cause not in the input go back as one fix turn. */
export const EVAL_GROOM: ClaudeStep<GroomInput, GroomAction[]> = {
  provider: "claude", id: "eval.groom",
  toPrompt: (x) => [x], size: () => 1,
  lint: { fields: ["actions"], make: (x) => lintGroomReply(x) },
  parse: async (text) => { const r = parseGroomReply(text); return r === null ? null : { value: r }; },
};

/** The Sonnet referee between Jev and Haiku: a batch per call; items without a verdict are asked again. */
export const REFEREE_SONNET: ClaudeStep<Item[], Referee[]> = {
  provider: "claude", id: "referee.sonnet",
  parse: async (text, todo) => {
    const verdicts = parseRefereeReply(text, todo.map(refOf));
    const got = verdicts.map((v) => v.ref);
    return { value: verdicts, rest: leftOf(todo, refOf, todo.map(refOf).filter((r) => !got.includes(r))) };
  },
};

/** A call whose reply the caller reads itself: one attempt, the text as the value (the fix-issue prompts). */
export const textStep = <I,>(id: ClaudeStep<I, string>["id"]): ClaudeStep<I, string> => ({ provider: "claude", id, attempts: 1, toPrompt: (x) => [x], size: () => 1, parse: async (text) => ({ value: text }) });
