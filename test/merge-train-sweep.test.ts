// The merge train's branch sweep (src/merge/train/sweep.ts): a delete GitHub refuses for good ends the attempt, a transient failure
// is tried again in the next pass, and the sweep's deletes are bulk writes for pacing.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Exec } from "../src/github/exec.ts";
import { sweep } from "../src/merge/train/sweep.ts";
import type { PassCtx, Train } from "../src/merge/train/types.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const REPO = "app";
let n = 0;

async function world(failure: string) {
  const dir = join(SCRATCH, `sweep-${process.pid}-${++n}`);
  mkdirSync(dir, { recursive: true });
  const db = await connectDb(join(dir, "db.sqlite"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO }).onConflict((oc) => oc.doNothing()));
  await putRepos(db, { name: REPO, default_branch: "main" });
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await db.prepare(`INSERT INTO merge_batches (repo, branch, fork, base_sha, commit_sha, state, created_at, updated_at)
    VALUES ('app', 'integration-app-20261201-1', 'someone/app', 'x', 'y', 'failed', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`).run();
  const deletes: string[] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === "gh" && args.includes("DELETE")) { deletes.push(args.join(" ")); return { code: 1, stdout: "", stderr: failure }; }
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  const logs: string[] = [];
  const ctx = { db, repo: REPO, deps: { exec, querier: { query: async () => ({}), spent: 0, remaining: 5000 }, now: () => new Date(), root: dir, mainHead: async () => null },
    log: (l: string) => logs.push(l), dryRun: false } as unknown as PassCtx;
  const gone = async () => Number((await db.prepare("SELECT branch_gone AS g FROM merge_batches").get() as { g: number }).g);
  return { ctx, deletes, logs, gone };
}
const train = { cars: [] } as unknown as Train;

test("a delete GitHub refuses for good marks the branch gone and is not tried again", async () => {
  const w = await world("gh: Resource not accessible by integration (HTTP 403)");
  await sweep(w.ctx, train);
  assert.equal(w.deletes.length, 1);
  assert.equal(await w.gone(), 1);
  assert.ok(w.logs.some((l) => /left 1 integration branch in place/.test(l)), w.logs.join("\n"));
  await sweep(w.ctx, train);
  assert.equal(w.deletes.length, 1, "the second pass does not call GitHub");
});

test("a server error on a delete is tried again in the next pass", async () => {
  const w = await world("gh: Bad Gateway (HTTP 502)");
  await sweep(w.ctx, train);
  assert.equal(await w.gone(), 0);
  await sweep(w.ctx, train);
  assert.equal(w.deletes.length, 2);
});
