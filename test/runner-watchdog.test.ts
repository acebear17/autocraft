import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { section } from "../src/loop-sections.ts";
import { watchStalls } from "../src/runner/stalls.ts";

test("a blocked event loop is reported while the block lasts, with its step and section, and signals once per block", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "watchdog-")), "out");
  const fd = openSync(file, "w+");
  let signals = 0;
  const onSignal = () => void signals++;
  process.on("SIGWINCH", onSignal);
  const stalls = watchStalls(() => {}, { watchdog: { stallMs: 300, repeatMs: 600, pollMs: 50, fd, reportSignal: "SIGWINCH" } });
  try {
    await stalls.ready;
    // Let the loop turn so the watchdog has seen it run.
    await new Promise((ok) => setTimeout(ok, 250));
    stalls.step("the probe step");
    const before = signals;
    const lines = section("watched-section", () => {
      // A synchronous block: nothing on this thread runs until it ends, so whatever reaches the file came while it lasted.
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      const until = Date.now() + 30_000;
      for (;;) {
        Atomics.wait(sleep, 0, 0, 50);
        const got = readFileSync(file, "utf8").split("\n").filter(Boolean);
        if (got.length >= 2 || Date.now() > until) return got;
      }
    });
    assert.ok(lines.length >= 2, `the block was reported, and again while it lasted: ${JSON.stringify(lines)}`);
    for (const l of lines) {
      assert.match(l, /blocked/);
      assert.match(l, /the probe step/);
      assert.match(l, /last section entered watched-section/);
      if (process.platform === "linux") assert.match(l, /main thread state [A-Z]/);
    }
    // The signal reaches its handler once the loop runs again.
    for (let i = 0; i < 40 && signals === before; i++) await new Promise((ok) => setTimeout(ok, 50));
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(signals - before, 1, "one signal for the whole block");
  } finally {
    stalls.stop();
    process.off("SIGWINCH", onSignal);
    closeSync(fd);
  }
});
