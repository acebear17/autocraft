// The class of a post-merge review's blocking finding that the review gave none: read from the finding's own text, Jev first,
// Haiku where Jev is unsure or unavailable (src/task/review/classify.ts). Pure; no Node imports (the prompt registry imports it).
import { wholeReplyJson } from "../../core/reply-json.ts";
import { FINDING_CLASSES, type FindingClass } from "../contract.ts";

/** Words a reader may give for a class, after lower-casing and hyphens for spaces and underscores: the post format's words among them. */
const CLASS_WORDS: Readonly<Record<string, FindingClass | null>> = {
  ...Object.fromEntries(FINDING_CLASSES.map((c) => [c, c])),
  "dataloss": "data-loss", "offpurpose": "off-purpose", "not-what-the-pr-says": "off-purpose", "not-what-it-says": "off-purpose",
  "none": null, "null": null, "non-blocking": null, "not-blocking": null,
};

/** A class word as a class (null: does not block); undefined for a word that names none. */
export function findingClassOf(word: string): FindingClass | null | undefined {
  const w = word.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return Object.hasOwn(CLASS_WORDS, w) ? CLASS_WORDS[w] : undefined;
}

/** One finding to class: the merged PR it was found in and the finding as the review wrote it. */
export type BlockingAsk = { repo: string; number: number; pr_title: string; title: string; body: string; file: string | null };
/** A class read by Haiku: one of the four or null (does not block), with one sentence why. */
export type BlockingRead = { class: FindingClass | null; why: string };

/** Jev's label for "none of the classes". */
export const NONE_LABEL = "none";
/** Jev's probability from which its label is taken; below it Haiku decides. */
export const BLOCKING_JEV_SURE = 0.8;
export const BLOCKING_TEXT_CHARS = 2000;
const WHY_CHARS = 300;

export const BLOCKING_MEANINGS: Readonly<Record<FindingClass | typeof NONE_LABEL, string>> = {
  regression: "The merge breaks behaviour that worked on the base branch before it, or breaks the build or the tests.",
  security: "A security problem: a way to read, change or run what a user or attacker should not.",
  "data-loss": "The user's data or work can be lost or corrupted.",
  "off-purpose": "The pull request's own change does not do what its title and description say.",
  [NONE_LABEL]: "Anything else: an incomplete fix that still improves on the base branch, a missed edge case that also fails without the pull request, a refactor or a test gap.",
};

export const BLOCKING_QUESTION = "A review of a merged pull request found this defect. Which class is it?";
export const BLOCKING_LABELS: readonly string[] = [...FINDING_CLASSES, NONE_LABEL];

export const SAMPLE_BLOCKING: BlockingAsk[] = [{
  repo: "demo", number: 412, pr_title: "Close open submenus when the pointer leaves the menu",
  title: "Hovering a disabled row no longer closes another row's open submenu",
  body: "In src/menu.rs the hover handler returns early for disabled rows, so a submenu opened from another row stays open while the pointer rests on a disabled row. Before the merge the submenu closed.",
  file: "src/menu.rs",
}];

const clean = (a: BlockingAsk): BlockingAsk => ({ ...a, title: a.title.slice(0, 200), body: a.body.slice(0, BLOCKING_TEXT_CHARS), pr_title: a.pr_title.slice(0, 200) });

/** The data of one call, as one JSON string: Jev's request state and the Haiku prompt's data block. */
export const blockingState = (a: BlockingAsk): string => JSON.stringify(clean(a), null, 1).replace(/</g, "\\u003c");

/** Jev's label as a class (null for none) when its probability is BLOCKING_JEV_SURE or more; undefined when Jev is unsure or gave no valid label. */
export function jevBlocking(answers: unknown): FindingClass | null | undefined {
  const a = (answers as { class?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } | undefined)?.class;
  const label = typeof a?.choice === "string" ? a.choice.trim().toLowerCase() : null;
  if (label === null || !(label in BLOCKING_MEANINGS)) return undefined;
  const p = typeof a?.probabilities?.[label] === "number" ? a.probabilities[label] : a?.confidence;
  if (typeof p !== "number" || !(p >= BLOCKING_JEV_SURE && p <= 1)) return undefined;
  return label === NONE_LABEL ? null : (label as FindingClass);
}

/** Haiku's reply `{"class": ..., "why": ...}` as its one JSON value; undefined otherwise. */
export function parseBlockingReply(text: string): BlockingRead | undefined {
  const v = wholeReplyJson(text) as { class?: unknown; why?: unknown } | null | undefined;
  if (!v || typeof v !== "object") return undefined;
  const c = v.class === null ? null : typeof v.class === "string" ? findingClassOf(v.class) : undefined;
  if (c === undefined) return undefined;
  return { class: c, why: typeof v.why === "string" ? v.why.replace(/\s+/g, " ").trim().slice(0, WHY_CHARS) : "" };
}
