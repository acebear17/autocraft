// Where a fix's parts sit against the PR's own diff: parts are judged by file, a path is named as a whole path, and a diff whose
// file name cannot be read judges nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Part } from "../src/item/contract.ts";
import { inPrDiff, notInPr, partsNaming, prFiles } from "../src/task/pr-scope.ts";

const part = (n: number, file: string, line: number, detail = ""): Part => ({ n, title: `Part ${n}`, detail, source: "review", blocking: true, file, line, state: "planned" });
const DIFF = ["diff --git a/src/ok.rs b/src/ok.rs", "--- a/src/ok.rs", "+++ b/src/ok.rs", "@@ -1,3 +1,8 @@", " fn a() {}", ""].join("\n");

test("notInPr judges a part by its file, not by its line", () => {
  const parts = [part(1, "src/ok.rs", 1), part(2, "src/ok.rs", 60), part(3, "src/other.rs", 1)];
  assert.deepEqual(notInPr(parts, [1, 2, 3], DIFF), [3]);
});

test("partsNaming matches a whole path, not the end of a longer one", () => {
  const parts = [part(1, "src/a.rs", 1, "see src/mylib.rs"), part(2, "src/a.rs", 1, "computed in lib.rs."), part(3, "docs/README.md", 1)];
  assert.deepEqual(partsNaming(parts, [1, 2, 3], ["lib.rs"]), [2]);
  assert.deepEqual(partsNaming(parts, [1, 2, 3], ["README.md"]), []);
});

test("a diff with a file name that cannot be read is not judged", () => {
  const bad = `diff --git "a/bad\\377.rs" "b/bad\\377.rs"\n--- "a/bad\\377.rs"\n+++ "b/bad\\377.rs"\n@@ -1 +1 @@\n-a\n+b\n${DIFF}`;
  assert.equal(prFiles(bad), null);
  assert.deepEqual(notInPr([part(1, "src/other.rs", 1)], [1], bad), []);
  assert.ok(inPrDiff(bad, "src/other.rs"));
});
