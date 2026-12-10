// A review variant merges its specialists' candidates per defect (two defects on one line stay apart) and applies the
// integrator's verdicts: a rejected candidate's finding is dropped, an unsure one never blocks, a judged candidate nobody covered
// is kept without blocking, and one the integrator never judged is not posted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findingsOf } from "../src/task/kinds/review.ts";
import { applyVerdicts, candidatesSection, clearedOf, mergeCandidates, PLAN_LENSES, runSpecOf, uncoveredByArea, variantOf, type Candidate, type Cleared, type Merged, type Variant } from "../src/task/review/variant.ts";
import { AREA_LINES, LENSES_MIN, PASSES_MAX, reviewPlan } from "../src/task/review/plan.ts";

const wakeup: Candidate = { title: "Lost wakeup: stop() notifies without holding the mutex", detail: "short", file: "src/render.rs", line: 120, class: "regression" };
const wakeupAgain: Candidate = { title: "stop() notifies the condvar without the mutex held, so the wakeup can be lost", detail: "a longer account of the same race", file: "src/render.rs", line: 122 };
const maskErr: Candidate = { title: "Mask decode errors (Some(Err)) are silently dropped", detail: "d", file: "src/psd.rs", line: 40 };
const maskOff: Candidate = { title: "Disabled mask is still applied to the layer", detail: "d", file: "src/psd.rs", line: 40, class: "regression" };
const naming: Candidate = { title: "Helper name does not say it allocates", detail: "d", file: "src/util.rs", line: 7 };
const candidatesSectionFor = (listed: readonly Merged[], cleared: readonly Cleared[]): string => candidatesSection(listed, 0, 3, true, [], [], cleared);

test("candidates merge per defect and the integrator's verdicts decide what is kept and what blocks", () => {
  const merged = mergeCandidates([[wakeup, maskErr], [wakeupAgain, maskOff], [naming]]);
  const race = merged.filter((c) => c.file === "src/render.rs");
  assert.equal(race.length, 1, "two passes' reports of one race are one candidate");
  assert.ok(race[0]!.passes > 1 && race[0]!.detail.length > wakeup.detail.length, "it counts both passes and keeps the fuller report");
  assert.equal(merged.filter((c) => c.file === "src/psd.rs").length, 2, "two defects on one line stay apart");
  assert.equal(merged[0], race[0], "the candidate more passes reported comes first");

  const id = (c: Candidate): string => (c === wakeup ? race[0]! : merged.find((m) => m.title === c.title)!).id;
  const report = {
    outcome: "replied", summary: "s",
    findings: [
      { title: "Lost wakeup in stop()", class: "regression", file: "src/render.rs", line: 120, candidates: [id(wakeup)] },
      { title: "Disabled mask applied", class: "regression", file: "src/psd.rs", line: 40, candidates: [id(maskOff)] },
      { title: "Mask errors dropped", class: "data-loss", file: "src/psd.rs", line: 40, candidates: [id(maskErr)] },
      { title: "Own finding", class: null, file: "src/main.rs", line: 3 },
    ],
    verdicts: [
      { candidate: id(wakeup), verdict: "confirmed", reason: "r" },
      { candidate: id(maskOff), verdict: "rejected", reason: "r" },
      { candidate: id(maskErr), verdict: "unsure", reason: "r" },
    ],
  };
  const a = applyVerdicts(report, merged, true);
  const kept = findingsOf(a.report.findings, 1);
  const by = (title: string) => kept.find((f) => f.title === title);
  assert.ok(by("Lost wakeup in stop()")?.blocking, "a confirmed finding keeps its class");
  assert.equal(by("Disabled mask applied"), undefined, "a rejected candidate's finding is dropped");
  assert.equal(by("Mask errors dropped")?.blocking, false, "an unsure candidate never blocks");
  assert.equal(by("Own finding")?.n, 4, "a dropped finding keeps the numbers after it");
  assert.equal(by(naming.title), undefined, "a candidate the integrator neither judged nor covered is not posted");
  assert.deepEqual(a.unjudged.map((c) => c.title), [naming.title], "it is kept for staff");
  const judged = applyVerdicts({ ...report, verdicts: [...report.verdicts, { candidate: id(naming), verdict: "unsure", reason: "r" }] }, merged, true);
  assert.equal(findingsOf(judged.report.findings, 1).find((f) => f.title === naming.title)?.blocking, false, "a judged candidate no finding covered is kept, not blocking");
  assert.equal(findingsOf(applyVerdicts(report, merged, false).report.findings, 1).find((f) => f.title === "Own finding"), undefined, "without the own pass the integrator adds nothing of its own");
});

// The auto plan sizes the review from the diff: one Opus review for a small change, arm M for a normal one, arm M per area for
// a large one, with the build and specs lenses only where they have something to read.
const hunk = (path: string, n: number, line = "let x = 1;"): string =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,0 +1,${n} @@\n${`+${line}\n`.repeat(n)}`;
const lensesOf = (plan: ReturnType<typeof reviewPlan>): string[] => plan.areas.flatMap((a) => a.lenses);

test("the auto plan picks its tier by size, trims lenses with nothing to read, and splits a large change into areas within the pass cap", () => {
  assert.equal((variantOf("") as Variant).name, "auto", "the plan is what an empty setting runs");
  const small = reviewPlan(hunk("src/a.rs", 40) + hunk("src/b.rs", 30) + hunk("Cargo.lock", 900), "", PLAN_LENSES);
  assert.equal(small.tier, "small", "lockfiles do not count towards the size");
  assert.equal(runSpecOf(variantOf("auto") as Variant, { diff: hunk("src/a.rs", 40), item: { title: "t", body: "", comments: [] } })!.passes.length, 0, "a small change runs no specialist passes");

  const code = hunk("src/a.rs", 300) + hunk("src/b.rs", 300);
  const normal = reviewPlan(code, "short", PLAN_LENSES);
  assert.equal(normal.tier, "normal");
  assert.equal(normal.areas.length, 1);
  for (const l of ["correctness", "rules", "errors"]) assert.ok(lensesOf(normal).includes(l), `${l} always runs`);
  assert.ok(!lensesOf(normal).includes("build") && !lensesOf(normal).includes("specs"), "no build file, document or long body: no build or specs pass");
  assert.ok(lensesOf(reviewPlan(code + hunk("Cargo.toml", 3, 'serde = "1"'), "short", PLAN_LENSES)).includes("build"), "a manifest change brings the build lens");
  assert.ok(lensesOf(reviewPlan(code, "x".repeat(2000), PLAN_LENSES)).includes("specs"), "a long body has claims for the specs lens");
  assert.ok(lensesOf(reviewPlan(hunk("src/a.rs", 300, "/// Returns the row.") + hunk("src/b.rs", 300), "", PLAN_LENSES)).includes("specs"), "doc comments bring the specs lens");
  const mixed = runSpecOf(variantOf("auto") as Variant, { diff: code, item: { title: "t", body: "", comments: [] } })!;
  assert.ok(mixed.passes.some((p) => p.lens === "correctness" && p.model === "sonnet") && mixed.passes.filter((p) => p.model === "haiku").length > mixed.passes.length / 2, "arm M: correctness on Sonnet, the rest on Haiku");

  const large = hunk("crates/a/src/lib.rs", 700) + hunk("crates/a/src/x.rs", 600) + hunk("crates/b/src/lib.rs", 1200) + hunk("crates/c/src/lib.rs", 900) + hunk("docs/guide.md", 40, "Some text.");
  const plan = reviewPlan(large, "", PLAN_LENSES);
  assert.equal(plan.tier, "large");
  const files = plan.areas.flatMap((a) => a.files);
  assert.equal(new Set(files).size, files.length, "each file is in one area");
  assert.equal(files.length, plan.files, "every counted file is in an area");
  assert.ok(plan.areas.every((a) => a.lines <= AREA_LINES || a.files.length === 1), "areas stay within the area size");
  assert.equal(reviewPlan(hunk("src/a.rs", 1400) + hunk("src/b.rs", 200), "", PLAN_LENSES).tier, "normal", "a few lines past the area size get no area of their own");
  assert.ok(plan.areas.find((a) => a.files.includes("crates/b/src/lib.rs"))!.files.every((f) => f.startsWith("crates/b/") || !f.startsWith("crates/")), "an area keeps to its crate where the size allows");
  assert.ok(plan.areas.some((a) => a.lenses.includes("specs")) && plan.areas.some((a) => !a.lenses.includes("specs")), "lenses are trimmed per area");
  const run = runSpecOf(variantOf("auto") as Variant, { diff: large, item: { title: "t", body: "", comments: [] } })!;
  assert.ok(run.passes.every((p) => p.area), "each pass of a large change names its area");
  assert.equal(run.files.length, plan.areas.length, "each area's diff is placed");
  for (const [k, a] of plan.areas.entries()) {
    const text = run.files[k]!.text;
    assert.ok(a.files.every((f) => text.includes(`+++ b/${f}`)) && !files.filter((f) => !a.files.includes(f)).some((f) => text.includes(`+++ b/${f}`)), "an area's diff holds its files and no others");
  }

  const crates = (n: number) => Array.from({ length: n }, (_, i) => hunk(`crates/c${String(i).padStart(2, "0")}/src/lib.rs`, 1000)).join("");
  const capped = reviewPlan(crates(12), "", PLAN_LENSES);
  assert.ok(lensesOf(capped).length <= PASSES_MAX, "the passes stay within the cap");
  assert.ok(capped.areas.every((a) => a.lines <= AREA_LINES), "the cap cuts lenses before it grows areas");
  assert.ok(capped.areas.every((a) => a.lenses.includes("correctness") && a.lenses.length >= LENSES_MIN), "each area keeps correctness and at least the minimum of lenses");
  assert.equal(capped.capped, "lenses");
  const grown = reviewPlan(crates(20), "", PLAN_LENSES);
  assert.ok(lensesOf(grown).length <= PASSES_MAX && grown.areas.some((a) => a.lines > AREA_LINES), "past the minimum of lenses, areas grow");
  assert.equal(grown.capped, "areas", "the plan says the cap overrode the area size");
  assert.equal(grown.areas.flatMap((a) => a.files).length, 20, "merged areas keep every file");
});

test("the plan runs two correctness passes on Sonnet that read the files differently, and the second is the first cut under the pass cap", () => {
  const code = hunk("src/a.rs", 200) + hunk("src/b.rs", 200) + hunk("src/c.rs", 200);
  const run = runSpecOf(variantOf("auto") as Variant, { diff: code, item: { title: "t", body: "", comments: [] } })!;
  const correctness = run.passes.filter((p) => p.lens === "correctness");
  assert.equal(correctness.length, 2, "two correctness passes");
  assert.ok(correctness.every((p) => p.model === "sonnet"), "both on Sonnet");
  assert.notDeepEqual(correctness[0]!.files, correctness[1]!.files, "they read the changed files in different orders");
  assert.equal(run.passes.filter((p) => p.lens === "lifecycle").length, 1, "one lifecycle pass");

  const lenses = reviewPlan(code, "", PLAN_LENSES).areas[0]!.lenses;
  // Just over the cap: each area gives up one lens or two.
  const crates = Array.from({ length: Math.floor(PASSES_MAX / lenses.length) + 1 }, (_, i) => hunk(`crates/c${String(i).padStart(2, "0")}/src/lib.rs`, 1000)).join("");
  const capped = reviewPlan(crates, "", PLAN_LENSES);
  const lostOne = capped.areas.filter((a) => a.lenses.length === lenses.length - 1);
  assert.ok(capped.capped === "lenses" && lostOne.length > 0, "the cap cuts one lens from some areas");
  for (const a of lostOne) {
    assert.equal(a.lenses.filter((l) => l === "correctness").length, 1, "an area that lost one lens lost its second correctness pass");
    assert.deepEqual(new Set(a.lenses), new Set(lenses), "and kept every other lens");
  }
});

test("passes' cleared claims are kept to their shape and listed to the integrator, with or without candidates", () => {
  const cleared = clearedOf([
    { claim: "  The extent adds the baseline shift  ", evidence: "src/lib.rs:5812 adds shift from place() at src/lib.rs:6189" },
    { claim: "No evidence for this one" },
    { evidence: "no claim" }, "text", null, { claim: 3 },
  ]);
  assert.deepEqual(cleared.map((c) => c.claim), ["The extent adds the baseline shift", "No evidence for this one"], "entries without a claim are dropped");
  assert.equal(cleared[1]!.evidence, undefined);
  assert.ok(clearedOf(Array.from({ length: 50 }, (_, i) => ({ claim: `c${i}` }))).length < 50, "a pass's list is capped");
  assert.deepEqual(clearedOf("not a list"), []);

  const section = (listed: Merged[]) => candidatesSectionFor(listed, cleared);
  const withCandidates = section(mergeCandidates([[naming]]));
  assert.ok(withCandidates.includes("<candidates>") && withCandidates.includes("<cleared>") && withCandidates.includes("The extent adds the baseline shift"));
  const without = section([]);
  assert.ok(!without.includes("<candidates>") && without.includes("<cleared>") && without.includes("No evidence for this one"), "listed also when there are no candidates");
  assert.ok(!candidatesSectionFor([], []).includes("<cleared>"), "no block when nothing was cleared");
  const cut = candidatesSection([], 0, 3, true, [], [], cleared, 7);
  assert.ok(cut.includes("7 more were left out") && !withCandidates.includes("more were left out"), "claims cut past the limit are counted");
});

test("an area none of whose passes reported is wholly uncovered; elsewhere a file is uncovered only when every pass missed it", () => {
  const areas = [
    { files: ["a/x.rs", "a/y.rs"], unread: [["a/y.rs"], ["a/y.rs", "b/z.rs"]] },
    { files: ["b/z.rs", "b/w.rs"], unread: [] },
  ];
  assert.deepEqual(new Set(uncoveredByArea(areas, null)), new Set(["a/y.rs", "b/z.rs", "b/w.rs"]));
  assert.deepEqual(uncoveredByArea([{ files: ["a/x.rs"], unread: [["a/x.rs"]] }], []), [], "the integrator's own pass covers what it read");
});
