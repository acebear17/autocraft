// The downstream consumers of a tracked repo and the consumer_uses tool (src/deps/consumers.ts): who pins the repo and at which
// head their default branch is, which consumers a task may see, and the capped whole-word search of their checkouts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadConsumers, saveRepoDeps } from "../src/data/deps/index.ts";
import { FILE_BYTES_MAX, HITS_MAX, itemNames, pinnedOf, searchUses, visibleConsumers } from "../src/deps/consumers.ts";
import type { DepPin } from "../src/deps/reader.ts";
import { CONSUMERS_SERVER } from "../src/remote/bundle.ts";
import { callTaskTool, consumerOptions, type TaskLease } from "../src/remote/tools.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

const A = "a".repeat(40), B = "b".repeat(40), H1 = "1".repeat(40), H2 = "2".repeat(40), APP_READ = "3".repeat(40), SVC_READ = "4".repeat(40);
const pin = (commit: string): DepPin => ({ repo: "acme/libs", how: "rev", ref: commit, commit: null, crates: ["libs-color"], patch: false });
const mainCi = (repo: string, head: string, at: string): string =>
  `INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('${repo}', '${head}', 'main', 'success', '[]', '[]', '${at}', '${at}', '${at}');`;

/** libs, used by photo-app (public) and secret-svc (private); zlib-user depends on another repo. */
async function world(libsVisibility: string): Promise<Db> {
  const db = await connectDb(":memory:");
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('libs', 1), ('photo-app', 1), ('secret-svc', 1), ('zlib-user', 1), ('zlib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('libs', 'acme', '${libsVisibility}', 'main'), ('photo-app', 'acme', 'public', 'main'),
      ('secret-svc', 'acme', 'private', 'trunk'), ('zlib-user', 'acme', 'public', 'main'), ('zlib', 'acme', 'public', 'main');
    ${mainCi("photo-app", H2, "2026-12-02T00:00:00Z")}
    ${mainCi("photo-app", H1, "2026-12-01T00:00:00Z")}`);
  await saveRepoDeps(db, [
    { repo: "photo-app", sha: APP_READ, deps: new Map([["libs", [pin(A)]]]) },
    { repo: "secret-svc", sha: SVC_READ, deps: new Map([["libs", [{ ...pin("main"), how: "branch", commit: B }]]]) },
    { repo: "zlib-user", sha: APP_READ, deps: new Map([["zlib", [{ ...pin(A), repo: "acme/zlib" }]]]) },
  ], "2026-12-01T00:00:00Z");
  return db;
}

function tree(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(SCRATCH, "consumers-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const lease = (repo: string | null): TaskLease => ({ id: 1, runId: null, login: "mira", servers: [CONSUMERS_SERVER], mounts: [], referenceRepo: null, repo });
const ask = (db: Db, items: unknown, repo: string | null = "libs") => callTaskTool(db, lease(repo), "secret", CONSUMERS_SERVER, "consumer_uses", { items }, { local: true });

test("a repo's consumers are the tracked repos whose default branch pins it, each at its newest main-CI head, else the commit its pins were read at", async () => {
  const db = await world("public");
  const got = await loadConsumers(db, "libs");
  assert.deepEqual(got.map((c) => c.repo).sort(), ["photo-app", "secret-svc"], "zlib-user depends on another repo");
  const app = got.find((c) => c.repo === "photo-app")!, svc = got.find((c) => c.repo === "secret-svc")!;
  assert.equal(app.head, H2, "the head the latest main-CI poll saw, not the one inserted last");
  assert.equal(svc.head, SVC_READ, "no main-CI head: the commit its manifests were read at");
  assert.equal(svc.defaultBranch, "trunk");
  assert.ok(pinnedOf(app.pins).includes(A) && pinnedOf(svc.pins).includes(B), "each consumer's pinned commit: a full rev, or what the lockfile resolved");
  assert.deepEqual(await loadConsumers(db, "photo-app"), [], "nothing depends on photo-app");
});

test("a public repo's tasks see only public consumers; a private repo's see private ones too", async () => {
  const consumers = [{ repo: "a", visibility: "public" }, { repo: "b", visibility: "private" }, { repo: "c", visibility: null }];
  assert.deepEqual(visibleConsumers("public", consumers).map((c) => c.repo), ["a"]);
  assert.deepEqual(visibleConsumers(null, consumers).map((c) => c.repo), ["a"], "an item repo of unknown visibility counts as public");
  assert.deepEqual(visibleConsumers("private", consumers).map((c) => c.repo), ["a", "b", "c"]);

  const dirs: Record<string, string> = {
    "photo-app": tree({ "src/view.rs": "use libs_color::to_hex;\nlet s = to_hex(c);\n" }),
    "secret-svc": tree({ "src/secret_use.rs": "let s = to_hex(c);\n" }),
  };
  const was = consumerOptions.checkout;
  const asked: string[] = [];
  consumerOptions.checkout = async (repo, branch, head) => { asked.push(`${repo}@${branch}:${head}`); return dirs[repo] ?? null; };
  try {
    const pub = await ask(await world("public"), ["libs_color::to_hex"]);
    assert.ok(!pub.isError, pub.text);
    assert.match(pub.text, /photo-app/);
    assert.match(pub.text, /src\/view\.rs:2/);
    assert.match(pub.text, /by text/, "the answer says how it matches");
    assert.doesNotMatch(pub.text, /secret-svc|secret_use/, "a public repo's task gets neither the private consumer's name nor its code");
    assert.ok(asked.every((a) => !a.startsWith("secret-svc")), "the private consumer is not even checked out");
    assert.ok(asked.includes(`photo-app@main:${H2}`), "the consumer's default branch at its head");

    const priv = await ask(await world("private"), ["libs_color::to_hex"]);
    assert.match(priv.text, /secret-svc/);
    assert.match(priv.text, /src\/secret_use\.rs:1/);
  } finally {
    consumerOptions.checkout = was;
  }
});

test("the use search counts whole words only, outside version control, installed packages, binaries and oversized files", async () => {
  const dir = tree({
    "src/a.rs": "let x = to_hex(1);\nlet y = to_hexa(2) + my_to_hex(3); // calls to_hex\n",
    ".git/objects/x": "to_hex",
    "src/target/b.rs": "to_hex",
    "node_modules/m/i.js": "to_hex",
    "assets/blob.bin": Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(" to_hex ")]),
    "big/gen.rs": `to_hex\n${"x".repeat(FILE_BYTES_MAX)}`,
  });
  const names = itemNames(["crate::color::to_hex"]);
  assert.ok(Array.isArray(names));
  assert.deepEqual(names.map((n) => n.word), ["to_hex"], "a path searches its last segment");
  const got = await searchUses(dir, names.map((n) => n.word));
  assert.equal(got.counts.get("to_hex"), 3, "a source directory named target is searched");
  assert.deepEqual(got.hits.map((h) => `${h.file}:${h.line}`).sort(), ["src/a.rs:1", "src/a.rs:2", "src/target/b.rs:1"]);
  assert.ok(!got.hitsCut && !got.filesCut && !got.timeCut);
  assert.ok((await searchUses(dir, ["to_hex"], { files: 0 })).filesCut, "the file cap stops the walk and says so");
});

test("past the hit cap the count stays whole and the answer says the list is cut; a bad item name is refused", async () => {
  const many = HITS_MAX + 5;
  const dir = tree({ "src/lib.rs": "to_hex(c);\n".repeat(many) });
  const got = await searchUses(dir, ["to_hex"]);
  assert.equal(got.counts.get("to_hex"), many);
  assert.ok(got.hits.length < many && got.hitsCut);

  const was = consumerOptions.checkout;
  consumerOptions.checkout = async (repo) => (repo === "photo-app" ? dir : null);
  try {
    const db = await world("public");
    const r = await ask(db, ["to_hex"]);
    assert.match(r.text, new RegExp(`Uses: ${many}\\b`));
    assert.match(r.text, /only the first \d+ uses are listed/);
    for (const bad of [[], ["to_hex()"], ["a b"], "to_hex", Array.from({ length: 21 }, (_, i) => `f${i}`)]) {
      assert.equal((await ask(db, bad)).isError, true, `refused: ${JSON.stringify(bad)}`);
    }
    assert.equal((await ask(db, ["to_hex"], null)).isError, true, "a call without an item has no repo to serve");
  } finally {
    consumerOptions.checkout = was;
  }
});

test("a checkout that outlasts the call's limit or a caller that gives up leaves the consumer named as not searched; unreadable paths are said", async () => {
  const db = await world("public");
  const was = consumerOptions.checkout;
  consumerOptions.checkout = () => new Promise<string | null>(() => {});
  try {
    const stopped = new AbortController();
    const waiting = callTaskTool(db, lease("libs"), "secret", CONSUMERS_SERVER, "consumer_uses", { items: ["to_hex"] }, { local: true, signal: stopped.signal });
    stopped.abort();
    const r = await waiting;
    assert.match(r.text, /photo-app[\s\S]*Not searched: the call's time limit/, "a checkout that never ends does not hold the call");
  } finally {
    consumerOptions.checkout = was;
  }
  const gone = await searchUses(join(SCRATCH, "consumers-missing-dir"), ["to_hex"]);
  assert.ok(gone.rootUnreadable && gone.unreadable === 1, "a checkout root that cannot be read is not a count of zero");
  const late = await searchUses(tree({ "a.rs": "to_hex" }), ["to_hex"], { deadline: 5, now: () => 10 });
  assert.ok(late.timeCut, "the search's deadline is read on the given clock");
});
