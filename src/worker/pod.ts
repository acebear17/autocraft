// `autocraft-server worker pod task|source|upload`: the AutoCraft-image phases of a build task that runs in Kubernetes
// pods (src/build/pods.ts). They run no repository code. The plan's steps run in their own pods, in the toolchain image,
// and the runner reads their results from pod status; nothing here reports a result.
//   task    (network `api`)   fetches the task with the pod key and writes it to the task's volume; for a repo that is not public
//                             also the tar of its commit from AutoCraft's clone (src/build/clone-source.ts), or why there is none
//   source  (network `fetch`) source (the public tarball, or the clone's tar the task stage left), patch and CI-gate inputs into the
//                             volume; its termination message tells the runner what it found
//   upload  (network `api`)   uploads the artifacts of the steps that ran
//   disk    (first in every step pod) fails the pod when the task's volume holds more than the environment's size,
//           which a local-path volume does not enforce itself
//   warm-restore  fills empty target / CARGO_HOME dirs from the warm store's newest signed version; a store or content
//                 failure is a cold start (logged, dirs emptied again, bad blob in `badBlobs`, exit 0); then records the
//                 build's start for the publish's trim
//   warm-publish  publishes the target, less the units the build did not use (src/warm/trim.ts), and CARGO_HOME dirs
//                 as a new version of the key
//   warm-gc       deletes old manifests and unreferenced blobs from the warm store
//   mirror-wait   (mirror pods, after disk) waits until the crate mirror accepts a TCP connection: the cluster's network policy
//                 admits a new pod's IP a few seconds after the pod starts, and until then connections are refused
//   warm-copy     fills a build pod's target from its node's warm version (src/worker/warm-copy.ts)
// Warm phases read AUTOCRAFT_WARM_* (warmOptions below). The store layout is in src/warm/store-client.ts.
import { createHash, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PodTask } from "../build/tasks.ts";
import { BadBlobError, clearDir, decodeManifest, DEFAULT_EXCLUDES, loadEd25519, parseLatest, removeCargoLocks, verifyLatest, WARM_BASE_MARK, type ManifestHeader, type Previous, type Roots } from "../warm/manifest.ts";
import { WarmStore } from "../warm/store-client.ts";
import { markBuildStart, readBuildStart, trimTarget } from "../warm/trim.ts";
import { readToolchain, toolchainRefusal, type BuiltWith } from "../warm/toolchain.ts";
import { checkServiceUrl } from "./config.ts";
import { WorkerApi } from "./client.ts";
import { slugIn } from "../owners.ts";
import { gateInputs } from "./environment.ts";
import { collectArtifacts, contentTypeOf } from "./executor.ts";
import { checkoutRefs, checkoutsLine, resolveGate } from "./gate.ts";
import { gateConfigOf } from "./ext-checkouts.ts";
import { applyPatch } from "./patch.ts";
import {
  cloneSourceError, cloneTarCap, DEFAULT_EXTRACT_LIMITS, downloadAndExtract, extractCloneSource, SOURCE_MAX_MIB_DEFAULT, SOURCE_SUMMARY_MAX, sourceDownloadCap, sourceFailure, SourceTooLarge, TarError, taskSourceSetting,
  type CloneSourceAnswer, type ExtractLimits,
} from "./tarball.ts";
import { cargoLockOf, probeReflink, setExtMtimes, setMtimes, warmCopyPhase, writeChanged } from "./warm-copy.ts";

/** Kubernetes keeps at most 4096 bytes of a termination message. */
const MESSAGE_MAX = 4096;

type PodEnv = { work: string; message: string; key?: string; url?: string; ran: number; fetchImpl?: typeof fetch; log: (s: string) => void;
  /** The warm commit the task's node holds: the source pod lists the files that changed since (src/worker/warm-copy.ts). */
  warmCommit?: string };

function podEnv(env: NodeJS.ProcessEnv = process.env): PodEnv {
  return {
    work: env.AUTOCRAFT_POD_WORK || "/work", message: env.AUTOCRAFT_POD_MESSAGE || "/dev/termination-log",
    key: env.AUTOCRAFT_POD_KEY, url: env.AUTOCRAFT_WORKER_URL, ran: Number(env.AUTOCRAFT_POD_RAN ?? 0), warmCommit: env.AUTOCRAFT_POD_WARM_COMMIT || undefined,
    log: (s) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`),
  };
}

function api(e: PodEnv): WorkerApi {
  if (!e.key || !e.url) throw new Error("AUTOCRAFT_POD_KEY and AUTOCRAFT_WORKER_URL are required");
  return new WorkerApi(e.url, e.key, e.fetchImpl);
}

/** Where the task stage leaves a clone source's tar for the source stage, and why it has none when the coordinator sent none. */
const CLONE_TAR = "source.tar";
const CLONE_REFUSAL = "source-refusal.json";

async function taskPhase(e: PodEnv): Promise<number> {
  const client = api(e);
  const t = await client.podTask();
  writeFileSync(join(e.work, "task.json"), JSON.stringify(t), { mode: 0o600 });
  e.log(`task ${t.id}: ${t.repo}@${t.headSha.slice(0, 12)}, ${t.steps.length} step${t.steps.length === 1 ? "" : "s"}${t.patch ? ", with a patch" : ""}`);
  if (t.source === "clone") await fetchCloneSource(e, client, t);
  return 0;
}

/**
 * A repo that is not public: the tar of the task's commit from the coordinator's clone, read with the pod key (only this stage
 * holds one) into the task's volume, where the source stage unpacks it. An answer other than the tar, a cut stream or one over
 * the cap is written down for the source stage to report, as a failed download is; the task itself was read, so the stage passes.
 */
async function fetchCloneSource(e: PodEnv, client: WorkerApi, t: PodTask): Promise<void> {
  const tar = join(e.work, CLONE_TAR), part = `${tar}.part`, refusal = join(e.work, CLONE_REFUSAL);
  const refuse = (a: CloneSourceAnswer) => {
    rmSync(part, { force: true });
    writeFileSync(refusal, JSON.stringify(a), { mode: 0o600 });
    e.log(`source: ${a.error}`);
  };
  const maxBytes = t.sourceMaxBytes ?? SOURCE_MAX_MIB_DEFAULT * 1024 ** 2;
  const cap = cloneTarCap({ ...DEFAULT_EXTRACT_LIMITS, maxBytes });
  let got = 0;
  try {
    const r = await client.source(t.id);
    if (!r.ok) return refuse(r);
    const capped = (async function* () {
      for await (const c of Readable.fromWeb(r.body as never) as AsyncIterable<Buffer>) {
        got += c.length;
        if (got > cap) throw new SourceTooLarge("source tar too large");
        yield c;
      }
    })();
    await pipeline(Readable.from(capped), createWriteStream(part, { mode: 0o600 }));
    // A refusal an earlier run of this stage left on the volume must not override this tar.
    rmSync(refusal, { force: true });
    renameSync(part, tar);
    e.log(`source: ${got} bytes from AutoCraft's clone`);
  } catch (err) {
    if (err instanceof SourceTooLarge) return refuse({ status: 413, error: err.message, refused: "size", bytes: got, limitBytes: maxBytes });
    return refuse({ status: 0, error: `the source stream failed: ${(err as Error).message}` });
  }
}

/**
 * Unpacks the clone source the task stage left (fetchCloneSource), or throws the refusal it wrote down. The files stay until the
 * source stage has reported (sourcePhase), so a rerun of the stage on the same volume finds them.
 */
async function unpackCloneSource(e: PodEnv, dest: string, limits: ExtractLimits): Promise<number> {
  const tar = join(e.work, CLONE_TAR), refusal = join(e.work, CLONE_REFUSAL);
  if (existsSync(refusal)) throw cloneSourceError(JSON.parse(readFileSync(refusal, "utf8")) as CloneSourceAnswer);
  if (!existsSync(tar)) throw new TarError("the task stage left no source");
  return await extractCloneSource(createReadStream(tar) as AsyncIterable<Buffer>, dest, limits);
}

/** Writes the report the runner reads from pod status. */
function report(e: PodEnv, o: object): void {
  let text = JSON.stringify(o);
  if (Buffer.byteLength(text) > MESSAGE_MAX) text = JSON.stringify({ ok: false, summary: "source: the CI gate's env is too large for a build pod's report" });
  writeFileSync(e.message, text);
}

/** The source stage; the clone source's tar and refusal (fetchCloneSource) go once it has reported, whatever it reported. */
async function sourcePhase(e: PodEnv): Promise<number> {
  try {
    return await sourceStage(e);
  } finally {
    rmSync(join(e.work, CLONE_TAR), { force: true });
    rmSync(join(e.work, CLONE_REFUSAL), { force: true });
  }
}

async function sourceStage(e: PodEnv): Promise<number> {
  const fail = (summary: string) => {
    e.log(summary);
    report(e, { ok: false, summary: summary.slice(0, SOURCE_SUMMARY_MAX) });
    return 1;
  };
  let t: PodTask;
  try {
    t = JSON.parse(readFileSync(join(e.work, "task.json"), "utf8")) as PodTask;
  } catch (err) {
    return fail(`source: the task file is missing (${(err as Error).message})`);
  }
  const slugOf = slugIn(t.owners);
  const src = join(e.work, "src");
  for (const d of [src, join(e.work, "target"), join(e.work, "cache", "cargo"), join(e.work, "ext"), join(e.work, "scratch"), ...t.steps.map((_, i) => join(e.work, "out", String(i)))]) {
    mkdirSync(d, { recursive: true });
  }
  e.log(`fetching source for ${t.repo}@${t.headSha.slice(0, 12)}`);
  // The repo's source size limit (setting source_max_mib) bounds the unpacked tree and, with gzip's margin, the download; a task
  // from a coordinator that sends none takes the setting's default. The pod counts the files' bytes alone (extractTar), while the
  // workspace seed counts the archive's headers and padding too (workspace-launch.ts sourceBytes): the pod's measure is the looser.
  // A refusal over the limit names the setting that gives it; a build pod has no cap of its own.
  const maxBytes = t.sourceMaxBytes ?? SOURCE_MAX_MIB_DEFAULT * 1024 ** 2;
  // A repo that is not public: the task stage read its tar from AutoCraft's clone (fetchCloneSource), unpacked here by the same rules.
  try {
    const limits = { ...DEFAULT_EXTRACT_LIMITS, maxBytes };
    e.log(`unpacked ${t.source === "clone" ? await unpackCloneSource(e, src, limits) : await downloadAndExtract(t.sourceUrl, src, sourceDownloadCap(maxBytes), limits, e.fetchImpl)} files`);
  } catch (err) {
    return fail(sourceFailure(err, { repo: t.repo, sha: t.headSha, setting: taskSourceSetting(t.repo, t) }));
  }
  if (t.patch !== undefined) {
    const err = await applyPatch(t.patch, src, join(e.work, "scratch"));
    e.log(err ?? "patch applied");
    if (err) return fail(err);
  }
  const config = gateConfigOf(t.gateConfig);
  const out = { ok: true, env: {} as Record<string, string>, mounts: [] as { sub: string; target: string }[], packages: [] as string[], checkouts: checkoutRefs(null, config.checkouts), cacheVersion: null as string | null, warmCommand: null as string | null, cargoLock: cargoLockOf(src) };
  try {
    const gate = t.baseSha ? await resolveGate(t.repo, t.baseSha, slugOf, config, e.fetchImpl) : null;
    if (!t.baseSha || !gate) e.log(`${!t.baseSha ? "no base commit for this task" : config.workflow === null ? "no gate workflow is configured" : "no CI gate for this repo at the base commit"}; the steps run in the toolchain image as it is`);
    else {
      const g = await gateInputs(e.work, gate, { slugOf, gate: config, fetchImpl: e.fetchImpl, log: e.log });
      const root = realpathSync(e.work);
      Object.assign(out, { env: g.env, packages: gate.packages, checkouts: checkoutRefs(gate, config.checkouts), cacheVersion: gate.cacheVersion, warmCommand: t.warm ? gate.warmCommand : null, mounts: g.mounts.map((m) => ({ sub: relative(root, realpathSync(m.source)), target: m.target })) });
      e.log(`environment: gate ${gate.gateRef} (gate workflow sha256 ${gate.gateSha256?.slice(0, 16) ?? "unknown"}), packages ${gate.packages.join(" ") || "none"}, ${checkoutsLine(out.checkouts)}, cache version ${gate.cacheVersion ?? "none"}, gate env ${Object.keys(gate.env).join(", ") || "none"}${t.warm ? `, warm-command ${gate.warmCommand ? "from the gate" : "none (the default warm build)"}` : ""}`);
    }
  } catch (err) {
    return fail(`environment failed: ${(err as Error).message}`);
  }
  if (e.warmCommit) await writeChanged(e.work, t.repo, e.warmCommit, e.log, slugOf);
  report(e, out);
  return 0;
}

async function uploadPhase(e: PodEnv): Promise<number> {
  const client = api(e);
  const t = await client.podTask();
  const taken = new Set<string>();
  const budget = { total: 0, count: 0 };
  let n = 0;
  for (const [i, step] of t.steps.slice(0, e.ran).entries()) {
    if (!step.artifacts.length) continue;
    for (const f of collectArtifacts(join(e.work, "out", String(i)), step.artifacts, taken, budget, e.log)) {
      await client.upload(t.id, f.name, readFileSync(f.path), contentTypeOf(f.name));
      e.log(`uploaded ${f.name} (${f.bytes} bytes)`);
      n++;
    }
  }
  e.log(`${n} artifact${n === 1 ? "" : "s"} uploaded`);
  return 0;
}

/** Stops counting past this many entries: a tree that large fails the check as well. */
const DISK_MAX_ENTRIES = 2_000_000;

/** Space used under `root` (allocated blocks), without following links; null past DISK_MAX_ENTRIES entries. */
export function usedBytes(root: string): number | null {
  let total = 0, entries = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (++entries > DISK_MAX_ENTRIES) return null;
      const p = join(dir, n);
      try {
        const st = lstatSync(p);
        total += st.blocks * 512;
        if (st.isDirectory()) stack.push(p);
      } catch { /* removed meanwhile */ }
    }
  }
  return total;
}

function diskPhase(e: PodEnv, limit: number): number {
  const gb = (b: number) => (b / 1024 ** 3).toFixed(1);
  const used = usedBytes(e.work);
  const over = used === null ? `the task's volume holds more than ${DISK_MAX_ENTRIES} files` : used > limit ? `the task's volume holds ${gb(used)} GB, over its ${gb(limit)} GB` : null;
  e.log(over ?? `the task's volume holds ${gb(used!)} GB of ${gb(limit)} GB`);
  if (!over) return 0;
  writeFileSync(e.message, over);
  return 4;
}

export const MIRROR_UNREACHABLE = "the crate mirror is not reachable";

/** True when a TCP connection to the address succeeds within `attemptMs`. */
function canConnect(host: string, port: number, attemptMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(attemptMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** Retries a TCP connect every `everyMs` until `limitMs` have passed; the failure is an environment error, not the build's. */
export async function mirrorWaitPhase(e: PodEnv, address: string | undefined, port = 443, limitMs = 30_000, everyMs = 200): Promise<number> {
  if (!address) { e.log("mirror-wait: AUTOCRAFT_MIRROR_ADDR is required"); return 1; }
  const end = Date.now() + limitMs;
  for (;;) {
    const t = Date.now();
    if (await canConnect(address, port, Math.max(200, Math.min(2000, end - t)))) return 0;
    if (Date.now() + everyMs >= end) break;
    await new Promise((r) => setTimeout(r, Math.max(0, everyMs - (Date.now() - t))));
  }
  e.log(MIRROR_UNREACHABLE);
  writeFileSync(e.message, MIRROR_UNREACHABLE);
  return 5;
}

/**
 * AUTOCRAFT_WARM_* settings of the warm phases:
 *   STORE_URL        WebDAV root for reads (restore)          STORE_WRITE_URL  WebDAV root for writes (publish, gc)
 *   STORE_USER, STORE_PASSWORD  credentials for the write URL
 *   KEY              warm key                                  VERIFY_KEYS      comma-separated public key PEM files
 *   SIGNING_KEY      private key PEM file (publish)
 *   TARGET, CARGO_HOME  the dirs to fill or publish; restore skips one that is unset. Publish them at the paths the
 *                    build used: the manifest records them, and cargo's fingerprints only match at the same paths.
 *   CHECKOUT, IMAGE, ENV_HASH  recorded in the manifest header; on a restore, ENV_HASH (the producer's CI env) decides
 *                    whether the gate's checkouts get old mtimes (restoredMtimes)
 *   TOOLCHAIN_DIR    where the pod's toolchain-id container wrote `rustc -vV` and the image's toolchain file
 *                    (src/warm/toolchain.ts): publish records them, restore matches versions on them
 *   REPO, COMMIT     default to the task file's repo and head
 *   EXCLUDE          comma-separated exclusion patterns (default DEFAULT_EXCLUDES)
 *   RECHECK          comma-separated sha256s a restore reported as badBlobs (publish repairs them)
 *   BAD_BLOBS_FILE   restore writes its badBlobs there, one per line, and publish rechecks them too (a producer pod's
 *                    restore and publish share the file)
 *   IMAGE            on a restore: a version built with another toolchain image is a cold start, unless its rustc and
 *                    toolchain key match TOOLCHAIN_DIR's
 *   GC_KEEP (3), GC_MIN_AGE_HOURS (24, publish uses it too), GC_CAP_GB (150)
 *   SOURCE           on a restore: the key's dir in the node's warm store (read-only); files it holds are copied, not fetched
 * A configuration error fails every phase (exit 1); only store and content problems make warm-restore a cold start.
 */
function warmOptions(env: NodeJS.ProcessEnv, e: PodEnv) {
  const v = (n: string) => env[`AUTOCRAFT_WARM_${n}`] || undefined;
  const need = (n: string) => v(n) ?? fail(`AUTOCRAFT_WARM_${n} is required`);
  const fail = (msg: string): never => {
    throw new Error(msg);
  };
  const url = (n: string) => {
    const u = need(n);
    checkServiceUrl(u, `AUTOCRAFT_WARM_${n}`);
    return u;
  };
  const dir = (n: string) => {
    const d = v(n);
    if (d !== undefined && !isAbsolute(d)) fail(`AUTOCRAFT_WARM_${n} must be an absolute path`);
    return d;
  };
  const key = (n: string, kind: "public" | "private") => (f: string): KeyObject => {
    try {
      return loadEd25519(readFileSync(f.trim()), kind);
    } catch (err) {
      return fail(`AUTOCRAFT_WARM_${n}: cannot load ${f.trim()}: ${(err as Error).message}`);
    }
  };
  const count = (n: string, dflt: number) => {
    const x = Number(v(n) ?? dflt);
    return Number.isFinite(x) && x > 0 ? x : fail(`AUTOCRAFT_WARM_${n} must be a positive number`);
  };
  const store = (write: boolean) => new WarmStore({
    readUrl: write ? url("STORE_WRITE_URL") : url("STORE_URL"),
    writeUrl: write ? url("STORE_WRITE_URL") : undefined,
    auth: write ? { user: need("STORE_USER"), password: need("STORE_PASSWORD") } : undefined,
    fetchImpl: e.fetchImpl,
  });
  const roots = (): Partial<Roots> => ({ target: dir("TARGET"), cargo: dir("CARGO_HOME") });
  return {
    v, need, store, roots, count,
    key: () => need("KEY"),
    verifyKeys: () => need("VERIFY_KEYS").split(",").filter((f) => f.trim()).map(key("VERIFY_KEYS", "public")),
    signKey: () => key("SIGNING_KEY", "private")(need("SIGNING_KEY")),
    list: (n: string) => (v(n) ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    exclude: () => (v("EXCLUDE") ? v("EXCLUDE")!.split(",").map((x) => x.trim()).filter(Boolean) : DEFAULT_EXCLUDES),
  };
}

/** Restores the target, then records the build's start for the publish's trim (src/warm/trim.ts). */
async function warmRestorePhase(e: PodEnv, env: NodeJS.ProcessEnv): Promise<number> {
  const rc = await restorePhase(e, env);
  const w = warmOptions(env, e);
  const target = w.roots().target, file = w.v("STAMP_FILE");
  if (rc === 0 && target && file) {
    try {
      if (!markBuildStart(target, file).atime) e.log("warm restore: reads do not update atimes on the target's file system; the publish trims nothing");
    } catch (err) {
      e.log(`warm restore: could not record the build start (${(err as Error).message}); the publish trims nothing`);
    }
  }
  return rc;
}

async function restorePhase(e: PodEnv, env: NodeJS.ProcessEnv): Promise<number> {
  const w = warmOptions(env, e);
  const key = w.key();
  const roots = w.roots();
  const verifyKeys = w.verifyKeys();
  const store = w.store(false);
  const dirs = Object.values(roots).filter((d): d is string => d !== undefined);
  // The node's own copy (its warm store, mounted read-only when the runner found its volume): files it holds are copied
  // from it, by reflink where the file system has one, and only the rest are fetched.
  const source = w.v("SOURCE");
  const node = source ? nodeVersion(source, key, verifyKeys) : null;
  if (node && "why" in node) e.log(`warm restore: the node's copy of ${key} is not used (${node.why}); every file is fetched`);
  const reflink = source ? probeReflink(join(source, "current", "latest.json"), e.work) : null;
  const out = (o: object) => writeFileSync(e.message, JSON.stringify(reflink === null ? o : { reflink, ...o }).slice(0, MESSAGE_MAX));
  const cold = (summary: string, badBlobs: string[] = []) => {
    e.log(`${summary}; cold start`);
    const badFile = w.v("BAD_BLOBS_FILE");
    if (badFile && badBlobs.length) writeFileSync(badFile, badBlobs.map((b) => `${b}\n`).join(""));
    out({ ok: true, warm: null, badBlobs, summary: summary.slice(0, 300) });
    return 0;
  };
  if (!dirs.length) throw new Error("AUTOCRAFT_WARM_TARGET or AUTOCRAFT_WARM_CARGO_HOME is required");
  // A dir left by an earlier build on the same volume. One built with this toolchain and Cargo.lock is a valid start. Anything else is
  // cleared, so two versions never mix in one dir. Only a dir that was empty is emptied again after a failure.
  const image = w.v("IMAGE");
  const now: BuiltWith = { image: image ?? null, ...readToolchain(w.v("TOOLCHAIN_DIR")) };
  const lock = cargoLockOf(join(e.work, "src"));
  // The marker lives in the target dir (the volume; its parent may be read-only) and only ever describes a dir that holds a start
  // built with this toolchain and Cargo.lock: it is written after a successful restore or on reuse, never before.
  const markFile = roots.target ? join(roots.target, WARM_BASE_MARK) : null;
  const toolchain = now.rustc && now.toolchain ? { rustc: now.rustc, toolchain: now.toolchain } : { image: now.image };
  const mark = JSON.stringify({ ...toolchain, cargoLock: lock });
  const writeMark = () => {
    if (!markFile) return;
    try {
      writeFileSync(markFile, mark);
    } catch (err) {
      e.log(`warm restore: could not record what the target was built with (${(err as Error).message})`);
    }
  };
  const holdsStart = (d: string) => readdirSync(d).some((n) => d !== roots.target || n !== WARM_BASE_MARK);
  let reuse = false;
  for (const d of dirs) {
    if (!existsSync(d) || !holdsStart(d)) continue;
    const same = d === roots.target && !!image && !!lock && !!markFile && existsSync(markFile) && readFileSync(markFile, "utf8") === mark;
    if (same) {
      reuse = true;
      continue;
    }
    clearDir(d);
    e.log(`warm restore: cleared ${d}, which an earlier build left`);
  }
  // A mark beside no start (an empty dir, or one left by a cleared dir) must not vouch for what a restore then puts there.
  if (!reuse && markFile) rmSync(markFile, { force: true });
  const t0 = Date.now();
  // Cargo flocks its lock files, and when a restored tree has two names on one inode it deadlocks on itself; cargo recreates them.
  const dropLocks = async () => {
    if (roots.target) await removeCargoLocks(roots.target);
  };
  try {
    if (reuse) {
      await dropLocks();
      const summary = "warm restore: reusing the target left on the volume";
      e.log(summary);
      const rest = roots.cargo ? { cargo: roots.cargo } : null;
      if (rest) await store.restore(key, rest, verifyKeys);
      writeMark();
      out({ ok: true, warm: null, badBlobs: [], summary });
      return 0;
    }
    const r = await store.restore(key, roots, verifyKeys, node && "previous" in node ? node.previous : undefined);
    if (!r) return cold(`warm restore: the store has no version of ${key}`);
    const refused = image ? toolchainRefusal({ image: r.manifest.header.image, rustc: r.manifest.header.rustc, toolchain: r.manifest.header.toolchain ?? null }, now) : null;
    if (refused) {
      // Cargo would rebuild everything beside the old artifacts, and the next publish would carry both.
      for (const d of dirs) clearDir(d);
      return cold(`warm restore: ${key}@${r.latest.commit.slice(0, 12)} ${refused}`);
    }
    await dropLocks();
    writeMark();
    const s = r.stats;
    const summary = `warm restore: ${key}@${r.latest.commit.slice(0, 12)}, ${s.files} files (${(s.bytes / 1024 ** 3).toFixed(2)} GB), ${s.fetched} fetched, ${s.cloned ? `${s.cloned} copied from the node's copy, ` : ""}${s.linked + s.copied} linked or copied, in ${((Date.now() - t0) / 1000).toFixed(1)} s`;
    e.log(summary);
    const envHash = w.v("ENV_HASH");
    if (envHash !== undefined) e.log(`warm restore: ${restoredMtimes(e.work, r.latest.commit, r.manifest.header, envHash)}`);
    out({ ok: true, warm: { key, commit: r.latest.commit, stored: r.latest.stored, image: r.manifest.header.image, envHash: r.manifest.header.envHash, files: s.files, bytes: s.bytes, fetched: s.fetched, fetchedBytes: s.fetchedBytes }, summary });
    return 0;
  } catch (err) {
    try {
      for (const d of dirs) if (existsSync(d)) clearDir(d);
    } catch (cleanup) {
      // Never let a build run on a partial tree.
      const summary = `warm restore failed (${(err as Error).message}) and its partial tree could not be removed: ${(cleanup as Error).message}`;
      e.log(summary);
      out({ ok: false, summary: summary.slice(0, 300) });
      return 1;
    }
    return cold(`warm restore failed: ${(err as Error).message}`, err instanceof BadBlobError ? [err.sha256] : []);
  }
}

/** The node's current version of `key` under `source` (its warm store), verified as warm-copy verifies it, as a previous tree to copy from. */
function nodeVersion(source: string, key: string, keys: KeyObject[]): { previous: Previous } | { why: string } {
  try {
    const gen = readlinkSync(join(source, "current"));
    if (!/^gen-[0-9a-f]{12}(-[0-9]+)?$/.test(gen)) return { why: "it holds no current version" };
    const cur = join(source, gen);
    const l = parseLatest(key, readFileSync(join(cur, "latest.json"), "utf8"));
    if (!l || !verifyLatest(l, keys)) return { why: "its record is not signed by a known key" };
    const buf = readFileSync(join(cur, "manifest.zst"));
    if (createHash("sha256").update(buf).digest("hex") !== l.sha256) return { why: "its manifest does not match its signed record" };
    const st = lstatSync(join(cur, "target"));
    return { previous: { manifest: decodeManifest(buf), roots: { target: join(cur, "target") }, uid: st.uid, gid: st.gid, copy: true } };
  } catch (err) {
    return { why: (err as Error).message.slice(0, 200) };
  }
}

/**
 * A producer's checkout mtimes for a build on the restored version of `commit`, as warm-copy sets a consumer's: unchanged
 * files to 2001, the gate's checkouts too when the version was built with this CI env. Without it every workspace crate, and
 * every crate that reads the gate's checkouts, rebuilds on each producer run. A failure part way leaves files at their
 * unpack time, which counts them as changed.
 */
function restoredMtimes(work: string, commit: string, header: ManifestHeader, envHash: string): string {
  if (!existsSync(join(work, "src"))) return "no checkout in the task's volume; its mtimes stay as unpacked";
  const trimmed = header.trimmed === true;
  try {
    const src = setMtimes(work, commit, trimmed);
    if (!trimmed || header.envHash !== envHash) return `${src}; the gate's checkouts count as changed (${trimmed ? "built with another CI env" : "untrimmed version"})`;
    return `${src}; ${setExtMtimes(work)} files of the gate's checkouts set to 2001-01-01`;
  } catch (err) {
    return `could not set the checkout's mtimes (${(err as Error).message}); every file not yet set counts as changed`;
  }
}

const badBlobsOf = (file: string | undefined): string[] =>
  file && existsSync(file) ? readFileSync(file, "utf8").slice(0, 64 * 1024).split("\n").map((x) => x.trim()).filter(Boolean) : [];

async function warmPublishPhase(e: PodEnv, env: NodeJS.ProcessEnv): Promise<number> {
  const w = warmOptions(env, e);
  const roots = w.roots();
  if (!roots.target || !roots.cargo) throw new Error("AUTOCRAFT_WARM_TARGET and AUTOCRAFT_WARM_CARGO_HOME are required");
  let task: PodTask | undefined;
  if (!w.v("REPO") || !w.v("COMMIT")) task = JSON.parse(readFileSync(join(e.work, "task.json"), "utf8")) as PodTask;
  const { rustc, toolchain } = readToolchain(w.v("TOOLCHAIN_DIR"));
  if (!rustc) e.log("warm publish: no rustc -vV output; the manifest records none");
  if (!toolchain) e.log("warm publish: the toolchain image declares no toolchain key; only pods of the same image start from this version");
  // Before the walk, which reads every file and so moves the atimes the trim reads.
  const start = readBuildStart(w.v("STAMP_FILE"));
  const found = start?.atime ? trimTarget(roots.target, start) : null;
  const trim = found && found.profiles > 0 ? found : null;
  if (!trim) e.log(`warm publish: ${!start ? "no build start recorded" : !start.atime ? "reads do not update atimes on the target's file system" : "no profile dir (.fingerprint or build/<package>/<hash>/fingerprint) found in the target"}; nothing trimmed, and consumers count every source as changed`);
  else if (trim.unattributed) e.log(`warm publish: ${trim.unattributed} kept units were read at an unknown time; consumers count every source as changed`);
  const s = await w.store(true).publish({
    key: w.key(), repo: w.v("REPO") ?? task!.repo, commit: w.v("COMMIT") ?? task!.headSha,
    image: w.v("IMAGE") ?? null, rustc, toolchain, envHash: w.v("ENV_HASH") ?? null, checkout: w.v("CHECKOUT") ?? null, cargoLock: cargoLockOf(join(e.work, "src")), trimmed: !!trim && trim.unattributed === 0,
    source: { target: roots.target, cargoHome: roots.cargo }, exclude: w.exclude(), omit: new Set(trim?.paths.map((p) => `target/${p}`)), signKey: w.signKey(), log: e.log,
    recheck: [...new Set([...w.list("RECHECK"), ...badBlobsOf(w.v("BAD_BLOBS_FILE"))])].filter((x) => /^[0-9a-f]{64}$/.test(x)), minBlobAgeMs: w.count("GC_MIN_AGE_HOURS", 24) * 3600_000,
  });
  if (trim) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(2);
    e.log(`warm trim: ${trim.units} stale units left out, ${gb(s.bytes + trim.bytes)} GB -> ${gb(s.bytes)} GB`);
  }
  writeFileSync(e.message, JSON.stringify({ ok: true, commit: s.latest.commit, files: s.files, bytes: s.bytes, trimmed: !!trim && trim.unattributed === 0, blobs: s.blobs, uploaded: s.uploaded, uploadedBytes: s.uploadedBytes, repaired: s.repaired }));
  return 0;
}

async function warmGcPhase(e: PodEnv, env: NodeJS.ProcessEnv): Promise<number> {
  const w = warmOptions(env, e);
  await w.store(true).gc({ verifyKeys: w.verifyKeys(), keep: Math.floor(w.count("GC_KEEP", 3)), minBlobAgeMs: w.count("GC_MIN_AGE_HOURS", 24) * 3600_000, capBytes: w.count("GC_CAP_GB", 150) * 1024 ** 3, log: e.log });
  return 0;
}

export async function podPhase(phase: string | undefined, env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): Promise<number> {
  const e = { ...podEnv(env), ...(fetchImpl ? { fetchImpl } : {}) };
  try {
    if (phase === "task") return await taskPhase(e);
    if (phase === "source") return await sourcePhase(e);
    if (phase === "upload") return await uploadPhase(e);
    if (phase === "disk") return diskPhase(e, Number(env.AUTOCRAFT_POD_DISK_LIMIT) || 0);
    if (phase === "mirror-wait") return await mirrorWaitPhase(e, env.AUTOCRAFT_MIRROR_ADDR);
    if (phase === "warm-restore") return await warmRestorePhase(e, env);
    if (phase === "warm-publish") return await warmPublishPhase(e, env);
    if (phase === "warm-gc") return await warmGcPhase(e, env);
    if (phase === "warm-copy") {
      const rc = await warmCopyPhase(e.work, env, e.log);
      // What the runner learns about the node: whether its warm store reflinks into this volume (src/data/build/build-state.ts).
      const reflink = rc === 0 && env.AUTOCRAFT_WARM_SOURCE ? probeReflink(join(env.AUTOCRAFT_WARM_SOURCE, "current", "latest.json"), e.work) : null;
      if (reflink !== null) writeFileSync(e.message, JSON.stringify({ reflink }));
      return rc;
    }
  } catch (err) {
    e.log(`${phase} failed: ${(err as Error).message}`);
    return 1;
  }
  e.log("usage: autocraft-server worker pod task|source|upload|disk|mirror-wait|warm-restore|warm-publish|warm-gc|warm-copy");
  return 2;
}
