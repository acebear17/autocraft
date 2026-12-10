// The failed-step tails the merge train's trace, its model read and the CI fixes read (src/task/ci-logs.ts): a step that ends in a
// long summary still shows where it failed, and a merge car's read takes every failed check at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { failureLocations } from "../src/core/failure-locations.ts";
import { loadOwners } from "../src/owners.ts";
import { parseJobLog, readFailure, STEP_TAIL } from "../src/task/ci-logs.ts";

const ESC = "\u001b";
const stamp = (i: number): string => `2026-12-05T03:32:${String(i % 60).padStart(2, "0")}.6127302Z`;

/** A Windows test job's raw log: the panic in colour codes with a backslash path, a backtrace, then a summary with one huge filter line. */
function jobLog(): string {
  const lines = [
    "##[group]Run cargo nextest run",
    "cargo nextest run --profile ci",
    "##[endgroup]",
    `    ${ESC}[0m${ESC}[31;1mthread 'cmd::heal::dissolve_tests::keeps_blending' (5771) panicked at crates\\engine-paint\\src\\cmd\\dissolve_tests.rs:112:5:${ESC}[0m\r`,
    "    Bitmap Normal mode keeps blending: got 0",
    ...Array.from({ length: 30 }, (_, i) => `       ${i}: photocraft_engine_paint::cmd::heal::frame_${i}`),
    "error: test run failed",
    "CI summary:",
    `  FAIL  test: cargo nextest run ${"test(=gpu::some_long_filter_name) | ".repeat(200)}`,
    "error: ci failed at `test`",
    "##[error]Process completed with exit code 1.",
  ];
  return lines.map((l, i) => `${stamp(i)} ${l}`).join("\n");
}

test("a failed step that ends in a long summary keeps the panic's location in its tail", () => {
  const [step] = parseJobLog("windows / test 3/6", jobLog());
  assert.ok(step);
  assert.ok(step.tail.length <= STEP_TAIL, "the tail stays within its cap");
  assert.deepEqual(failureLocations(step.tail).map((l) => `${l.file}:${l.line}`), ["crates/engine-paint/src/cmd/dissolve_tests.rs:112"]);
  assert.match(step.tail, /ci failed at `test`/, "the end of the step is still there");
});

test("a merge car's read takes a failed check without \"gate\" in its name while the gate checks still run", async () => {
  loadOwners(() => ({ rows: [{ name: "app", owner: "acme" }], home: null }));
  const checks = {
    check_runs: [
      { id: 1, name: "gate / test 1/4 (ubuntu-24.04)", status: "in_progress", conclusion: null, details_url: "https://github.com/acme/app/actions/runs/5/job/1" },
      { id: 77, name: "windows / test 3/6 (windows-latest)", status: "completed", conclusion: "failure", details_url: "https://github.com/acme/app/actions/runs/5/job/77" },
    ],
  };
  const gh = async (args: string[]): Promise<string> => {
    if (args[1]?.includes("/check-runs")) return JSON.stringify(checks);
    if (args[0] === "run") throw new Error("run 5 is still in progress; logs will be available when it is complete");
    if (args[1]?.endsWith("/jobs/77/logs")) return jobLog();
    if (args[1]?.endsWith("/jobs/77")) return JSON.stringify({ steps: [] });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const held = await readFailure(gh, "app", "tip");
  assert.equal(held.kind, "unread", "a fix's read waits for the gate");
  const every = await readFailure(gh, "app", "tip", [], undefined, { every: true });
  assert.equal(every.kind, "failure");
  const tails = every.kind === "failure" ? every.failure.checks.flatMap((c) => c.steps.map((s) => s.tail)).join("\n") : "";
  assert.ok(failureLocations(tails).some((l) => l.file === "crates/engine-paint/src/cmd/dissolve_tests.rs"), "the car's read names where it failed");
});

test("a hostile huge line above a cut tail is read in bounded time", () => {
  // Many unclosed `panicked at '` on one 520 KB line made the panic pattern rescan the line once per occurrence.
  const hostile = "panicked at '".repeat(40_000);
  const log = [`${stamp(0)} ##[group]Run cargo test`, `${stamp(1)} ${hostile}`, ...Array.from({ length: 200 }, (_, i) => `${stamp(i)} ${"summary line ".repeat(5)}`), `${stamp(2)} ##[error]Process completed with exit code 1.`].join("\n");
  const started = Date.now();
  const [step] = parseJobLog("test", log);
  assert.ok(step && step.tail.length <= STEP_TAIL);
  assert.ok(Date.now() - started < 2000, "the read does not grow with the square of a line's length");
});
