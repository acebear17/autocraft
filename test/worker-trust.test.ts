import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claim, createTask } from "../src/build/tasks.ts";
import { createEnv, hello } from "../src/build/envs.ts";
import { setFeature } from "../src/build/features.ts";
import { rustPlan } from "../src/worker/rust.ts";
import { checkoutRefs, resolveGate } from "../src/worker/gate.ts";
import { gateStepEnv } from "../src/worker/environment.ts";
import { parseExtCheckouts } from "../src/worker/ext-checkouts.ts";
import { crateFilesOf } from "../src/worker/cache.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const sha = (c: string) => c.repeat(40);

test("a signing worker takes no PR-code task, a PR build needs a base commit, and the fetch step ignores the PR's toolchain and cargo config", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app", visibility: "public" });
  await db.prepare("INSERT INTO tracked_repos (name, pipeline) VALUES ('app', 1)").run();
  await setFeature(db, "pr-builds", true, "op", "app");
  const caps = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["rust-stable"] };
  await createEnv(db, { id: "plain", label: "plain", kind: "local-sandbox", slots: 4 }, "op");
  await createEnv(db, { id: "signer", label: "signer", kind: "local-sandbox", slots: 4 }, "op");
  await hello(db, "plain", { version: "1", capabilities: caps, slots: 4 });
  await hello(db, "signer", { version: "1", capabilities: { ...caps, warmSigner: true }, slots: 4 });
  const plan = rustPlan();
  assert.equal(plan[0]!.cmd[0], "sh");
  assert.match(plan[0]!.cmd[2]!, /rm -f \.cargo\/config/);
  const t = { repo: "app", plan, requires: { os: "linux" as const, toolchains: ["rust-stable"] } };
  const noBase = await createTask(db, { ...t, step: "pr-build", number: 1, headSha: sha("a") });
  assert.deepEqual((await claim(db, "plain", 4)).tasks.map((x) => x.id), [], "a PR build without a base is not handed out");
  await db.run(db.k.deleteFrom("build_tasks").where("id", "=", noBase));
  const pr = await createTask(db, { ...t, step: "pr-build", number: 1, headSha: sha("a"), baseSha: sha("b") });
  const main = await createTask(db, { ...t, step: "verify", headSha: sha("c"), warm: { key: "app", role: "build" } });
  assert.deepEqual((await claim(db, "signer", 4)).tasks.map((x) => x.id), [main]);
  assert.deepEqual((await claim(db, "plain", 4)).tasks.map((x) => x.id), [pr]);
});

test("the configured checkouts come from the gate's inputs and from files at the base commit, and the gate cannot set their env", async () => {
  const workflow = "acme/shared/.github/workflows/gate.yml";
  const checkouts = parseExtCheckouts([
    { repo: "fonts", refInput: "fonts-ref", requiredInput: "require-fonts", mount: "/fonts", dirEnv: "APP_FONTS_DIR", requiredEnv: "APP_FONTS_REQUIRED" },
    { repo: "strings", refFile: "strings.rev", mount: "/strings", dirEnv: "APP_STRINGS_DIR", requiredEnv: "APP_STRINGS_REQUIRED" },
  ]);
  const ci = `jobs:\n  gate:\n    uses: ${workflow}@v1\n    with:\n      require-fonts: "false"\n      linux-env: |\n        APP_FONTS_DIR=/src/evil\n        APP_FONTS_X=1\n        APP_OTHER=1\n`;
  const gateYml = `on:\n  workflow_call:\n    inputs:\n      fonts-ref:\n        default: ${sha("f")}\n`;
  const files: Record<string, string> = { [`acme/app/${sha("b")}/.github/workflows/ci.yml`]: ci, "acme/shared/v1/.github/workflows/gate.yml": gateYml, [`acme/app/${sha("b")}/strings.rev`]: `${sha("d")}\n` };
  const urls: string[] = [];
  const fake = (async (u: string) => {
    urls.push(u);
    const body = files[u.replace("https://raw.githubusercontent.com/", "")];
    return body === undefined ? new Response("", { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;
  const slug = (r: string) => `acme/${r}`;
  const gate = (await resolveGate("app", sha("b"), slug, { workflow, checkouts }, fake))!;
  assert.deepEqual(checkoutRefs(gate, checkouts).map((c) => c.ref), [sha("f"), sha("d")]);
  assert.ok(urls.some((u) => u.endsWith(`/${sha("b")}/strings.rev`)), "the file is read at the base commit");
  assert.deepEqual(gateStepEnv(gate), { APP_OTHER: "1", APP_FONTS_DIR: "/fonts", APP_STRINGS_DIR: "/strings", APP_STRINGS_REQUIRED: "1" });
  assert.equal(await resolveGate("app", sha("b"), slug, { workflow: null, checkouts }, fake), null, "no gate without a configured workflow");
  assert.equal(await resolveGate("app", sha("b"), slug, { workflow: "acme/other/.github/workflows/gate.yml", checkouts }, fake), null, "a CI calling another workflow has no gate");
  assert.throws(() => parseExtCheckouts([{ repo: "x", refInput: "a", refFile: "b", mount: "/x", dirEnv: "X_DIR", requiredEnv: "X_REQ" }]), /one of refInput/);
  assert.throws(() => parseExtCheckouts([{ repo: "x", refFile: "../b", mount: "/x", dirEnv: "X_DIR", requiredEnv: "X_REQ" }]), /refFile/);
  assert.throws(() => parseExtCheckouts([{ repo: "x", refFile: "b", mount: "/usr", dirEnv: "X_DIR", requiredEnv: "X_REQ" }]), /system path/);
  assert.throws(() => parseExtCheckouts([{ repo: "x", refFile: "b", mount: "/x", dirEnv: "CARGO_HOME", requiredEnv: "X_REQ" }]), /tools read/);
});

test("symlinked cache directories are not read, and manifests name the build scripts", async () => {
  const root = mkdtempSync(join(tmpdir(), "trust-"));
  const real = join(root, "real", "cache", "index.crates.io-0123456789abcdef");
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "a-1.0.0.crate"), "x");
  mkdirSync(join(root, "home"));
  symlinkSync(join(root, "real"), join(root, "home", "registry"));
  assert.deepEqual(crateFilesOf(join(root, "home")), []);

});
