// What makes the planner due: a change to any of its inputs, the end of work, a wait that ends by itself; never its own or other bookkeeping.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { addLogin, endPermissions, savePermissions, setRole } from "../src/data/access/index.ts";
import { claimTasks, createTasks, finishTask } from "../src/data/build/index.ts";
import { addAudit } from "../src/data/control/index.ts";
import { finishRuns, openRun } from "../src/data/inference/index.ts";
import { releaseHeld } from "../src/data/intake/index.ts";
import { releaseLeases, takeLeases } from "../src/data/jobs/index.ts";
import { bindAuthorIds, finishSyncRun, saveAuthorPermissions, saveSyncState, startSyncRun } from "../src/data/mirror/index.ts";
import { markHelperIdle } from "../src/data/runners/index.ts";
import { addFindings, moveFindings } from "../src/data/security/index.ts";
import { saveEmbeddings, markJevFailed } from "../src/data/triage/index.ts";
import { runSync } from "../src/mirror.ts";
import { applyProposals, detectAutopilot, fingerprintOf, INPUT_TOPICS, LANES, pauseOf, planDue, setEnabled, setLimit } from "../src/runner/autopilot.ts";
import { Runner } from "../src/runner/runner.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import { OPERATOR, world } from "./world-db.ts";
import { putRepos } from "./helpers/repos.ts";

test("a step paused until an operator acts sets no wake time", async () => {
  const w = await (await (await world()).repo()).issue(1);
  const lanes = LANES.filter((l) => l.name === "priority");
  await setLimit(w.db, "prioritize", { perDay: 0 }, OPERATOR);
  assert.equal((await pauseOf(w.db, "prioritize"))?.wakeAt, null);
  const r = await detectAutopilot(w.db, { lanes });
  assert.equal(r.wakeAt ?? null, null, "only a write lifts a limit of 0");
});

const T = "2026-01-01T00:00:00.000Z";
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

mkdirSync(SCRATCH, { recursive: true });
const scratch = async (): Promise<Db> => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "planner-wakes-")), "t.db"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
  await db.run(db.k.insertInto("items").values([1, 2].map((number) => ({ repo: "app", number, kind: "pr", state: "OPEN", title: "t", body: "b", is_draft: 0, author: "ann", created_at: T, updated_at: T, head_oid: "h" }))));
  await setEnabled(db, true, OPERATOR);
  return db;
};
const settle = async (db: Db): Promise<void> => {
  for (let i = 0; i < 3; i++) if (!await planDue(db)) return;
  assert.fail("the planner stays due with no write in between");
};
/** Whether `write` makes a planner due that was not. */
const wakes = async (db: Db, write: () => Promise<unknown>): Promise<boolean> => {
  await settle(db);
  await write();
  return await planDue(db);
};

describe("the end of work", async () => {
  const db = await scratch();
  after(() => db.close());
  const job = async (o: { by: string; state: string; ended?: string; step?: string }) => Number((await db.get(db.k.insertInto("jobs")
    .values({ step: o.step ?? "embed", params: "{}", requested_by: o.by, requested_at: T, state: o.state, started_at: T, ended_at: o.ended ?? null }).returning("id")))!.id);

  test("a job that ended makes the planner due once, whoever asked for it and however old its end time is", async () => {
    for (const by of ["pipeline", OPERATOR]) {
      const id = await job({ by, state: "queued" });
      assert.equal(await wakes(db, () => db.run(db.k.updateTable("jobs").set({ state: "cancelled", ended_at: T }).where("id", "=", id))), true);
      assert.equal(await planDue(db), false);
    }
  });

  test("a job's progress and start do not", async () => {
    const id = await job({ by: "pipeline", state: "queued" });
    assert.equal(await wakes(db, () => db.run(db.k.updateTable("jobs").set({ state: "running", progress: "1 of 2" }).where("id", "=", id))), false);
  });

  test("a job that ended is no new input to a lane, so one that handled nothing is not queued again", async () => {
    const lane = LANES.find((l) => l.name === "embed")!;
    const fp = () => fingerprintOf(db, lane, "embed", {});
    const before = await fp();
    await job({ by: "pipeline", state: "done", ended: T });
    assert.equal(await fp(), before);
  });

  test("a lease given back makes the planner due", async () => {
    const id = await job({ by: "pipeline", state: "running", step: "fixup" });
    await takeLeases(db, ["pr:app#1"], { id, step: "fixup" });
    assert.equal(await wakes(db, () => releaseLeases(db, { keys: ["pr:app#1"], jobId: id })), true);
  });

  test("a sandbox task that ended makes the planner due, also when a later one ended before it", async () => {
    await db.run(db.k.insertInto("build_envs").values({ id: "w", label: "w", kind: "remote", slots: 4, key_hash: "none", created_at: T }));
    const task = (number: number) => ({ step: "verify", repo: "app", number, headSha: "a".repeat(40), plan: [{ name: "build", cmd: ["true"], network: "none" as const, timeoutSec: 60 }] });
    const [a, b] = await createTasks(db, [task(1), task(2)]);
    await claimTasks(db, "w", [{ id: a! }, { id: b! }], T);
    const end = (id: number) => finishTask(db, "w", id, { results: [{ step: "b", exitCode: 1, durationMs: 1, timedOut: false }], summary: null, sandbox: null, failed: false });
    assert.equal(await wakes(db, () => end(b!)), true);
    assert.equal(await wakes(db, async () => {
      await end(a!);
      await db.run(db.k.updateTable("build_tasks").set({ ended_at: T }).where("id", "=", a!));
    }), true);
  });
});

describe("an idle system's bookkeeping does not make the planner due", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "planner-idle-")), "t.db"));
  after(() => db.close());
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
  await putRepos(db, { name: "app", synced_at: ago(3600_000), high_water: ago(3600_000), reconciled_at: ago(0) });
  await db.run(db.k.insertInto("items").values({ repo: "app", number: 1, kind: "pr", state: "OPEN", title: "t", body: "b", is_draft: 0, author: "ann", created_at: T, updated_at: T, head_oid: "h" }));
  await setEnabled(db, true, OPERATOR);

  test("a pass that plans nothing", async () => {
    // The first pass stores the plans, the next finds them unchanged.
    const lanes = LANES.filter((l) => l.name === "merge");
    const pass = async () => {
      const found = await detectAutopilot(db);
      const merge = await detectAutopilot(db, { lanes });
      assert.deepEqual(merge.proposals, []);
      await applyProposals(db, [], { wakeAt: found.wakeAt, ...(found.status ? { status: found.status } : {}) });
    };
    await pass();
    assert.equal(await wakes(db, pass), false);
  });

  test("a runner tick", async () => {
    let passes = 0;
    const dir = mkdtempSync(join(SCRATCH, "planner-idle-runner-"));
    const r = new Runner({ db, dbTarget: join(dir, "none.db"), logs: join(dir, "logs"), killAfterMs: 100, log: () => {}, detect: async () => { passes++; return { proposals: [], logs: [], wakeAt: null }; } });
    const tick = async () => { await r.tick(); await new Promise((x) => setTimeout(x, 50)); };
    try {
      for (let i = 0; i < 4; i++) await tick();
      const settled = passes;
      for (let i = 0; i < 4; i++) await tick();
      assert.equal(passes, settled);
    } finally { await r.stop(); }
  });

  test("a caller's poll", async () => {
    await markHelperIdle(db, { tokenId: 1, login: "mia" } as never, { now: Date.now(), tiers: [] });
    assert.equal(await wakes(db, () => markHelperIdle(db, { tokenId: 1, login: "mia" } as never, { now: Date.now() + 1000, tiers: [] })), false);
  });

  test("a sync that changes nothing", async () => {
    await saveSyncState(db, { org_high_water: ago(60_000), repos_refreshed_at: "2999-01-01T00:00:00Z", search_catchup_at: "2999-01-01T00:00:00Z" });
    const client = { spent: 0, remaining: 4000 as number | null, query: async () => ({ search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }) };
    let mode: string | undefined;
    assert.equal(await wakes(db, async () => {
      const id = await startSyncRun(db, ago(0));
      mode = (await runSync(db, client, { only: [], all: false, full: false, perRepo: false })).mode;
      await finishSyncRun(db, id, { endedAt: ago(0), mode: "search", items: 0 });
    }), false);
    assert.equal(mode, "search");
  });

  test("model runs, audit rows and reads that repeat a known answer", async () => {
    assert.equal(await wakes(db, async () => {
      const id = await openRun(db, { jobId: null, step: "opus-review", stage: 8, promptId: "p", promptVersion: 1, provider: "claude", model: "opus", items: [{ repo: "app", number: 1 }], prompt: "x" } as never, (x) => x);
      await finishRuns(db, [{ id, state: "done", output: "x" }] as never, (x) => x);
      await addAudit(db, [{ login: "pipeline", action: "comment", target: "app#1" }]);
    }), false);
  });
});
