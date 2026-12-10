// The repair of AutoCraft's clone when it holds a commit without all the objects under it (src/build/clone-repair.ts): the missing
// objects are fetched again and copied in, the seed's archive is repaired and sent again, and a clone the repair cannot complete
// ends the run once on its named end, with no other workspace made.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { KubeApi } from "../src/build/kube-api.ts";
import { CloneIncompleteError, cloneIncompleteText, isCloneIncompleteText, missingObjects, repairClone, SourceArchiveError, type RepairFetch } from "../src/build/clone-repair.ts";
import { withArchive } from "../src/build/workspace-launch.ts";
import { insertSession } from "../src/data/task/index.ts";
import { exec, Git } from "../src/github/git.ts";
import { loadOwners, resetOwners } from "../src/owners.ts";
import { workspaceFor, type Seed } from "../src/task/workspace.ts";
import { testDatabase } from "./test-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "clone-repair-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
// The repair's temporary repositories go here, so the test sees what it leaves.
const temp = join(dir, "tmp");
mkdirSync(temp);
process.env.TMPDIR = temp;
after(() => rmSync(dir, { recursive: true, force: true }));

const REPO = "app";
const NOW = "2026-12-07T10:00:00.000Z";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
const src = join(dir, "src");
mkdirSync(join(src, "d", "e"), { recursive: true });
git(src, "init", "-q");
writeFileSync(join(src, "a.txt"), "top file\n");
writeFileSync(join(src, "d", "b.txt"), "in d\n");
writeFileSync(join(src, "d", "e", "c.txt"), "deep in d\n");
git(src, "add", "-A");
git(src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
const SHA = git(src, "rev-parse", "HEAD");
const BLOB = git(src, "rev-parse", `${SHA}:a.txt`);
const TREE = git(src, "rev-parse", `${SHA}:d`);
const clone = join(dir, "fixups", REPO);

/** AutoCraft's clone of the repo as loose objects, so single objects can be deleted. */
function freshClone(): void {
  rmSync(clone, { recursive: true, force: true });
  mkdirSync(join(dir, "fixups"), { recursive: true });
  git(dir, "clone", "-q", "--bare", "--no-local", src, clone);
  const packs = join(clone, "objects", "pack");
  const pack = readdirSync(packs).find((n) => n.endsWith(".pack"))!;
  renameSync(join(packs, pack), join(dir, "pack"));
  for (const n of readdirSync(packs)) rmSync(join(packs, n));
  execFileSync("git", ["unpack-objects", "-q"], { input: readFileSync(join(dir, "pack")), env: { ...process.env, GIT_DIR: clone } });
}
const loose = (id: string) => join(clone, "objects", id.slice(0, 2), id.slice(2));
/** Deletes objects from the clone, as a fetch cut off partway leaves it: the commit stays. */
const lose = (...ids: string[]) => { for (const id of ids) rmSync(loose(id)); };

/** The repair's fetch from the fixture repository (file transport, which AutoCraft's own git config refuses). */
const fixtureFetch: RepairFetch = async (to, _repo, sha) => {
  execFileSync("git", ["-c", "protocol.file.allow=always", "fetch", "-q", "--depth=1", "--no-tags", `file://${src}`, `+${sha}:refs/repair/head`], { env: { ...process.env, GIT_DIR: to, GIT_CONFIG_GLOBAL: "/dev/null" } });
};
/** A fetch that brings nothing: the objects stay missing. */
const emptyFetch: RepairFetch = async () => {};
const clonedGit = () => new Git(exec, join(dir, "fixups"), REPO);
const archiveFiles = (repoDir: string) => execFileSync("sh", ["-c", `git archive --format=tar ${SHA} | tar -t`], { encoding: "utf8", env: { ...process.env, GIT_DIR: repoDir } }).split("\n").filter(Boolean);

test("a clone that lacks a tree and a blob of a commit is repaired from a fresh fetch; a fetch that brings nothing leaves them named", async () => {
  freshClone();
  lose(BLOB, TREE);
  const g = clonedGit();
  assert.deepEqual(new Set(await missingObjects(g, SHA)), new Set([BLOB, TREE]));

  // Loose-object leftovers of a killed write: an old one goes, a fresh one (a running fetch's) stays.
  const fan = join(clone, "objects", BLOB.slice(0, 2));
  mkdirSync(fan, { recursive: true });
  writeFileSync(join(fan, "tmp_obj_old"), "x");
  writeFileSync(join(fan, "tmp_obj_new"), "x");
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(join(fan, "tmp_obj_old"), old, old);

  const none = await repairClone(g, REPO, SHA, { fetch: emptyFetch });
  assert.deepEqual(new Set(none.missing), new Set([BLOB, TREE]), "a fetch that brings nothing leaves them missing");
  assert.deepEqual(readdirSync(temp), [], "the temporary repository is removed");
  assert.throws(() => statSync(join(fan, "tmp_obj_old")), "the old leftover is removed");
  assert.ok(statSync(join(fan, "tmp_obj_new")).isFile(), "a fresh one stays");

  const fixed = await repairClone(g, REPO, SHA, { fetch: fixtureFetch });
  assert.deepEqual(fixed.missing, []);
  assert.ok(fixed.restored > 0);
  assert.deepEqual(await missingObjects(g, SHA), []);
  const files = archiveFiles(clone);
  assert.ok(files.includes("a.txt") && files.includes("d/e/c.txt"), files.join(" "));
  assert.deepEqual(readdirSync(temp), [], "the temporary repository is removed");
});

test("an archive that fails on a lost object is repaired and sent again; one the repair cannot complete throws the clone's end", async () => {
  type Tar = { open: () => AsyncIterable<Buffer>; failed: () => SourceArchiveError | null };
  // Each send reads the whole stream; the first one loses the blob after the measure, as a clone damaged meanwhile.
  const sender = () => {
    const sent: { tar: Buffer; failed: SourceArchiveError | null }[] = [];
    const send = async (src: Tar) => {
      if (!sent.length) lose(BLOB);
      const chunks: Buffer[] = [];
      try {
        for await (const c of src.open()) chunks.push(c);
      } finally {
        sent.push({ tar: Buffer.concat(chunks), failed: src.failed() });
      }
      return sent.length;
    };
    return { sent, send };
  };

  freshClone();
  const ok = sender();
  assert.equal(await withArchive(REPO, SHA, 1024 ** 3, ok.send, { fetch: fixtureFetch }), 2, "sent twice");
  const [first, second] = ok.sent;
  assert.ok(first!.failed instanceof SourceArchiveError && first!.failed.message.includes(BLOB), String(first!.failed));
  assert.equal(second!.failed, null);
  assert.ok(second!.tar.includes(Buffer.from("top file\n")), "the whole tree went the second time");

  // Another caller's repair made the clone whole before this one's: the archive is sent again, not failed.
  freshClone();
  let sends = 0;
  const other = await withArchive(REPO, SHA, 1024 ** 3, async (src: Tar) => {
    if (!sends++) {
      lose(BLOB);
      await repairClone(clonedGit(), REPO, SHA, { fetch: fixtureFetch });
    }
    const chunks: Buffer[] = [];
    for await (const c of src.open()) chunks.push(c);
    return Buffer.concat(chunks);
  }, { fetch: emptyFetch }).catch((e: unknown) => e);
  assert.ok(Buffer.isBuffer(other) && other.includes(Buffer.from("top file\n")), String(other));

  freshClone();
  const no = sender();
  const refused = await withArchive(REPO, SHA, 1024 ** 3, no.send, { fetch: emptyFetch }).then(() => null, (e: unknown) => e);
  assert.ok(refused instanceof CloneIncompleteError && refused.missing.includes(BLOB), String(refused));
  assert.equal(no.sent.length, 1, "nothing is sent again");

  // A stored failure is cut to a few hundred characters: a long repo name's text still reads as the clone's.
  const long = cloneIncompleteText("r".repeat(60), SHA, ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)]);
  assert.ok(isCloneIncompleteText(`Seeding failed: ${long}`.slice(0, 300)));
});

/** A database with the repo tracked and one enabled session environment; the cluster API answers no call. */
async function setup() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  loadOwners(() => ({ rows: [{ name: REPO, owner: "acme" }], home: "acme" }));
  await db.run(db.k.insertInto("tracked_repos").values({ name: REPO, pipeline: 1, added_by: "op", added_at: NOW }));
  await db.run(db.k.insertInto("build_envs").values({ id: "k8s", label: "cluster", kind: "kubernetes", enabled: 1, slots: 4, key_hash: "none", created_at: NOW,
    settings: JSON.stringify({ image: "x", toolchainImages: { "rust-stable": "y" }, workspaceSlots: 4 }) }));
  const api = new Proxy({}, { get: (_t, name) => async () => { throw new Error(`no cluster call expected: ${String(name)}`); } }) as KubeApi;
  const workspaces = async () => (await db.all(db.k.selectFrom("workspaces").select(["id", "state"]))).map((r) => ({ id: Number(r.id), state: r.state }));
  return { t, db, api, workspaces };
}

test("a session's workspace for a commit the clone cannot complete is never made, and a seed that failed on it makes no other", async () => {
  freshClone();
  lose(BLOB, TREE);
  const s = await setup();
  try {
    const seed = { at: "head", ref: SHA } as Seed;
    const env = { db: s.db, api: s.api, log: () => {}, pollMs: 1, stop: async () => {}, repairFetch: emptyFetch };
    const fresh = await insertSession(s.db, { item: { repo: REPO, number: 7 }, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: NOW });
    // `stop` ends the call once a workspace is requested: the ready wait checks it first.
    const refused = await workspaceFor(s.db, fresh, seed, { ...env, stop: async () => { throw new Error("a workspace was requested"); } }).then(() => null, (e: unknown) => e);
    assert.ok(refused instanceof CloneIncompleteError, String(refused));
    assert.deepEqual(new Set(refused.missing), new Set([BLOB, TREE]));
    assert.deepEqual(await s.workspaces(), [], "no workspace was requested");

    // The measure passes (as when the clone was damaged after it), and the seed of the made workspace fails on the clone.
    const other = await insertSession(s.db, { item: { repo: REPO, number: 8 }, form: "push", workspaceId: null, head: null, lastCallId: null, startedAt: NOW });
    const failSeed = async (id: string) => {
      await s.db.run(s.db.k.updateTable("workspaces").set({ state: "failed", error: `Seeding failed: ${cloneIncompleteText(REPO, SHA, [BLOB, TREE])}` }).where("id", "=", Number(id)));
    };
    const lost = await workspaceFor(s.db, other, seed, { ...env, sourceBytes: async () => 0 }, { requested: failSeed }).then(() => null, (e: unknown) => e);
    assert.ok(lost instanceof CloneIncompleteError, String(lost));
    assert.equal((await s.workspaces()).length, 1, "no other workspace was made");
  } finally {
    resetOwners();
    await s.t.close();
  }
});

test("a run whose seed the clone cannot complete ends on the clone at the task's head, not as an infra failure or a fault", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const { insertRun, insertTask, loadTask } = await import("../src/data/task/index.ts");
    const { runTask } = await import("../src/task/session.ts");
    const { fixKind } = await import("../src/task/kinds/fix.ts");
    const head = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
    const on = { repo: REPO, number: 9 };
    const fix = await insertTask(db, { item: on, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, NOW);
    const task = { ...(await loadTask(db, fix.id))!, state: "running" as const };
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const end = await runTask(db, task, run, fixKind, {
      turn: async () => { throw new Error("the session is not asked"); },
      workspace: {
        async workspaceFor(_d, _s, seed) { throw new CloneIncompleteError(REPO, seed.ref!, [BLOB, ...Array.from({ length: 40 }, (_, i) => String(i).padStart(40, "e"))]); },
        async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {},
      },
      taskState: async () => "running",
      inputs: {
        item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null, isPr: async () => true,
        prDiff: async () => null, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
      },
    });
    assert.ok(end.end === "clone-incomplete", JSON.stringify(end));
    assert.equal(end.head, head);
    assert.equal(end.on, "pr");
    assert.equal(end.lacks, 41, "the count is of all of them");
    assert.ok(end.missing.length < end.lacks && end.missing[0] === BLOB, "only the first few ids are kept");
    assert.ok(end.error.includes(BLOB), end.error);
  } finally {
    await t.close();
  }
});
