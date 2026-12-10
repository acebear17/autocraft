// A call shows the progress lines its Task Runner reports while it runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fakeTaskRunner } from "./fake-runner.ts";
import { SCRATCH } from "./scratch.ts";
import { askClaude, setWorkspace } from "../src/classify/run.ts";
import { SAMPLE_COMPARE_PRS } from "../src/prompts/samples.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "stream-"));
process.env.AUTOCRAFT_CHECKOUT_DIR = join(dir, "checkouts");
setWorkspace(async () => []);

async function fresh(): Promise<Db> {
  return await connectDb(join(mkdtempSync(join(dir, "db-")), "t.db"));
}

const LINES = ["Reading craft-i18n/packs/hu/menu.ftl", "Looking up photocraft#1562", "Listing **/*.ftl"];

describe("a call's progress", () => {
  const ask = (db: Db) => askClaude("dupes.compare-prs.opus", "opus", SAMPLE_COMPARE_PRS, db, { checkout: dir });

  test("the run shows the helper's latest progress line until the call ends, and the answer is its reply", async () => {
    const db = await fresh();
    const lines = LINES;
    let running: string | null | undefined;
    const runner = await fakeTaskRunner(db, async (_c, beat) => {
      for (const l of lines) { await beat(l); await new Promise((r) => setTimeout(r, 40)); }
      running = (await db.prepare("SELECT progress FROM agent_runs WHERE state = 'running'").get() as { progress: string } | undefined)?.progress;
      return { text: "[]", turns: 3, usage: { inputTokens: 7, outputTokens: 1 } };
    });
    try {
      const r = await ask(db);
      assert.equal(r?.text, "[]");
      assert.equal(r?.usage.input, 7);
    } finally {
      await runner.stop();
    }
    assert.equal(running, lines.at(-1));
    const row = await db.prepare("SELECT state, progress FROM agent_runs").get() as { state: string; progress: string | null };
    assert.equal(row.state, "done");
    assert.equal(row.progress, null);
  });
});
