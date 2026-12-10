// A step's artifact collection leaves out empty files: the server refuses them, and a refused upload would stop the files after
// it (cargo's stderr after an empty clippy output) from being sent.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { collectArtifacts } from "../src/worker/executor.ts";
import { SCRATCH } from "./scratch.ts";

test("an empty file is left out of a step's artifacts and the file after it is still collected", () => {
  const dir = mkdtempSync(join(SCRATCH, "artifacts-"));
  writeFileSync(join(dir, "clippy.txt"), "");
  writeFileSync(join(dir, "clippy-err.txt"), "error: failed to parse manifest at `/src/Cargo.toml`\n");
  const taken = new Set<string>(), budget = { total: 0, count: 0 }, notes: string[] = [];
  const found = collectArtifacts(dir, ["clippy.txt", "clippy-err.txt"], taken, budget, (s) => notes.push(s));
  assert.deepEqual(found.map((f) => f.name), ["clippy-err.txt"]);
  assert.ok(!taken.has("clippy.txt"), "the empty file takes no name");
  assert.equal(budget.count, found.length, "the empty file counts against no budget");
  assert.ok(notes.some((n) => n.includes("empty") && n.includes("clippy.txt")), "the skip is noted in the step's log");
});
