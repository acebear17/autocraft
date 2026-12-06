// What a person's text is before any model reads it, on every surface: a note to people, `do <work>`, `ask <question>` or `answer: <words>`, commands
// the exact match reads (parse.ts), or text for the chat router (read.ts). request() goes by it, and the web composer reads the same function to say
// what sending the text does. Pure, and imports nothing that needs Node: the web bundle imports it.
import { noteRecipients } from "./note.ts";
import { askedQuestion, parse, withoutMention } from "./parse.ts";
import type { Command } from "./contract.ts";
import type { ItemRef, Parsed } from "./parsed.ts";
import { YES_TRAILERS } from "./vocab.ts";
import { commentLines } from "../github/comment-lines.ts";
import type { QuestionKind, QuestionOption } from "../item/contract.ts";

/**
 * `do <instructions>` (also `do: …`): free-form work that may push (design 7.2). Without the colon, `do` followed by a word that makes
 * it a sentence ("do not close this", "do the fix-up", "do what we agreed") is no command: the router reads it.
 */
const DO_RE = /^do(?:\s*:\s*|\s+(?!(?:not|never|nothing|what|whatever|the|it|this|that|these|those|a|an|all|both|as|so|we|you|i|me|us|same|everything|anything)(?![\w-])))(\S[\s\S]*)$/i;

/** `answer: <words>`: the person's own words answering the open question; the task that asked it runs again with them. */
const ANSWER_RE = /^answer\s*:\s*(\S[\s\S]*)$/i;

export type Classified =
  /** `@login …` on a surface that takes notes: shown on the item and sent to them; nothing runs. */
  | { kind: "note"; to: string[] }
  | { kind: "parsed"; parsed: Exclude<Parsed, { kind: "ambiguous" }>; items: ItemRef[] }
  | { kind: "do"; instructions: string; form: "push" | "read-only" }
  | { kind: "answer"; instructions: string }
  | { kind: "ambiguous"; parsed: Extract<Parsed, { kind: "ambiguous" }> };

export type ClassifyOptions = {
  /** The app's mention names: a leading `@<slug>` is not part of the text. */
  slug?: string | readonly string[];
  /** The repo the text was written in: bare `#n` references are its items. */
  repo?: string;
  /** The surface takes notes (`@login …`). */
  notes?: boolean;
};

export function classifyText(text: string, o: ClassifyOptions = {}): Classified {
  if (o.notes) {
    const to = noteRecipients(text, o.slug);
    if (to.length) return { kind: "note", to };
  }
  const said = (o.slug ? withoutMention(text, o.slug) : text).trim();
  const question = askedQuestion(said);
  if (question !== null) return { kind: "do", instructions: question, form: "read-only" };
  const answer = ANSWER_RE.exec(said);
  if (answer) return { kind: "answer", instructions: answer[1]!.trim() };
  const free = DO_RE.exec(said);
  if (free) return { kind: "do", instructions: free[1]!.trim(), form: "push" };
  const parsed = parse(said, { ...(o.repo ? { repo: o.repo } : {}) });
  if (parsed.kind !== "ambiguous") return { kind: "parsed", parsed, items: parsed.items ?? [] };
  return { kind: "ambiguous", parsed };
}

/** Words that ask for the retry option of a failed-twice question, beside its label. */
const RETRY_WORDS: readonly string[] = ["retry", "try again", "try it again", "run it again"];
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const OPTION_TRAILER = new RegExp(String.raw`[\s,]+(?:${[...YES_TRAILERS, "pls"].map(escapeRe).join("|")})$`);
const OPTION_LEAD = /^(?:please|pls)(?![\w-])[\s,]*/;
/** Longer text than this beyond the longest label names no option, and is not cleaned up: its regexes cost time in the text's length squared. */
const OPTION_SLACK = 100;

/** Words as an option label is compared with them: lower case, one space, without politeness or end punctuation. */
function optionWords(text: string): string {
  let s = text.toLowerCase().replace(/\s+/g, " ").trim();
  for (let before = ""; before !== s;) {
    before = s;
    s = s.replace(OPTION_LEAD, "").replace(/[\s.!?,]+$/, "").replace(OPTION_TRAILER, "");
  }
  return s;
}

/**
 * The open question's option that `text` names by its label ("Try again", "hold."), or null. On a failed-twice question its retry
 * option (the first) is also named by RETRY_WORDS, and runs a yes when it was stored with no commands (questions asked before the
 * option carried its yes). Shared by request() and the web composer.
 */
export function matchOption(
  text: string,
  question: { kind: QuestionKind; options: readonly QuestionOption[] } | null | undefined,
  slug?: string | readonly string[],
): { option: QuestionOption; commands: Command[] } | null {
  if (!question?.options.length) return null;
  const own = commentLines(slug ? withoutMention(text, slug) : text).filter(Boolean).join(" ");
  if (own.length > Math.max(...question.options.map((x) => x.label.length), ...RETRY_WORDS.map((w) => w.length)) + OPTION_SLACK) return null;
  const said = optionWords(own);
  if (!said) return null;
  const retry = question.kind === "failed-twice" ? question.options[0]! : null;
  for (const option of question.options) {
    const isRetry = option === retry;
    if (optionWords(option.label) !== said && !(isRetry && RETRY_WORDS.includes(said))) continue;
    if (option.commands.length) return { option, commands: option.commands.map((c) => ({ ...c })) };
    return isRetry ? { option, commands: [{ word: "yes" }] } : null;
  }
  return null;
}
