// The round-trip budget of the harness's calls in a workspace pod (src/build/workspaces.ts execWs), as a task run places its
// inputs (src/task/workspace.ts placeInputs): the workspace and its pod are checked once for all the files, and each file is
// one `ws put` exec recorded by two writes of one round trip each, its start (with its call number and the workspace's last call) and its end. The
// cluster is a stand-in, so the fence check each cluster call makes in production is not counted here.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createEnv } from "../../src/build/envs.ts";
import type { KubeApi } from "../../src/build/kube-api.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { placeInputs, INPUT_DIR } from "../../src/task/workspace.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Round trips each placed file costs on Postgres: the call's start (its stream lock and insert) and its end. */
const TRIPS_PER_FILE = 2;
/** Statements of the same: the start's lock and insert, and the end's two updates. */
const PER_FILE = 4;
/** Round trips of placing one file: the workspace's state, its row with its environment, and the file's start and end. */
const ONE_TRIPS = 6;
/** Statements of the same on SQLite. */
const ONE = 9;

test("placing a task's inputs checks the pod once and records each file in two writes", { timeout: 600_000 }, async () => {
  const execs: string[][] = [];
  const api = {
    listPods: async (_ns: string, _sel: string) => [{ metadata: { name: "ws-pod", labels: { "craft.build/workspace": String(wsId) } }, status: { phase: "Running" } }],
    exec: async (_ns: string, _pod: string, _c: string, argv: string[]) => {
      execs.push(argv);
      return { exitCode: 0, stdout: Buffer.from("WS ok\n"), stderr: Buffer.alloc(0), truncated: false };
    },
  } as unknown as KubeApi;
  let wsId = 0;
  const { one } = await expectBudget("workspace exec", async (k) => {
    const file = join(tmpdir("budget-ws-exec"), "t.db");
    const db = await connectDb(file);
    await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { namespace: "ws", image: "autocraft:test" } }, "op");
    const now = new Date().toISOString();
    wsId = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "demo", base_sha: "a".repeat(40), env_id: "pods", state: "ready", pod: "ws-pod", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const files = Array.from({ length: k }, (_, i) => ({ path: `${INPUT_DIR}/ci-${i}.log`, text: `log ${i}` }));
    return {
      db, file,
      run: async (on) => {
        execs.length = 0;
        await placeInputs(on, { id: String(wsId), repo: "demo", head: "a".repeat(40) }, { task: { id: 1 } as never }, files, api);
        assert.equal(execs.length, k, "each file was put once");
        const q = queryDb(on);
        const rows = await q.all(q.k.selectFrom("workspace_calls").select(["state", "tool"]).where("workspace_id", "=", wsId));
        assert.equal(rows.filter((r) => r.state === "done").length, k, "each put is recorded as done");
        const ws = await q.get(q.k.selectFrom("workspaces").select("last_call_at").where("id", "=", wsId));
        assert.ok(ws?.last_call_at, "the puts count as the workspace's activity");
      },
      close: () => db.close(),
    };
  }, { perUnit: PER_FILE, tripsPerUnit: TRIPS_PER_FILE });
  if (one.roundTrips > 0) assert.ok(one.roundTrips <= ONE_TRIPS, `placing one file costs ${one.roundTrips} round trips, at most ${ONE_TRIPS}`);
  else assert.ok(one.statements <= ONE, `placing one file costs ${one.statements} statements, at most ${ONE}`);
});
