import assert from "node:assert/strict";
import { test } from "node:test";
import type { Command } from "../src/commands/contract.ts";
import { fullResult, statusOf, type ItemView } from "../src/discord/results.ts";
import type { ItemRow, View } from "../src/item/contract.ts";
import { publicLine, stateSaid } from "../src/item/line.ts";
import { labelOf } from "../src/item/view.ts";
import { MARKER, partsShown, QUEUE_EXACT, statusText } from "../src/prstatus/status.ts";
import type { Task } from "../src/task/contract.ts";

const base: View = {
  item: { repo: "r", number: 7 }, kind: "pr", state: "waiting", label: "Waiting", line: "Waiting for CI.", headline: "Waiting for CI.", public: "Waiting for CI.", delayed: false, goal: "merge", fullReview: false,
  weight: 5, reviewed: false, people: { startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null }, question: null, parts: [], task: null, queue: null, wait: null, link: null, plan: null, planned: false, history: [],
};
const o = { slug: "bot", base: null };

test("a place past the exact range does not change the comment, a place inside it does", () => {
  const at = (place: number): string => statusText({ ...base, queue: { place, of: 99, batch: null } }, o).line;
  assert.equal(at(QUEUE_EXACT + 1), at(QUEUE_EXACT + 40));
  assert.notEqual(at(1), at(2));
});

test("a move of the waiting task's place in its resource's queue does not change the comment", () => {
  const at = (place: number) => statusText({ ...base, wait: { resource: "build", text: `Waiting for a build pod: #${place} of 31, all 80 busy.`, order: "Order: priority 0." } }, o);
  assert.deepEqual(at(7), at(2));
  assert.deepEqual(at(7), statusText(base, o));
});

test("an open question shows what a yes runs and how to answer", () => {
  const v: View = { ...base, state: "asking", label: "Needs answer", question: { id: 1, askedAt: "2026-12-01T00:00:00Z", kind: "recommendation", text: "Merge?", yesRuns: [{ word: "merge", fullReview: false }], yesLine: "merge", options: [] } };
  const s = statusText(v, o);
  assert.match(s.body, /@bot yes/);
  assert.ok(s.body.endsWith(MARKER));
  assert.ok(!s.line.includes(MARKER));
  // A proposal of a message sent off GitHub quotes that message: it stays off the public comment.
  const off = statusText({ ...v, question: { ...v.question!, text: "I read this as `fix-up: the private words`.", offGithub: true } }, o);
  assert.doesNotMatch(off.body, /private words/);
});

test("the GitHub comment shows the state's public form, not its sentence or headline, and a public form that is only the label once", () => {
  const o = { slug: "bot", base: null };
  const working = statusText({ ...base, state: "working", label: "Working", line: "Implementing the issue (on mira's Task Runner); ends when the run finishes.", headline: "Implementing the issue.", public: "Implementing the issue." }, o).line;
  assert.ok(working.startsWith("**Working.** Implementing the issue."));
  assert.ok(!/Task Runner|ends when/.test(working));
  const waiting = statusText({ ...base, line: "Waiting for mira's Task Runner (offline); ends when a runner claims the review task.", headline: "Waiting for mira's Task Runner.", public: "Waiting to start." }, o).line;
  assert.ok(waiting.startsWith("**Waiting.** Waiting to start."));
  assert.ok(!/mira|Task Runner|offline/.test(waiting));
  assert.match(statusText({ ...base, state: "merged", label: "Merged", line: "Merged.", headline: "Merged.", public: "Merged." }, o).line, /^\*\*Merged\.\*\*\n/);
});

test("a working item whose task no Task Runner has claimed, or whose call is held, does not pair Working with a waiting sentence", () => {
  const row = { state: "working", goal: "merge", wait: null, parked: null, mergeStarted: null } as unknown as ItemRow;
  const review = { kind: "review", scope: null } as unknown as Task;
  const cases = [
    stateSaid(row, { question: null, task: review, runner: null }),
    stateSaid(row, { question: null, task: review, runner: "mira", held: "Waiting for mira's Task Runner (offline)" }),
  ];
  for (const s of cases) {
    const shown = { state: "working" as const, label: labelOf(row), public: publicLine(s) };
    const discord = statusOf(shown);
    assert.match(discord, /^Working: /, s.line);
    assert.doesNotMatch(discord, /^Working: Waiting/, s.line);
    const comment = statusText({ ...base, ...shown, line: s.line, headline: s.head }, o).line;
    assert.match(comment, /^\*\*Working\.\*\* /m, s.line);
    assert.doesNotMatch(comment, /\*\*Working\.\*\* Waiting/, s.line);
    assert.doesNotMatch(comment, /mira|Task Runner/, s.line);
  }
});


test("the comment names each person once, with every role they hold", () => {
  const line = (people: View["people"]): string => statusText({ ...base, people }, o).line;
  const same = line({ startedBy: "ann", approvedBy: "ann", heldBy: null, answeredBy: null });
  assert.equal(same.match(/ann/g)?.length, 1);
  const two = line({ startedBy: "ann", approvedBy: "bob", heldBy: "ann", answeredBy: null });
  assert.equal(two.match(/ann/g)?.length, 1);
  assert.equal(two.match(/bob/g)?.length, 1);
});

test("the comment ends with the commands that fit the item's state, and none once merged", () => {
  const idle: View = { ...base, state: "idle", label: "Not started", goal: null, people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null } };
  const part = (state: "planned" | "fixed") => ({ n: 1, title: "x", source: "review" as const, blocking: false, state });
  const body = (v: View): string => statusText(v, { slug: "bot", base: "https://x.example" }).body;
  const tail = (b: string): string => b.replace(MARKER, "").trim().split("\n").at(-1)!;
  assert.match(tail(body(idle)), /@bot <command>.*`review`, `review and merge`, `merge`$/);
  assert.match(tail(body({ ...idle, parts: [part("planned")] })), /`fix-up`, `fix-up and merge`, `merge`$/);
  assert.match(tail(body({ ...idle, parts: [part("fixed")] })), /: `merge`$/);
  assert.match(tail(body({ ...idle, reviewed: true })), /: `merge`$/);
  assert.match(tail(body({ ...base, state: "waiting", label: "Waiting", goal: "merge" })), /: `hold`$/);
  assert.ok(!body({ ...base, state: "waiting", label: "Waiting for author" }).includes("Take actions"));
  assert.match(tail(body({ ...idle, kind: "issue" })), /`review and plan`, `review and implement`$/);
  assert.ok(!body({ ...idle, state: "merged", label: "Merged", line: "Merged.", headline: "Merged.", public: "Merged." }).includes("Take actions"));
  assert.ok(statusText(idle, { slug: null, base: null }).body.indexOf("Take actions") < 0);
  const withSlug = statusText(idle, { slug: "bot", base: null });
  assert.ok(withSlug.body.includes("Take actions") && !withSlug.line.includes("Take actions"));
});

test("a description change suggested for a part shows its new wording, with mentions and HTML of the model text cleaned; a dropped part's does not", () => {
  const suggested = { title: "Decode 16-bit PNGs only", edits: [{ old: "Also fixes 8-bit images.", new: "Only 16-bit images change, as @lee asked <b>here</b>." }] };
  const part = (state: "fixed" | "dropped") => ({ n: 3, title: "Correct the description", source: "review" as const, blocking: false, state, suggested });
  const shown = statusText({ ...base, parts: [part("fixed")] }, o).line;
  assert.ok(shown.includes("Decode 16-bit PNGs only") && shown.includes("Also fixes 8-bit images.") && shown.includes("Only 16-bit images change"));
  assert.doesNotMatch(shown, /@lee|<b>/);
  const dropped = statusText({ ...base, parts: [part("dropped")] }, o).line;
  assert.ok(!dropped.includes("Only 16-bit images change") && !dropped.includes("Decode 16-bit PNGs only"));
});

test("a suggested description change is cut to fit the comment: long texts are shortened and the edits past the budget are counted", () => {
  const long = (c: string) => `${c} `.repeat(5000);
  const suggested = { edits: Array.from({ length: 10 }, (_, i) => ({ old: long(`o${i}`), new: long(`n${i}`) })) };
  const parts = [1, 2, 3, 4, 5].map((n) => ({ n, title: "Correct the description", source: "review" as const, blocking: false, state: "fixed" as const, suggested }));
  const out = statusText({ ...base, parts }, o).line;
  assert.ok(out.length < 30_000, "the comment stays far below GitHub's limit");
  assert.match(out, /Edits not shown here: \d+/);
});

test("a part the open question fixes carries no follow-up tag, in the comment and on Discord; one it leaves does when a yes merges", () => {
  const parts = [1, 2, 3].map((n) => ({ n, title: `Finding ${n}`, source: "review" as const, blocking: false, state: "listed" as const }));
  const question = (yesRuns: Command[]): View["question"] => ({ id: 1, askedAt: "2026-12-01T00:00:00Z", kind: "recommendation", text: "Fix?", yesRuns, yesLine: "fix", options: [] });
  const unapproved = { startedBy: "ann", approvedBy: null, heldBy: null, answeredBy: null };
  const v: View = { ...base, state: "asking", label: "Needs answer", goal: "review", people: unapproved, parts, question: question([{ word: "fix", parts: [1, 2] }, { word: "merge", fullReview: false }]) };
  const discord: ItemView = { ref: { repo: "acme/r", number: 7 }, key: "r#7", url: "https://x.example", status: "Needs answer.", detail: "full", head: "", state: "asking", result: { key: "q:1", asked: 1, parts, rec: "Fix 1, 2, then merge?", shown: partsShown(v) } };
  const tagged = (text: string, n: number): boolean => new RegExp(`\\*\\*${n}\\*\\* Finding ${n} \\(follow-up\\)`).test(text);
  for (const text of [statusText(v, o).line, fullResult(discord)]) {
    assert.ok(!tagged(text, 1) && !tagged(text, 2), text);
    assert.ok(tagged(text, 3), text);
  }
  // A fix-up of an item nobody approved for merge leaves no part for later.
  const fixUp = statusText({ ...v, question: question([{ word: "fix", parts: null }]) }, o).line;
  assert.ok([1, 2, 3].every((n) => !tagged(fixUp, n)), fixUp);
  // A fix-up never fixes a part that belongs upstream: on a merging question it keeps its follow-up tag.
  const placed = [...parts, { ...parts[2]!, n: 4, title: "Finding 4", placement: { upstream: "craft-libs", issueIn: "upstream" as const } }];
  const merging = { ...v, parts: placed, question: question([{ word: "fix", parts: null }, { word: "merge", fullReview: false }]) };
  const withPlacement = statusText(merging, o).line;
  assert.ok(tagged(withPlacement, 4) && !tagged(withPlacement, 3), withPlacement);
});

test("a question whose yes carries the pull request says so in the comment, not that the reader must say what to do", () => {
  const v: View = { ...base, state: "asking", label: "Needs answer", question: { id: 1, askedAt: "2026-12-01T00:00:00Z", kind: "cannot", text: "AutoCraft cannot push.", yesRuns: [], yesLine: "carry it to a pull request of AutoCraft's own", options: [], carries: true } };
  const s = statusText(v, o);
  assert.match(s.body, /@bot yes` to carry it to a pull request/);
  assert.doesNotMatch(s.body, /with what to do/);
});
