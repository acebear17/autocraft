import assert from "node:assert/strict";
import { test } from "node:test";
import { flipRepoSwitch } from "../src/dash/api/admin.ts";
import { cancel, resumeTrip } from "../src/dash/api/pipeline.ts";
import type { Req } from "../src/dash/types.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { tripStage } from "../src/data/control/index.ts";
import { putRepos } from "./helpers/repos.ts";

// A maintainer who writes to `alpha` (and no other repo).
const as = (login: string, role: "viewer" | "maintainer" | "operator", json: unknown = {}, params: Record<string, string> = {}): Req => ({
  method: "POST", path: "", params, query: new URLSearchParams(), form: new URLSearchParams(), json,
  user: { login, role, canWrite: async (repo: string) => repo === "alpha", canRead: async () => true }, csrf: "", nonce: "",
});

test("a maintainer with write runs their repo's switch and jobs; others are refused; repo-less jobs stay operator", async () => {
  const db = await connectDb(":memory:");
  for (const name of ["alpha", "beta"]) {
    await db.run(db.k.insertInto("tracked_repos").values({ name }));
    await putRepos(db, { name, visibility: "public" });
  }
  const at = "2026-11-05T00:00:00Z";
  const job = async (repo: string | null) => (await db.get(db.k.insertInto("jobs").values({ step: "sync", params: "{}", repo, requested_by: "op", requested_at: at, state: "queued" }).returning("id")))!.id;

  // The repo's switch: write on the repo, not on another.
  assert.equal((await flipRepoSwitch(db, as("maint", "maintainer", { on: true }), "alpha")).on, true);
  await assert.rejects(flipRepoSwitch(db, as("maint", "maintainer", { on: true }), "beta"), { status: 403 });
  await assert.rejects(flipRepoSwitch(db, as("view", "viewer", { on: false }), "alpha"), { status: 403 });

  // Jobs: the maintainer cancels a job of their repo, not another repo's, not a repo-less one.
  const own = await job("alpha");
  assert.equal((await cancel(db, as("maint", "maintainer", {}, { id: String(own) }))).id, own);
  await assert.rejects(cancel(db, as("maint", "maintainer", {}, { id: String(await job("beta")) })), { status: 403 });
  assert.equal((await cancel(db, as("maint", "maintainer", {}, { id: String(await job("(security):alpha")) }))).state, "cancelled");
  await assert.rejects(cancel(db, as("maint", "maintainer", {}, { id: String(await job("(security):beta")) })), { status: 403 });
  await assert.rejects(cancel(db, as("maint", "maintainer", {}, { id: String(await job(null)) })), { status: 403 });
  await assert.rejects(cancel(db, as("view", "viewer", {}, { id: String(own) })), { status: 403 });
});

test("a maintainer resumes the merge breaker of a repo they write to, not another repo's or the instance-wide one", async () => {
  const db = await connectDb(":memory:");
  for (const name of ["alpha", "beta"]) await db.run(db.k.insertInto("tracked_repos").values({ name }));
  const at = "2026-11-05T00:00:00Z";
  await tripStage(db, ["alpha", "beta"].map((r) => ({ key: `merge:${r}`, reason: "r", evidence: [], at })).concat([{ key: "outside-surge", reason: "r", evidence: [], at }]));
  const resume = (stage: string) => resumeTrip(db, as("maint", "maintainer", {}, { stage }));
  await assert.rejects(resume("merge:beta"), { status: 403 });
  await assert.rejects(resume("outside-surge"), { status: 403 });
  await resume("merge:alpha");
  await assert.rejects(resume("merge:alpha"), { status: 400 });
});
