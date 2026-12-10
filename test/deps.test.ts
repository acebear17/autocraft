// The Cargo dependency reader: a root Cargo.toml and Cargo.lock become pins on GitHub repos, with how each is pinned and the
// commit the lockfile resolved, across dependency tables, [workspace.dependencies], crate tables and [patch].
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readDeps, trackedPins, type DepPin } from "../src/deps/reader.ts";
import type { Task } from "../src/task/contract.ts";
import { implementPrompt } from "../src/task/kinds/implement.ts";
import { upstreamNote } from "../src/task/kinds/prompt-text.ts";
import { parseUpstreamLog, UPSTREAM_DIR, upstreamScript, upstreamSpec, type UpstreamClones } from "../src/task/upstreams.ts";
import { SCRATCH } from "./scratch.ts";

const MANIFEST = `
[workspace]
members = ["crates/*"]

[workspace.dependencies]
lib-core = { git = "https://github.com/Acme/lib", rev = "1111111111111111111111111111111111111111" } # pinned
serde = "1"

[dependencies]
lib-ui = { git = "https://github.com/acme/lib.git", branch = "feature/ui", features = ["a"] }

[target.'cfg(unix)'.dev-dependencies]
probe = { git = "https://github.com/other/probe", tag = "v2" }

[dependencies.lib-io]
git = "https://github.com/acme/lib"
rev = "1111111111111111111111111111111111111111"

[patch."https://github.com/acme/lib"]
lib-core = { git = "https://github.com/acme/lib", branch = "fix" }

[patch.crates-io.zlib]
git = "https://gitlab.com/acme/zlib"
`;

const LOCK = `
[[package]]
name = "lib-core"
version = "0.1.0"
source = "git+https://github.com/acme/lib?branch=fix#2222222222222222222222222222222222222222"

[[package]]
name = "lib-io"
version = "0.1.0"
source = "git+https://github.com/acme/lib?rev=1111111111111111111111111111111111111111#1111111111111111111111111111111111111111"

[[package]]
name = "lib-ui"
version = "0.1.0"
source = "git+https://github.com/acme/lib?branch=feature%2Fui#3333333333333333333333333333333333333333"

[[package]]
name = "member-only"
version = "0.1.0"
source = "git+https://github.com/acme/tools#4444444444444444444444444444444444444444"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;

test("a Cargo manifest and lockfile become pins per repo, with how each is pinned and its locked commit", () => {
  const r = readDeps(new Map([["Cargo.toml", MANIFEST], ["Cargo.lock", LOCK]]));
  assert.deepEqual(r.ecosystems, ["cargo"]);
  const on = (repo: string, how: string, ref: string | null) => r.pins.find((p) => p.repo === repo && p.how === how && p.ref === ref);

  const rev = on("acme/lib", "rev", "1111111111111111111111111111111111111111");
  assert.ok(rev, "a workspace dependency and a crate table that pin one rev are one pin");
  assert.deepEqual(rev.crates, ["lib-core", "lib-io"]);
  assert.equal(rev.commit, "1111111111111111111111111111111111111111");

  const patch = on("acme/lib", "branch", "fix");
  assert.ok(patch?.patch, "a [patch] entry is a pin of its own, marked as a patch");
  assert.equal(patch.commit, "2222222222222222222222222222222222222222", "the lockfile's commit of the patched source");

  assert.equal(on("acme/lib", "branch", "feature/ui")?.commit, "3333333333333333333333333333333333333333", "a branch pin carries the commit the lockfile resolved");
  assert.ok(on("other/probe", "tag", "v2"), "a target-specific dev dependency counts");
  assert.equal(on("acme/tools", "default", null)?.commit, "4444444444444444444444444444444444444444", "a git package only a member's manifest names comes from the lockfile");
  assert.ok(!r.pins.some((p) => p.repo.includes("zlib") || p.repo.includes("crates.io")), "only GitHub git sources count");

  const tracked = trackedPins(r.pins, ["lib", "app"], (n) => `acme/${n}`);
  assert.deepEqual([...tracked.keys()], ["lib"], "only pins on tracked repos are kept, by tracked name");
  assert.equal(tracked.get("lib")!.length, 3);

  assert.deepEqual(readDeps(new Map([["package.json", "{}"]])), { ecosystems: [], pins: [] }, "a repo without Cargo files has no pins");
});

test("a PR that pins a commit or branch of an open upstream PR, or says it depends on one, waits on it on both sides", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks, bodyRefs } = await import("../src/deps/links.ts");
  const { loadLinks, savePrDeps } = await import("../src/data/deps/index.ts");
  const db = await connectDb(":memory:");
  const UP = "b".repeat(40), OLD = "c".repeat(40);
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '2026-11-30T00:00:00Z');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 5, 'pr', 'OPEN', '${"a".repeat(40)}', 'use-lib', 'acme/app', 'Bumps the lib.'),
      ('app', 6, 'pr', 'OPEN', '${"d".repeat(40)}', 'other', 'acme/app', 'Needs acme/lib#13 and lib#14 first.'),
      ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', ''),
      ('lib', 13, 'pr', 'OPEN', '${"e".repeat(40)}', 'fix', 'acme/lib', ''),
      ('lib', 19, 'pr', 'OPEN', '${"8".repeat(40)}', 'retargeted', 'acme/lib', ''),
      ('lib', 20, 'pr', 'OPEN', '${"f".repeat(40)}', 'later', 'acme/lib', '');
    INSERT INTO pr_commits (repo, number, oid, committed_at, seen_at) VALUES ('lib', 20, '${OLD}', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
      ('lib', 19, '${OLD}', '2026-11-27T00:00:00Z', NULL), ('lib', 13, '${OLD}', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z'), ('lib', 13, '${"7".repeat(40)}', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');
    INSERT INTO merge_batches (repo, branch, base_sha, commit_sha, state, pr_number, created_at, updated_at) VALUES ('lib', 'integration-lib-1', 'x', 'y', 'open', 21, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('lib', 21, 'pr', 'OPEN', '${OLD}', 'integration-lib-1', 'acme/lib', '');`);
  const manifest = (rev: string) => `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\nlib-ui = { git = "https://github.com/acme/lib", branch = "fix" }\n`;
  const lock = `[[package]]\nname = "lib-ui"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/lib?branch=fix#${"e".repeat(40)}"\n`;
  const read = async (number: number, head: string, toml: string, locked = true) => {
    const r = readDeps(new Map([["Cargo.toml", toml], ...(locked ? [["Cargo.lock", lock] as [string, string]] : [])]));
    await savePrDeps(db, { repo: "app", number }, { head, ecosystems: r.ecosystems, pins: r.pins, readAt: "t" });
  };
  const at = "2026-11-30T10:00:00Z";

  await read(5, "a".repeat(40), manifest(UP));
  const changed = await computeLinks(db, { repo: "app", number: 5 }, at);
  assert.deepEqual(changed.map((k) => `${k.repo}#${k.number}`).sort(), ["lib#12", "lib#13"], "a rev at an open PR's head and a branch of an open PR in the repo itself at its locked head");
  assert.deepEqual(await computeLinks(db, { repo: "app", number: 5 }, at), [], "the same head and text find the same links");

  // The head moves to one that pins an older commit of another open PR: the old head's links stay until the new head is read.
  await db.script(`UPDATE items SET head_oid = '${"9".repeat(40)}' WHERE repo = 'app' AND number = 5`);
  assert.deepEqual(await computeLinks(db, { repo: "app", number: 5 }, at), [], "a head not read yet keeps the pins it had");
  await read(5, "9".repeat(40), `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${OLD}" }\n`, false);
  await computeLinks(db, { repo: "app", number: 5 }, at);
  const after = await loadLinks(db, [{ repo: "app", number: 5 }, { repo: "lib", number: 20 }, { repo: "lib", number: 12 }]);
  assert.deepEqual(after.from.get("app#5")?.map((l) => `${l.on.repo}#${l.on.number}:${l.source}:${l.pin}`), [`lib#20:manifest:${OLD}`],
    "the PR that holds the commit at its latest read, not one whose force-push left it behind, one whose rows were never re-read, nor a merge-batch PR");
  assert.equal(after.to.get("lib#20")?.length, 1, "the upstream PR sees what waits on it");
  assert.equal(after.to.get("lib#12"), undefined, "a link the new head no longer has is gone");

  assert.deepEqual(bodyRefs("Needs acme/lib#13 and lib#14 first.\nFixes #3", "app", ["app", "lib"]).map((k) => k.number), [13, 14]);
  await db.script(`INSERT INTO items (repo, number, kind, state) VALUES ('lib', 14, 'pr', 'OPEN')`);
  await computeLinks(db, { repo: "app", number: 6 }, at);
  const body = (await loadLinks(db, [{ repo: "app", number: 6 }])).from.get("app#6")?.map((l) => `${l.on.number}:${l.source}`).sort();
  assert.deepEqual(body, ["13:body", "14:body"], "the text's references count without a manifest read");
});

test("a pin's link moves off a closed PR to one holding the same commit, ignore drops it at its head, and a PR adding the first pin is due", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks, headsDue } = await import("../src/deps/links.ts");
  const { failPrDeps, linkIgnored, loadLinks, savePrDeps } = await import("../src/data/deps/index.ts");
  const { depsReadState, DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const PIN = "b".repeat(40), H = "a".repeat(40);
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1), ('tool', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main'), ('tool', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', 't');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', ''), ('app', 7, 'pr', 'OPEN', '${H}', 'idle', 'acme/app', ''), ('tool', 3, 'pr', 'OPEN', '${H}', 'first-pin', 'acme/tool', ''),
      ('lib', 12, 'pr', 'OPEN', '${PIN}', 'feature', 'acme/lib', ''), ('lib', 15, 'pr', 'OPEN', '${"c".repeat(40)}', 'next', 'acme/lib', '');
    INSERT INTO pr_commits (repo, number, oid, committed_at, seen_at) VALUES ('lib', 15, '${PIN}', 't', 't');
    INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('tool', 3, '${H}', 'Cargo.toml', 1, 0, 'MODIFIED');`);
  for (const [repo, number] of [["app", 5], ["tool", 3]] as const) {
    const item = { repo, number };
    await ensureItemRow(db, item, "pr", "t");
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  }
  const nowMs = Date.parse("2026-11-30T10:00:00Z");
  const due = async () => (await headsDue(db, nowMs)).map((x) => `${x.item.repo}#${x.item.number}`);
  assert.deepEqual(await due(), ["app#5", "tool#3"], "a PR with a goal in a repo that depends on a tracked one, and one changing Cargo.toml in a repo that does not; not a PR nobody started");

  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins;
  const app5 = { repo: "app", number: 5 };
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  const on = async () => (await loadLinks(db, [app5])).from.get("app#5")?.map((l) => `${l.on.repo}#${l.on.number}`) ?? [];
  await computeLinks(db, app5, "t");
  assert.deepEqual(await on(), ["lib#12"], "the PR whose head is the pin");
  await db.script(`UPDATE items SET state = 'CLOSED' WHERE repo = 'lib' AND number = 12`);
  await computeLinks(db, app5, "t");
  assert.deepEqual(await on(), ["lib#15"], "a closed PR gives way to an open one that holds the pin");

  const link = (await loadLinks(db, [app5])).from.get("app#5")![0]!;
  assert.ok(linkIgnored([{ item: { repo: "lib", number: 15 }, head: H }], link), "ignore drops the pin's link while it was read at the head the person saw");
  assert.ok(!linkIgnored([{ item: { repo: "lib", number: 15 }, head: "9".repeat(40) }], link), "a pin read at another head waits again");
  assert.ok(linkIgnored([{ item: { repo: "lib", number: 15 }, head: "9".repeat(40) }], { ...link, source: "body", head: null }), "a text link stays ignored for good");
  // The PR moved on to a head whose read has not come (or gave up): the ignore names the head the pin was read at.
  const { applyCommands } = await import("../src/commands/apply.ts");
  const row5 = (await loadItemRow(db, app5))!;
  const said = applyCommands(row5, [{ word: "ignore", target: "lib#15" }], { login: "mira", at: "t", via: "github" },
    { question: null, head: "9".repeat(40), live: { pushing: null, readOnly: [] }, linked: [{ item: { repo: "lib", number: 15 }, head: H }] });
  assert.ok(linkIgnored(said.row.ignored, link), "an ignore said at a newer head drops the pin read at the older one");

  const tool3 = { repo: "tool", number: 3 };
  for (let n = 1; n <= DEPS_GIVE_UP_FAILS; n++) {
    assert.ok((await due()).includes("tool#3"), `read ${n} is due`);
    const f = await failPrDeps(db, tool3, H, "GitHub did not answer", new Date(nowMs - 3_600_000 + n).toISOString());
    assert.equal(f.count, n);
  }
  const { loadPrDeps } = await import("../src/data/deps/index.ts");
  assert.equal(depsReadState((await loadPrDeps(db, [tool3])).get("tool#3"), H, nowMs), "gave-up", "past the retry series the PR goes on without its pins");
});

test("an implementation's message names each upstream's clone, pin and history, with repin steps, from what the clone pod reported", () => {
  const PIN = "1".repeat(40), HEAD = "2".repeat(40), GONE = "3".repeat(40);
  const pins: DepPin[] = [
    { repo: "acme/lib", how: "rev", ref: PIN, commit: PIN, crates: ["lib-core"], patch: false },
    { repo: "acme/lib", how: "rev", ref: GONE, commit: GONE, crates: ["lib-io"], patch: false },
  ];
  const spec = upstreamSpec("lib", "acme/lib", "main", pins)!;
  assert.equal(upstreamSpec("lib", "acme/lib", "--upload-pack=x", pins), null, "a branch git would read as an option never reaches the script");
  const found = parseUpstreamLog(`noise\nUPSTREAM lib ${HEAD} ${GONE}\n`, [spec]).get("lib")!;
  const clones: UpstreamClones = {
    problem: null,
    upstreams: [
      { repo: "lib", slug: "acme/lib", dir: `${UPSTREAM_DIR}/lib`, branch: "main", pins, skipped: null, ...found },
      { repo: "secret", slug: "acme/secret", dir: `${UPSTREAM_DIR}/secret`, branch: "main", pins: [], head: null, missing: [], skipped: "it is not a public repository" },
      { repo: "broken", slug: "acme/broken", dir: `${UPSTREAM_DIR}/broken`, branch: "main", pins: [], head: null, missing: [], skipped: null },
    ],
  };
  const note = upstreamNote(clones)!;
  assert.ok(note.includes(`git -C ${UPSTREAM_DIR}/lib log --name-status ${PIN}..origin/main`), "the history since a pin the clone holds");
  assert.ok(note.includes(`Pinned commits not in the clone: ${GONE}`), "a pin the pod could not fetch is named");
  assert.ok(note.includes("acme/secret") && note.includes("Not cloned"), "an upstream that is not cloned is named with why");

  const task = { id: 1, item: { repo: "app", number: 7 }, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, headAtStart: HEAD } as unknown as Task;
  const input = { task, item: { title: "Crash on load", body: "", comments: [] }, diff: null, ciLogs: [], instruction: "", parts: [], ownerStatements: [], earlier: null, context: null };
  const withUp = implementPrompt({ ...input, upstreams: clones });
  assert.ok(withUp.includes("https://github.com/acme/lib") && withUp.includes("rebuild Cargo.lock"), "the repin steps of the cloned upstream");
  assert.ok(!withUp.includes("https://github.com/acme/secret"), "no repin steps for an upstream with no clone");
  assert.ok(!withUp.includes("https://github.com/acme/broken"), "no repin steps for an upstream whose clone failed");
  assert.ok(!implementPrompt(input).includes("rebuild Cargo.lock"), "a repo without upstreams gets no repin steps");
});

test("an upstream clone holds the head's and the pin's files and the commits between without theirs, and reads them offline", () => {
  const dir = mkdtempSync(join(SCRATCH, "upstreams-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, timeout: 30_000 });
  const work = join(dir, "work"), bare = join(dir, "lib.git"), root = join(dir, "deps");
  git(dir, "init", "-q", "-b", "main", work);
  const commits: string[] = [];
  for (const [i, text] of ["old", "middle", "new"].entries()) {
    writeFileSync(join(work, "lib.rs"), `${text}\n`);
    git(work, "add", "lib.rs");
    spawnSync("git", ["-C", work, "commit", "-q", "-m", text], { env: { ...env, GIT_COMMITTER_DATE: `${1_700_000_000 + i * 1000} +0000` } });
    commits.push(git(work, "rev-parse", "HEAD").stdout.trim());
  }
  const [pin, middle, head] = commits as [string, string, string];
  git(dir, "clone", "-q", "--bare", work, bare);
  // As the crate mirror serves it (src/cratemirror/git.ts).
  for (const [k, v] of [["uploadpack.allowReachableSHA1InWant", "true"], ["uploadpack.allowFilter", "true"]]) git(bare, "config", k, v);
  try {
    const r = spawnSync("/bin/sh", ["-c", upstreamScript(root, join(dir, "stage")), "upstreams", "lib", `file://${bare}`, "main", pin], { encoding: "utf8", env, timeout: 60_000 });
    const spec = upstreamSpec("lib", "acme/lib", "main", [{ repo: "acme/lib", how: "rev", ref: pin, commit: pin, crates: ["lib"], patch: false }])!;
    assert.deepEqual(parseUpstreamLog(r.stdout, [spec]).get("lib"), { head, missing: [] }, r.stderr);
    const clone = join(root, "lib");
    assert.equal(readFileSync(join(clone, "lib.rs"), "utf8"), "new\n", "checked out at the head");
    assert.deepEqual(git(clone, "log", "--format=%H", `${pin}..origin/main`).stdout.trim().split("\n"), [head, middle], "the history since the pin");
    assert.ok(git(clone, "log", "--name-status", `${pin}..origin/main`).stdout.includes("lib.rs"), "the paths each commit changed");
    assert.ok(git(clone, "diff", pin, "origin/main").stdout.includes("+new"), "the pin's files against the head's");
    assert.notEqual(git(clone, "cat-file", "-e", `${middle}:lib.rs`).status, 0, "a commit between holds no files");
    assert.notEqual(git(clone, "show", middle).status, 0, "a command needing them fails without a remote to reach");
  } finally {
    spawnSync("chmod", ["-R", "u+w", dir]);
  }
});

test("a pin not on its upstream's default branch is read again once that branch moves, not before its hourly check, and found there then", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40), M2 = "2".repeat(40);
  const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-01T10:30:00.000Z";
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins
    .map((p) => ({ ...p, onDefault: { upstream: "lib", main: M1, on: false, checkedAt: T1 } }));
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let asked = 0;
  const client = { spent: 0, remaining: null, query: async () => { asked++; return { a0: { defaultBranchRef: { target: { oid: M2 }, compare: { status: "BEHIND" } } } }; } };
  assert.equal(await recheckOffDefault(db, client, T2), 0);
  assert.equal(asked, 0, "the upstream's default branch has not moved: nothing to read");
  await db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M2}', 'main', 'success', '[]', '[]', 't2', 't2', 't2');`);
  assert.equal(await recheckOffDefault(db, client, T2), 1, "the moved branch holds the pin");
  assert.deepEqual((await loadPrDeps(db, [app5])).get("app#5")?.pins[0]?.onDefault, { upstream: "lib", main: M2, seen: M2, on: true });
});

test("a pin of a head read before on-default readings existed is checked once at that head, tells its PR, and then holds it when off", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { offDefaultPins } = await import("../src/item/facts.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40);
  const T = "2026-12-01T10:00:00.000Z";
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  // Read at the current head, before readings existed: the pin has none.
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins;
  assert.equal(pins[0]?.onDefault, undefined);
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  assert.deepEqual(offDefaultPins(pins, H, [], []), [], "an unread pin holds nothing");
  let asked = 0;
  const client = { spent: 0, remaining: null, query: async () => { asked++; return { a0: { defaultBranchRef: { target: { oid: M1 }, compare: { status: "DIVERGED" } } } }; } };

  assert.equal(await recheckOffDefault(db, client, T), 1, "the PR is told of the pin's first reading");
  assert.equal(asked, 1, "the unread pin is checked");
  const stored = (await loadPrDeps(db, [app5])).get("app#5")!;
  assert.deepEqual(stored.pins[0]?.onDefault, { upstream: "lib", main: M1, seen: M1, on: false, checkedAt: T });
  const off = offDefaultPins(stored.pins, H, [], []);
  assert.deepEqual(off.map((p) => [p.upstream, p.commit, p.check]), [["lib", PIN, "off"]], "the pin off the default branch now holds the PR");

  assert.equal(await recheckOffDefault(db, client, T), 0);
  assert.equal(asked, 1, "once read, the pin waits for its next check like any other");
});

test("a pin with no on-default reading that its head only inherits gets its first reading once, holds nothing, and is not checked again", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40), M2 = "2".repeat(40);
  const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-01T10:30:00.000Z";
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${T1}');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body, changed_files) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '', 1);
    INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'src/main.rs', 1, 0, 'MODIFIED');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins;
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let asked = 0;
  const client = { spent: 0, remaining: null, query: async () => { asked++; return { a0: { defaultBranchRef: { target: { oid: M1 }, compare: { status: "DIVERGED" } } } }; } };

  await recheckOffDefault(db, client, T1);
  assert.equal(asked, 1, "the unread pin is checked though its head only inherits it");
  assert.ok((await loadPrDeps(db, [app5])).get("app#5")?.pins[0]?.onDefault, "and has a reading");
  assert.equal((await loadFacts(db, app5, T1))!.links?.offDefault, undefined, "an inherited pin holds nothing");

  await db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M2}', 'main', 'success', '[]', '[]', 't2', 't2', 't2');`);
  assert.equal(await recheckOffDefault(db, client, T2), 0);
  assert.equal(asked, 1, "once read, an inherited pin is not checked again though its upstream moved");
});

test("a pin a PR only inherits from its base (its whole file list touches no manifest) is neither held nor checked again; one its manifest change brings still is", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40), M2 = "2".repeat(40);
  const T1 = "2026-12-01T10:00:00.000Z", T2 = "2026-12-01T10:30:00.000Z";
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${T1}');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body, changed_files) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '', 1);
    INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'src/main.rs', 1, 0, 'MODIFIED');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M2}', 'main', 'success', '[]', '[]', 't2', 't2', 't2');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins
    .map((p) => ({ ...p, onDefault: { upstream: "lib", main: M1, on: false, checkedAt: T1 } }));
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let asked = 0;
  const client = { spent: 0, remaining: null, query: async () => { asked++; return { a0: { defaultBranchRef: { target: { oid: M2 }, compare: { status: "DIVERGED" } } } }; } };
  const offDefault = async () => (await loadFacts(db, app5, T2))!.links?.offDefault;

  assert.equal(await offDefault(), undefined, "an inherited pin holds nothing");
  assert.equal(await recheckOffDefault(db, client, T2), 0);
  assert.equal(asked, 0, "an inherited pin is not checked again though its upstream moved");

  await db.script(`UPDATE items SET changed_files = 2 WHERE repo = 'app' AND number = 5`);
  assert.ok((await offDefault())?.length, "a partial file list keeps the pin");

  await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'Cargo.toml', 1, 1, 'MODIFIED');`);
  assert.ok((await offDefault())?.length, "a PR that changes a manifest still has its off-default pin");
  await recheckOffDefault(db, client, T2);
  assert.equal(asked, 1, "and it is checked again");
});

test("a cycle through the manifest link of a head that only inherits its pins is no cycle; once the head changes its manifest it is again", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks } = await import("../src/deps/links.ts");
  const { findCycle, loadWaitGraph, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { loadFacts } = await import("../src/item/facts.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), UP = "b".repeat(40), at = "2026-12-01T10:00:00.000Z";
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm1', '[]', '${at}'), ('lib', 'app', 'm2', '[]', '${at}');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', ''),
      ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', 'Needs app#5');`);
  const start = async (item: { repo: string; number: number }) => {
    await ensureItemRow(db, item, "pr", at);
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at, via: "github" } }, r.version);
  };
  const app5 = { repo: "app", number: 5 }, lib12 = { repo: "lib", number: 12 };
  await start(app5);
  await start(lib12);
  const r = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${UP}" }\n`]]));
  await savePrDeps(db, app5, { head: H, ecosystems: r.ecosystems, pins: r.pins, readAt: at });
  await computeLinks(db, app5, at);
  await computeLinks(db, lib12, at);
  const cycles = async () => ({ graph: findCycle(await loadWaitGraph(db), lib12), facts: (await loadFacts(db, lib12, at))!.links?.cycle });

  const unread = await cycles();
  assert.ok(unread.graph && unread.facts, "while app#5's files are unread its pin waits on lib#12, and the two PRs wait on each other");

  await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'src/main.rs', 1, 0, 'MODIFIED');
    UPDATE items SET changed_files = 1 WHERE repo = 'app' AND number = 5`);
  const inherited = await cycles();
  assert.ok(inherited.graph === null && inherited.facts === undefined, "a head that only inherits its pin waits on nothing through it: no cycle");

  await db.script(`INSERT INTO pr_files (repo, number, head, path, additions, deletions, change_type) VALUES ('app', 5, '${H}', 'Cargo.toml', 1, 1, 'MODIFIED');
    UPDATE items SET changed_files = 2 WHERE repo = 'app' AND number = 5`);
  const own = await cycles();
  assert.ok(own.graph && own.facts, "a head that changes its manifest waits on lib#12 again, and the cycle is back");
});

test("a pin checked against a newer head than the mirror's counts no move when the mirror catches up", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40), G = "2".repeat(40), G2 = "3".repeat(40);
  const at = (m: number) => `2026-12-01T10:${String(m).padStart(2, "0")}:00.000Z`;
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  // GitHub compared the commit with G while the mirror still had M1.
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins
    .map((p) => ({ ...p, onDefault: { upstream: "lib", main: G, seen: M1, on: false, checkedAt: at(0) } }));
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let asked = 0, oid = G;
  const client = { spent: 0, remaining: null, query: async () => { asked++; return { a0: { defaultBranchRef: { target: { oid }, compare: { status: "DIVERGED" } } } }; } };
  assert.equal(await recheckOffDefault(db, client, at(10)), 0);
  assert.equal(asked, 0, "the mirror has not moved");
  await db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${G}', 'main', 'success', '[]', '[]', 't2', 't2', 't2');`);
  assert.equal(await recheckOffDefault(db, client, at(20)), 0);
  assert.equal(asked, 0, "the mirror caught up with the head the commit was compared with: no read, no move");
  oid = G2;
  await db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${G2}', 'main', 'success', '[]', '[]', 't3', 't3', 't3');`);
  await recheckOffDefault(db, client, at(30));
  assert.equal(asked, 1, "a real move is read");
  assert.deepEqual((await loadPrDeps(db, [app5])).get("app#5")?.pins[0]?.onDefault, { upstream: "lib", main: G2, seen: G2, on: false, moves: 1, checkedAt: at(30) });
});

test("a pinned commit GitHub never compares counts the moves of the default branch while the query goes through, and tells the PR when they reach the limit; a failed query counts none", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const { DEPS_GIVE_UP_FAILS } = await import("../src/deps/policy.ts");
  const { OFF_DEFAULT_MOVES } = await import("../src/item/contract.ts");
  const { GithubError, Transient } = await import("../src/mirror.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40);
  const t0 = Date.parse("2026-12-01T10:00:00.000Z");
  // Each pass comes after the backoff of a try that ran out of the retry series.
  const at = (pass: number) => new Date(t0 + pass * 20 * 60_000).toISOString();
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins
    .map((p) => ({ ...p, onDefault: { upstream: "lib", main: "", seen: M1, on: null, fails: DEPS_GIVE_UP_FAILS, at: at(0) } }));
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let down: Error | null = null, head = M1;
  // GitHub answers the query but cannot compare the commit (one a force push dropped), or the whole query fails.
  const client = { spent: 0, remaining: null, query: async () => {
    if (down) throw down;
    return { a0: { defaultBranchRef: { target: { oid: head }, compare: null } } };
  } };
  const stored = async () => (await loadPrDeps(db, [app5])).get("app#5")!.pins[0]!.onDefault!;
  const mirrorCatchesUp = async (n: number) => {
    await db.script(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${head}', 'main', 'success', '[]', '[]', 't${n + 1}', 't${n + 1}', 't${n + 1}');`);
  };
  const moveMain = async (n: number) => {
    head = String(n + 1).repeat(40);
    await mirrorCatchesUp(n);
  };

  assert.equal(await recheckOffDefault(db, client, at(1)), 0);
  assert.equal((await stored()).moves ?? 0, 0, "a branch that did not move counts nothing");
  let pass = 1;
  for (let n = 1; n <= OFF_DEFAULT_MOVES; n++) {
    await moveMain(n);
    pass++;
    const told = await recheckOffDefault(db, client, at(pass));
    const d = await stored();
    assert.equal(d.moves, n, `move ${n} counts`);
    assert.equal(d.seen, head, "the try records the head it was made at");
    assert.equal(told, n === OFF_DEFAULT_MOVES ? 1 : 0, n === OFF_DEFAULT_MOVES ? "the PR is told once the moves reach the limit" : "the PR is not told before");
  }
  let n = OFF_DEFAULT_MOVES;
  // A transient failure throws out of the read; any other, as an HTTP 500, comes back as each field's error.
  for (const failure of [new Transient("GitHub is down"), new GithubError("gh failed: HTTP 500", 500, null)]) {
    const before = await stored();
    down = failure;
    await moveMain(++n);
    assert.equal(await recheckOffDefault(db, client, at(++pass)), 0);
    const after = await stored();
    assert.ok(after.moves === before.moves && after.seen === before.seen, `a query that failed counts no move: ${failure.message}`);
    assert.equal(after.fails, before.fails! + 1, "but counts as a failed try");
  }
  down = null;
  head = "9".repeat(40);
  await recheckOffDefault(db, client, at(++pass));
  const ahead = (await stored()).moves;
  await mirrorCatchesUp(++n);
  await recheckOffDefault(db, client, at(++pass));
  assert.equal((await stored()).moves, ahead, "a mirror that only catches up with GitHub's head counts no move");
});

test("a pin already off that gets no comparison is tried again on the backoff and counts that move once, at its answer", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), PIN = "b".repeat(40), M1 = "1".repeat(40), M2 = "2".repeat(40);
  const at = (m: number) => `2026-12-01T10:${String(m).padStart(2, "0")}:00.000Z`;
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M2}', 'main', 'success', '[]', '[]', 't2', 't2', 't2');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${PIN}" }\n`]])).pins
    .map((p) => ({ ...p, onDefault: { upstream: "lib", main: M1, seen: M1, on: false, checkedAt: at(0) } }));
  await savePrDeps(db, app5, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
  let compare: { status: string } | null = null;
  const client = { spent: 0, remaining: null, query: async () => ({ a0: { defaultBranchRef: { target: { oid: M2 }, compare } } }) };
  const stored = async () => (await loadPrDeps(db, [app5])).get("app#5")!.pins[0]!.onDefault!;
  await recheckOffDefault(db, client, at(10));
  assert.equal((await stored()).moves ?? 0, 0, "a try with no comparison counts nothing for a pin already off");
  compare = { status: "DIVERGED" };
  await recheckOffDefault(db, client, at(12));
  assert.equal((await stored()).moves, 1, "the answer after the backoff counts the one move");
});

test("a pin off the default branch lands on a branch at least 3 PRs merged into, at its first hourly check; a pin on no such branch still waits, and one a squash merge left behind names that merge", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { validating } = await import("./gql.ts");
  const { recheckOffDefault } = await import("../src/deps/links.ts");
  const { loadPrDeps, savePrDeps } = await import("../src/data/deps/index.ts");
  const { offDefaultPins } = await import("../src/item/facts.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), ON_NEXT = "b".repeat(40), ON_FEATURE = "c".repeat(40), SQUASHED = "d".repeat(40), SQUASH = "e".repeat(40), M1 = "1".repeat(40);
  const NOW = "2026-12-01T10:00:00.000Z", day = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString();
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'a', 'acme/app', ''), ('app', 6, 'pr', 'OPEN', '${H}', 'b', 'acme/app', ''), ('app', 7, 'pr', 'OPEN', '${H}', 'c', 'acme/app', '');
    INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('lib', '${M1}', 'main', 'success', '[]', '[]', 't1', 't1', 't1');`);
  const seed = async (number: number, rev: string) => {
    const item = { repo: "app", number };
    await ensureItemRow(db, item, "pr", "t");
    const r = (await loadItemRow(db, item))!;
    await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
    // Found off the default branch before integration branches were read: no check time on record, and the branch has not moved.
    const pins = readDeps(new Map([["Cargo.toml", `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${rev}" }\n`]])).pins
      .map((p) => ({ ...p, onDefault: { upstream: "lib", main: M1, seen: M1, on: false } }));
    await savePrDeps(db, item, { head: H, ecosystems: ["cargo"], pins, readAt: "t" });
    return item;
  };
  const app5 = await seed(5, ON_NEXT), app6 = await seed(6, ON_FEATURE), app7 = await seed(7, SQUASHED);
  const squashPr = { associatedPullRequests: { nodes: [{ number: 65, merged: true, baseRefName: "next", baseRepository: { nameWithOwner: "acme/lib" }, mergeCommit: { oid: SQUASH } }] } };
  // Three recent merges into next, one into feature, and three into old long ago.
  const merged = [...[1, 2, 3].map((d) => ({ baseRefName: "next", mergedAt: day(d) })), { baseRefName: "feature", mergedAt: day(1) }, ...[40, 41, 42].map((d) => ({ baseRefName: "old", mergedAt: day(d) }))];
  const refsAsked: string[] = [];
  const client = validating({
    spent: 0, remaining: null,
    query: async (q: string, vars: Record<string, string>) => {
      const out: Record<string, unknown> = {};
      for (let j = 0; `h${j}` in vars; j++) {
        const commit = vars[`h${j}`];
        if (q.includes("ref(qualifiedName")) {
          refsAsked.push(vars[`r${j}`]!);
          out[`a${j}`] = { ref: { compare: { status: vars[`r${j}`] === "refs/heads/next" && commit === ON_NEXT ? "BEHIND" : "DIVERGED" } } };
        } else out[`a${j}`] = { defaultBranchRef: { name: "main", target: { oid: M1 }, compare: { status: "DIVERGED" } }, pullRequests: { nodes: merged }, object: commit === SQUASHED ? squashPr : null };
      }
      return out;
    },
  });
  await recheckOffDefault(db, client, NOW);
  assert.ok(refsAsked.length > 0 && refsAsked.every((r) => r === "refs/heads/next"), `only next is an integration branch: ${refsAsked.join(", ")}`);
  const stored = await loadPrDeps(db, [app5, app6, app7]);
  const landed = stored.get("app#5")!, waits = stored.get("app#6")!;
  assert.deepEqual(offDefaultPins(landed.pins, H, [], []), [], "the commit on next holds no merge");
  const off = offDefaultPins(waits.pins, H, [], []);
  assert.ok(off.length === 1 && off[0]!.check === "off" && off[0]!.branches?.includes("next") && !off[0]!.merged, JSON.stringify(off));
  assert.deepEqual(offDefaultPins(stored.get("app#7")!.pins, H, [], [])[0]?.merged, { number: 65, commit: SQUASH }, "the squash merge's commit is what the autorepin pins to");
});

test("a pinned commit GitHub cannot compare keeps the head's other pins and links, and is asked again after its backoff", async () => {
  const { connectDb } = await import("./helpers/raw-db.ts");
  const { recheckOffDefault, syncPrDeps } = await import("../src/deps/links.ts");
  const { loadLinks, loadPrDeps } = await import("../src/data/deps/index.ts");
  const { ensureItemRow, loadItemRow, writeItemRow } = await import("../src/data/item/index.ts");
  const db = await connectDb(":memory:");
  const H = "a".repeat(40), UP = "b".repeat(40), GONE = "d".repeat(40), M = "1".repeat(40);
  await db.script(`INSERT INTO settings (key, value) VALUES ('core_v2', '1');
    INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1), ('lib', 1), ('core', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main'), ('lib', 'acme', 'public', 'main'), ('core', 'acme', 'public', 'main');
    INSERT INTO repo_deps (repo, upstream, sha, pins, read_at) VALUES ('app', 'lib', 'm', '[]', 't');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES ('app', 5, 'pr', 'OPEN', '${H}', 'use-lib', 'acme/app', ''), ('lib', 12, 'pr', 'OPEN', '${UP}', 'feature', 'acme/lib', '');`);
  const app5 = { repo: "app", number: 5 };
  await ensureItemRow(db, app5, "pr", "t");
  const r = (await loadItemRow(db, app5))!;
  await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
  const toml = `[dependencies]\nlib-core = { git = "https://github.com/acme/lib", rev = "${UP}" }\ncore-x = { git = "https://github.com/acme/core", rev = "${GONE}" }\n`;
  let compares = 0;
  const client = {
    spent: 0, remaining: null,
    query: async (q: string, vars: Record<string, string>) => {
      if (!q.includes("compare(")) {
        // The manifest read: Cargo.toml under the alias field its variable names.
        const node: Record<string, unknown> = { object: null };
        for (const [k, v] of Object.entries(vars)) {
          const m = /^x([a-z])0$/.exec(k);
          if (m && v.endsWith(":Cargo.toml")) node[`f${m[1]!.charCodeAt(0) - 97}`] = { __typename: "Blob", text: toml, isTruncated: false };
        }
        return { a0: node };
      }
      compares++;
      const out: Record<string, unknown> = {};
      for (let j = 0; `h${j}` in vars; j++) out[`a${j}`] = { defaultBranchRef: { target: { oid: M }, compare: vars[`h${j}`] === GONE ? null : { status: "DIVERGED" } } };
      return out;
    },
  };
  const t0 = Date.parse("2026-12-01T10:00:00Z");
  assert.equal(await syncPrDeps(db, client, new Date(t0)), 1);
  const read = (await loadPrDeps(db, [app5])).get("app#5")!;
  assert.equal(read.head, H, "the read is stored, not failed");
  assert.equal(read.pins.find((p) => p.repo === "acme/lib")?.onDefault?.on, false);
  assert.equal(read.pins.find((p) => p.repo === "acme/core")?.onDefault?.on, null, "the commit with no answer is stored as unknown");
  assert.equal(read.pins.find((p) => p.repo === "acme/core")?.onDefault?.main, M, "with the head GitHub named, which a mirror may only catch up with");
  assert.ok((await loadLinks(db, [app5])).from.get("app#5")?.some((l) => l.on.repo === "lib" && l.on.number === 12), "the link to the open upstream PR stays");
  const before = compares;
  await recheckOffDefault(db, client, new Date(t0 + 30_000).toISOString());
  assert.equal(compares, before, "not asked again inside its backoff");
  await recheckOffDefault(db, client, new Date(t0 + 61_000).toISOString());
  assert.equal(compares, before + 1, "asked again once the backoff ran out");
  assert.equal((await loadPrDeps(db, [app5])).get("app#5")!.pins.find((p) => p.repo === "acme/core")?.onDefault?.fails, 2);
});

test("the train's repin moves only commit pins on the repo, to the oldest default-branch commit that holds every pin", async () => {
  const { setCargoRev } = await import("../src/deps/cargo.ts");
  const OLD = "1".repeat(40), NEW = "9".repeat(40);
  const toml = `[workspace.dependencies]
lib-core = { git = "https://github.com/Acme/lib", rev = "${OLD}" } # pinned
lib-ui = { git = "https://github.com/acme/lib", branch = "ui" }
other = { git = "https://github.com/acme/other", rev = "${OLD}" }

[dependencies.lib-io]
rev = "${OLD}"
git = "https://github.com/acme/lib.git"

[patch."https://github.com/acme/lib"]
lib-core = { git = "https://github.com/acme/lib", rev = "${OLD}" }

[package.metadata.dependencies]
lib-docs = { git = "https://github.com/acme/lib", rev = "${OLD}" }
`;
  const moved = setCargoRev(toml, "acme/lib", NEW);
  assert.equal(moved.split(NEW).length - 1, 3, "the inline pin, the crate table's pin (git after rev) and the patch");
  assert.ok(moved.includes(`other = { git = "https://github.com/acme/other", rev = "${OLD}" }`) && moved.includes(`branch = "ui"`), "another repo and a branch pin stay");
  assert.ok(moved.includes("# pinned"), "the rest of the line is kept");

  const { highestNeeded } = await import("../src/deps/history.ts");
  const { Git } = await import("../src/github/git.ts");
  const { exec } = await import("../src/github/exec.ts");
  const dir = mkdtempSync(join(SCRATCH, "highest-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, timeout: 30_000 }).stdout.trim();
  const work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", work);
  const commit = (name: string) => { writeFileSync(join(work, name), name); git(work, "add", name); git(work, "commit", "-q", "-m", name); return git(work, "rev-parse", "HEAD"); };
  const c1 = commit("c1"), c2 = commit("c2");
  git(work, "checkout", "-q", "-b", "side", c1);
  const s1 = commit("s1");
  git(work, "checkout", "-q", "main");
  git(work, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const m = git(work, "rev-parse", "HEAD");
  const c3 = commit("c3");
  git(work, "checkout", "-q", "-b", "loose", c2);
  const loose = commit("loose");
  git(dir, "clone", "-q", "--bare", work, join(dir, "root", "lib"));
  const g = new Git(exec, join(dir, "root"), "lib");
  assert.equal(await highestNeeded(g, c3, [c1, c2]), c2, "on one line: the newest");
  assert.equal(await highestNeeded(g, c3, [c3, c1]), c3);
  assert.equal(await highestNeeded(g, c3, [c2, s1]), m, "on two sides of a merge: the merge that joins them");
  assert.equal(await highestNeeded(g, c3, [c2, loose]), null, "a commit off the default branch is not the train's to move");
  // A commit made after the clone (as one on a fork or a branch the cache never fetched): git cannot place it, and nothing is thrown.
  const absent = commit("absent");
  assert.equal(await highestNeeded(g, c3, [c2, absent]), null, "a commit the clone lacks is not on its default branch");
  assert.equal(await highestNeeded(g, c3, [absent, c2]), null, "nor when it comes first");

  // A running review's start head is kept only when the new head holds it; one git cannot place is left out, never thrown.
  const { gitStartsUnder } = await import("../src/item/facts.ts");
  const under = gitStartsUnder(join(dir, "root"), () => g);
  assert.deepEqual([...await under("lib", 1, c3, [c2, s1])].sort(), [c2, s1].sort(), "a push on top of the review's head");
  assert.deepEqual([...await under("lib", 1, loose, [c3])], [], "a rewrite: the review's head is not under the new one");
  assert.deepEqual([...await under("lib", 1, c3, ["not-a-commit", c1])], [c1], "a start that is no commit id is left out");
  assert.deepEqual([...await under("lib", 1, "not-a-commit", [c1])], [], "an unreadable head keeps none");

  // A full id the clone lacks and cannot fetch (no network here: every fetch fails), as head or as a start; and a merge-base git fails.
  const offline = (failing: readonly string[] = []): InstanceType<typeof Git> => new Git(async (cmd, args, opts) => {
    if (args.includes("fetch") || failing.some((c) => args.includes(c))) return { code: 128, stdout: "", stderr: "fatal: refused by the test" };
    return exec(cmd, args, opts);
  }, join(dir, "root"), "lib");
  const missing = "f".repeat(40);
  const cut = gitStartsUnder(join(dir, "root"), () => offline());
  assert.deepEqual([...await cut("lib", 1, missing, [c1, c2])], [], "a head the clone cannot fetch keeps none");
  assert.deepEqual([...await cut("lib", 1, c3, [missing, c1])], [c1], "a start the clone cannot fetch is left out");
  const unplaced = gitStartsUnder(join(dir, "root"), () => offline(["merge-base"]));
  assert.deepEqual([...await unplaced("lib", 1, c3, [c1, c2])], [], "a merge-base git fails on is not an ancestor, and nothing is thrown");
});

test("only a line that states a dependency, or a Depends on section's list, holds an item's work: an issue's and a same-repo PR's links hold, prose, quotes and code do not", async () => {
  const { holdRefs } = await import("../src/deps/text.ts");
  const self = { repo: "app", number: 9 };
  const numbers = (body: string) => holdRefs(body, self, ["app"]).map((k) => `${k.repo}#${k.number}`);
  assert.deepEqual(numbers("Part of the series.\n\nDepends on #3, #4\nBlocked by: #5."), ["app#3", "app#4", "app#5"]);
  assert.deepEqual(numbers("## Depends on\n\n- #6\n* #7, #8\nSee the thread.\n\n## Notes\n- #10"), ["app#6", "app#7", "app#8"], "the section's list, up to the next heading");
  for (const body of [
    "This depends on #3 for the renderer.", "Depends on #3 and the new API", "> Depends on #3", "```\nDepends on #3\n```", "<!-- Depends on #3 -->",
    "Depends on other/elsewhere#3", "Depends on lib#3", "Depends on #9",
  ]) assert.deepEqual(numbers(body), [], body);

  const { connectDb } = await import("./helpers/raw-db.ts");
  const { computeLinks } = await import("../src/deps/links.ts");
  const { loadLinks } = await import("../src/data/deps/index.ts");
  const db = await connectDb(":memory:");
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1);
    INSERT INTO repos (name, owner, visibility, default_branch) VALUES ('app', 'acme', 'public', 'main');
    INSERT INTO items (repo, number, kind, state, head_oid, head_ref, head_repo, body) VALUES
      ('app', 1, 'issue', 'OPEN', NULL, NULL, NULL, 'Depends on #2, #3, #404'),
      ('app', 2, 'issue', 'OPEN', NULL, NULL, NULL, ''),
      ('app', 3, 'pr', 'OPEN', '${"a".repeat(40)}', 'b3', 'acme/app', ''),
      ('app', 4, 'pr', 'OPEN', '${"b".repeat(40)}', 'b4', 'acme/app', '## Depends on\n- #2'),
      ('app', 5, 'pr', 'OPEN', '${"c".repeat(40)}', 'b5', 'acme/app', 'This depends on #2 being done first.');`);
  const at = "2026-11-30T10:00:00Z";
  for (const n of [1, 4, 5]) await computeLinks(db, { repo: "app", number: n }, at);
  const from = (await loadLinks(db, [1, 4, 5].map((number) => ({ repo: "app", number })))).from;
  const shown = (n: number) => (from.get(`app#${n}`) ?? []).map((l) => `${l.on.number}:${l.source}:${l.hold ? "hold" : "merge"}`).sort();
  assert.deepEqual(shown(1), ["2:body:hold", "3:body:hold"], "an issue's links to an issue and a PR of its repo; an item the mirror does not have holds nothing yet");
  assert.deepEqual(shown(4), ["2:body:hold"], "a PR's link to an issue of its own repo");
  assert.deepEqual(shown(5), [], "prose holds nothing");
  await db.script(`UPDATE items SET body = 'Depends on #3' WHERE repo = 'app' AND number = 1`);
  const changed = await computeLinks(db, { repo: "app", number: 1 }, at);
  assert.deepEqual(changed.map((k) => k.number), [2], "the item the text no longer names hears it");
});

test("a long run of spaces on a Depends on line is read in linear time, and trailing whitespace still holds", async () => {
  const { holdRefs } = await import("../src/deps/text.ts");
  const self = { repo: "app", number: 9 };
  const numbers = (body: string) => holdRefs(body, self, ["app"]).map((k) => `${k.repo}#${k.number}`);
  const gap = " ".repeat(60_000);
  const bodies = [`Depends on${gap}x`, `## Depends on${gap}x`, `## Depends on:${gap}#${gap}x`, `## Depends on\n#1${gap}x`];
  // holdRefs is synchronous, so a timer cannot interrupt a slow one: read the bodies in a child process that the time limit can kill.
  // The old regexes needed tens of seconds on these bodies; linear ones need milliseconds.
  const script = `import { holdRefs } from ${JSON.stringify(new URL("../src/deps/text.ts", import.meta.url).href)};
    const bodies = JSON.parse((await import("node:fs")).readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(bodies.map((b) => holdRefs(b, { repo: "app", number: 9 }, ["app"]).length)));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", input: JSON.stringify(bodies), timeout: 10_000 });
  assert.equal(child.error, undefined, `reading the bodies did not finish within the time limit: ${child.error?.message}`);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), bodies.map(() => 0), "none of the lines is a dependency");
  assert.deepEqual(numbers("Depends on #3 \nBlocked by: #5. \t"), ["app#3", "app#5"]);
  assert.deepEqual(numbers("## Depends on: ## \n- #6 \n##  \n- #7"), ["app#6"], "a heading with trailing spaces opens the section, a bare one ends it");
});
