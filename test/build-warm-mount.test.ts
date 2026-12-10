// A build pod starts warm only from a version its own node holds, built with the pod's image and CI env, and for a
// volume-backed target only from the checkout's own Cargo.lock; the warm pod copies from that node's claim first.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ciCheckout, gateEnvOf, groupsOf, parsePrepared, parseSettings, stepPod, warmEnvHash, type Prepared } from "../src/build/pods.ts";
import { decideWarm, WARM_COPY_CONTAINER, type WarmInputs } from "../src/build/warm-mount.ts";
import { chooseWarm, workspaceEnvHash, type WarmChoice, type WorkspacePrepared } from "../src/build/workspace-layout.ts";
import { workspacePodSpec } from "../src/build/workspace-pods.ts";
import type { WarmNode } from "../src/build/warm-status.ts";
import type { TaskStep } from "../web/src/api/types.ts";
import { ownersOnly } from "./helpers/repos.ts";

ownersOnly({ deckcraft: "storytold" });

test("warm starts need the key on the task's node and, on the volume, the same Cargo.lock; otherwise cold", () => {
  const prepared: Prepared = { env: { CARGO_TERM_COLOR: "always" }, mounts: [], packages: [], checkouts: [], cacheVersion: "v1", cargoLock: "a".repeat(64) };
  const envHash = warmEnvHash(prepared);
  const status = { commit: "c".repeat(40), stored: 1, bytes: 5e9, image: "rust:1", envHash, synced: 1, cargoLock: "a".repeat(64) };
  const base: WarmInputs = { target: "pvc", key: "deckcraft-0123", node: "k3s-2", status, image: "rust:1", envHash, checkout: ciCheckout("deckcraft"), cargoLock: prepared.cargoLock!, memoryLimitBytes: 16 * 1024 ** 3, memoryRoomBytes: 16 * 1024 ** 3, nodeMaxBytes: 64 * 1024 ** 3 };

  assert.ok(decideWarm(base).use);
  assert.equal(decideWarm({ ...base, status: null }).use, null, "the node holds no version");
  assert.equal(decideWarm({ ...base, node: null }).use, null, "the node is not known");
  assert.equal(decideWarm({ ...base, cargoLock: "b".repeat(64) }).use, null, "pvc: another Cargo.lock");
  assert.equal(decideWarm({ ...base, status: { ...status, cargoLock: null } }).use, null, "pvc: the version records no Cargo.lock");
  assert.ok(decideWarm({ ...base, target: "tmpfs", cargoLock: "b".repeat(64) }).use, "tmpfs does not need the same Cargo.lock");
  assert.equal(decideWarm({ ...base, target: "tmpfs", status: { ...status, bytes: 30e9 } }).use, null, "tmpfs: larger than memory allows");
  assert.equal(decideWarm({ ...base, target: "tmpfs", memoryRoomBytes: 1024 ** 3 }).use, null, "tmpfs: more than the run reserved");
  assert.equal(decideWarm({ ...base, status: { ...status, image: "rust:2" } }).use, null, "another toolchain image");
  assert.equal(decideWarm({ ...base, target: "none" }).use, null);

  const s = parseSettings({ toolchainImages: { "rust-stable": "rust:1" } });
  const plan: TaskStep[] = [{ name: "test", cmd: ["cargo", "test"], network: "none", timeoutSec: 600 } as TaskStep];
  const ctx = { s, envId: "k", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 900, node: "k3s-2" };
  const spec = (use?: ReturnType<typeof decideWarm>["use"]) => stepPod(ctx, "rust:1", "app:1", plan, groupsOf(plan)[0]!, prepared, false, "deckcraft", undefined, use ?? undefined) as {
    spec: { initContainers?: { name: string }[]; volumes: { persistentVolumeClaim?: { claimName: string; readOnly?: boolean } }[] };
  };
  const warm = spec(decideWarm(base).use).spec;
  assert.ok(warm.initContainers?.some((c) => c.name === WARM_COPY_CONTAINER));
  assert.ok(warm.volumes.some((v) => v.persistentVolumeClaim?.claimName === "craft-warm-k3s-2" && v.persistentVolumeClaim.readOnly));
  const cold = spec(decideWarm({ ...base, status: null }).use).spec;
  assert.ok(!cold.initContainers?.some((c) => c.name === WARM_COPY_CONTAINER));
  assert.ok(!cold.volumes.some((v) => v.persistentVolumeClaim?.claimName.startsWith("craft-warm-")));
});

test("a rebuilt toolchain image starts from versions of the old one when rustc and the toolchain key match", () => {
  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [], cacheVersion: "v1", cargoLock: "a".repeat(64) };
  const envHash = warmEnvHash(prepared);
  const rustc = "rustc 1.100.0 (abc 2026-11-01)\nhost: x86_64-unknown-linux-gnu\n";
  const toolchain = { rustc, toolchain: "d".repeat(64) };
  const status = { commit: "c".repeat(40), stored: 1, bytes: 5e9, image: "rust@sha256:old", ...toolchain, envHash, synced: 1, cargoLock: "a".repeat(64) };
  const base: WarmInputs = { target: "pvc", key: "deckcraft-0123", node: "k3s-2", status, image: "rust@sha256:new", toolchain, envHash, checkout: ciCheckout("deckcraft"), cargoLock: prepared.cargoLock!, memoryLimitBytes: 16 * 1024 ** 3, memoryRoomBytes: null, nodeMaxBytes: null };

  assert.ok(decideWarm(base).use, "same rustc and toolchain key, another digest");
  assert.equal(decideWarm({ ...base, toolchain: { ...toolchain, rustc: rustc.replace("1.100.0", "1.101.0") } }).use, null, "another rustc");
  assert.equal(decideWarm({ ...base, toolchain: { ...toolchain, toolchain: "e".repeat(64) } }).use, null, "another build tool or -dev package");
  assert.equal(decideWarm({ ...base, toolchain: null }).use, null, "the new image's key is not known yet");
  assert.equal(decideWarm({ ...base, status: { ...status, rustc: null, toolchain: null } }).use, null, "a version that records no key matches only its digest");
});

test("the CI env hash of configured checkouts, and of a source report stored before they were configured, is the hash of the fixed two-checkout form", () => {
  const env = { CARGO_TERM_COLOR: "always", CRAFT_FONTS_DIR: "/craft-fonts", CRAFT_FONTS_REQUIRED: "1" };
  const fonts = "f".repeat(40);
  // The form every warm version up to now was published under: the fonts commit, then the i18n commit, each null when absent.
  const fixed = (i18n: string | null) => createHash("sha256").update(JSON.stringify([Object.entries(gateEnvOf({ env })).sort(), "v2", fonts, i18n])).digest("hex");
  for (const i18n of [null, "e".repeat(40)]) {
    const configured: Prepared = { env, mounts: [], packages: [], checkouts: [{ repo: "craft-fonts", ref: fonts, mount: "/craft-fonts" }, { repo: "craft-i18n", ref: i18n, mount: "/craft-i18n" }], cacheVersion: "v2" };
    assert.equal(warmEnvHash(configured), fixed(i18n));
    const stored = parsePrepared(JSON.stringify({ ok: true, env, mounts: [], packages: [], craftFontsRef: fonts, craftI18nRev: i18n, cacheVersion: "v2" }));
    assert.ok(stored.ok);
    assert.deepEqual(stored.prepared.checkouts, configured.checkouts);
    assert.equal(warmEnvHash(stored.prepared), fixed(i18n));
  }
});

test("a workspace whose target cannot start warm still copies a node's CARGO_HOME, preferring a version of its own Cargo.lock", () => {
  const lock = "a".repeat(64);
  const prepared: WorkspacePrepared = { env: {}, checkouts: [], cacheVersion: "v1", cargoLock: lock };
  const node = (name: string, o: Partial<WarmNode>): WarmNode => ({
    node: name, fsUsedPct: 30, commit: "c".repeat(40), stored: 2, bytes: 5e9, image: "rust:1", envHash: workspaceEnvHash(prepared), synced: 1, cargoLock: lock, ...o,
  });
  const choice: WarmChoice = { target: "pvc", key: "deckcraft-0123", image: "rust:1", prepared, checkout: ciCheckout("deckcraft")!, nodes: [], load: new Map(), memoryLimitBytes: 16 * 1024 ** 3 };

  const full = chooseWarm({ ...choice, nodes: [node("k3s-1", {})] });
  assert.ok(full.use && !full.use.cargoOnly && full.why === null, "a matching version starts the target warm");

  // Another CI env everywhere: the newer version on k3s-1 has another Cargo.lock, the older one on k3s-2 has the workspace's.
  const other = { envHash: "other" };
  const crates = chooseWarm({ ...choice, nodes: [node("k3s-1", { ...other, stored: 3, cargoLock: "b".repeat(64) }), node("k3s-2", other)] });
  assert.ok(crates.use?.cargoOnly, "the target is cold but CARGO_HOME is copied");
  assert.equal(crates.use.node, "k3s-2", "the version of the same Cargo.lock comes first");
  assert.match(crates.why ?? "", /another CI env/);
  assert.equal(crates.use.sameToolchain, true, "a matching Cargo.lock of the same toolchain may skip the fetch");
  assert.equal(chooseWarm({ ...choice, nodes: [node("k3s-2", { ...other, image: "rust:0" })] }).use?.sameToolchain, false, "another toolchain's crates are copied, but the fetch still runs");
  assert.equal(chooseWarm({ ...choice, nodes: [] }).use, null, "no node holds a version");

  const s = parseSettings({ toolchainImages: { "rust-stable": "rust:1" } });
  const pod = (use: typeof crates.use) => workspacePodSpec({
    s, envId: "k", id: 7, appImage: "app:1", toolchainImage: "rust:1", toolchain: "rust-stable", limits: { deadlineSec: 3600 },
    ci: { checkout: ciCheckout("deckcraft")!, prepared, copy: use },
  }) as unknown as { spec: { initContainers: { name: string; env?: { name: string; value: string }[] }[]; volumes: { persistentVolumeClaim?: { claimName: string } }[] } };
  const spec = pod(crates.use).spec;
  const copy = spec.initContainers.find((c) => c.name === WARM_COPY_CONTAINER);
  assert.equal(copy?.env?.find((e) => e.name === "AUTOCRAFT_WARM_PART")?.value, "cargo");
  assert.ok(spec.volumes.some((v) => v.persistentVolumeClaim?.claimName === "craft-warm-k3s-2"), "the pod mounts, and so runs on, the node it copies from");
  assert.equal(pod(full.use).spec.initContainers.find((c) => c.name === WARM_COPY_CONTAINER)?.env?.some((e) => e.name === "AUTOCRAFT_WARM_PART"), false);
});
