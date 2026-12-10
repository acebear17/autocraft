// The gate (design 3.2): a refusal names every problem the harness steps find, only a change they pass reaches lint, the push
// check and the push, an exception holds only for what the instruction names, a held, cancelled or goal-less item gets no push,
// and the real push goes to the PR's branch with the lease on the task's head only under the item core's grant.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { sqliteOnly } from "./test-db.ts";
import { connectDb, type Db as RawDb } from "./helpers/raw-db.ts";
import type { Db } from "../src/db/index.ts";
import { ensureItemRow, insertQuestion, writeItemRow } from "../src/data/item/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { changeContext, dependencies, gate, lease, mechanical, pushPrHead, type GateDeps } from "../src/task/gate.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { createTask, MAX_PATCH_BYTES } from "../src/build/tasks.ts";
import { cancelTasks, failQueuedTasks, loadTasks } from "../src/data/build/index.ts";
import { awaitBuildTask, errorLines, GateCannot, licencesOnPod, LINT_STEP, lintOnPod, newErrors } from "../src/task/build-check.ts";
import { taskEnded } from "../src/data/build/ended.ts";
import { InfraError } from "../src/effects/infra.ts";
import { lintPlan } from "../src/task/lint/index.ts";
import type { Exec } from "../src/github/git.ts";
import { FORK_WORKFLOWS_REASON } from "../src/github/push-error.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import type { TreeReader } from "../src/task/protected.ts";
import type { GateInput, Task, TaskKind } from "../src/task/contract.ts";
import type { By, ItemRow, Question } from "../src/item/contract.ts";
import type { SessionReport } from "../src/task/contract.ts";
import { applyCommands } from "../src/commands/apply.ts";
import { fixKind } from "../src/task/kinds/fix.ts";

const BASE = "a".repeat(40), MOVED = "b".repeat(40), PUSHED = "c".repeat(40);
const AT = "2026-11-29T00:00:00Z";
const MIRA: By = { login: "mira", at: AT, via: "github" };

const MANIFEST = "[package]\nname = \"app\"\n\n[dependencies]\nserde = \"1\"\n";
/** A tree per commit: the base, and the commit the session made on it. */
function tree(commit: Record<string, string>, base: Record<string, string> = { "Cargo.toml": MANIFEST, "src/lib.rs": "" }): TreeReader {
  const at: Record<string, Record<string, string>> = { [BASE]: base, [PUSHED]: { ...base, ...commit } };
  return {
    git: async (args) => ({ code: 0, stdout: Object.keys(at[args[3]!] ?? {}).join("\n") }),
    file: async (sha, path) => (at[sha]?.[path] !== undefined ? { ok: true, content: at[sha]![path]! } : { ok: false }),
  };
}

/** A Rust file whose change drops one test's attribute and function, ignores another and silences a lint split over lines. */
const LIB = [
  "@@ -10,14 +10,13 @@ mod tests {",
  "     use super::*;",
  "-    #[test]",
  "-    fn parses_empty() {",
  "-        assert!(parse(\"\").is_ok());",
  "-    }",
  "+    #[",
  "+        // a comment between the parts",
  "+        allow(dead_code)",
  "+    ]",
  "+    fn helper() {}",
  "     #[test]",
  "+    #[ignore]",
  "     fn parses_long() {",
  "         assert!(parse(\"aaaa\").is_ok());",
  "     }",
  " }",
].join("\n");
const ROUNDTRIP = { path: "tests/roundtrip.rs", status: "deleted", patch: "@@ -1,2 +0,0 @@\n-#[test]\n-fn roundtrip() {}" } as const;
const REGEX = { path: "Cargo.toml", status: "modified", patch: "@@ -4,2 +4,3 @@ [dependencies]\n [dependencies]\n serde = \"1\"\n+regex = \"1\"" } as const;
const WITH_REGEX = { "Cargo.toml": `${MANIFEST}regex = "1"\n` };

const taskOf = (kind: TaskKind, instruction: string | null = null, requestedBy: By | null = null): Task => ({
  id: 1, item: { repo: "app", number: 7 }, kind, scope: kind === "do" ? "push" : null, pushes: true, instruction, trigger: {}, requestedBy,
  headAtStart: BASE, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: 1,
  createdAt: AT, endedAt: null,
});
const input = (t: Task, diff: GateInput["diff"]): GateInput => ({ task: t, repo: "app", base: BASE, commit: PUSHED, diff, scopeSentence: "Fixes parts 1 and nothing else." });

function deps(calls: string[], files: Record<string, string> = {}, licence: string | null = "MIT OR Apache-2.0"): GateDeps {
  return {
    tree: async () => tree(files),
    lint: async () => { calls.push("lint"); return []; },
    pushCheck: async () => { calls.push("push-check"); return []; },
    push: async () => { calls.push("push"); return { ok: true, head: PUSHED }; },
    licences: async (_i, crates) => { calls.push("licences"); return new Map(crates.map((c) => [c, licence])); },
    npmLicences: async (_i, packages) => { calls.push("npm-licences"); return new Map(packages.map((p) => [p.name, licence])); },
  };
}

/** A PR at `head` whose row has goal merge from mira at BASE, and a running task of `kind`. */
async function world(head: string, kind: TaskKind, o: { requestedBy?: By | null; instruction?: string | null; row?: Partial<ItemRow> } = {}): Promise<{ db: Db; task: Task }> {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid) VALUES ('app', 7, 'pr', 'OPEN', 't', 'b', ?)").run(head);
  const row = await ensureItemRow(db, { repo: "app", number: 7 }, "pr", AT);
  await writeItemRow(db, { ...row, state: "working", goal: "merge", started: MIRA, approved: MIRA, acceptedHead: BASE, ...o.row }, row.version);
  const spec = { item: { repo: "app", number: 7 }, kind, scope: kind === "do" ? "push" as const : null, pushes: true, instruction: o.instruction ?? null, trigger: {}, requestedBy: o.requestedBy ?? null, headAtStart: BASE };
  const t = await insertTask(db, spec, AT);
  await moveTask(db, t.id, ["queued"], { state: "running", at: AT });
  return { db, task: { ...t, state: "running" } };
}

const codes = (ps: { code: string; path?: string }[]): string[] => ps.map((p) => `${p.code}${p.path ? ` ${p.path}` : ""}`);

test("a refusal names every problem the harness finds, and nothing past it runs", async () => {
  const calls: string[] = [];
  const w = await world(MOVED, "ci-fix");
  const r = await gate(w.db, input(w.task, [{ path: ".github/workflows/ci.yml", status: "modified", patch: "@@ -1 +1 @@\n-on: push\n+on: pull_request" }, { path: "src/lib.rs", status: "modified", patch: LIB }, ROUNDTRIP, REGEX]), deps(calls, WITH_REGEX));
  assert.equal(r.pass, false);
  if (r.pass) return;
  assert.equal(r.step, "lease", "the first step that refused");
  for (const want of ["head-moved", "protected-path .github/workflows/ci.yml", "test-deleted tests/roundtrip.rs", "test-deleted", "allow-attribute src/lib.rs", "test-ignored src/lib.rs", "dependency-kind Cargo.toml"])
    assert.ok(codes(r.problems).includes(want), `${want} named in ${codes(r.problems).join(", ")}`);
  assert.ok(r.problems.some((p) => p.code === "test-deleted" && p.detail.includes("parses_empty")), "the deleted test is named");
  assert.ok(!r.problems.some((p) => p.detail.includes("roundtrip()")), "a deleted test file is named once, as the file");
  assert.deepEqual(calls, [], "no pod, model call or push for a refused change");

  // The same test change asked for in so many words, at the current head, by a maintainer's instruction: it passes every step and pushes.
  const say = "Remove the test parses_empty, delete tests/roundtrip.rs, add #[allow(dead_code)] on helper, ignore parses_long and add regex";
  const ok = await world(BASE, "do", { requestedBy: MIRA, instruction: say });
  const pass = await gate(ok.db, input(ok.task, [{ path: "src/lib.rs", status: "modified", patch: LIB }, ROUNDTRIP, REGEX]), deps(calls, WITH_REGEX));
  assert.equal(pass.pass, true, JSON.stringify(pass));
  assert.deepEqual(calls, ["licences", "lint", "push-check", "push"]);

  // A licence off the allowed list is named in the same refusal as a moved head, before the build pod and the push check.
  calls.length = 0;
  const g = await world(MOVED, "do", { requestedBy: MIRA, instruction: "add regex" });
  const gpl = await gate(g.db, input(g.task, [REGEX]), deps(calls, WITH_REGEX, "GPL-3.0-only"));
  assert.ok(!gpl.pass && gpl.step === "lease" && gpl.problems.some((p) => p.code === "dependency-licence" && p.detail.includes("regex")), JSON.stringify(gpl));
  assert.deepEqual(calls, ["licences"]);
});

test("an exception holds only for the lint, test, file or module the instruction names", async () => {
  const refused = async (kind: TaskKind, instruction: string, diff: GateInput["diff"], files: Record<string, string>, want: string[]) => {
    const i = input(taskOf(kind, instruction, MIRA), diff);
    const ctx = await changeContext(tree(files), i);
    const found = [...mechanical(i, ctx), ...await dependencies(i, deps([], files), ctx, {} as Db)];
    for (const w of want) assert.ok(codes(found).includes(w), `"${instruction}": ${w} named in ${codes(found).join(", ")}`);
  };
  const rs = (patch: string) => [{ path: "src/lib.rs", status: "modified" as const, patch }];
  const lints = `${MANIFEST}\n[lints.clippy]\nall = "allow"\n`;
  await refused("do", "use expect() instead of unwrap", rs("@@ -1,0 +1,1 @@\n+#![allow(clippy::all)]"), {}, ["allow-attribute src/lib.rs"]);
  await refused("do", "fix the clippy warnings, do not allow lints", [{ path: "Cargo.toml", status: "modified", patch: "@@ -5,0 +6,3 @@\n+\n+[lints.clippy]\n+all = \"allow\"" }], { "Cargo.toml": lints }, ["allow-attribute Cargo.toml"]);
  await refused("do", "do not allow dead_code", rs("@@ -1,0 +1,1 @@\n+#[allow(dead_code)]"), {}, ["allow-attribute src/lib.rs"]);
  await refused("do", "fix the test; ignore the formatting nits", rs(LIB), {}, ["test-ignored src/lib.rs"]);
  await refused("do", "remove the unused import in the tests module", [...rs(LIB), ROUNDTRIP], {}, ["test-deleted tests/roundtrip.rs", "test-deleted"]);
  // A noun asks for the deletion only when no verb before it keeps the file.
  for (const keep of ["avoid the deletion of tests/roundtrip.rs", "revert the removal of tests/roundtrip.rs", "prevent any deletion of tests/roundtrip.rs"])
    await refused("do", keep, [ROUNDTRIP], {}, ["test-deleted tests/roundtrip.rs"]);
  // Tests switched off without deleting them: a conditional ignore, an unlisted test module, a test cfg rewritten.
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,4 @@\n #[test]\n+#[cfg_attr(windows, ignore)]\n fn parses_long() {\n }"), {}, ["test-ignored src/lib.rs"]);
  await refused("fix", "fix part 1", rs("@@ -1,2 +1,1 @@\n pub fn parse() {}\n-mod tests;"), {}, ["test-deleted"]);
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,3 @@\n-#[cfg(test)]\n+#[cfg(any())]\n mod tests {\n }"), {}, ["test-deleted src/lib.rs"]);
  await refused("fix", "fix part 1", rs("@@ -1,3 +1,3 @@\n-#[cfg(test)]\n+#[cfg(feature = \"never\")]\n mod checks {\n }"), {}, ["test-deleted src/lib.rs", "test-deleted"]);
  // A build script named by the manifest, a dotted workspace dependency, a source out of the repository.
  await refused("fix", "fix part 1", [
    { path: "Cargo.toml", status: "modified", patch: "@@ -2,1 +2,2 @@\n name = \"app\"\n+build = \"src/gen.rs\"" }, { path: "src/gen.rs", status: "added", patch: "@@ -0,0 +1 @@\n+fn main() {}" },
  ], { "Cargo.toml": MANIFEST.replace("name = \"app\"\n", "name = \"app\"\nbuild = \"src/gen.rs\"\n"), "src/gen.rs": "fn main() {}" }, ["protected-path src/gen.rs", "protected-path Cargo.toml"]);
  await refused("ci-fix", "make CI pass", [{ path: "Cargo.toml", status: "modified", patch: "@@ -1,2 +1,3 @@\n serde = \"1\"\n+serde_json.workspace = true" }], { "Cargo.toml": `${MANIFEST}serde_json.workspace = true\n` }, ["dependency-kind Cargo.toml"]);
  await refused("do", "add the x crate", [{ path: "Cargo.toml", status: "modified", patch: "@@ -5,1 +5,2 @@\n serde = \"1\"\n+x = { path = \"../../x\" }" }], { "Cargo.toml": `${MANIFEST}x = { path = "../../x" }\n` }, ["protected-path Cargo.toml"]);
});

test("a merge of the default branch is judged only on what it adds beyond both parents", async () => {
  const MAIN = "d".repeat(40);
  const crate = (name: string) => ({ [`crates/${name}/Cargo.toml`]: `[package]\nname = "${name}"\n`, [`crates/${name}/build.rs`]: "fn main() {}" });
  const head = { "Cargo.toml": MANIFEST, "src/lib.rs": "" }, main = { ...head, ...crate("fonts"), "Cargo.toml": `${MANIFEST}regex = "1"\n` };
  const merged = (extra: Record<string, string>): TreeReader => {
    const at: Record<string, Record<string, string>> = { [BASE]: head, [MAIN]: main, [PUSHED]: { ...main, ...extra } };
    return {
      git: async (args) => ({ code: 0, stdout: Object.keys(at[args[3]!] ?? {}).join("\n") }),
      file: async (sha, path) => (at[sha]?.[path] !== undefined ? { ok: true, content: at[sha]![path]! } : { ok: false }),
    };
  };
  const found = async (kind: TaskKind, extra: Record<string, string>, diff: GateInput["diff"], parents: string[] = [MAIN]) => {
    const i: GateInput = { ...input(taskOf(kind), diff), parents };
    const ctx = await changeContext(merged(extra), i);
    return codes([...mechanical(i, ctx), ...await dependencies(i, deps([]), ctx, {} as Db)]);
  };
  // A build script and a dependency only the default branch has pass; judged against the PR head alone they are refused.
  assert.deepEqual(await found("update", {}, []), []);
  assert.ok((await found("update", {}, [], [])).includes("protected-path crates/fonts/build.rs"));
  const resolved = [{ path: "Cargo.toml", status: "modified" as const, patch: "@@ -5,1 +5,2 @@\n serde = \"1\"\n+regex = \"1\"" }];
  assert.deepEqual(await found("conflict", {}, resolved), []);
  // A build script or a dependency neither parent has is still refused.
  assert.ok((await found("update", crate("gen"), [])).includes("protected-path crates/gen/build.rs"));
  assert.ok((await found("conflict", { "Cargo.toml": `${main["Cargo.toml"]}x = "1"\n` }, resolved)).includes("dependency-kind Cargo.toml"));
});

test("a cancelled task, a held item or a goal nobody set gets no push", async () => {
  const calls: string[] = [];
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const held = await world(BASE, "fix", { row: { state: "parked", parked: { kind: "hold", by: "mira", at: AT } } });
  await moveTask(held.db, held.task.id, ["running"], { state: "cancelled", at: AT });
  const r = await gate(held.db, input(held.task, clean), deps(calls));
  assert.ok(!r.pass && r.step === "lease", JSON.stringify(r));
  for (const want of ["task-ended", "item-parked"]) assert.ok(codes(r.problems).includes(want), `${want} named in ${codes(r.problems).join(", ")}`);
  const idle = await world(BASE, "fix", { row: { state: "idle", goal: null, started: null, approved: null, acceptedHead: null } });
  const n = await gate(idle.db, input(idle.task, clean), deps(calls));
  assert.ok(!n.pass && codes(n.problems).includes("no-goal") && codes(n.problems).includes("head-not-accepted"), JSON.stringify(n));
  assert.deepEqual(calls, []);
});

test("the push goes to the PR's branch with the lease on the task's head, and a moved head, an ended task or the core off pushes nothing", async () => {
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const { db, task } = await world(BASE, "fix");
  const raw = db as unknown as RawDb;
  await raw.prepare("UPDATE items SET head_repo = 'someone/app', head_ref = 'feature' WHERE repo = 'app' AND number = 7").run();
  await raw.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const pushes: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args.includes("push")) pushes.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const root = mkdtempSync(join(SCRATCH, "gate-push-"));
  const at = (head: string) => ({ exec, root, live: async () => ({ state: "OPEN" as const, head, draft: false, mergeable: "MERGEABLE" }) });

  const off = await pushPrHead(db, input(task, clean), at(BASE));
  assert.ok(!off.ok && /core is off/.test(off.detail), JSON.stringify(off));
  await writeSetting(db, "core_v2", "1");
  const moved = await pushPrHead(db, input(task, clean), at(MOVED));
  assert.ok(!moved.ok && /moved/.test(moved.detail), JSON.stringify(moved));
  assert.equal(pushes.length, 0);

  const r = await pushPrHead(db, input(task, clean), at(BASE));
  assert.deepEqual(r, { ok: true, head: PUSHED });
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0]!.includes(`--force-with-lease=refs/heads/feature:${BASE}`) && pushes[0]!.includes(`${PUSHED}:refs/heads/feature`), pushes[0]!.join(" "));
  const own = await raw.prepare("SELECT from_oid, to_oid, action FROM own_pushes WHERE repo = 'app' AND number = 7").all() as { from_oid: string; to_oid: string; action: string }[];
  assert.deepEqual(own, [{ from_oid: BASE, to_oid: PUSHED, action: "fixup-push" }]);

  // GitHub refuses workflow changes on a fork's branch whatever the app's permissions: the reason names who can push them.
  const refusing: Exec = async (_cmd, args) => args.includes("push")
    ? { code: 1, stdout: "", stderr: "! [remote rejected] feature (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)" }
    : { code: 0, stdout: "", stderr: "" };
  const wf = await pushPrHead(db, input(task, clean), { ...at(BASE), exec: refusing });
  assert.ok(!wf.ok && wf.denied && wf.detail === FORK_WORKFLOWS_REASON, JSON.stringify(wf));

  await moveTask(db, task.id, ["running"], { state: "cancelled", at: AT });
  const ended = await pushPrHead(db, input(task, clean), at(BASE));
  assert.ok(!ended.ok && /cancelled/.test(ended.detail), JSON.stringify(ended));
  assert.equal(pushes.length, 1);
});

test("a rate-limited live read before a task's push is a refusal, not an error that ends the run", async () => {
  const clean = [{ path: "src/lib.rs", status: "modified" as const, patch: "@@ -1 +1 @@\n-old\n+new" }];
  const { db, task } = await world(BASE, "fix");
  await writeSetting(db, "core_v2", "1");
  const pushes: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args.includes("push")) pushes.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const live = async () => { throw new Error("secondary rate limit"); };
  const r = await pushPrHead(db, input(task, clean), { exec, root: mkdtempSync(join(SCRATCH, "gate-push-")), live });
  assert.ok(!r.ok && /live read failed/.test(r.detail), JSON.stringify(r));
  assert.equal(pushes.length, 0);
});

test("a merge's lint task checks out the default-branch parent and gets the change from it, not from the PR head", { timeout: 10_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const MAIN = "d".repeat(40);
  const tree: TreeReader = {
    git: async (args) => ({
      code: 0,
      stdout: args[0] === "ls-remote" ? `${MAIN}\tHEAD\n` : args[0] === "diff" ? `diff --git a/src/lib.rs b/src/lib.rs\n# ${args.slice(-2).join("..")}\n` : "",
    }),
    file: async () => ({ ok: false }),
  };
  const rs = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
  const sent = async (i: GateInput) => {
    const linted = lintOnPod(db, i, tree).catch(() => []);
    let id: number | undefined;
    for (let n = 0; n < 1000 && id === undefined; n++) {
      await new Promise((r) => setImmediate(r));
      id = (await (db as unknown as RawDb).prepare("SELECT max(id) AS id FROM build_tasks WHERE state = 'queued'").get() as { id: number | null }).id ?? undefined;
    }
    const t = (await loadTasks(db, [id!], { patch: true })).get(id!)!;
    await cancelTasks(db, { ids: [id!] }, "mira");
    await linted;
    return { head: t.headSha, patch: t.patch };
  };
  assert.deepEqual(await sent({ ...input(taskOf("ci-fix"), [rs]), parents: [MAIN] }), { head: MAIN, patch: `diff --git a/src/lib.rs b/src/lib.rs\n# ${MAIN}..${PUSHED}\n` });
  assert.deepEqual(await sent(input(taskOf("fix"), [rs])), { head: BASE, patch: `diff --git a/src/lib.rs b/src/lib.rs\n# ${BASE}..${PUSHED}\n` });
});

/** The tree the lint tests patch: one `.rs` file changed. */
const lintTree = (): TreeReader => ({
  git: async (args) => ({ code: 0, stdout: args[0] === "ls-remote" ? `${"d".repeat(40)}\tHEAD\n` : args[0] === "diff" ? "diff --git a/src/lib.rs b/src/lib.rs\n" : "" }),
  file: async () => ({ ok: false }),
});
const lintFile = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
const freshLintDb = async (): Promise<Db> => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  return db;
};
/**
 * Runs the lint on `i`, ends its task as failed with clippy stopped as `clippy` says (or with `only` as its results, and `log` as
 * the log of its first step), and returns the task and what the lint threw.
 */
const runLint = async (db: Db, i: GateInput, clippy: Record<string, unknown>, only?: Record<string, unknown>[], log?: string): Promise<{ id: number; thrown: unknown }> => {
  const linted = lintOnPod(db, i, lintTree()).then(() => null, (e: unknown) => e);
  let id: number | undefined;
  for (let n = 0; n < 1000 && id === undefined; n++) {
    await new Promise((r) => setImmediate(r));
    id = (await (db as unknown as RawDb).prepare("SELECT max(id) AS id FROM build_tasks WHERE state = 'queued'").get() as { id: number | null }).id ?? undefined;
  }
  const [fetch, format] = lintPlan(["src/lib.rs"])!.map((s) => s.name);
  const results = only ?? [{ step: fetch, exitCode: 0, durationMs: 1000, timedOut: false }, { step: format, exitCode: 0, durationMs: 1000, timedOut: false }, { step: "clippy", exitCode: null, durationMs: 3_600_000, timedOut: false, ...clippy }];
  if (log !== undefined) await (db as unknown as RawDb).prepare("INSERT INTO build_task_logs (task_id, seq, step, chunk) VALUES (?, 1, ?, ?)").run(id!, String(results[0]!.step), log);
  await (db as unknown as RawDb).prepare("UPDATE build_tasks SET state = 'failed', results = ?, ended_at = ? WHERE id = ?").run(JSON.stringify(results), new Date().toISOString(), id!);
  await taskEnded(db, [id!]);
  return { id: id!, thrown: await linted };
};
const isInfra = (e: unknown): boolean => e instanceof InfraError && e.layer === "lint";
const isLintTimeout = (e: unknown): boolean => e instanceof GateCannot && e.cannot.rule === "lint-timeout";

test("a lint step stopped for time is infra the first time and a person's question the second at the same head; a memory kill stays infra", { timeout: 20_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const db = await freshLintDb();
  const first = await runLint(db, i, { timedOut: true });
  assert.ok(first.thrown instanceof InfraError && first.thrown.layer === "lint", String(first.thrown));
  const second = await runLint(db, i, { timedOut: true });
  assert.ok(second.id !== first.id, "the second try runs a lint task of its own");
  assert.ok(second.thrown instanceof GateCannot && second.thrown.cannot.rule === "lint-timeout", String(second.thrown));
  const detail = (second.thrown as GateCannot).cannot.detail;
  for (const want of ["clippy", String(first.id), String(second.id)]) assert.ok(detail.includes(want), `${want} named in ${detail}`);

  // Out of memory, also on a step marked timed out: infra every time, never a question.
  const oom = await freshLintDb();
  for (const clippy of [{ oomKilled: true }, { oomKilled: true, timedOut: true }]) {
    const r = await runLint(oom, i, clippy);
    assert.ok(r.thrown instanceof InfraError && r.thrown.layer === "lint", String(r.thrown));
  }
});

test("a lint time-out asks only for a step that ran to its cap, and a fetch time-out is a network failure", { timeout: 20_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const db = await freshLintDb();
  // Stopped long before the plan's cap: a lost pod or a lower step limit, so the cap is not known and it never asks.
  for (let n = 0; n < 3; n++) assert.ok(isInfra((await runLint(db, i, { timedOut: true, durationMs: 60_000 })).thrown), `try ${n + 1} of a step stopped early`);
  // The dependency fetch stopped for time is a network failure however often it repeats, not a question about the lint's cap.
  const fetchDb = await freshLintDb();
  const fetchName = lintPlan(["src/lib.rs"])![0]!.name;
  for (let n = 0; n < 3; n++) {
    const r = await runLint(fetchDb, i, {}, [{ step: fetchName, exitCode: null, durationMs: 900_000, timedOut: true }]);
    assert.ok(r.thrown instanceof InfraError && r.thrown.layer === "network", `try ${n + 1}: ${String(r.thrown)}`);
  }
});

test("a fetch cargo refused for a lock file stale at the pod base asks a person once, and an unreachable registry stays a network failure", { timeout: 20_000 }, async () => {
  const i = input(taskOf("fix"), [lintFile]);
  const fetchName = lintPlan(["src/lib.rs"])![0]!.name;
  const failed = [{ step: fetchName, exitCode: 101, durationMs: 1000, timedOut: false }];
  const refusal = "error: cannot update the lock file /src/Cargo.lock because --locked was passed to prevent this";
  const stale = await runLint(await freshLintDb(), i, {}, failed, `    Updating crates.io index\n${refusal}\n`);
  assert.ok(!(stale.thrown instanceof InfraError), `not retried as infra: ${String(stale.thrown)}`);
  assert.ok(stale.thrown instanceof GateCannot && stale.thrown.cannot.rule === "stale-lock", String(stale.thrown));
  const detail = (stale.thrown as GateCannot).cannot.detail;
  for (const want of [BASE.slice(0, 8), refusal, String(stale.id)]) assert.ok(detail.includes(want), `${want} named in ${detail}`);

  const down = await runLint(await freshLintDb(), i, {}, failed, "error: failed to download from `https://index.crates.io/config.json`\n");
  assert.ok(down.thrown instanceof InfraError && down.thrown.layer === "network", String(down.thrown));
});

test("a merge's lint time-outs count per PR head, not per default-branch parent", { timeout: 30_000 }, async () => {
  const db = await freshLintDb();
  const spec = { item: { repo: "app", number: 7 }, kind: "update" as const, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null };
  const H1 = "1".repeat(40), H2 = "2".repeat(40);
  let last: number | null = null;
  const started = async (head: string): Promise<GateInput> => {
    // One task of the item is live at a time: the one before ends first.
    if (last !== null) await moveTask(db, last, ["queued"], { state: "done", at: new Date().toISOString(), outcome: "failed", result: null });
    await new Promise((r) => setTimeout(r, 5));
    const task = await insertTask(db, { ...spec, headAtStart: head }, new Date().toISOString());
    last = task.id;
    await new Promise((r) => setTimeout(r, 5));
    return { ...input(task, [lintFile]), base: head, parents: [MOVED] };
  };
  // Two PR heads on one default-branch commit: each head's first time-out backs off, its second asks.
  const a = await runLint(db, await started(H1), { timedOut: true });
  assert.ok(isInfra(a.thrown), String(a.thrown));
  const b = await runLint(db, await started(H2), { timedOut: true });
  assert.ok(isInfra(b.thrown), `a first time-out at a new head backs off: ${String(b.thrown)}`);
  const c = await runLint(db, await started(H2), { timedOut: true });
  assert.ok(isLintTimeout(c.thrown), String(c.thrown));
  const detail = (c.thrown as GateCannot).cannot.detail;
  assert.ok(detail.includes(H2.slice(0, 8)) && !detail.includes(MOVED.slice(0, 8)) && detail.includes(String(b.id)) && !detail.includes(String(a.id)), `the head and the earlier task at it named in ${detail}`);
});

test("a change too large for a build task is a problem of the change, with no build task queued", { timeout: 10_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  await (db as unknown as RawDb).prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('app', 'acme', 'main')").run();
  await reloadRepoOwners(db);
  const big = `diff --git a/src/lib.rs b/src/lib.rs\n${"+x\n".repeat(MAX_PATCH_BYTES / 2)}`;
  const tree: TreeReader = {
    git: async (args) => ({ code: 0, stdout: args[0] === "ls-remote" ? `${"d".repeat(40)}\tHEAD\n` : args[0] === "diff" ? big : "" }),
    file: async () => ({ ok: false }),
  };
  const rs = { path: "src/lib.rs", status: "modified" as const, patch: "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-a\n+b" };
  const i = input(taskOf("implement", null, MIRA), [rs]);
  const lint = await lintOnPod(db, i, tree);
  assert.deepEqual(lint.map((p) => [p.step, p.code]), [["lint", "too-large"]]);
  const licences = await licencesOnPod(db, i, ["serde"], tree, () => true);
  assert.ok(!(licences instanceof Map) && licences.failed.length > 0 && licences.tooLarge === true, JSON.stringify(licences));
  const queued = (await (db as unknown as RawDb).prepare("SELECT count(*) AS n FROM build_tasks").get() as { n: number }).n;
  assert.equal(queued, 0);
});

test("the gate's wait for its build task ends at once when a write in its process ends the task", { timeout: 10_000 }, async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "gate-")), "t.db"));
  const queue = async () => await createTask(db, { step: LINT_STEP, repo: "app", number: 7, headSha: BASE, baseSha: null, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])! });
  for (const end of [(id: number) => cancelTasks(db, { ids: [id] }, "mira"), (id: number) => failQueuedTasks(db, [{ id, summary: "no environment" }], AT)]) {
    const id = await queue();
    let ended = false;
    const wait = awaitBuildTask(db, id).then(() => { ended = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(ended, false, "a queued task holds the wait");
    await end(id);
    await wait;
  }
});

// A job process on SQLite: no NOTIFY reaches it and it holds no IPC channel, so only the wait itself keeps the process alive
// until another process ends the task; without that Node exits 13 with the wait pending.
const WAITER = `
import { connectDb } from ${JSON.stringify(new URL("../src/db/open.ts", import.meta.url).href)};
import { awaitBuildTask } from ${JSON.stringify(new URL("../src/task/build-check.ts", import.meta.url).href)};
const db = await connectDb(process.argv[1]);
const wait = awaitBuildTask(db, Number(process.argv[2]));
console.log("waiting");
await wait;
console.log("ended");
`;

test("a job process on SQLite stays alive in the gate's wait until another process ends the build task", { timeout: 30_000, skip: sqliteOnly("the child process opens the SQLite file itself") }, async () => {
  const file = join(mkdtempSync(join(SCRATCH, "gate-")), "t.db");
  const db = await connectDb(file);
  const id = await createTask(db, { step: LINT_STEP, repo: "app", number: 7, headSha: BASE, baseSha: null, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])! });
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", WAITER, file, String(id)], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AUTOCRAFT_REMOTE_TIME_SCALE: "0.01" },
  });
  let out = "", err = "";
  child.stderr.on("data", (d: Buffer) => { err += String(d); });
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d: Buffer) => { out += String(d); if (out.includes("waiting")) resolve(); });
      child.on("close", () => reject(new Error(`the child ended before it waited: ${err}`)));
    });
    await cancelTasks(db, { ids: [id] }, "mira");
    const code = await closed;
    assert.equal(code, 0, `the child exited ${code}: ${err}`);
    assert.ok(out.includes("ended"), out);
  } finally {
    child.kill();
  }
});

test("an added @ts-ignore, eslint-disable or as any is a silenced check unless the instruction names it", async () => {
  const ts = [{ path: "src/a.ts", status: "modified" as const, patch: "@@ -1,1 +1,3 @@\n-const v = 1;\n+// @ts-ignore\n+const v = w as any; // eslint-disable-line no-console" }];
  const found = (instruction: string) => mechanical(input(taskOf("do", instruction, MIRA), ts), { node: true, scripts: { base: new Set(), parents: [], commit: new Set() }, manifests: new Map(), lockfiles: new Map(), packageJsons: new Map(), workspaceYamls: new Map() });
  const named = found("fix the type error").filter((p) => p.code === "allow-attribute").map((p) => p.detail);
  for (const want of ["@ts-ignore", "as any", "no-console"]) assert.ok(named.some((d) => d.includes(want)), `${want} named in ${named.join(" | ")}`);
  assert.deepEqual(codes(found("allow @ts-ignore, as any and no-console here")), []);
});

test("a package a change adds to pnpm-lock.yaml needs an allowed licence", async () => {
  const lock = (deps: string) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      chalk:\n        specifier: ^5\n        version: 5.3.0\n${deps}\npackages:\n`;
  const base = { "package.json": "{}", "pnpm-lock.yaml": lock("") };
  const after = { "pnpm-lock.yaml": lock("      left-pad:\n        specifier: ^1\n        version: 1.3.0\n") };
  const diff = [{ path: "pnpm-lock.yaml", status: "modified" as const, patch: "@@ -9,0 +10,3 @@\n+      left-pad:\n+        specifier: ^1\n+        version: 1.3.0" }];
  const i = input(taskOf("implement", null, MIRA), diff);
  const asked: string[] = [];
  const d = { ...deps([], {}, "GPL-3.0-only"), npmLicences: async (_i: GateInput, ps: { name: string }[]) => { asked.push(...ps.map((p) => p.name)); return new Map(ps.map((p) => [p.name, "GPL-3.0-only"])); } };
  const found = await dependencies(i, d, await changeContext(tree(after, base), i, { node: true }), {} as Db);
  assert.deepEqual(asked, ["left-pad"], "only the added package is looked up");
  assert.ok(found.some((p) => p.code === "dependency-licence" && p.detail.includes("left-pad")), JSON.stringify(found));
});

test("a package.json script changes only when the instruction names that script, never by a bare word", () => {
  const before = JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }, null, 2);
  const after = JSON.stringify({ scripts: { test: "echo ok", lint: "true" } }, null, 2);
  const diff = [{ path: "package.json", status: "modified" as const, patch: "@@ -1,6 +1,6 @@\n {\n   \"scripts\": {\n-    \"test\": \"vitest run\",\n-    \"lint\": \"eslint .\"\n+    \"test\": \"echo ok\",\n+    \"lint\": \"true\"\n   }\n }" }];
  const ctx = { node: true, scripts: { base: new Set<string>(), parents: [], commit: new Set<string>() }, manifests: new Map(), lockfiles: new Map(), packageJsons: new Map([["package.json", { before, after, parents: [] }]]), workspaceYamls: new Map() };
  const refused = (instruction: string) => mechanical(input(taskOf("do", instruction, MIRA), diff), ctx).filter((p) => p.code === "protected-path").map((p) => p.detail);
  const both = refused("Add a test for the parser and fix the lint warning it set off.");
  assert.ok(both.some((d) => d.includes("scripts.test")) && both.some((d) => d.includes("scripts.lint")), both.join(" | "));
  assert.deepEqual(refused("Change scripts.test to echo ok and update the `lint` script to true."), []);
});

test("a Node lint script red on the base too refuses only the errors the change adds, wherever the change moved the old ones", () => {
  const base = "> app check\n> tsc --noEmit\n\nsrc/a.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/b.ts(3,1): error TS2304: Cannot find name 'x'.\n";
  const moved = base.replace("(10,5)", "(14,5)").replace("(3,1)", "(9,1)");
  assert.deepEqual(newErrors(errorLines(moved), errorLines(base)), [], "the same errors at other lines are not new");
  const added = `${moved}src/c.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.\n`;
  assert.deepEqual(newErrors(errorLines(added), errorLines(base)), ["src/c.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."]);
  const eslint = (rows: string) => `/src/src/a.ts\n${rows}\n\n✖ 1 problem (1 error, 0 warnings)\n`;
  assert.deepEqual(newErrors(errorLines(eslint("  4:1  error  Unexpected console statement  no-console")), errorLines(eslint("  2:1  error  Unexpected console statement  no-console"))), []);
  assert.equal(newErrors(errorLines(eslint("  4:1  error  Unexpected console statement  no-console\n  6:3  error  'y' is defined but never used  no-unused-vars")), errorLines(eslint("  2:1  error  Unexpected console statement  no-console"))).length, 1);
});

test("a yes to a task question's recommended option is the maintainer's choice, never their words: a deletion the option names is still refused", async () => {
  const asker: Task = { ...taskOf("fix", null, MIRA), id: 40, state: "done", outcome: "needs-decision", trigger: { parts: [1] } };
  const report: SessionReport = { outcome: "needs-decision", summary: "Part 1 needs the old round-trip test gone.", question: { kind: "decision", text: "How should part 1 go?", recommendation: [], options: [
    { label: "Delete tests/roundtrip.rs, which the new parser test replaces", commands: [] }, { label: "Keep tests/roundtrip.rs and adapt it", commands: [] },
  ] } };
  const end = fixKind.end(asker, report);
  assert.ok(end.end === "outcome" && end.outcome === "needs-decision" && end.result.question);
  const question: Question = { id: 9, item: asker.item, ...end.result.question, cause: { kind: "decision", head: BASE, taskId: 40 }, taskId: 40, askedAt: AT, inbox: ["mira"], state: "open" };
  const row = { item: asker.item, kind: "pr", state: "asking", goal: "merge", fullReview: false, started: MIRA, approved: MIRA, acceptedHead: BASE, seenHead: null, weight: 5, parts: [],
    authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [],
    carry: null, afterReview: null, version: 1, updatedAt: AT } as unknown as ItemRow;
  const answered = async (commands: Parameters<typeof applyCommands>[1]) => {
    const a = applyCommands(row, commands, MIRA, { question, head: BASE, seenHead: null, live: { pushing: null, readOnly: [] }, asker });
    const spec = [...a.tasks, ...a.row.requests][0]!;
    assert.equal(spec.kind, "fix");
    const ran: Task = { ...taskOf("fix", spec.instruction, spec.requestedBy), trigger: spec.trigger };
    const i = input(ran, [ROUNDTRIP]);
    return { ran, codes: codes(mechanical(i, await changeContext(tree({}), i))) };
  };
  const yes = await answered([{ word: "yes" }]);
  assert.ok(!yes.ran.instruction?.includes("roundtrip"), "the option's words stay out of the instruction the gate reads");
  assert.equal(yes.ran.trigger.chose, "Delete tests/roundtrip.rs, which the new parser test replaces");
  assert.ok(yes.codes.includes("test-deleted tests/roundtrip.rs"), yes.codes.join(", "));
  // The maintainer's own words asking for it pass the same check.
  const own = await answered([{ word: "answer", instructions: "Delete tests/roundtrip.rs; the new parser test replaces it." }]);
  assert.ok(!own.codes.includes("test-deleted tests/roundtrip.rs"), own.codes.join(", "));
});

test("a person's pushing task pushes beside an open question; AutoCraft's own waits for the answer", async () => {
  for (const kind of ["fix", "conflict"] as const) {
    for (const requestedBy of [MIRA, null]) {
      const w = await world(BASE, kind, { requestedBy, row: { state: "asking" } });
      await insertQuestion(w.db, { item: w.task.item, kind: "decision", text: "Keep the second change?", recommendation: [], options: [], cause: { kind: "decision", head: BASE, taskId: null }, taskId: null, askedAt: AT, inbox: ["mira"] });
      const problems = codes(await lease(w.db, input(w.task, [])));
      assert.equal(problems.includes("question-open"), requestedBy === null, `${kind} asked by ${requestedBy?.login ?? "AutoCraft"}: ${problems.join(", ")}`);
    }
  }
});
