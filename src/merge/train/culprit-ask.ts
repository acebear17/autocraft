// The culprit read's input and reply (prompt merge.culprit), kept pure for its tests: the failed checks' log tails of a red car and of
// the cars stacked above it that failed too, and each PR's diff against its own car's base, go in; suspects with confidences and a
// flake verdict come out. The logs, titles and diffs are the PRs' own text: untrusted data. No Node imports (the prompt registry
// imports this file).
import { wholeReplyJson } from "../../core/reply-json.ts";

/** Characters of all the PRs' diffs together, and of one PR's at most; a PR's diff past its share is cut and its file list kept. */
export const CULPRIT_DIFFS_CAP = 120_000;
export const CULPRIT_DIFF_CAP = 40_000;
/** Changed files listed per PR. */
export const CULPRIT_FILES_CAP = 200;
/** Suspects one reply may name, across all the cars of the read. */
export const CULPRIT_MAX_SUSPECTS = 4;
/** A suspect's (or the flake verdict's) confidence from which it counts; below it the car is handled as having no culprit. */
export const CULPRIT_SURE = 0.8;
const WHY_CHARS = 300;
const TITLE_CHARS = 200;

/** One PR of a red car (or of a car stacked above it): `car` is the car's place in the read, 1 for the red car, counting upward. */
export type CulpritPr = { number: number; car: number; title: string; files: string[]; diff: string };
/** A failed check of the car at place `car` with the tails of its failed steps (the CI's output, untrusted). */
export type CulpritCheck = { car: number; name: string; steps: { job: string; step: string; tail: string }[] };
/** One read: `ref` names the PRs (`repo#1+2+3`, which routes the call to runners that take them). */
export type CulpritAsk = { ref: string; repo: string; checks: CulpritCheck[]; prs: CulpritPr[] };
export type CulpritSuspect = { number: number; confidence: number; why: string };
/** The reply: the suspects it named, and its flake verdict (null when it gave none). */
export type CulpritAnswer = { suspects: CulpritSuspect[]; flake: { confidence: number; why: string } | null };

const oneLine = (s: unknown, n: number): string => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** The ask with every PR's text cut to its caps: the diffs share CULPRIT_DIFFS_CAP. */
export function cutAsk(a: CulpritAsk): CulpritAsk {
  const share = Math.min(CULPRIT_DIFF_CAP, Math.floor(CULPRIT_DIFFS_CAP / Math.max(1, a.prs.length)));
  return {
    ...a,
    prs: a.prs.map((p) => ({
      number: p.number, car: p.car, title: p.title.slice(0, TITLE_CHARS), files: p.files.slice(0, CULPRIT_FILES_CAP),
      diff: p.diff.length > share ? `${p.diff.slice(0, share)}\n[diff cut at ${share} characters]` : p.diff,
    })),
  };
}

/** The data block of the prompt: the cut ask as JSON indented by one space, with `<` escaped so no text can close the block. */
export const culpritState = (a: CulpritAsk): string => {
  const c = cutAsk(a);
  return JSON.stringify({ repo: c.repo, failed_checks: c.checks, pull_requests: c.prs }, null, 1).replace(/</g, "\\u003c");
};

const confidenceOf = (v: unknown): number | undefined => (typeof v === "number" && v >= 0 && v <= 1 ? v : undefined);

/**
 * The reply `{"flake": {"confidence", "why"} | null, "suspects": [{"number", "confidence", "why"}]}`, or undefined when it is not that
 * object. A suspect that is not one of `numbers`, named twice or with no confidence from 0 to 1 makes the reply unreadable; so do more
 * than CULPRIT_MAX_SUSPECTS. A missing `flake` is no flake verdict.
 */
export function parseCulpritReply(text: string, numbers: readonly number[]): CulpritAnswer | undefined {
  const v = wholeReplyJson(text) as { suspects?: unknown; flake?: unknown } | null | undefined;
  if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.suspects) || v.suspects.length > CULPRIT_MAX_SUSPECTS) return undefined;
  const suspects: CulpritSuspect[] = [];
  for (const s of v.suspects as { number?: unknown; confidence?: unknown; why?: unknown }[]) {
    if (!s || typeof s !== "object" || typeof s.number !== "number" || !numbers.includes(s.number) || suspects.some((x) => x.number === s.number)) return undefined;
    const confidence = confidenceOf(s.confidence);
    if (confidence === undefined) return undefined;
    suspects.push({ number: s.number, confidence, why: oneLine(s.why, WHY_CHARS) });
  }
  let flake: CulpritAnswer["flake"] = null;
  if (v.flake !== undefined && v.flake !== null) {
    const f = v.flake as { confidence?: unknown; why?: unknown };
    const confidence = typeof f === "object" && !Array.isArray(f) ? confidenceOf(f.confidence) : undefined;
    if (confidence === undefined) return undefined;
    flake = { confidence, why: oneLine(f.why, WHY_CHARS) };
  }
  return { suspects, flake };
}

/**
 * The suspects to eject from a read over `members` (every PR of the read): those named with CULPRIT_SURE or more, when they are
 * fewer than all of them. None otherwise: the car is handled as having no culprit.
 */
export function sureSuspects(a: CulpritAnswer, members: readonly number[]): CulpritSuspect[] {
  const sure = a.suspects.filter((s) => s.confidence >= CULPRIT_SURE && members.includes(s.number));
  return sure.length && sure.length < members.length ? sure : [];
}

/** Whether the reply judges the failure a flake surely (CULPRIT_SURE) and names no sure suspect. */
export function sureFlake(a: CulpritAnswer, members: readonly number[]): boolean {
  return !!a.flake && a.flake.confidence >= CULPRIT_SURE && !sureSuspects(a, members).length;
}

export const SAMPLE_CULPRIT: CulpritAsk[] = [{
  ref: "demo-app#41+42+43+44", repo: "demo-app",
  checks: [
    { car: 1, name: "ci / test", steps: [{ job: "test", step: "Run tests", tail: "test table::tests::empty_sheet ... FAILED\nthread 'table::tests::empty_sheet' panicked: called `Option::unwrap()` on a `None` value\ntest result: FAILED. 211 passed; 1 failed" }] },
    { car: 2, name: "ci / test", steps: [{ job: "test", step: "Run tests", tail: "test table::tests::empty_sheet ... FAILED\ntest export::tests::quotes ... FAILED\ntest result: FAILED. 214 passed; 2 failed" }] },
  ],
  prs: [
    { number: 41, car: 1, title: "Add a CSV export button", files: ["src/export.rs"], diff: "diff --git a/src/export.rs b/src/export.rs\n--- a/src/export.rs\n+++ b/src/export.rs\n@@ -10,2 +10,6 @@\n+pub fn export_csv(t: &Table) -> String {\n+    t.rows().map(|r| r.join(\",\")).collect()\n+}\n" },
    { number: 42, car: 1, title: "Return None for a sheet with no rows", files: ["src/table.rs"], diff: "diff --git a/src/table.rs b/src/table.rs\n--- a/src/table.rs\n+++ b/src/table.rs\n@@ -86,3 +86,3 @@\n-    fn first(&self) -> Option<&Row> { Some(self.rows.first().unwrap_or(&EMPTY)) }\n+    fn first(&self) -> Option<&Row> { self.rows.first() }\n" },
    { number: 43, car: 2, title: "Fix a typo in the README", files: ["README.md"], diff: "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-Tabel viewer\n+Table viewer\n" },
    { number: 44, car: 2, title: "Quote fields in the export", files: ["src/export.rs"], diff: "diff --git a/src/export.rs b/src/export.rs\n--- a/src/export.rs\n+++ b/src/export.rs\n@@ -11 +11 @@\n-    t.rows().map(|r| r.join(\",\")).collect()\n+    t.rows().map(|r| r.join(\";\")).collect()\n" },
  ],
}];
