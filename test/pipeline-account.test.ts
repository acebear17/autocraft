// The pipeline account is the box account's user, never the bot a read or write lane answers as.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pipelineAccount, pipelineLogin, pipelineMe, setPipelineLogin } from "../src/github/pipeline-account.ts";
import type { Exec } from "../src/github/git.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "../src/db/open.ts";

const box: Exec = async (_c, _a, o) => (o?.inherit
  ? { code: 0, stdout: JSON.stringify({ login: "box-user", id: 5, node_id: "U5" }), stderr: "" }
  : { code: 0, stdout: JSON.stringify({ login: "app[bot]", id: 9, node_id: "B9" }), stderr: "" });

test("the pipeline account is the box login, and a bot login is never stored", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(SCRATCH, `pipeline-account-${process.pid}.db`));
  assert.deepEqual(await pipelineAccount(box), { login: "box-user", nodeId: "U5", email: "5+box-user@users.noreply.github.com" });
  assert.deepEqual(await pipelineMe(() => {}, box), { id: "U5", login: "box-user" });
  const none: Exec = async () => ({ code: 1, stdout: "", stderr: "not logged in" });
  const lines: string[] = [];
  assert.equal(await pipelineMe((l) => lines.push(l), none), null);
  assert.match(lines[0]!, /skipped/);
  assert.equal(await setPipelineLogin(db, "autocraft-bot[bot]"), false);
  assert.equal(await pipelineLogin(db), "");
  assert.equal(await setPipelineLogin(db, "box-user", false), true);
  assert.equal(await pipelineLogin(db), "box-user");
});
