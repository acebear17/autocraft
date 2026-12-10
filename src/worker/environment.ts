// A task's build environment: the repo's CI gate (gate.ts) turned into a derived image, the gate's
// read-only extra checkouts (ext-checkouts.ts), and env vars for every step. All network use here is
// by the worker itself (trusted code, host network), before any step of the repo runs:
// the image build runs apt only, with a package list taken from the base commit's CI file.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerConfig } from "./config.ts";
import { checkoutRefs, checkoutsLine, isCommitId, resolveGate, type GateEnv } from "./gate.ts";
import type { CheckoutRef, GateConfig } from "./ext-checkouts.ts";
import { downloadAndExtract } from "./tarball.ts";

/** The largest extra checkout archive a build pod or a workspace session takes in. */
export const EXT_ARCHIVE_MAX_BYTES = 1024 ** 3;

export type SandboxInfo = {
  /** The image the steps ran in: the derived tag, or the configured image when the gate needs no packages. */
  image: string;
  baseImage: string;
  packages: string[];
  /** Every configured checkout with the commit the steps got (null: none). */
  checkouts: { repo: string; ref: string | null }[];
};

export type ExtraMount = { source: string; target: string };
export type PreparedEnv = { image: string; env: Record<string, string>; mounts: ExtraMount[]; info: SandboxInfo };

/** Tag of the image with `packages` on top of `baseImage`: stable for the same base reference and package set. */
export function derivedTag(toolchain: string, baseImage: string, packages: string[]): string {
  const components = componentsFor(toolchain);
  const h = createHash("sha256").update(`${baseImage}\n${[...packages].sort().join(" ")}${components.length ? `\n${components.join(" ")}` : ""}`).digest("hex").slice(0, 16);
  return `craft-sandbox/${toolchain.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "base"}-${h}`;
}

/** Toolchain components the steps need beyond the image: the stock Rust images install the minimal profile, without rustfmt and clippy. */
export function componentsFor(toolchain: string): string[] {
  return toolchain.startsWith("rust") ? ["clippy", "rustfmt"] : [];
}

export function containerfile(baseImage: string, packages: string[], components: string[] = []): string {
  return [
    `FROM ${baseImage}`,
    "ENV DEBIAN_FRONTEND=noninteractive",
    ...(packages.length ? [`RUN apt-get update && apt-get install -y --no-install-recommends ${[...packages].sort().join(" ")} && rm -rf /var/lib/apt/lists/*`] : []),
    ...(components.length ? [`RUN rustup component add ${components.join(" ")}`] : []),
    "",
  ].join("\n");
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: `${stdout}${stderr}` })),
  );
}

const building = new Map<string, Promise<void>>();

/**
 * The derived image for `packages`, built once per tag with network (cfg.fetchNetwork) and then reused.
 * Concurrent tasks wanting the same tag wait for one build.
 */
export async function ensureImage(cfg: WorkerConfig, toolchain: string, baseImage: string, packages: string[], note: (s: string) => void): Promise<string> {
  const tag = derivedTag(toolchain, baseImage, packages);
  if ((await run(cfg.runtime, ["image", "exists", tag], 30_000)).code === 0) return tag;
  let job = building.get(tag);
  if (!job) {
    job = (async () => {
      // Another worker process or an earlier build may have finished meanwhile.
      if ((await run(cfg.runtime, ["image", "exists", tag], 30_000)).code === 0) return;
      note(`building image ${tag} (${packages.length} packages)`);
      const ctx = join(cfg.workDir, `image-ctx-${randomBytes(4).toString("hex")}`);
      mkdirSync(ctx, { recursive: true });
      try {
        writeFileSync(join(ctx, "Containerfile"), containerfile(baseImage, packages, componentsFor(toolchain)));
        const r = await run(cfg.runtime, ["build", "--network", cfg.fetchNetwork, "--pull=missing", "--tag", tag, "--label", "craft-worker-image=1", "--file", join(ctx, "Containerfile"), ctx], 20 * 60_000);
        if (r.code !== 0) throw new Error(`image build failed (exit ${r.code}): ${r.out.slice(-1500)}`);
      } finally {
        rmSync(ctx, { recursive: true, force: true });
      }
    })().finally(() => building.delete(tag));
    building.set(tag, job);
  }
  await job;
  return tag;
}

/** `<workDir>/ext/<repo>/<ref>` with the files of the repo at `ref`, fetched once per commit. */
export async function fetchCheckout(workDir: string, repo: string, ref: string, slugOf: (repo: string) => string, fetchImpl?: typeof fetch): Promise<string> {
  if (!isCommitId(ref)) throw new Error(`${repo} ref is not a full commit id`);
  const dir = join(workDir, "ext", repo, ref);
  if (existsSync(join(dir, ".complete"))) return dir;
  const tmp = join(workDir, "ext", repo, `.tmp-${randomBytes(4).toString("hex")}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    await downloadAndExtract(`https://codeload.github.com/${slugOf(repo)}/tar.gz/${ref}`, tmp, EXT_ARCHIVE_MAX_BYTES, undefined, fetchImpl);
    writeFileSync(join(tmp, ".complete"), "");
    rmSync(dir, { recursive: true, force: true });
    try {
      renameSync(tmp, dir);
    } catch (e) {
      if (!existsSync(join(dir, ".complete"))) throw e; // a concurrent task stored the same commit first
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

/** Software Vulkan/GL drivers for tasks that render a UI (requires.display): the derived image adds them, other images keep their tags. */
export const DISPLAY_PACKAGES = ["mesa-vulkan-drivers", "libvulkan1", "libgl1-mesa-dri", "libegl1"];

/** `slugOf`: `owner/name` of a repo, from the owners the server sent with the task (owners.ts slugIn); `gate`: the gate configuration it sent. */
export type PrepareOptions = { slugOf: (repo: string) => string; gate: GateConfig; fetchImpl?: typeof fetch; log: (s: string) => void; note?: (s: string) => void };

const reported = (refs: CheckoutRef[]): SandboxInfo["checkouts"] => refs.map((c) => ({ repo: c.repo, ref: c.ref }));

/**
 * The environment of a task: the task's base commit (a default-branch commit the runner names, never
 * the PR head) decides through its CI file. A task without a base commit, or a repo whose CI does not
 * call the suite's gate, runs in the stock image. Throws on any failure, so
 * a task never runs in a weaker environment than CI without saying so.
 */
export async function prepareEnvironment(cfg: WorkerConfig, task: { repo: string; baseSha: string | null; headSha: string; display?: boolean }, toolchain: string, baseImage: string, _srcDir: string, o: PrepareOptions): Promise<PreparedEnv> {
  const toolImage = componentsFor(toolchain).length ? await ensureImage(cfg, toolchain, baseImage, [], (s) => o.log(`${s}\n`)) : baseImage;
  const display = task.display === true;
  const stock: PreparedEnv = { image: toolImage, env: {}, mounts: [], info: { image: toolImage, baseImage, packages: [], checkouts: reported(checkoutRefs(null, o.gate.checkouts)) } };
  const base = task.baseSha;
  const gate = base ? await resolveGate(task.repo, base, o.slugOf, o.gate, o.fetchImpl) : null;
  if (!base || !gate) {
    const why = !base ? "no base commit for this task" : o.gate.workflow === null ? "no gate workflow is configured" : "no CI gate for this repo at the base commit";
    if (!display) {
      o.log(`${why}; using the stock image\n`);
      return stock;
    }
    o.log(`${why}; using the stock image plus display packages\n`);
    const image = await ensureImage(cfg, toolchain, baseImage, DISPLAY_PACKAGES, (s) => o.log(`${s}\n`));
    return { image, env: { WGPU_BACKEND: "vulkan" }, mounts: [], info: { ...stock.info, image, packages: [...DISPLAY_PACKAGES] } };
  }
  const packages = display ? [...new Set([...gate.packages, ...DISPLAY_PACKAGES])] : gate.packages;
  let image = toolImage;
  if (packages.length) image = await ensureImage(cfg, toolchain, baseImage, packages, (s) => o.log(`${s}\n`));
  const { env, mounts } = await gateInputs(cfg.workDir, gate, o);
  if (display) env.WGPU_BACKEND = "vulkan";
  const refs = checkoutRefs(gate, o.gate.checkouts);
  o.log(`environment: image ${image}, gate ${gate.gateRef} (gate workflow sha256 ${gate.gateSha256?.slice(0, 16) ?? "unknown"}), ${checkoutsLine(refs)}, gate env ${Object.keys(gate.env).join(", ") || "none"}\n`);
  return { image, env, mounts, info: { image, baseImage, packages, checkouts: reported(refs) } };
}

/**
 * The steps' env and read-only checkouts that a repo's CI gate (at the base commit) asks for: the gate's env and each
 * checkout with a commit under `<workDir>/ext`. Shared by the container runtime and build pods.
 */
export async function gateInputs(workDir: string, gate: GateEnv, o: PrepareOptions): Promise<{ env: Record<string, string>; mounts: ExtraMount[] }> {
  const mounts: ExtraMount[] = [];
  for (const c of gate.checkouts) if (c.ref) mounts.push({ source: await fetchCheckout(workDir, c.entry.repo, c.ref, o.slugOf, o.fetchImpl), target: c.entry.mount });
  if (gate.dropped.length) o.log(`gate env left out: ${gate.dropped.join(", ")}\n`);
  return { env: gateStepEnv(gate), mounts };
}

/** The steps' env for a gate: its own env and, for each checkout with a commit, its dir and (when required) its required flag. */
export function gateStepEnv(gate: GateEnv): Record<string, string> {
  const env: Record<string, string> = { ...gate.env };
  for (const c of gate.checkouts) {
    if (!c.ref) continue;
    env[c.entry.dirEnv] = c.entry.mount;
    if (c.required) env[c.entry.requiredEnv] = "1";
  }
  return env;
}
