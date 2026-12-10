// The dashboard composer's reading of its text (web readingOf) says what the server does with it: on a planned issue's plan
// question (QuestionShape `planFeedback`), text that is no command changes the plan at once and no Task Runner reads it.
import test from "node:test";
import assert from "node:assert/strict";
import type { QuestionShape } from "../web/src/api/v2.ts";
import { readingOf } from "../web/src/modules/maintain/core/reading.ts";

const options = [
  { label: "Implement", commands: [{ word: "implement" as const, thenMerge: false }] },
  { label: "Implement and merge", commands: [{ word: "implement" as const, thenMerge: true }] },
  { label: "Backlog", commands: [{ word: "backlog" as const }] },
  { label: "Close", commands: [{ word: "close" as const }] },
];
const asked: QuestionShape = {
  id: 1, askedAt: "2026-12-01T10:00:00Z", kind: "recommendation", text: "Plan revision 1 is ready. Implement it as planned?",
  yesRuns: [{ word: "implement", thenMerge: false }], yesLine: "Implement plan revision 1.", options,
};
const plan: QuestionShape = { ...asked, planFeedback: true };
const o = { repo: "r" };
const kind = (text: string, q: QuestionShape | null) => readingOf(text, q, o).kind;

test("free text on a plan question changes the plan; elsewhere a model reads it", () => {
  const words = "also write the header when the table is empty";
  assert.equal(kind(words, plan), "plan");
  assert.equal(kind(words, asked), "free");
  assert.equal(kind(words, null), "free");
});

test("text with none of the sender's own words is no plan change: quotes, comments, code and the mention alone", () => {
  for (const text of ["> quoted only", "<!-- hidden -->", "```\nfix it\n```", "@autocraftbot"]) {
    assert.equal(readingOf(text, plan, { ...o, slug: "autocraftbot" }).kind, "free", text);
  }
  assert.equal(readingOf("@autocraftbot also fix the header", plan, { ...o, slug: "autocraftbot" }).kind, "plan");
});

test("on a plan question, commands, options, notes, do, ask and answer read as they do on any question", () => {
  for (const text of ["yes", "implement", ...options.map((x) => x.label)]) assert.equal(kind(text, plan), "plain", text);
  assert.equal(kind("@ann have a look", plan), "note");
  for (const text of ["do fix the header", "ask why is the header missing", "answer: use CSV"]) assert.equal(kind(text, plan), "free", text);
  assert.equal(kind("  ", plan), "free");
});
