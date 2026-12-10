// What sending the composer's text does, as the server reads it (src/commands/request.ts readTargets, with the shared
// classifyText): a note, a plain command, a change to the plan, or text a model reads. Plain data with no React, so the root
// test suite can load it.
import { t } from "../../../../../src/i18n/index.ts";
import { classifyText, planChange } from "../../../../../src/commands/classify.ts";
import { describe } from "../../../../../src/commands/parse.ts";
import type { QuestionShape } from "../../../api/v2.ts";

/**
 * `plan`: the open question is a plan's (QuestionShape `planFeedback`) and the text is no command, so the server makes it a new
 * revision of the plan at once, with no Task Runner reading it.
 */
export type Reading = { kind: "note"; to: string[] } | { kind: "plain"; line: string } | { kind: "plan" } | { kind: "free" };

export function readingOf(text: string, question: QuestionShape | null, o: { slug?: string; repo: string }): Reading {
  if (!text.trim()) return { kind: "free" };
  const c = classifyText(text, { ...(o.slug ? { slug: o.slug } : {}), repo: o.repo, notes: true });
  if (c.kind === "note") return { kind: "note", to: c.to };
  if (c.kind === "parsed") {
    if (c.parsed.kind === "yes") return { kind: "plain", line: question ? question.yesLine : t("yes") };
    if (c.parsed.kind === "commands") return { kind: "plain", line: describe(c.parsed.parts, c.parsed.items) };
  }
  // `do`, `ask` and `answer:` are read before plan feedback on the server too. Text with nothing left of the sender's own words
  // (only quotes, code, HTML comments or the mention) is no plan change there, and a model reads it.
  if (c.kind === "ambiguous" && question?.planFeedback && planChange(text, o.slug).length) return { kind: "plan" };
  return { kind: "free" };
}
