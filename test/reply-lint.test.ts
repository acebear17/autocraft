// Reply lint and the fix turn: problems of a parsed reply go back to the model as one follow-up message on the same
// session; what is still wrong afterwards falls back to leaving the text out. Model and Jev calls are fakes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { setWorkspace } from "../src/classify/run.ts";
import { quotesReference, referenceHashesReady, referenceProblems, type SemanticDeps } from "../src/reference-lint.ts";
import { buildShingleFile } from "../src/reference-shingles.ts";
import { shinglesPath } from "../src/data/external/index.ts";
import type { Db } from "../src/db/index.ts";
import { investigationSection } from "../src/prstatus/status.ts";
import type { SessionReport, Task } from "../src/task/contract.ts";
import { investigationOf } from "../src/task/investigate.ts";
import { lintReview, stripReview, type ReviewLintDeps } from "../src/task/review/lint.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "reply-lint-"));
process.env.AUTOCRAFT_DB = join(dir, "data", "t.db");
process.env.AUTOCRAFT_CLAUDE_BIN = "/bin/true";
process.env.AUTOCRAFT_CHECKOUT_DIR = join(dir, "checkouts");
process.env.AUTOCRAFT_CLAUDE_CWD = join(dir, "cwd");
process.env.AUTOCRAFT_DIFF_CACHE = join(dir, "diffs");
mkdirSync(join(dir, "data", "reference", "app"), { recursive: true });
const REFERENCE_TEXT = "To resize a picture hold the shift key while you drag any corner handle of the picture and release the mouse button when the preview shows the size you want";
writeFileSync(join(dir, "data", "reference", "app", "p0001.txt"), `Chapter one\n${REFERENCE_TEXT}\nMore text here.\n`);
setWorkspace(async () => []);
const checkout = join(dir, "co");
mkdirSync(checkout);



/** Answers the k-th call with replies[k]; every result carries a session id. */


describe("review.opus lint", () => {









});

describe("semantic reference check", () => {
  const deps = (jev: number | null, haiku: boolean | null, usable = true) => {
    const calls = { jev: 0, haiku: 0 };
    const d: SemanticDeps = { async jev() { calls.jev++; return jev; }, async haiku() { calls.haiku++; return haiku; }, jevUsable: async () => usable };
    return { d, calls };
  };
});

describe("lint survives a failing model check", () => {
  const ref = join(dir, "data", "reference", "app");
  const quote = REFERENCE_TEXT.split(" ").slice(0, 13).join(" ");
});

describe("verbatim reference check", () => {
  const ref = join(dir, "data", "reference", "app");
  test("a passage of the reference pages counts, whatever the case and spacing", async () => {
    buildShingleFile(ref, shinglesPath("app"));
    const run = REFERENCE_TEXT.split(" ").slice(3, 15).join("  ").toUpperCase();
    assert.equal(await quotesReference(`The text says: ${run}, and more.`, ref), true);
    assert.equal(await quotesReference(REFERENCE_TEXT.split(" ").slice(3, 14).join(" "), ref), true, "11 words of a page are a quote");
    assert.equal(await quotesReference(REFERENCE_TEXT.split(" ").slice(3, 7).join(" "), ref), false, "4 words are not");
    assert.equal(await quotesReference("Hold shift and drag a corner to resize it, then let go of the mouse.", ref), false);
  });

  test("without stored hashes the quote check is skipped, the pages are not read on the calling thread, and a worker builds them", async () => {
    const root = join(dir, "data", "reference"), cold = join(root, "cold");
    const page = (at: string): void => { mkdirSync(at, { recursive: true }); writeFileSync(join(at, "p0001.txt"), `Chapter one\n${REFERENCE_TEXT}\n`); };
    page(cold);
    const quote = { field: "summary", text: REFERENCE_TEXT.split(" ").slice(0, 13).join(" ") };
    const leak = { field: "findings.0.detail", text: "See /reference/p0001.txt for this." };
    const fields = async () => (await referenceProblems([quote, leak], cold)).map((p) => p.field);
    assert.ok(!existsSync(shinglesPath("cold")));
    // A synchronous read of the pages would have found the quote here.
    assert.deepEqual(await fields(), [leak.field], "the folder-name check still runs; the quote check waits for the stored hashes");
    await referenceHashesReady(cold);
    assert.ok(existsSync(shinglesPath("cold")), "the worker thread wrote the hash file");
    assert.deepEqual(await fields(), [quote.field, leak.field]);

    // A folder renamed into place, as an import does, makes the stored hashes stale: they are not trusted, and are built again.
    const next = join(root, ".import-cold");
    page(next);
    rmSync(cold, { recursive: true });
    renameSync(next, cold);
    assert.deepEqual(await fields(), [leak.field]);
    await referenceHashesReady(cold);
    assert.deepEqual(await fields(), [quote.field, leak.field]);
  });
});

describe("conversation.turn lint", () => {
});

describe("review report lint of an investigation", () => {
  const ref = join(dir, "data", "reference", "app");
  const quote = REFERENCE_TEXT.split(" ").slice(0, 13).join(" ");
  const task = { id: 1, item: { repo: "app", number: 9 }, kind: "review", scope: "investigate" } as unknown as Task;
  const cause = "The resize handler reads the old width before the layout pass, so the new size is lost.";
  /** A reference folder whose model checks record what they are asked and answer no. */
  const deps = () => {
    const asked: string[] = [];
    const semantic: SemanticDeps = { async jev(text) { asked.push(text); return 0; }, async haiku(text) { asked.push(text); return false; } };
    const d: ReviewLintDeps = { dir: async () => ref, semantic: () => semantic };
    return { d, asked };
  };
  /** A report as a session writes it: the review kind reads its investigation from the raw report. */
  type Report = SessionReport & { investigation?: unknown };
  const report = (o: { outputs: string[]; content: string }): Report => ({
    outcome: "replied", summary: "The resize is lost.",
    investigation: {
      verdict: "confirmed",
      reproduction: o.outputs.map((output, i) => ({ command: `node repro-${i}.js`, output })),
      rootCause: { text: cause, locations: [{ file: "src/resize.ts", line: 12, evidence: "the width is read first" }] },
      test: { path: "test/resize.test.ts", command: "pnpm test test/resize.test.ts", content: o.content, output: "1 failing" },
      fix: "Read the width after the layout pass.",
    },
  });
  const lint = (r: SessionReport, d: ReviewLintDeps, statements: string[] = []) => lintReview({} as Db, task, r, { stage: "fix", statements, login: null }, d);

  test("a reproduction output or test content naming the reference folder or quoting a page is refused and left out of the status comment", async () => {
    buildShingleFile(ref, shinglesPath("app"));
    const r = report({ outputs: [`The manual says: ${quote}`, "read /reference/p0001.txt", "width stays 100"], content: `test("resize", () => { /* ${quote} */ });` });
    const { d, asked } = deps();
    const problems = await lint(r, d);
    const fields = problems.map((p) => p.field);
    for (const f of ["investigation.reproduction.0.output", "investigation.reproduction.1.output", "investigation.test.content"]) assert.ok(fields.includes(f), f);
    assert.ok(!fields.includes("investigation.rootCause.text"));
    assert.ok(!fields.includes("investigation.reproduction.2.output"), "a clean output stays");
    assert.ok(asked.includes(cause), "words go to the outside-documentation check");
    assert.ok(!asked.some((t) => t.includes("repro-") || t.includes("width stays") || t.includes("test/resize")), "code does not");

    // A refused test content fails a confirmed investigation, as a refused root cause does.
    const failed = investigationOf((stripReview(r, problems) as Report).investigation);
    assert.ok(!failed.ok && failed.why.includes("failing test"));

    // With a clean test, the refused outputs are dropped from the status comment and the rest is shown.
    const kept = report({ outputs: [`The manual says: ${quote}`, "read /reference/p0001.txt", "width stays 100"], content: `test("resize", () => { assert.equal(width(), 200); });` });
    const read = investigationOf((stripReview(kept, await lint(kept, deps().d)) as Report).investigation);
    assert.ok(read.ok);
    const shown = investigationSection({ taskId: 1, head: null, investigation: read.investigation });
    assert.ok(!shown.includes(quote) && !/\/reference\b|p0001/.test(shown), shown);
    assert.ok(shown.includes("width stays 100") && shown.includes("repro-0") && shown.includes("assert.equal(width(), 200)"), shown);
  });

  test("repository paths with a reference part in commands, outputs and the test stay clean", async () => {
    const r: Report = {
      outcome: "replied", summary: "The search drops the last hit.",
      investigation: {
        verdict: "confirmed",
        reproduction: [{ command: "node --test test/reference-search.test.ts", output: "Error: no hit\n    at search (/home/ci/app/src/reference.ts:40:9)\n    at lint (src/reference-lint.ts:12:3)" }],
        rootCause: { text: cause, locations: [{ file: "src/reference.ts", line: 40, evidence: "the last hit is cut" }] },
        test: { path: "test/reference-search.test.ts", command: "pnpm test test/reference-search.test.ts", content: `import { search } from "../src/reference.ts";\nimport "./reference/fixtures.ts";`, output: "1 failing in ./reference-search" },
        fix: "Keep the last hit.",
      },
    };
    for (const d of [{ dir: async () => undefined, semantic: deps().d.semantic }, deps().d]) {
      const problems = await lint(r, d);
      assert.deepEqual(problems.filter((p) => p.field.startsWith("investigation.")), []);
      assert.ok(investigationOf((stripReview(r, problems) as Report).investigation).ok);
    }
    // The sandbox's own locations are still refused in code, and the fix turn asks to cut them, not to reword them.
    const leak = report({ outputs: ["cat /reference/index.txt", "ls /work/inputs/repo-docs"], content: `test("resize", () => { assert.equal(width(), 200); });` });
    const refused = (await lint(leak, { dir: async () => undefined, semantic: deps().d.semantic })).filter((p) => p.field.startsWith("investigation.reproduction."));
    assert.deepEqual(refused.map((p) => p.field).sort(), ["investigation.reproduction.0.output", "investigation.reproduction.1.output"]);
    for (const p of refused) assert.ok(!p.message.includes("own words"), p.message);
  });

  test("a reproduction output repeating an owner statement is refused", async () => {
    const statement = "Ship the resize fix only after the release branch is cut next week, not before then";
    const r = report({ outputs: ["width stays 100", `echo: ${statement}`], content: `test("resize", () => { assert.equal(width(), 200); });` });
    const fields = (await lint(r, deps().d, [statement])).map((p) => p.field);
    assert.ok(fields.includes("investigation.reproduction.1.output"));
    assert.ok(!fields.includes("investigation.reproduction.0.output"));
  });
});
