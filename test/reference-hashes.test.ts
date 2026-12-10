// The `reference-hashes` health check: a reference folder whose shingle file rebuild keeps failing in a job worker's process
// (src/reference-lint.ts) is published with the worker's beat and warns that the repo's quote check is off; the lint itself adds
// no problem for it; a rebuild that succeeds clears the warning.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "reference-hashes-"));
process.env.AUTOCRAFT_DB = join(dir, "data", "t.db");
const { referenceHashesReady, referenceProblems, referenceRebuildFailures } = await import("../src/reference-lint.ts");
const { shinglesPath } = await import("../src/data/external/index.ts");
const { computeChecks, publicChecks } = await import("../src/health-checks.ts");
const { JobWorker } = await import("../src/jobworker/main.ts");
const { testDatabase } = await import("./test-db.ts");

const REFERENCE_TEXT = "To resize a picture hold the shift key while you drag any corner handle of the picture and release the mouse button when the preview shows the size you want";
/** The back-off before a failed rebuild of the same folder is tried again, and a minute more. */
const PAST_RETRY_MS = 11 * 60_000;

test("a reference rebuild that keeps failing warns that the repo's quote check is off, and a rebuild that succeeds clears it", async () => {
  const ref = join(dir, "data", "reference", "failing");
  mkdirSync(ref, { recursive: true });
  writeFileSync(join(ref, "p0001.txt"), `Chapter one\n${REFERENCE_TEXT}\n`);
  // A directory where the hash file goes: reading it fails, and so does the rebuild's rename onto it (also as root).
  const blocker = shinglesPath("failing");
  mkdirSync(join(blocker, "inside"), { recursive: true });

  const t = await testDatabase();
  const db = await t.open({ app: true });
  const worker = new JobWorker({ db, dbTarget: t.target, logs: join(dir, "logs"), holder: "pod-r:1", room: 1, log: () => {} });
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const quote = { field: "summary", text: REFERENCE_TEXT.split(" ").slice(0, 13).join(" ") };
    const leak = { field: "findings.0.detail", text: "See /reference/p0001.txt for this." };
    /** One lint call and the rebuild it starts, then the worker's beat; returns the lint's problem fields. */
    const lintAndBeat = async (): Promise<string[]> => {
      const fields = (await referenceProblems([quote, leak], ref)).map((p) => p.field);
      await referenceHashesReady(ref);
      await worker.beat();
      return fields;
    };
    const checks = async () => (await computeChecks(db, Date.now())).filter((c) => c.id.startsWith("reference-hashes"));

    assert.deepEqual(await lintAndBeat(), [leak.field], "the quote check is skipped without a problem of its own");
    assert.ok(referenceRebuildFailures().some((x) => x.repo === "failing"), "the failed rebuild is listed");
    assert.deepEqual((await checks()).map((c) => [c.id, c.state]), [["reference-hashes", "ok"]], "one failure does not warn yet");

    for (let i = 0; i < 2; i++) {
      mock.timers.tick(PAST_RETRY_MS);
      assert.deepEqual(await lintAndBeat(), [leak.field], "the lint adds no problem while the rebuild keeps failing");
    }
    const warned = await checks();
    assert.deepEqual(warned.map((c) => [c.id, c.state, c.repo]), [["reference-hashes:failing", "warn", "failing"]]);
    assert.match(warned[0]!.text, /quote check is off for failing/);
    const shown = publicChecks(await computeChecks(db, Date.now()));
    assert.equal(shown.checks.find((c) => c.id === "reference-hashes")?.state, "warn");
    assert.ok(!JSON.stringify(shown).includes("failing"), "the public answer names no repo");

    rmSync(blocker, { recursive: true });
    mock.timers.tick(PAST_RETRY_MS);
    await lintAndBeat();
    assert.ok(!referenceRebuildFailures().some((x) => x.repo === "failing"), "a rebuild that succeeds drops the failure");
    assert.deepEqual(await lintAndBeat(), [quote.field, leak.field], "the quote check runs again");
    assert.deepEqual((await checks()).map((c) => [c.id, c.state]), [["reference-hashes", "ok"]], "and the warning is gone");
  } finally {
    mock.timers.reset();
    await worker.stop();
    await t.close();
  }
});
