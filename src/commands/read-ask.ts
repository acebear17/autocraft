// The router's Haiku tier and its bars: Haiku writes the message's run plan as JSON over the skills registry (or says it is
// unclear), and Jev scores whether the message asks for exactly that plan. The server side is read.ts. Pure; no Node imports
// (the Prompts page imports it).
import { SKILLS, type Risk } from "../skills/registry.ts";
import type { TaskKind } from "../task/contract.ts";
import { COMMANDS, WEIGHT_HELP, YES_WORDS } from "./vocab.ts";

/**
 * The score from which a reading runs without asking, by the plan's risk (design 6), tuned on the router eval: low (review, a question,
 * a weight) 0.75, medium (fix-up, implement, hold, free-form work) 0.8, high (merge, close, a yes that merges) 0.8: a merge or close
 * also needs Jev's text-only score at the bar. Every reading also needs READ_MARGIN. Below 0.8 Jev's bare fix-up of a message that
 * names parts or describes its own change runs in the eval.
 */
export const READ_BARS: Readonly<Record<Risk, number>> = { low: 0.75, medium: 0.8, high: 0.8 };
/** The lead a reading must have over Jev's next most probable choice to run without asking. */
export const READ_MARGIN = 0.2;
/** The score from which the next most probable command is proposed beside the chosen one. */
export const READ_SECOND_SCORE = 0.2;
/** The label of the choice that is no command. */
export const NONE_CHOICE = "none of these";

/** The longest message text a call carries. */
export const READ_TEXT_CHARS = 2000;
/** Items whose state a call carries at most. */
export const READ_ITEMS_MAX = 5;
/** Plan parts per item a call carries at most, and the length of each title. */
export const READ_PARTS_MAX = 20;
export const READ_TITLE_CHARS = 160;

/** What runs again when a person answers the question a task of this kind asked, as an answer choice names it. */
export const AGAIN: Record<TaskKind, string> = {
  conflict: "the merge of the default branch into the pull request is resolved again", update: "the merge of the default branch runs again",
  fix: "the fix-up runs again", "ci-fix": "the CI fix runs again", implement: "the implementation runs again", plan: "the plan is written again",
  do: "the requested work runs again", review: "the review runs again",
};

/** An item the message was written on or names, as the call sees it. */
export type ReadItem = {
  ref: string;
  kind: "issue" | "pull request";
  /** The state of AutoCraft's work on it: "not started", "running", "waiting", "stopped" and so on. */
  work: string;
  /** An issue with a current plan and no implementation yet: words about what to build or how are changes to its plan. */
  planned?: true;
  /** The open question's recommendation, when one is open. */
  question?: string;
  /** The open question was asked by a task, and an answer in words runs it again: what runs (AGAIN). */
  answerRuns?: string;
  /** The parts of its plan (the review's findings) by number, with or without an open question. */
  parts?: { n: number; title: string }[];
};

/** One message to read. `ref`: the first item, which the call is recorded under. */
export type ReadAsk = { ref?: string; message: string; items: ReadItem[] };
/**
 * What Jev scores: the message and the plan read from it, as a person would type it, with the meanings of its command words and
 * `workflow`, what the plan's workflow does anyway (workflowOf). `after`: the plan holds an after step.
 */
export type ScoreAsk = { message: string; command: string; workflow?: readonly string[]; after?: boolean };

/** The skills and the run-plan shape as the prompt lists them, from the registry. */
export const READ_VOCABULARY = [
  "Skills (the \"skill\" field), with what each does and what it takes:",
  ...SKILLS.filter((s) => s.available && s.id !== "take" && s.id !== "release").map((s) => `- ${s.name}: ${s.routerHint}${s.takes.length ? ` Takes: ${s.takes.join(", ")}.` : ""}`),
  `- Weights for the "weight" field: ${WEIGHT_HELP.filter((w) => w.word !== "(none)").map((w) => w.word).join(", ")} (urgent 10, high 8, low 2).`,
  "",
  "Plan kinds (the \"kind\" field):",
  "- skills: run these skills in order. Each is {\"skill\": name, \"instructions\": the message's own words for it or null, \"parts\": plan part numbers or null}; close may carry \"reason\" (completed, not planned, duplicate of #n), autorepin a \"target\" pull request, ignore a \"target\" item it stops waiting for, and after \"targets\", the items it waits for (#n for this repository, repo#n or owner/repo#n otherwise). A merge in the list approves the merge. \"weight\" sets the priority, else null. \"answersQuestion\": true when the message answers the open question.",
  `- answer-yes: run the open recommendation as it stands (yes, ${YES_WORDS.filter((w) => w !== "yes").slice(0, 6).join(", ")} and the like). Only when a question is open.`,
  "- answer: the message answers the open question of an item with \"answerRuns\" in its own words: it picks one of the question's choices or says how to go on, and that task runs again with the message as its instructions; \"text\" is the message. On such an item an answer in words is answer, not request.",
  "- question: the message only asks a question about the item and asks for nothing to be done; \"text\" is the message.",
  "- request: the message asks for a change no skill covers; \"text\" is the message. On an item with \"planned\": true, words about what to build or how to build it are changes to its plan: plan, with the message as its instructions, unless the message asks to implement.",
  "- unclear: the message hedges, sets a condition AutoCraft cannot check, mixes a question with a request, or says only what not to do. A message that says what not to do and also what to do asks for what to do: \"address the comments, no merge\" is fix-up, \"skip the merge, look at it again\" is review.",
].join("\n");

export const READ_QUESTION = "Does the message ask AutoCraft to run this command? Yes when it asks for the same steps in any words, however short, polite or casual (merge it, ship it, close this out), and when every condition it sets is one that `workflow` says AutoCraft meets anyway, such as green CI before a merge or a clean review before the merge. No when it asks for more or fewer steps than the command, hedges, says not to run a step of the command, puts one of its steps off to a later time or to another person, sets a condition that `workflow` does not cover, asks a question, or contradicts itself. Approval or politeness beside the command (looks good, lgtm, sounds good, please, go ahead) asks for nothing more. Land, ship and get it in mean merge.";

/** The answer-yes plan's meaning, which the score's state gives as it gives a command word's. */
const YES_MEANING = "Do what AutoCraft recommends for the item, as it stands.";
/** The answer plan's meaning, given as the yes plan's is. */
const ANSWER_MEANING = "Answer the open question a task of AutoCraft asked with the words after the colon: that task runs again following them.";

/**
 * What a plan's workflow does anyway, which a condition in the message may name without doubting the plan: a merge waits for green
 * CI and the pre-merge check, and a merge after a review waits for a clean review. doubt.ts withoutAccepted strips these conditions,
 * and also the plan's own after waits and ignore clauses, which its command states and this list leaves out.
 */
export function workflowOf(o: { merges: boolean; reviews: boolean }): string[] {
  if (!o.merges) return [];
  return [
    "AutoCraft merges only once CI is green and the pull request can merge, after its pre-merge check.",
    ...(o.reviews ? ["The review runs before the merge: AutoCraft merges only when the review finds nothing that blocks it."] : []),
  ];
}
/** Jev's second question: whether the message is only a question, which `ask` answers in words. */
export const READ_ASKS = "Is the message only a question about the item, asking for an answer in words and asking AutoCraft to do nothing?";

export const SAMPLE_READ: ReadAsk[] = [{
  ref: "photocraft#812",
  message: "@autocraft looks good to me, but leave out the second finding and then get it merged",
  items: [{ ref: "photocraft#812", kind: "pull request", work: "waiting", question: "Fix 1 and 2, then merge.", parts: [{ n: 1, title: "Export ignores the quality setting" }, { n: 2, title: "Rename the dialog's OK button" }] }],
}];

const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const safe = (v: unknown): string => JSON.stringify(v, null, 1).replace(/</g, "\\u003c");

/** The data block of the plan prompt and the choice question: the message and the items, as one JSON string. */
export const readState = (a: ReadAsk): string => safe({
  message: cut(a.message, READ_TEXT_CHARS),
  items: a.items.slice(0, READ_ITEMS_MAX).map((i) => ({ ...i, ...(i.parts && { parts: i.parts.slice(0, READ_PARTS_MAX).map((p) => ({ n: p.n, title: cut(p.title, READ_TITLE_CHARS) })) }) })),
});

/** The meaning of `after` for Jev. */
const AFTER_MEANING = SKILLS.find((s) => s.id === "after")!.summary;

/** Jev's request state: the message, the plan as a person would type it, the meanings of the command words it uses, and its workflow. */
export function scoreState(a: ScoreAsk): string {
  const words = COMMANDS.filter((c) => [c.word, ...c.aliases].some((w) => new RegExp(`(?<![\\w-])${w.replace(/[- ]/g, "[-\\s]?")}(?![\\w-])`, "i").test(a.command)));
  const meanings = Object.fromEntries([
    ...(/^yes(?![\w-])/i.test(a.command) ? [["yes", YES_MEANING]] : []), ...(/^answer:/i.test(a.command) ? [["answer", ANSWER_MEANING]] : []), ...words.map((c) => [c.word, c.short]),
    // `after` has no command word of its own (COMMANDS), so its meaning is named when the plan waits for an item.
    ...(a.after ? [["after", AFTER_MEANING]] : []),
  ]);
  return safe({ message: cut(a.message, READ_TEXT_CHARS), command: a.command, meanings, ...(a.workflow?.length ? { workflow: a.workflow } : {}) });
}

/**
 * Jev's answer to one of its questions: `exact`, the probability that the message asks for exactly the command, or `question`, that it is
 * only a question (READ_ASKS); null without a number from 0 to 1.
 */
export function jevScore(answers: unknown, field: "exact" | "question" = "exact"): number | null {
  const p = (answers as Record<string, { noul?: unknown } | undefined> | undefined)?.[field]?.noul;
  return typeof p === "number" && p >= 0 && p <= 1 ? p : null;
}
