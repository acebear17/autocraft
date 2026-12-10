// The chat router (design 5-7): every message the exact match (parse.ts) does not read, on every surface, becomes a run plan over the
// skills registry. Jev first: the caller lists what the items can run now (read-choice.ts, over a ReadContext it loads) and Jev
// picks one with a single choice question, server side, with no Task Runner; choices whose plans run the same commands count as one.
// A high-risk choice (a merge, a close, a yes that may run one) also needs Jev's text-only score of exactly that command: the
// choice question shows the item's recommendation, model-written text that must not talk Jev into a merge.
// When Jev's choice does not run (unsure, "none of these", or no answer), Haiku writes the plan as JSON (command.read): on a free
// Interactive slot of a shared runner first (another user's; a runner whose settings take everything has one unless its user set
// the number, interactive-slots.ts), else on the sender's own Task Runner (the call's fallback, outside its slots), never on other
// users' pipeline slots; for a quiet item only on the sender's own Task Runner (a bound call). Haiku's plan must pass validatePlan
// (every skill applies, parts exist, instructions are the message's own words, no item the message does not name), and Jev scores
// whether the message asks for it; its lead is Jev's choice probability for its steps and "none of these" over Jev's likeliest other
// steps (planOdds).
//
// A reading runs only when (readingRuns): Jev's score clears the bar of the plan's risk (READ_BARS: low 0.75, medium 0.8, high 0.8)
// with a lead of READ_MARGIN; the plan is on the message's own items; and the text holds no hedge, negation, condition or question,
// apart from conditions the plan's workflow meets anyway (green CI beside a merge, a wait for the items its after names, going on
// without the item its ignore names); on an item approved for merge, work that does
// not ask for the merge runs only when the text says nothing of it ("leave the merge to me"). A plan that only holds runs at the low bar
// whatever the text says, on Haiku's own confidence when Jev gives no score; a question is only answered, and a plan that only
// carries out the message as instructions may hold the message's own not, if and when. When Jev's choice and Haiku's plan run the
// same steps, a plan below high risk may hold any of them ("do the fix-up but don't merge"): both readers read the words; a merge or
// close never runs on text that holds one.
// A weight the message states in the exact match's forms ("review and implement low", "please implement this, low") goes into
// Jev's and Haiku's plans that set none (weighted), so the work starts at that weight.
// When nothing runs, the caller proposes Jev's choice (and the next one at READ_SECOND_SCORE or more), or Haiku's plan; when no Task
// Runner was free for Haiku, the reply gives that reason. The text goes only into the calls, whose recorded texts are deleted when
// they end.
import { runModelStep, type ClaudeStep, type JevStep } from "../agents/step.ts";
import { removeRunTexts } from "../data/inference/index.ts";
import type { Db } from "../db/index.ts";
import { homeOwner, knownOwner, knownOwners } from "../owners.ts";
import { CLAUDE_PROMPTS, jevRequestOf } from "../prompts/index.ts";
import { tierOfModel } from "../remote/mode.ts";
import { interactiveTaker, ownTaker } from "../remote/takers.ts";
import { hedged, instructionsInDoubt, namesTheMerge, withoutAccepted } from "./doubt.ts";
import type { ReadRecord } from "./contract.ts";
import type { ItemRef } from "./parsed.ts";
import { statedWeight } from "./parse.ts";
import { approvesMerge, describePlan, dropsWords, onlyHolds, planFromReply, planRisk, validatePlan, type RunPlan } from "./plan.ts";
import { jevScore, NONE_CHOICE, READ_BARS, READ_MARGIN, READ_SECOND_SCORE, READ_TEXT_CHARS, readState, scoreState, workflowOf, type ReadAsk, type ScoreAsk } from "./read-ask.ts";
import { candidatesFor, choiceCriteria, groupChoice, jevChoice, planOdds, sameSteps, type Candidate, type ChoiceItem, type Distribution } from "./read-choice.ts";
import type { Risk } from "../skills/registry.ts";

export { READ_BARS, READ_MARGIN, READ_SECOND_SCORE } from "./read-ask.ts";
/** The longest a reading may take, from the first call to the score, while the sender waits for the reply (dashboard, agent, Discord). */
export const READ_WAIT_MS = 45_000;
/** The same for a reading off the request (a GitHub comment, read off the comment drain). */
export const READ_BACKGROUND_WAIT_MS = 90_000;
/** Items one message may be about. */
export const READ_OWN_MAX = 100;
/** How long each plan call waits in the queue for a Task Runner to take it. */
export const READ_TAKE_WAIT_MS = 8_000;
/** The step the calls are recorded under; their texts are deleted when they end. */
export const READ_STEP = "command-read";

/** Haiku's plan and how sure it is. */
export type Translation = { plan: RunPlan; confidence: number };
/**
 * `fit`: how its items fit the message (own: the message's own items; text: the text names another item, so it is only proposed).
 * `lead`: how far Jev's choice probability for the plan's steps is ahead of Jev's next most probable steps (absent when Jev gave no
 * choice). `also`: the next most probable plan, proposed beside it. `translated`: Haiku's plan, whatever scored it. `risk`: the plan's.
 */
export type Reading = {
  plan: RunPlan; command: string; score: number; source: "jev" | "haiku"; fit: "own" | "text"; risk: Risk; lead?: number; also?: string; translated?: true;
  /** Haiku's own confidence in its plan, whatever scored it. */
  haikuConfidence?: number;
  /** Jev's choice and Haiku's plan run the same steps: two readers read the message's words, negations and conditions included. */
  agreed?: true;
};

/** The choice question's input: the message and its items as the call shows them, and the choices. */
export type ChooseAsk = { ask: ReadAsk; candidates: Candidate[] };

/** What tests and the eval replace: Jev's choice, Haiku's plan and Jev's score (each null: no answer). */
export type ReadDeps = {
  choose?: (db: Db, ask: ChooseAsk) => Promise<Distribution | null>;
  /** `ownOnly`: only the sender's own Task Runner may read it (a quiet item). `no-runner`: no Task Runner could take the call. */
  translate?: (db: Db, ask: ReadAsk, login: string, o: { ownOnly: boolean; takeWaitMs?: number }) => Promise<Translation | "no-runner" | null>;
  score?: (db: Db, ask: ScoreAsk & { field: "exact" | "question" }) => Promise<number | null>;
};

export type ReadText = {
  /** What the person wrote, as the model reads it. */
  text: string;
  /** The items the message was written on, or names. */
  own: readonly ItemRef[];
  /** The message names its items itself (a surface with no item of its own): a plan names none, and runs on exactly `own`. */
  named: boolean;
  /** An item of the message is approved for merge: a fix keeps the approval, so a reading that fixes merges after it. */
  approved?: boolean;
  /** The longest the reading may take (default READ_WAIT_MS). */
  waitMs?: number;
  /** How long each plan call waits for a Task Runner to take it (default READ_TAKE_WAIT_MS): longer for a reading nobody waits on. */
  takeWaitMs?: number;
  /** The repo of the item the text was written on (a bare #n in the text is its item). */
  repo?: string;
  deps?: ReadDeps;
};

const lower = (s: string): string => s.toLowerCase();
const nameOf = (repo: string): string => lower(repo.split("/").pop()!);

export const sameRef = (a: ItemRef, b: ItemRef): boolean => a.number === b.number && nameOf(a.repo) === nameOf(b.repo);

/**
 * Items a text names, each once: `owner/name#n`, `name#n`, a GitHub URL, and with `repo` a bare `#n`. A written owner stays in `repo`, so
 * the caller's tracked-repo check refuses another owner's repo of the same name.
 */
export function refsIn(text: string, repo?: string): ItemRef[] {
  const out: ItemRef[] = [];
  const full = (r: ItemRef): string => (r.repo.includes("/") ? lower(r.repo) : `${lower(knownOwner(r.repo) ?? homeOwner() ?? "")}/${lower(r.repo)}`);
  const add = (r: ItemRef): void => { if (!out.some((o) => o.number === r.number && full(o) === full(r))) out.push(r); };
  for (const m of text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/gi)) add({ repo: `${m[1]!}/${m[2]!}`, number: Number(m[3]) });
  for (const m of text.matchAll(/(?<![\w./#-])((?:[\w.-]+\/)?[\w.-]+)#(\d+)(?!\d)/g)) add({ repo: m[1]!, number: Number(m[2]) });
  if (repo) for (const m of text.matchAll(/(?<![\w./#-])#(\d+)(?!\d)/g)) add({ repo, number: Number(m[1]) });
  return out;
}

const PLAN = (id: "command.read" | "interactive.command-read"): ClaudeStep<ReadAsk, Translation> => ({
  provider: "claude", id,
  toPrompt: (a) => [a],
  parse: async (text) => {
    const v = planFromReply(text);
    return v === null ? null : { value: v };
  },
});
/** The request of command.read.jev with only the named question (the choice question with these criteria). */
function readRequest(field: "command" | "exact" | "question", state: string, criteria?: Record<string, string>): string {
  const req = jevRequestOf("command.read.jev");
  const q = req.questions[field]!;
  return JSON.stringify({ ...req, state, questions: { [field]: criteria ? { ...q, criteria } : q } });
}
const CHOOSE: JevStep<ChooseAsk, Distribution> = {
  provider: "jev", id: "command.read.jev",
  request: (a) => ({ item: { ref: "command" }, body: readRequest("command", readState(a.ask), choiceCriteria(a.candidates)) }),
  parse: (answers, a, ctx) => {
    const c = ctx.code === 0 ? jevChoice(answers, a.candidates) : null;
    return c === null ? null : { value: c };
  },
};
const SCORE: JevStep<ScoreAsk & { field: "exact" | "question" }, number> = {
  provider: "jev", id: "command.read.jev",
  request: (a) => ({ item: { ref: "command" }, body: readRequest(a.field, scoreState(a)) }),
  parse: (answers, a, ctx) => {
    const p = ctx.code === 0 ? jevScore(answers, a.field) : null;
    return p === null ? null : { value: p };
  },
};

/** One plan call; null when no Task Runner took it in time or it gave no answer. */
async function planOn(db: Db, id: "command.read" | "interactive.command-read", a: ReadAsk, waitMs: number, who: { forLogin: string } | { fallbackLogin: string }): Promise<Translation | null> {
  try {
    const r = await runModelStep(db, PLAN(id), a, { maxWaitMs: waitMs, ...who });
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

/** The repos of the call's items, by name. */
const reposOf = (a: ReadAsk): string[] => [...new Set([a.ref, ...a.items.map((i) => i.ref)].flatMap((r) => (r ? [r.split("#")[0]!.split("/").pop()!] : [])))];

/**
 * One call: another user's free Interactive slot first, else the sender's own Task Runner (NewCall.fallbackLogin); for a quiet item
 * (`ownOnly`) only the sender's own runner. A call no Task Runner can take is not made, so the sender does not wait out its queue time
 * for nothing: `no-runner` when no call was made.
 */
async function translate(db: Db, a: ReadAsk, login: string, o: { ownOnly: boolean; takeWaitMs?: number }): Promise<Translation | "no-runner" | null> {
  const wait = o.takeWaitMs ?? READ_TAKE_WAIT_MS;
  const repos = reposOf(a);
  const id = o.ownOnly ? "command.read" : "interactive.command-read";
  const c = { prompt_id: id, repos, tier: tierOfModel(CLAUDE_PROMPTS[id].models[0]!) };
  try {
    if (!await (o.ownOnly ? ownTaker(db, login, c) : interactiveTaker(db, login, c))) return "no-runner";
    return await planOn(db, id, a, wait, o.ownOnly ? { forLogin: login } : { fallbackLogin: login });
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

async function choose(db: Db, a: ChooseAsk): Promise<Distribution | null> {
  try {
    const r = await runModelStep(db, CHOOSE, a);
    return r.ok ? r.value : null;
  } catch {
    return null;
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

async function score(db: Db, a: ScoreAsk & { field: "exact" | "question" }): Promise<number | null> {
  try {
    const r = await runModelStep(db, SCORE, a);
    return r.ok ? r.value : null;
  } catch {
    return null;
  } finally {
    await removeRunTexts(db, { steps: [READ_STEP], finishedOnly: true }).catch(() => 0);
  }
}

/** Jev's choice probability for Haiku's plan and its likeliest rival (planOdds); undefined when Jev gave no choice. */
type Odds = (plan: RunPlan) => { mine: number; rival: number } | undefined;

/** What the router sees of the message's items: the call's input, whether one item is quiet, the items as the choices see them, and whether `ask` is a choice. */
export type ReadContext = { ask: ReadAsk; quiet: boolean; choice: ChoiceItem[]; /** The surface answers questions: `ask` is a choice. */ asks: boolean };

/**
 * The plan's items: `text` when the text names an item that is neither one of the message's own nor one the plan names itself (a
 * close's duplicate, autorepin's pull request, the item ignore stops waiting for, the items after waits for), so it may only be proposed.
 */
const fitOf = (read: ReadText, plan: RunPlan): "own" | "text" => {
  const own = (r: ItemRef): boolean => read.own.some((o) => sameRef(r, o));
  const its = plan.kind === "skills" ? plan.skills.flatMap((s) => [
    ...(s.reason?.as === "duplicate" ? [{ repo: s.reason.of.repo ?? read.repo ?? "", number: s.reason.of.number }] : []),
    ...(s.target ? refsIn(s.target, read.repo) : []),
    ...(s.targets ?? []).flatMap((x) => refsIn(x, read.repo)),
  ]) : [];
  return refsIn(read.text, read.repo).some((r) => !own(r) && !its.some((t) => sameRef(r, t))) ? "text" : "own";
};
const recOf = (ctx: ReadContext): ChoiceItem["rec"] => (ctx.choice.length === 1 ? ctx.choice[0]!.rec : null);

/** Jev's choice among what the items can run now: null when Jev gave no answer or chose none of them. */
async function chosen(db: Db, read: ReadText, ctx: ReadContext): Promise<{ reading: Reading | null; odds: Odds }> {
  const candidates = candidatesFor(ctx.choice, read.text, { asks: ctx.asks });
  const dist = await (read.deps?.choose ?? choose)(db, { ask: ctx.ask, candidates });
  const odds: Odds = (plan) => (dist ? planOdds(dist, candidates, plan) : undefined);
  const c = dist ? groupChoice(dist, candidates) : null;
  if (!c) return { reading: null, odds };
  const pick = candidates.find((x) => x.label === c.label)!;
  if (pick.label === NONE_CHOICE || !pick.plan) return { reading: null, odds };
  const next = c.second ? candidates.find((x) => x.label === c.second!.label) : undefined;
  const also = next?.plan && c.second!.score >= READ_SECOND_SCORE ? next.command : undefined;
  const risk = planRisk(pick.plan, recOf(ctx), read.approved === true);
  // A high-risk choice runs at the lower of its choice score and Jev's score of the command against the message alone.
  const exact = risk === "high" ? await (read.deps?.score ?? score)(db, { message: ctx.ask.message, command: describePlan(pick.plan, READ_TEXT_CHARS), workflow: workflowOfPlan(pick.plan), field: "exact" }) : c.score;
  const reading: Reading = {
    plan: pick.plan, command: pick.command, score: Math.min(c.score, exact ?? 0), source: "jev", lead: c.score - (c.second?.score ?? 0), fit: fitOf(read, pick.plan), risk,
    ...(also ? { also } : {}),
  };
  return { reading, odds };
}

/**
 * The router over a context the caller loaded. `noRunner`: Jev's choice did not run and no Task Runner was free for Haiku, so the
 * reading is Jev's unsure one, or none.
 */
export async function routeMessage(db: Db, login: string, read: ReadText, ctx: ReadContext): Promise<{ reading: Reading | null; noRunner: boolean }> {
  const stated = statedWeight(read.text, read.repo ? { repo: read.repo } : {});
  // Jev choosing none of the choices is Jev unsure too: Haiku writes the plan, and only when neither reads it does nothing run.
  const { reading: chose, odds } = await chosen(db, read, ctx);
  const jev = chose && weighted(chose, stated, read);
  if (jev && readingRuns(jev, read)) return { reading: jev, noRunner: false };
  const plan = await planned(db, login, read, ctx, odds);
  const haiku = plan && plan !== "no-runner" ? weighted(plan, stated, read) : plan;
  if (haiku === "no-runner") return { reading: jev ?? null, noRunner: true };
  // Haiku writing the plan Jev chose: Haiku's plan (its instructions and reason are the message's) on Jev's choice score.
  const both: Reading | null = jev && haiku && sameSteps(jev.plan, haiku.plan) ? { ...haiku, score: jev.score, source: "jev", lead: jev.lead!, agreed: true } : null;
  if (both && readingRuns(both, read)) return { reading: both, noRunner: false };
  return { reading: jev && !(haiku && readingRuns(haiku, read)) ? jev : haiku, noRunner: false };
}

/**
 * The reading with the weight the message states in the exact match's forms (statedWeight), when its plan runs work or a yes and
 * sets no weight of its own: Jev's choices carry none, so "please review and implement this, low" would start the work at the
 * normal weight. A plan that only sets a weight, and a weight the plan has, stay as they are.
 */
function weighted(r: Reading, stated: number | null, read: ReadText): Reading {
  if (stated === null) return r;
  const p = r.plan;
  const plan: RunPlan | null =
    p.kind === "skills" && p.weight === null && !p.skills.every((s) => s.skill === "weight") ? { ...p, weight: stated }
      : p.kind === "answer-yes" && p.weight == null ? { ...p, weight: stated }
      : null;
  return plan ? { ...r, plan, command: typed(plan, read) } : r;
}

/** `owner/name` of the repo AutoCraft knows by `name` (any case), or null. */
const ownerSlug = (name: string): string | null => {
  const found = Object.entries(knownOwners()).find(([n]) => lower(n) === lower(name));
  return found ? `${found[1]}/${found[0]}` : null;
};
/** The plan as the person would type it on the message's item (describePlan). */
const typed = (p: RunPlan, read: ReadText, max?: number): string => describePlan(p, max, { repo: read.repo ?? read.own[0]?.repo ?? "", slug: ownerSlug });

/** Haiku's plan of the text, validated and scored by Jev; null when there is none, `no-runner` when no Task Runner could take it. */
async function planned(db: Db, login: string, read: ReadText, ctx: ReadContext, odds: Odds): Promise<Reading | "no-runner" | null> {
  const tr = await (read.deps?.translate ?? translate)(db, ctx.ask, login, { ownOnly: ctx.quiet, ...(read.takeWaitMs !== undefined && { takeWaitMs: read.takeWaitMs }) });
  if (tr === "no-runner") return tr;
  if (!tr || tr.plan.kind === "unclear") return null;
  const plan: RunPlan = tr.plan.kind === "question" || tr.plan.kind === "request" || tr.plan.kind === "answer" ? { ...tr.plan, text: read.text.trim() } : tr.plan;
  if (validatePlan(plan, { message: read.text, items: ctx.choice, named: [...read.own, ...refsIn(read.text, read.repo)], repo: read.repo ?? read.own[0]?.repo ?? "" }) !== null) return null;
  const command = typed(plan, read, READ_TEXT_CHARS);
  const field = plan.kind === "question" ? "question" : "exact";
  const p = await (read.deps?.score ?? score)(db, { message: ctx.ask.message, command, workflow: workflowOfPlan(plan), after: waitsOf(plan).after.length > 0, field });
  const o = odds(plan);
  const base = { plan, command: typed(plan, read), fit: fitOf(read, plan), risk: planRisk(plan, recOf(ctx), read.approved === true), translated: true as const, haikuConfidence: tr.confidence };
  return p === null ? { ...base, score: tr.confidence, source: "haiku" } : { ...base, score: p, source: "jev", ...(o === undefined ? {} : { lead: o.mine - o.rival }) };
}

/** Resolves after `ms` with null, or with the promise's value; a rejection is null. */
export const within = <T>(ms: number, p: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => null), new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
};

/**
 * Steps that carry out the message's own words: a fix or fix-up with instructions, an implementation, an answer to a task's question.
 * An `after` beside them only holds them.
 */
const carriesWords = (p: RunPlan): boolean =>
  p.kind === "request" || p.kind === "answer" ||
  (p.kind === "skills" && p.skills.some((s) => !!s.instructions) && p.skills.every((s) => s.skill === "implement" || s.skill === "after" || ((s.skill === "fix" || s.skill === "fix-up") && !s.parts?.length)));

/**
 * A plan that only carries out the message as instructions (a fix or an implementation in its words, no merge): the message's own
 * "not", "if" or "when" inside clauses about the code say what the code should do, so they doubt nothing. A question, a hedge, a later
 * time or a clause about the process still does (instructionsInDoubt). On an item approved for merge the fix merges after it, so it
 * never counts there, except for an answer to the question a task asked: its words are that task's instructions.
 */
const asInstructions = (p: RunPlan, read: Pick<ReadText, "text" | "approved">): boolean =>
  carriesWords(p) && (!read.approved || p.kind === "answer") && !instructionsInDoubt(read.text);

/** Whether the plan's workflow holds a review before its merge, so "if the review is clean" is a condition it meets. */
const reviews = (p: RunPlan): boolean => p.kind === "skills" && p.skills.some((s) => s.skill === "review" || s.skill === "fix-up" || s.skill === "implement");
/** The items the plan itself waits for (after) and stops waiting for (ignore), as written: conditions it meets (withoutAccepted). */
const waitsOf = (p: RunPlan): { after: string[]; ignore: string[] } => ({
  after: p.kind === "skills" ? p.skills.flatMap((s) => (s.skill === "after" ? s.targets ?? [] : [])) : [],
  ignore: p.kind === "skills" ? p.skills.flatMap((s) => (s.skill === "ignore" && s.target ? [s.target] : [])) : [],
});
/** What the plan's workflow does anyway, as Jev's score sees it. */
const workflowOfPlan = (p: RunPlan): string[] => workflowOf({ merges: approvesMerge(p), reviews: reviews(p) });

/**
 * Whether a reading runs without asking: Jev's score at the bar of the plan's risk with READ_MARGIN or more ahead of Jev's next
 * choice when Jev gave one (Haiku's own confidence only proposes), items that are the message's own, and no hedge in the text beyond
 * those the plan meets anyway, unless it is a question or the message read as instructions (asInstructions). A plan that only holds
 * runs at the low bar whatever the text says, on Haiku's own confidence too when Jev gave no score: stopping is the safe direction.
 */
export const readingRuns = (r: Reading, read: Pick<ReadText, "text" | "approved" | "repo">): boolean => {
  if (r.fit !== "own" || (r.lead !== undefined && r.lead < READ_MARGIN)) return false;
  if (dropsWords(r.plan, read.text)) return false;
  if (onlyHolds(r.plan)) return r.score >= READ_BARS.low;
  // On an item approved for merge the work merges after it, so words about the merge beside a plan that does not ask for it ("fix
  // what you find, leave the merge to me") may say not to: the plan is proposed. The merge of the default branch into the pull
  // request ("merge main", "merge conflicts") is no word about the merge (namesTheMerge).
  if (read.approved && r.plan.kind !== "question" && !approvesMerge(r.plan) && namesTheMerge(read.text)) return false;
  return r.source === "jev" && r.score >= READ_BARS[r.risk] &&
    (r.plan.kind === "question" || (r.agreed === true && r.risk !== "high") || asInstructions(r.plan, read) || !hedged(withoutAccepted(read.text, { merges: approvesMerge(r.plan), reviews: reviews(r.plan), ...waitsOf(r.plan), ...(read.repo ? { repo: read.repo } : {}) })));
};

/** The score a reading must reach to run (readingRuns): the bar of the plan's risk, or the low bar for a plan that only holds. */
export const barOf = (r: Reading): number => (onlyHolds(r.plan) ? READ_BARS.low : READ_BARS[r.risk]);

/** The reading as its item event keeps it: Haiku when Haiku wrote the plan, the plan as typed, its score and bar, and Haiku's confidence. */
export const readRecordOf = (r: Reading): ReadRecord => ({
  reader: r.translated ? "haiku" : "jev", candidate: r.command, score: r.score, bar: barOf(r),
  ...(r.haikuConfidence !== undefined ? { haikuConfidence: r.haikuConfidence } : {}),
});

/** The Jev request bodies the router sends, as the router eval's live mode sends them (scripts/router-eval.ts). */
export const routerJevBodies = {
  choose: (a: ChooseAsk): string => readRequest("command", readState(a.ask), choiceCriteria(a.candidates)),
  score: (a: ScoreAsk & { field: "exact" | "question" }): string => readRequest(a.field, scoreState(a)),
};
