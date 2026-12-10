// The round-trip budget of a label apply job (src/labels/github.ts applyLabels): the items of a repo due for labels are read once,
// then written to GitHub in batches of BATCH. Each batch reads the hour's label room and guards its items against the triage
// state read for all of them at once; its labels go out in one GitHub request whose audit rows are begun and finished in one
// statement each, and the mirror takes the labels written in one write. So a batch costs a fixed amount, however many items it
// holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyLabels, BATCH } from "../../src/labels/github.ts";
import { ALL_LABELS } from "../../src/labels/set.ts";
import { SCHEME_ID } from "../../src/itemhash.ts";
import type { Querier } from "../../src/mirror.ts";
import { validating } from "../gql.ts";
import { T0, world } from "../world-db.ts";
import { asJob, expectBudget } from "./budget.ts";

/**
 * Statements each further batch of BATCH items adds: the guard's reads of the triage state (one wave, seventeen reads on SQLite),
 * the hour's room, the audit rows begun and finished, and the mirror's write of the labels and their stage rows.
 */
const PER_BATCH = 23;
/** Round trips each further batch adds on Postgres: the guard's wave, the hour's room, the audit rows begun, finished, and the mirror's write. */
const TRIPS_PER_BATCH = 5;

/** A fake GitHub whose items are open with no labels, and which applies every label write. */
const gh: Querier = validating({
  spent: 0, remaining: 5000,
  async query(query: string, vars: Record<string, unknown>) {
    if (query.startsWith("mutation")) {
      const out: Record<string, unknown> = {};
      for (let k = 0; `i${k}` in vars; k++) out[`m${k}`] = { labelable: { updatedAt: T0, labels: { nodes: (vars[`l${k}`] as string[]).map((id) => ({ name: id.slice(2) })) } } };
      return out;
    }
    if (query.includes("issueOrPullRequest")) {
      const nums = [...query.matchAll(/n(\d+): issueOrPullRequest/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((n) => [`n${n}`, { id: `P${n}`, state: "OPEN", updatedAt: T0, labels: { nodes: [] } }])) };
    }
    return { repository: { id: "R", ...Object.fromEntries(ALL_LABELS.map((l, i) => [`l${i}`, { id: `L:${l.name}`, name: l.name }])) } };
  },
});

test("a label apply job costs a fixed amount per batch, however many items the batch holds", async () => {
  // k open PRs, each rated and due for its type and priority labels.
  await expectBudget("labels apply", async (k) => {
    const w = await (await world()).repo();
    const { db } = w;
    for (let n = 1; n <= k; n++) await w.pr(n);
    // Their text hashes stored, as the sync stores them, so the triage reads no text.
    await db.run(db.k.updateTable("items").set({ embed_hash: "h", class_hash: "c", class_scheme: SCHEME_ID }).where("repo", "=", "app"));
    await db.run(db.k.insertInto("item_priority").values(Array.from({ length: k }, (_, i) => ({ repo: "app", number: i + 1, text_hash: "h", impact: "P2", score: 0, model: "jev", at: T0 }))));
    return {
      db, file: w.file,
      run: async (on) => assert.equal((await asJob(on, () => applyLabels(on, gh, "app", { runId: "r1", apply: true, by: "pipeline", wait: async () => {} }))).labeled, k, "every item is labelled"),
    };
  }, { perUnit: 0, chunk: BATCH, perChunk: PER_BATCH, tripsPerChunk: TRIPS_PER_BATCH });
});
