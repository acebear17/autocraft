// What a person's text is before any model reads it, on every surface: a note to people, `do <work>`, `ask <question>` or `answer: <words>`, commands
// the exact match reads (parse.ts), or text for the chat router (read.ts). request() goes by it, and the web composer reads the same function to say
// what sending the text does. Pure, and imports nothing that needs Node: the web bundle imports it.
import { commentLines } from "../github/comment-lines.ts";
import { noteRecipients } from "./note.ts";
import { askedQuestion, parse, withoutMention } from "./parse.ts";
import { COMMAND_TEXT_MAX, type ItemRef, type Parsed } from "./parsed.ts";
import type { Command } from "./contract.ts";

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

/**
 * Text that answers a plan's question as the change to the plan it is: the sender's own words without the app's mention. Quoted
 * lines, code and HTML comments are not their words (commentLines) and are left out, as the parser leaves them out.
 */
export function planChange(text: string, slug?: string | readonly string[]): Command[] {
  const said = commentLines(slug ? withoutMention(text, slug) : text).filter(Boolean).join("\n").trim().slice(0, COMMAND_TEXT_MAX);
  return said ? [{ word: "plan", instructions: said }] : [];
}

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
