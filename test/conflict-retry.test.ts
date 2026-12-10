import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CallNotTaken, infraOf, pushFailure, transientError } from "../src/github/push-error.ts";
import { KubeError } from "../src/build/kube-api.ts";
import { WorkspaceInfraError } from "../src/build/workspaces.ts";
import { CloneIncompleteError } from "../src/build/clone-repair.ts";
import { InfraError, infraLayerOf } from "../src/effects/infra.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db as RawDb } from "./helpers/raw-db.ts";
import type { Db } from "../src/db/index.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { gate, pushPrHead, type GateDeps, type PushDeps } from "../src/task/gate.ts";
import type { Exec, ExecResult } from "../src/github/git.ts";
import type { GateInput, Task } from "../src/task/contract.ts";
import type { By } from "../src/item/contract.ts";

test("a push error is read by its cause: a workflow-file refusal, a moved branch, a transient GitHub error, a code error, an infrastructure layer", () => {
  const workflows = pushFailure("To https://github.com/someone/repo.git\n ! [remote rejected] 027e8e0 -> fix/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs", "the branch cannot be pushed to");
  assert.equal(workflows.kind, "workflows");
  assert.match(workflows.reason, /workflow/i);
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (fetch first)\nerror: failed to push some refs", "x").kind, "retry");
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (stale info)", "x").kind, "superseded");
  assert.equal(pushFailure("remote: Permission to someone/repo.git denied to app.\nfatal: unable to access: The requested URL returned error: 403", "x").kind, "denied");
  assert.equal(pushFailure("remote: Repository not found.\nfatal: repository 'https://github.com/gone/repo.git/' not found", "x").kind, "failed");
  assert.equal(pushFailure("error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413\nfatal: the remote end hung up unexpectedly", "x").kind, "failed");
  assert.equal(pushFailure("remote: Internal Server Error\nfatal: unable to access: The requested URL returned error: 502", "x").kind, "retry");
  assert.equal(transientError(new TypeError("Cannot read properties of undefined (reading 'head')")), false);
  assert.equal(transientError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), true);
  // The layer that raised it decides, not its words: the exec connection closed, the kubelet proxy failed, a model call nobody took.
  const closed = new WorkspaceInfraError(502, "implement-checks: no helper header: the stream closed without an exit status (1006)");
  const dialing = new KubeError(500, "exec in ws-28: HTTP 500 error dialing backend: proxy error, code 502: 502 Bad Gateway");
  assert.equal(infraOf(closed), "workspace");
  assert.equal(infraOf(dialing), "workspace");
  assert.equal(infraOf(new CallNotTaken("no user-local helper took the call in time")), "service");
  // A cluster API refusal and the same words in a command's own output are no infrastructure failure.
  assert.equal(infraOf(new KubeError(404, "exec in ws-28: pods \"ws-28\" not found")), null);
  assert.equal(infraOf(new Error("the stream closed without an exit status (1006)")), null);
});

test("a cluster API call that fails for a moment and a database lock timeout are infra failures of their layer; a refusal is not", async () => {
  const pods = "GET /api/v1/namespaces/craft-builds/pods";
  for (const e of [
    new KubeError(0, `${pods}: timed out`),
    new KubeError(503, `${pods}: HTTP 503 apiserver not ready`),
    new KubeError(0, `${pods}: connect ECONNREFUSED 10.43.0.1:443`),
  ]) assert.equal(infraLayerOf(e), "cluster");
  assert.equal(infraLayerOf(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })), "database");
  assert.equal(infraLayerOf(new KubeError(403, `${pods}: HTTP 403 forbidden`)), null);
  // A lost database connection or an answer that never came is the database's, also as the cause of another error; the same
  // socket code from another client is not.
  const { AnswerTimeout, ConnectionLost } = await import("../src/db/errors.ts");
  const lost = new ConnectionLost(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  assert.equal(infraLayerOf(lost), "database");
  assert.equal(infraLayerOf(new Error("loading the task failed", { cause: lost })), "database");
  assert.equal(infraLayerOf(new AnswerTimeout("db: no answer from the server within 30000 ms; the connection is closed")), "database");
  assert.equal(infraLayerOf(Object.assign(new Error("fetch failed: read ECONNRESET"), { code: "ECONNRESET" })), null);
});

/** What git said on AutoCraft's side when a push read a commit whose tree a cut-off fetch never wrote (photocraft#20253). */
const UNREADABLE = "619f30f9" + "4".repeat(32);
const BAD_TREE = `fatal: bad tree object ${UNREADABLE}\nfatal: the remote end hung up unexpectedly`;

test("a push git could not read an object of in AutoCraft's clone is the clone's, not a GitHub failure that passes", () => {
  const f = pushFailure(BAD_TREE, "x");
  assert.equal(f.kind, "unreadable", JSON.stringify(f));
  assert.equal(f.kind === "unreadable" && f.object, UNREADABLE);
  // The same words from GitHub's side, and a credential prompt git could not answer, are no object of the clone.
  assert.notEqual(pushFailure(`remote: fatal: bad tree object ${UNREADABLE}\nfatal: the remote end hung up unexpectedly`, "x").kind, "unreadable");
  assert.notEqual(pushFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled", "x").kind, "unreadable");
  // Nor is git's report of what the server answered, nor a credential helper that gave no answer.
  const unpack = `error: remote unpack failed: error Missing tree ${UNREADABLE}\nTo https://github.com/a/b.git\n ! [remote rejected] abc -> main (unpacker error)\nerror: failed to push some refs`;
  assert.notEqual(pushFailure(unpack, "x").kind, "unreadable");
  assert.notEqual(pushFailure("fatal: unable to read askpass response from 'x'\nfatal: the remote end hung up unexpectedly", "x").kind, "unreadable");
  assert.notEqual(pushFailure("fatal: unable to read credential from 'x'", "x").kind, "unreadable");
});

const BASE = "a".repeat(40), COMMIT = "c".repeat(40), PARENT = "d".repeat(40);
const AT = "2026-12-08T00:00:00Z";
const MIRA: By = { login: "mira", at: AT, via: "github" };

/** A PR on branch someone/app:feature at BASE with goal merge, the core on, and a running fix task. */
async function pushWorld(): Promise<{ db: Db; task: Task }> {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "push-read-")), "t.db"));
  const raw = db as unknown as RawDb;
  await raw.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo, head_ref) VALUES ('app', 7, 'pr', 'OPEN', 't', 'b', ?, 'someone/app', 'feature')").run(BASE);
  await raw.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  await writeSetting(db, "core_v2", "1");
  const row = await ensureItemRow(db, { repo: "app", number: 7 }, "pr", AT);
  await writeItemRow(db, { ...row, state: "working", goal: "merge", started: MIRA, approved: MIRA, acceptedHead: BASE }, row.version);
  const t = await insertTask(db, { item: { repo: "app", number: 7 }, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: BASE }, AT);
  await moveTask(db, t.id, ["queued"], { state: "running", at: AT });
  return { db, task: { ...t, state: "running" } };
}

/** The gate with every step but the push passing, and the real push to the PR's branch over `push`. */
const gateDeps = (push: PushDeps): GateDeps => ({
  tree: async () => ({ git: async () => ({ code: 0, stdout: "src/lib.rs" }), file: async () => ({ ok: true, content: "" }) }),
  lint: async () => [],
  pushCheck: async () => [],
  push: async (i, db) => await pushPrHead(db, i, push),
  licences: async () => new Map(),
  npmLicences: async () => new Map(),
});

test("a push that keeps failing on an object AutoCraft's clone cannot read ends on the clone-incomplete hold, not as GitHub's infra failure", async () => {
  const diff = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const run = async (missing: string, repairFetch?: PushDeps["repairFetch"]) => {
    const { db, task } = await pushWorld();
    const pushes: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      if (args.includes("push")) { pushes.push(args); return { code: 128, stdout: "", stderr: BAD_TREE }; }
      if (args.includes(`${COMMIT}^@`)) return { code: 0, stdout: `${PARENT}\n`, stderr: "" };
      if (args.includes("rev-list") && args.includes("--objects")) return { code: 0, stdout: missing, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const d: PushDeps = { exec, root: mkdtempSync(join(SCRATCH, "push-read-")), live: async () => ({ state: "OPEN" as const, head: BASE, draft: false, mergeable: "MERGEABLE" }), ...(repairFetch && { repairFetch }) };
    const input: GateInput = { task, repo: "app", base: BASE, commit: COMMIT, diff, scopeSentence: "Fixes part 1." };
    const r = await gate(db, input, gateDeps(d)).then((v) => v, (e: unknown) => e);
    return { r, pushes };
  };
  // The parent lacks nothing, and the push still cannot read the object: the clone's, held, after one push again.
  const held = await run("");
  assert.ok(held.r instanceof CloneIncompleteError && !(held.r instanceof InfraError), String(held.r instanceof Error ? held.r : JSON.stringify(held.r)));
  assert.ok(held.r.missing.includes(UNREADABLE), held.r.message);
  assert.equal(held.pushes.length, 2, "the push runs once more after the repair, and no more");
  // A repair whose fetch fails is GitHub's or the network's for a moment: an infra end on the github layer, no second push.
  const offline = await run(`${PARENT}\n?${"e".repeat(40)}\n`, async () => { throw new Error("git fetch failed: fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com"); });
  const r = offline.r as Awaited<ReturnType<typeof gate>>;
  assert.ok(!(r instanceof Error) && !r.pass && r.infra?.layer === "github", r instanceof Error ? String(r) : JSON.stringify(r));
  assert.equal(offline.pushes.length, 1);
});

test("a repair of the clone that fails on AutoCraft's side is not GitHub's, and a task cancelled during the repair pushes nothing more", async () => {
  const diff = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const run = async (opts: { listed?: ExecResult; cancel?: boolean }) => {
    const { db, task } = await pushWorld();
    const pushes: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      if (args.includes("push")) { pushes.push(args); return { code: 128, stdout: "", stderr: BAD_TREE }; }
      if (args.includes(`${COMMIT}^@`)) return opts.listed ?? { code: 0, stdout: `${PARENT}\n`, stderr: "" };
      if (args.includes("rev-list") && args.includes("--objects")) return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const repairFetch: PushDeps["repairFetch"] = async () => {};
    const d: PushDeps = { exec, root: mkdtempSync(join(SCRATCH, "push-read-")), live: async () => ({ state: "OPEN" as const, head: BASE, draft: false, mergeable: "MERGEABLE" }), repairFetch };
    // The parent lacks nothing, so the repair fetches nothing: the task is cancelled as the repair ends.
    if (opts.cancel) {
      const inner = exec;
      d.exec = async (cmd, args, o) => {
        if (args.includes(`${COMMIT}^@`)) await moveTask(db, task.id, ["running"], { state: "cancelled", at: AT });
        return await inner(cmd, args, o);
      };
    }
    const input: GateInput = { task, repo: "app", base: BASE, commit: COMMIT, diff, scopeSentence: "Fixes part 1." };
    const r = await pushPrHead(db, input, d).then((v) => v, (e: unknown) => e);
    return { r, pushes };
  };
  // A parent listing that a signal ended is the git layer's stall, not an incomplete clone.
  const killed = await run({ listed: { code: 1, stdout: "", stderr: "", signal: "SIGTERM", ms: 300_000 } });
  assert.equal(infraLayerOf(killed.r), "github", String(killed.r));
  assert.ok(!(killed.r instanceof CloneIncompleteError));
  // A listing that fails for another reason holds the clone, and does not say a fetch of the commit was made.
  const refused = await run({ listed: { code: 128, stdout: "", stderr: "fatal: bad object" } });
  assert.ok(refused.r instanceof CloneIncompleteError && !/fetching the commit again/.test(refused.r.message), String(refused.r));
  // A task cancelled while the repair ran does not push again.
  const cancelled = await run({ cancel: true });
  assert.ok(!(cancelled.r instanceof Error) && (cancelled.r as { ok: boolean }).ok === false, JSON.stringify(cancelled.r));
  assert.equal(cancelled.pushes.length, 1);
});
