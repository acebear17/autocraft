// Whether a new follow-up names the same defect as an open issue of its repo that points at the same file: Jev first, Haiku
// where Jev is unsure or unavailable (src/effects/followup-dupes.ts). Pure; no Node imports (the prompt registry imports it).
import { wholeReplyJson } from "../core/reply-json.ts";

/** One comparison: the follow-up about to be filed and one open issue of its repo that names the same file. */
export type FollowUpDupeAsk = {
  repo: string;
  followup: { title: string; body: string; file: string; line: number | null };
  issue: { number: number; title: string; body: string };
};

/** What Haiku answers: whether the two are one defect, with a short reason. */
export type FollowUpDupeRead = { same: boolean; reason: string };

/** Jev's probability of "same" from which the answer is taken as yes, and up to which as no; in between Haiku decides. */
export const FOLLOWUP_DUPE_JEV_SURE = 0.8;
export const FOLLOWUP_DUPE_JEV_NOT = 0.2;
/** Characters of each body a comparison shows. */
export const FOLLOWUP_DUPE_TEXT_CHARS = 2000;
const REASON_CHARS = 200;

export const FOLLOWUP_DUPE_QUESTION = "A new follow-up issue is about to be filed. Does it describe the same defect as the open issue, so that fixing one fixes the other? Both point at the same file; a different defect in that file, or a related one with another cause, is no.";

const clean = (a: FollowUpDupeAsk): FollowUpDupeAsk => ({
  repo: a.repo,
  followup: { title: a.followup.title.slice(0, 200), body: a.followup.body.slice(0, FOLLOWUP_DUPE_TEXT_CHARS), file: a.followup.file, line: a.followup.line },
  issue: { number: a.issue.number, title: a.issue.title.slice(0, 200), body: a.issue.body.slice(0, FOLLOWUP_DUPE_TEXT_CHARS) },
});

/** The data of one call, as one JSON string: Jev's request state and the Haiku prompt's data block. */
export const followUpDupeState = (a: FollowUpDupeAsk): string => JSON.stringify(clean(a), null, 1).replace(/</g, "\\u003c");

/** Jev's answer: true or false when its probability of "same" is at a sure end, undefined when unsure or not a probability. */
export function jevSameDefect(answers: unknown): boolean | undefined {
  const p = (answers as { same?: { noul?: unknown } } | undefined)?.same?.noul;
  if (typeof p !== "number" || !(p >= 0 && p <= 1)) return undefined;
  if (p >= FOLLOWUP_DUPE_JEV_SURE) return true;
  if (p <= FOLLOWUP_DUPE_JEV_NOT) return false;
  return undefined;
}

/** Haiku's reply `{"same": true|false, "reason": ...}` as its one JSON value; undefined otherwise. */
export function parseFollowUpDupeReply(text: string): FollowUpDupeRead | undefined {
  const v = wholeReplyJson(text) as { same?: unknown; reason?: unknown } | null | undefined;
  if (!v || typeof v !== "object" || typeof v.same !== "boolean") return undefined;
  return { same: v.same, reason: typeof v.reason === "string" ? v.reason.replace(/\s+/g, " ").trim().slice(0, REASON_CHARS) : "" };
}

export const SAMPLE_FOLLOWUP_DUPE: FollowUpDupeAsk[] = [{
  repo: "demo-app",
  followup: {
    title: "row() returns the first row of an empty table",
    body: "Follow-up to #63.\n\nIn src/table.rs row() checks is_empty() and then returns self.rows.first(), which is None anyway; an index past the end panics instead of returning None.\n\nLocation: `src/table.rs:88`",
    file: "src/table.rs", line: 88,
  },
  issue: { number: 57, title: "row() panics for an index past the end", body: "Follow-up to #51.\n\nrow(i) indexes self.rows directly, so an index past the end panics.\n\nLocation: `src/table.rs:90`" },
}];
