import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { warmPlan } from "../src/worker/rust.ts";

const script = warmPlan({ mirror: false }).find((s) => s.name === "warm clippy")!.cmd[2]!;

/** Runs the warm clippy step with a fake `cargo` that records its arguments, writes `stderr` and exits `code`. */
function run(code: number, env: Record<string, string> = {}, stderr = "") {
  const dir = mkdtempSync(join(tmpdir(), "warm-clippy-"));
  try {
    writeFileSync(join(dir, "cargo"), `#!/bin/sh\necho "ran: $*" >> "$0.ran"\necho '${stderr}' >&2\nexit ${code}\n`);
    chmodSync(join(dir, "cargo"), 0o755);
    const r = spawnSync("sh", ["-c", script], { env: { PATH: `${dir}:${process.env.PATH}`, ...env }, encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr, ran: existsSync(join(dir, "cargo.ran")) ? readFileSync(join(dir, "cargo.ran"), "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the warm clippy step passes whatever clippy does, and its log shows what happened", () => {
  const ok = run(0);
  assert.equal(ok.status, 0);
  assert.match(ok.ran, /clippy .*--keep-going/);
  const failed = run(101, {}, "error: could not compile");
  assert.equal(failed.status, 0, "a clippy failure must not fail the step, or the publish is dropped");
  assert.match(failed.out, /exit 101/);
  assert.match(failed.out, /could not compile/);
});

test("the warm clippy step runs only in the pod's time left, less the publish's share", () => {
  const now = Math.floor(Date.now() / 1000);
  const late = run(0, { AUTOCRAFT_POD_ENDS_AT: String(now + 600) });
  assert.equal(late.status, 0);
  assert.equal(late.ran, "", "no clippy when the publish's share leaves under a minute");
  const roomy = run(0, { AUTOCRAFT_POD_ENDS_AT: String(now + 10_000) });
  assert.match(roomy.ran, /clippy/);
});
