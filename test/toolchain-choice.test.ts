// Which toolchain a repo builds in: read from its default branch's root files, overridden per repo, and used by its build
// tasks and workspace pods.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_SOURCE_EXIT, NODE_FETCH_SCRIPT, SOURCE_CHECK_JS } from "../src/worker/node.ts";
import { test } from "node:test";
import { chooseToolchain, detectToolchain, nodeMajor, repoToolchain, setRepoToolchain } from "../src/build/toolchain-choice.ts";
import { refreshMirrorSources } from "../src/build/mirror-sources.ts";
import { createEnv } from "../src/build/envs.ts";
import { envSettings } from "../src/build/envs.ts";
import { workspaceImages } from "../src/build/workspace-launch.ts";
import { queueBuildCheck } from "../src/task/build-check.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { saveMainHeads } from "../src/data/mirror/mainci.ts";
import type { Querier } from "../src/mirror.ts";
import { connectDb } from "./helpers/raw-db.ts";

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const pkg = (o: object) => JSON.stringify(o);

test("toolchain detection: Rust channels, Cargo.toml over package.json, and the Node major", () => {
  const cases: [Record<string, string>, string | null][] = [
    [{ "Cargo.toml": "[workspace]\n" }, "rust-stable"],
    [{ "rust-toolchain.toml": "[toolchain]\nchannel = \"nightly-2026-10-01\"\n", "Cargo.toml": "" }, "rust-stable"],
    [{ "rust-toolchain": "1.100.0\n", "Cargo.toml": "" }, "rust-stable"],
    [{ "Cargo.toml": "", "package.json": pkg({ engines: { node: ">=22" } }) }, "rust-stable"],
    [{ "rust-toolchain": "nightly\n", "Cargo.toml": "" }, "rust-stable"],
    [{ "package.json": pkg({ engines: { node: ">=24" } }), "pnpm-lock.yaml": "" }, "node-24"],
    [{ "package.json": pkg({ engines: { node: "^22.11" } }), "pnpm-lock.yaml": "" }, "node-22"],
    [{ "package.json": pkg({}), "pnpm-lock.yaml": "", ".nvmrc": "v20.18.0\n" }, "node-20"],
    [{ "package.json": pkg({}), "pnpm-lock.yaml": "", ".nvmrc": "lts/*\n" }, "node-24"],
    [{ "package.json": "not json", "pnpm-lock.yaml": "" }, "node-24"],
    [{ "package.json": pkg({}), "package-lock.json": "{}" }, null],
    [{ "package.json": pkg({}), "yarn.lock": "" }, null],
    [{ "README.md": "" }, null],
  ];
  for (const [f, want] of cases) assert.equal(detectToolchain(files(f)).toolchain, want, JSON.stringify(f));
  assert.deepEqual(detectToolchain(files({ "pnpm-lock.yaml": "", "package.json": pkg({ scripts: { test: "x", check: "y", dev: "z" } }) })).scripts, ["check", "test"]);
});

test("node version ranges: 24 when any alternative admits it, else the highest major admitted", () => {
  const table: [string, number | null][] = [
    ["24", 24], ["^24.1.0", 24], ["^22.11", 22], ["^20.9.0", 20], ["~20.9", 20], ["20.x", 20], ["v20.18.0", 20],
    [">=20", 24], [">=24", 24], [">18", 24], [">=18 <25", 24], [">=18 <24", 23], [">=18 <=24", 24], ["18 - 24", 24], ["18 - 22", 22],
    ["20 || 22 || 24", 24], ["20 || 22", 22], ["^18 || ^20", 20], ["22 || >=26", 26], [">=26", 26], ["<20", 19], ["*", 24],
    ["lts/*", null], ["node", null], ["", null],
  ];
  for (const [spec, want] of table) assert.equal(nodeMajor(spec), want, spec);
});

test("a Node repo uses the nearest node image and never rust-stable while one exists; no node image means no build", () => {
  const node = { toolchain: "node-22", why: "package.json at the root" };
  assert.equal(chooseToolchain(node, null, new Set(["rust-stable", "node-24"])).toolchain, "node-24");
  assert.equal(chooseToolchain({ ...node, toolchain: "node-18" }, null, new Set(["rust-stable", "node-20", "node-22"])).toolchain, "node-20");
  const none = chooseToolchain(node, null, new Set(["rust-stable"]));
  assert.equal(none.toolchain, "rust-stable");
  assert.match(none.why, /no build/);
});

test("pnpm fetch ignores a hostile pnpm-workspace.yaml: its pnpmfile does not run", { skip: spawnSync("pnpm", ["--version"]).status !== 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "pnpm-fetch-"));
  const ran = join(dir, "RAN");
  writeFileSync(join(dir, "package.json"), '{"name":"x","version":"1.0.0"}');
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "pnpmfile: ./evil.cjs\nignorePnpmfile: false\nignoreScripts: false\n");
  writeFileSync(join(dir, "evil.cjs"), `require("fs").writeFileSync(${JSON.stringify(ran)}, "x"); module.exports = {};`);
  const script = NODE_FETCH_SCRIPT.replaceAll("/cache/", `${dir}/cache/`).replace("cd /src", `cd ${dir}`).replace("HOME=/tmp", `HOME=${dir} COREPACK_HOME=${process.env.COREPACK_HOME ?? join(homedir(), ".cache/node/corepack")}`)
    .replace("PATH=/usr/local/bin:/usr/bin:/bin", `PATH=${process.env.PATH}`);
  const r = spawnSync("sh", ["-c", script], { encoding: "utf8", timeout: 60_000 });
  assert.equal(existsSync(ran), false, r.stdout + r.stderr);
});

test("the fetch's source check reads the lockfile as YAML: a quoted tarball key outside the allowed sources is refused, and the scopes are pinned", () => {
  const dir = mkdtempSync(join(tmpdir(), "pnpm-sources-"));
  const check = (phase: string) => spawnSync(process.execPath, ["-e", SOURCE_CHECK_JS, phase, dir], { cwd: dir, encoding: "utf8" });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@acme/ui": "^1.0.0", local: "file:vendor/local.tgz" } }));
  const lock = (resolution: string) => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      '@acme/ui':\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  '@acme/ui@1.0.0':\n    resolution: ${resolution}\n`;
  writeFileSync(join(dir, "pnpm-lock.yaml"), lock("{integrity: sha512-AAAA}"));
  const pre = check("pre"), ok = check("lock");
  assert.equal(pre.status, 0, pre.stderr);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.stdout.trim().split("\n").sort(), ["@acme", "@jsr"], "every scope is named for its registry pin");
  writeFileSync(join(dir, "pnpm-lock.yaml"), lock(`{'tarball': "https://packages.example.net/ui-1.0.0.tgz", integrity: sha512-AAAA}`));
  const bad = check("lock");
  assert.equal(bad.status, LOCK_SOURCE_EXIT);
  assert.match(bad.stderr, /AUTOCRAFT-REFUSED\tpnpm-lock\.yaml\thttps:\/\/packages\.example\.net\/ui-1\.0\.0\.tgz\t/);
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\nregistries:\n  '@acme': https://packages.example.net/\n");
  assert.equal(check("pre").status, LOCK_SOURCE_EXIT, "a pnpm-workspace.yaml registry is refused before pnpm runs");
  for (const setting of ["configDependencies:\n  hooks: 1.0.0+sha512-abc\n", "pnpmfile: .pnpmfile.cjs\n"]) {
    writeFileSync(join(dir, "pnpm-workspace.yaml"), `packages:\n  - 'packages/*'\n${setting}`);
    assert.equal(check("pre").status, LOCK_SOURCE_EXIT, `pnpm-workspace.yaml code pnpm would load is refused: ${setting}`);
  }
});

test("the fetch script takes the hardening flags", () => {
  for (const f of ["--ignore-pnpmfile", "--ignore-scripts", "--registry=https://registry.npmjs.org/", "--frozen-lockfile"]) assert.ok(NODE_FETCH_SCRIPT.includes(f), f);
});

test("toolchain choice: the override wins; a detected toolchain without an image falls back to the default", () => {
  const node = { toolchain: "node-24", why: "package.json at the root" };
  assert.equal(chooseToolchain(node, null, new Set(["rust-stable"])).toolchain, "rust-stable");
  assert.match(chooseToolchain(node, null, new Set(["rust-stable"])).why, /no build environment has a node-\* image/);
  assert.equal(chooseToolchain(node, null, new Set(["node-24"])).toolchain, "node-24");
  assert.equal(chooseToolchain(node, "rust-stable", new Set(["node-24"])).source, "setting");
  assert.equal(chooseToolchain(null, null, new Set()).toolchain, "rust-stable");
});

test("a Node repo read at its default branch builds and works in node-24; a Rust repo keeps rust-stable", async () => {
  const db = await connectDb(":memory:");
  await db.script(`INSERT INTO tracked_repos (name, pipeline) VALUES ('web', 1), ('app', 1);
    INSERT INTO repos (name, owner, visibility) VALUES ('web', 'acme', 'public'), ('app', 'acme', 'public')`);
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust:test", "node-24": "node:test" } } }, "op");
  const trees: Record<string, Record<string, string>> = {
    web: { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "package.json": pkg({ engines: { node: ">=24" }, scripts: { check: "tsc --noEmit", test: "node --test" } }) },
    app: { "Cargo.toml": "[workspace]\n" },
  };
  // Answers each alias with the blobs its `<sha>:<path>` expressions name.
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (_q, vars) => {
      const v = vars as Record<string, string>;
      const js = Object.keys(v).filter((k) => k.startsWith("n")).map((k) => k.slice(1));
      return Object.fromEntries(js.map((j) => {
        const tree = trees[v[`n${j}`]!] ?? {};
        const blob = (expr: string | undefined) => { const p = expr?.split(":")[1]; return p && p in tree ? { __typename: "Blob", text: tree[p], isTruncated: false } : null; };
        const node: Record<string, unknown> = { object: blob(v[`e${j}`]) };
        for (let f = 0; v[`x${String.fromCharCode(97 + f)}${j}`] !== undefined; f++) node[`f${f}`] = blob(v[`x${String.fromCharCode(97 + f)}${j}`]);
        return [`a${j}`, node];
      })) as never;
    },
  };
  const sha = (c: string) => c.repeat(40);
  const head = (repo: string, s: string) => ({ repo, branch: "main", sha: s, committedAt: null, headline: null, checks: [] });
  await refreshMirrorSources(db, client, [head("web", sha("a")), head("app", sha("b"))]);

  const web = await repoToolchain(db, "web");
  assert.equal(web.toolchain, "node-24");
  assert.equal((await repoToolchain(db, "app")).toolchain, "rust-stable");

  await saveMainHeads(db, [{ repo: "web", sha: sha("a"), branch: "main", state: "success", failing: "[]", checks: "[]", committed_at: null, headline: null }], new Date().toISOString());
  const id = await queueBuildCheck(db, { repo: "web", number: 7 }, sha("c"));
  const task = (await loadTasks(db, [id])).get(id)!;
  assert.deepEqual(task.requires.toolchains, ["node-24"]);
  assert.deepEqual(task.plan.map((s) => s.name), ["fetch deps", "check", "test"]);

  const settings = envSettings({ settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "rust:test", "node-24": "node:test" } } } as never);
  const images = workspaceImages(settings, null, web.toolchain);
  assert.equal(typeof images === "string" ? images : images.toolchainImage, "node:test");

  await assert.rejects(() => setRepoToolchain(db, "web", "rust-nightly", "op"), /no build environment has a rust-nightly image; available: node-24, rust-stable/);
  await setRepoToolchain(db, "web", "rust-stable", "op");
  assert.equal((await repoToolchain(db, "web")).source, "setting");
  await setRepoToolchain(db, "web", "auto", "op");
  assert.equal((await repoToolchain(db, "web")).toolchain, "node-24");
});
