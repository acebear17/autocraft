// The router's Jev tier: the code lists what the message's items can run now, from the skills registry (each runnable skill and
// listed sequence that applies, with its routerHint as the meaning), the open recommendation as written with its plan parts dropped
// or fixed, the message as instructions for a fix-up, an implementation or free-form work (or, when a task asked the open question,
// as the answer that runs that task again), a question, and "none of these"; Jev gives
// each a probability (command.read.jev, question `command`). Each choice carries the run plan it stands for. The server side is
// read.ts. Pure; no Node imports.
import { availableEntries, type RegistryEntry, type SkillId } from "../skills/registry.ts";
import { describePlan, planCommands, type PlanItem, type RunPlan } from "./plan.ts";
import { AGAIN, NONE_CHOICE } from "./read-ask.ts";
import { WEIGHT_WORDS, type WeightWord } from "./parsed.ts";

/** The label of the choice that the message is only a question. */
export const ASK_CHOICE = "ask";
/** Plan parts that get choices of their own; later parts are reached by Haiku's plan or by typing the command. */
export const CHOICE_PARTS_MAX = 4;
/** The longest part title a choice's meaning quotes. */
const TITLE_CHARS = 120;
/** The longest recommendation a choice's meaning quotes. */
const REC_CHARS = 400;

/** The non-empty subsets of `xs`, smaller first, each in the order of `xs`. */
const subsetsOf = <T>(xs: readonly T[]): T[][] =>
  Array.from({ length: (1 << xs.length) - 1 }, (_v, m) => xs.filter((_x, i) => ((m + 1) >> i) & 1)).sort((a, b) => a.length - b.length);
/** Numbers as prose: "1", "1 and 3", "1, 3 and 4". */
const listed = (ns: readonly number[]): string => (ns.length < 2 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`);

/** How people ask for each weight, beside its number. */
const WEIGHT_SAYS: Record<WeightWord, string> = {
  urgent: "People say: urgent, asap, top priority, drop everything for this.",
  high: "People say: high priority, prioritize this, bump it up, do this one first.",
  low: "People say: low priority, no rush, whenever there is time, not important.",
};
/** The bare fix-up as a choice: the review's findings and nothing the message adds (a change of its own is "fix as written"). */
const FIXUP_AS_IS = "Fix what the review found, as it stands (every finding nobody dropped), then come back; the message asks for the fix-up and describes no change of its own. People say: fix it, fix-up, address the findings. A message that describes a change of its own is not this choice.";

/** An item of the message as the choices see it. */
export type ChoiceItem = PlanItem;

/** One choice: its label (what Jev returns), what it means (the criterion), and the plan it runs (null for none of these). */
export type Candidate = { label: string; meaning: string; plan: RunPlan | null; command: string };

const quote = (s: string, n: number): string => `“${(s.length > n ? `${s.slice(0, n)}…` : s).replace(/\s+/g, " ").trim()}”`;
const skills = (...ids: (SkillId | [SkillId, Partial<Omit<RunPlan & { kind: "skills" }, "kind">> & { parts?: number[]; instructions?: string }])[]): RunPlan => ({
  kind: "skills", weight: null,
  skills: ids.map((x) => (typeof x === "string" ? { skill: x } : { skill: x[0], ...(x[1].parts ? { parts: x[1].parts } : {}), ...(x[1].instructions ? { instructions: x[1].instructions } : {}) })),
});

/** Whether an entry applies to every item in its state, as the router offers it. */
function offered(e: RegistryEntry, items: readonly ChoiceItem[]): boolean {
  if (!items.length || !items.every((i) => e.applies.kinds.includes(i.kind))) return false;
  if (e.applies.needs === "held") return items.every((i) => i.held);
  if (e.applies.needs) return false;
  const of = e.kind === "sequence" ? e.of : [e.id];
  if (of.includes("implement") && !items.every((i) => !i.live || i.planned === true)) return false;
  if (of.includes("merge") && e.kind === "skill" && items.every((i) => i.live && i.approved && !i.rec)) return false;
  if (e.id === "hold") return !items.every((i) => i.held);
  // Started by the message's own words or a part number below; the rest need an argument the choice has none of (after also needs
  // goal work beside it).
  return !["take", "release", "autorepin", "ignore", "after", "fix", "drop", "weight", "ask", "do"].includes(e.id);
}

/**
 * The choices for a message on `items`: the registry entries every item can run in its state, with the open recommendation and its
 * parts when the message is on one item, the message as instructions, `ask` when the surface answers questions, and NONE_CHOICE
 * last. `message` is the instructions of the choices that take them, as written.
 */
export function candidatesFor(items: readonly ChoiceItem[], message: string, o: { asks: boolean }): Candidate[] {
  const out: Candidate[] = [];
  const add = (label: string, meaning: string, plan: RunPlan | null): void => {
    if (!out.some((c) => c.label === label)) out.push({ label, meaning, plan, command: plan ? describePlan(plan) : label });
  };
  const all = (f: (i: ChoiceItem) => boolean): boolean => items.length > 0 && items.every(f);
  const one = items.length === 1 ? items[0]! : null;
  const text = message.trim();

  // An answer in words to the question a task asked runs that task again with them: the message's words go to it, not to other work.
  const again = text && one?.rec?.again ? one.rec.again : null;
  if (again) add("answer as written", `Answer AutoCraft's open question with the message's own words: ${AGAIN[again]}, following them as the maintainer's instructions. A message that picks one of the question's choices, or says in its own words how to go on, means this choice.`, { kind: "answer", text });
  if (one?.rec) {
    const same = "Words that ask for the same thing in other terms (fix what it names, then merge, land or ship it) mean this choice.";
    // A recommendation that runs nothing is no choice: a yes to it would run nothing.
    if (!one.rec.empty) add("yes", one.rec.text ? `Do what AutoCraft recommends, as it stands: ${quote(one.rec.text, REC_CHARS)} ${same}` : `Do what AutoCraft recommends, as it stands. ${same}`, { kind: "answer-yes" });
    const answer = (p: RunPlan): RunPlan => (p.kind === "skills" ? { ...p, answersQuestion: true } : p);
    for (const p of one.parts.slice(0, CHOICE_PARTS_MAX)) {
      const title = quote(p.title, TITLE_CHARS);
      if (one.parts.length > 1 || one.rec.merges) add(`drop ${p.n}`, `Leave part ${p.n} (${title}) out, and do the rest of what AutoCraft recommends.`, answer(skills(["drop", { parts: [p.n] }])));
      if (one.parts.length > 1) add(`fix ${p.n}`, `Fix only part ${p.n} (${title}), then review again; no merge yet.`, answer(skills(["fix", { parts: [p.n] }])));
      add(`fix ${p.n} and merge`, `Fix only part ${p.n} (${title}), then merge.`, answer(skills(["fix", { parts: [p.n] }], "merge")));
    }
  } else if (one && one.parts.length > 1) {
    // Findings with no open question: fixing some of them, or leaving one out, is reachable only by these choices.
    const shown = one.parts.slice(0, CHOICE_PARTS_MAX);
    for (const set of subsetsOf(shown).filter((s) => s.length < one.parts.length)) {
      const ns = set.map((p) => p.n);
      const titles = set.map((p) => quote(p.title, TITLE_CHARS)).join("; ");
      add(`fix ${ns.join(", ")}`, `Fix only ${ns.length === 1 ? "part" : "parts"} ${listed(ns)} (${titles}) and none of the others, then review again; no merge yet.`, skills(["fix", { parts: ns }]));
    }
    for (const p of shown) add(`drop ${p.n}`, `Leave part ${p.n} (${quote(p.title, TITLE_CHARS)}) out of the plan; nothing is fixed or merged yet.`, skills(["drop", { parts: [p.n] }]));
  }
  const prs = all((i) => i.kind === "pr"), issues = all((i) => i.kind === "issue");
  if (text && prs && !again) {
    // A fix keeps the merge approval an item has: an approved item merges on green CI after it.
    const then = all((i) => i.approved) ? "then AutoCraft merges it on green CI, as it is approved for merge already."
      : items.some((i) => i.approved) ? "then the items approved for merge already merge on green CI, and the others are reviewed again, with no merge yet."
      : "then it comes back with one recommendation; no merge yet.";
    add("fix as written", `Make only the change the message describes, in its own words (a change no other choice names, or a part of the plan named in other words), and fix nothing else the review found; ${then}`, { kind: "request", text });
    add("fix as written and merge", "Make only the change the message describes, in its own words, then merge.", skills(["fix", { instructions: text }], "merge"));
    add("update, then fix as written", "First merge the default branch (main or master) into the pull request's branch, keeping its commits, as the message asks; then make the rest of the change the message describes, in its own words, on the merged head. No merge of the pull request yet.", skills(["update", { instructions: text }]));
  }
  if (text && one?.planned && !again) {
    add("change the plan", "Write the issue's plan again with the changes the message asks for, in its own words, and come back with it; nothing is implemented yet.", skills(["plan", { instructions: text }]));
  }
  if (text && issues && !again && all((i) => !i.live || i.planned === true)) {
    add("implement as written", "Write the change the message describes, following its words, in a new pull request, then review and fix it; it does not merge: the pull request comes back with one recommendation.", skills(["implement", { instructions: text }]));
    add("implement as written and merge", "Write the change the message describes, following its words, in a new pull request, review and fix it, then merge.", skills(["implement", { instructions: text }], "merge"));
  }
  if (text && issues && !again) add("do as written", "Do a piece of work on the issue the message describes in its own words that is not implementing it (a note, a reproduction, a check), and come back.", { kind: "request", text });
  for (const e of availableEntries()) {
    if (!offered(e, items)) continue;
    const plan = e.kind === "sequence" ? skills(...e.of) : e.kind === "skill" ? skills(e.id) : null;
    if (plan) add(e.name, e.id === "fix-up" && prs ? FIXUP_AS_IS : e.routerHint, plan);
  }
  for (const w of Object.keys(WEIGHT_WORDS) as WeightWord[]) add(w, `Change only its priority, to ${w} (${WEIGHT_WORDS[w]} of 10); no work starts. ${WEIGHT_SAYS[w]}`, { kind: "skills", skills: [{ skill: "weight" }], weight: WEIGHT_WORDS[w] });
  if (o.asks) add(ASK_CHOICE, "The message only asks a question about the item and asks for nothing to be done; AutoCraft answers it in words.", { kind: "question", text });
  add(NONE_CHOICE, "The message asks for something none of the other choices is, for several of them at once, or for nothing AutoCraft does.", null);
  return out;
}

/** The choices with the same effect: what their plans run, as one key; the same commands in any order count as one. */
export const effectOf = (c: Candidate): string =>
  c.plan === null ? `label:${c.label}` : c.plan.kind === "question" ? "question" : JSON.stringify(planCommands(c.plan).map((x) => JSON.stringify(x)).sort());

/** The criteria of the choice question: each label with its meaning. */
export const choiceCriteria = (cands: readonly Candidate[]): Record<string, string> => Object.fromEntries(cands.map((c) => [c.label, c.meaning]));

/** Jev's probability per label of the choices. */
export type Distribution = Record<string, number>;

/** Jev's answer to the choice question as a probability per label, or null when it is missing or names no label of the choices. */
export function jevChoice(answers: unknown, cands: readonly Candidate[]): Distribution | null {
  const a = (answers as { command?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } | undefined)?.command;
  const labels = new Set(cands.map((c) => c.label));
  const choice = typeof a?.choice === "string" ? a.choice.trim().toLowerCase() : null;
  if (choice === null || !labels.has(choice)) return null;
  const out: Distribution = {};
  for (const [k, v] of Object.entries(a?.probabilities ?? {})) if (labels.has(k.trim().toLowerCase()) && typeof v === "number" && v >= 0 && v <= 1) out[k.trim().toLowerCase()] = v;
  if (out[choice] === undefined) {
    if (typeof a?.confidence !== "number" || !(a.confidence >= 0 && a.confidence <= 1)) return null;
    out[choice] = a.confidence;
  }
  return out;
}

/**
 * The steps a plan runs, whatever words its instructions carry and whatever reason its close gives: a fix-up in Haiku's words runs the
 * steps of one in the message's, and a close as a duplicate closes as a close does.
 */
const stepsOf = (p: RunPlan): string =>
  p.kind === "question" ? "question"
    : JSON.stringify(planCommands(p).map((x) => JSON.stringify(x, (k, v: unknown) => ((k === "instructions" || k === "words") && typeof v === "string" ? "…" : k === "reason" ? undefined : v))).sort());

/** Whether two plans run the same steps (stepsOf): Jev's choice and Haiku's plan agree. */
export const sameSteps = (a: RunPlan, b: RunPlan): boolean => stepsOf(a) === stepsOf(b);

/**
 * Jev's choice probability for a plan read elsewhere (Haiku's), and for its likeliest rival, on the one scale of the choice question:
 * `mine` sums the choices that run the plan's steps and "none of these" (Jev not seeing the message among the choices leaves the
 * reading to Haiku). `rival` is the likeliest other steps (0 when there are none). Haiku's plan runs only with `mine` READ_MARGIN or
 * more ahead of `rival`, as Jev's choice must lead the next one.
 */
export function planOdds(dist: Distribution, cands: readonly Candidate[], plan: RunPlan): { mine: number; rival: number } {
  const key = stepsOf(plan);
  const groups = new Map<string, number>();
  for (const c of cands) {
    if (!c.plan) continue;
    const k = stepsOf(c.plan);
    groups.set(k, (groups.get(k) ?? 0) + (dist[c.label] ?? 0));
  }
  const mine = (groups.get(key) ?? 0) + (dist[NONE_CHOICE] ?? 0);
  groups.delete(key);
  return { mine: Math.min(1, mine), rival: Math.min(1, Math.max(0, ...groups.values())) };
}

/** The likeliest effect: its clearest label and the summed probability of its labels, and the next effect the same way. */
export type Choice = { label: string; score: number; second: { label: string; score: number } | null };

/**
 * Jev's distribution over effects: labels whose plans would run the same thing count as one, with their probabilities summed. An
 * effect is named by its clearest label: a command over `yes`, then the likelier label.
 */
export function groupChoice(dist: Distribution, cands: readonly Candidate[]): Choice | null {
  const groups = new Map<string, { members: Candidate[]; score: number }>();
  for (const c of cands) {
    const key = effectOf(c);
    const g = groups.get(key) ?? { members: [], score: 0 };
    g.members.push(c);
    g.score += dist[c.label] ?? 0;
    groups.set(key, g);
  }
  const named = [...groups.values()].filter((g) => g.members.some((c) => dist[c.label] !== undefined)).sort((a, b) => b.score - a.score);
  const clearest = (g: { members: Candidate[] }): string =>
    [...g.members].sort((a, b) => Number(a.label === "yes") - Number(b.label === "yes") || (dist[b.label] ?? 0) - (dist[a.label] ?? 0))[0]!.label;
  const [top, next] = named;
  if (!top) return null;
  return { label: clearest(top), score: Math.min(1, top.score), second: next ? { label: clearest(next), score: Math.min(1, next.score) } : null };
}
