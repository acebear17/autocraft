import { createHash } from "node:crypto";
import { noCheckouts, parseGateWorkflow, reservedEnv, type CheckoutRef, type ExtCheckout, type GateConfig } from "./ext-checkouts.ts";
// The CI gate of a repo, read from its default branch so a task's environment matches upstream CI
// on Linux: apt packages, the configured extra checkouts (ext-checkouts.ts), and the gate's extra env.
// The inputs come from the workflow at the task's BASE commit, never from the PR being tested:
// a PR must not be able to choose packages or env. YAML is read by a small line scanner that
// handles only what the gate call and the gate workflow use (nested maps, quoted and plain scalars,
// block scalars); there is no YAML dependency.

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** `uses:` of a job that calls `workflow` (`owner/repo/path`), with the ref as group 1. */
const usesOf = (workflow: string): RegExp => new RegExp(`^${escapeRe(workflow)}@([A-Za-z0-9._/-]+)$`);
const PACKAGE = /^[a-z0-9][a-z0-9+.-]{0,99}$/;
const SHA = /^[0-9a-f]{40}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const CACHE_VERSION = /^[A-Za-z0-9._-]{1,40}$/;
/**
 * Env names a gate may set besides the repo's own switches (names that start with the repo's name, such as
 * `PDFCRAFT_ORACLES_REQUIRED`): output, retry and cargo profile settings. Nothing that selects a program, a
 * compiler or linker flag, a credential, a registry or a proxy (git, ssh, cargo config, rustc, linker) is allowed.
 */
const SHARED_ENV = /^(CARGO_TERM_COLOR|CARGO_TERM_VERBOSE|CARGO_INCREMENTAL|CARGO_NET_RETRY|RUST_BACKTRACE|RUST_LIB_BACKTRACE|RUST_LOG|RUST_MIN_STACK|RUST_TEST_THREADS|CARGO_PROFILE_(DEV|TEST|RELEASE|BENCH)_(DEBUG|OPT_LEVEL|DEBUG_ASSERTIONS|OVERFLOW_CHECKS|CODEGEN_UNITS|INCREMENTAL|STRIP|SPLIT_DEBUGINFO))$/;
/** Repo names whose prefix would reach a tool's own variables; such a repo gets no prefix rule. */
const TOOL_PREFIX = /^(GIT|SSH|CARGO|RUST|RUSTC|RUSTUP|RUSTDOC|RUSTFLAGS|LD|HTTP|HTTPS|ALL|NO|CC|CXX|AR|PKG|CMAKE|CRAFT|CI|HOME|PATH|TMP|XDG|LC|LANG|SHELL|BASH|ENV|PYTHON|NODE|NPM|PERL)$/;
/** The values cargo accepts for `profile.dev.debug`. */
const DEV_DEBUG = /^(0|1|2|true|false|none|line-directives-only|line-tables-only|limited|full)$/;

/** Whether a gate env line named `name` is kept for `repo`. */
export function gateEnvAllowed(repo: string, name: string, reserved: (name: string) => boolean = () => false): boolean {
  if (SHARED_ENV.test(name)) return true;
  if (reserved(name)) return false;
  const prefix = repo.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return prefix.length >= 3 && !TOOL_PREFIX.test(prefix) && name.startsWith(`${prefix}_`) && /^[A-Z0-9_]+$/.test(name);
}
export const MAX_PACKAGES = 100;
export const MAX_WARM_COMMAND = 2000;
const MAX_YAML_BYTES = 256 * 1024;

type Entry = { value: string; body: number };

const isSkippable = (l: string) => l.trim() === "" || l.trim().startsWith("#");
const indentOf = (l: string) => l.length - l.trimStart().length;

function unquote(raw: string): string {
  const s = raw.trim();
  const q = s[0];
  if ((q === '"' || q === "'") && s.length >= 2) {
    const end = s.lastIndexOf(q);
    if (end > 0) return s.slice(1, end);
  }
  return s.replace(/\s+#.*$/, "");
}

/** The mapping whose first key is at or after line `start`: key to scalar value and the index of the line after the key. */
function block(ls: string[], start: number): Map<string, Entry> {
  const out = new Map<string, Entry>();
  let i = start;
  while (i < ls.length && isSkippable(ls[i]!)) i++;
  if (i >= ls.length) return out;
  const indent = indentOf(ls[i]!);
  for (; i < ls.length; i++) {
    const l = ls[i]!;
    if (isSkippable(l)) continue;
    const ind = indentOf(l);
    if (ind < indent) break;
    if (ind > indent) continue;
    const m = /^["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?:(?:\s+(.*))?$/.exec(l.trim());
    if (!m) continue;
    const rest = (m[2] ?? "").trim();
    const scalar = /^([>|])[+-]?\d*(\s+#.*)?$/.exec(rest);
    if (scalar) {
      const parts: string[] = [];
      let j = i + 1;
      let bodyIndent = -1;
      for (; j < ls.length; j++) {
        if (ls[j]!.trim() === "") { parts.push(""); continue; }
        if (indentOf(ls[j]!) <= indent) break;
        if (bodyIndent < 0) bodyIndent = indentOf(ls[j]!);
        parts.push(ls[j]!.slice(bodyIndent));
      }
      while (parts.length && parts[parts.length - 1] === "") parts.pop();
      out.set(m[1]!, { value: parts.join(scalar[1] === ">" ? " " : "\n"), body: j });
      i = j - 1;
    } else {
      out.set(m[1]!, { value: unquote(rest), body: i + 1 });
    }
  }
  return out;
}

const linesOf = (yml: string): string[] => yml.replace(/\r/g, "").split("\n");

export type GateCall = { ref: string; with: Record<string, string> };

/** The first job of a workflow that calls the gate `workflow` (`owner/repo/path`), with its `with:` inputs; null when none does. */
export function parseGateCall(ciYml: string, workflow: string): GateCall | null {
  const uses = usesOf(workflow);
  const ls = linesOf(ciYml);
  const jobs = block(ls, 0).get("jobs");
  if (!jobs) return null;
  for (const job of block(ls, jobs.body).values()) {
    const fields = block(ls, job.body);
    const m = uses.exec(fields.get("uses")?.value ?? "");
    if (!m || m[1]!.split("/").includes("..")) continue;
    const w = fields.get("with");
    const inputs: Record<string, string> = {};
    if (w) for (const [k, e] of block(ls, w.body)) inputs[k] = e.value;
    return { ref: m[1]!, with: inputs };
  }
  return null;
}

/** The `default:` of each input declared under `on.workflow_call.inputs` in the gate workflow. */
export function parseGateDefaults(gateYml: string): Record<string, string> {
  const ls = linesOf(gateYml);
  const on = block(ls, 0).get("on");
  const call = on && block(ls, on.body).get("workflow_call");
  const inputs = call && block(ls, call.body).get("inputs");
  const out: Record<string, string> = {};
  if (!inputs) return out;
  for (const [name, e] of block(ls, inputs.body)) {
    const d = block(ls, e.body).get("default");
    if (d) out[name] = d.value;
  }
  return out;
}

/** A configured checkout as the gate sets it: its commit (null: none) and whether the steps must find it. */
export type GateCheckout = { entry: ExtCheckout; ref: string | null; required: boolean };

export type GateEnv = {
  /** Ref of the gate workflow's repo the repo's CI calls. */
  gateRef: string;
  /** sha256 of the gate workflow read at that ref, for the task log (the ref may be a branch). */
  gateSha256?: string;
  /** Sorted, de-duplicated Debian package names. */
  packages: string[];
  /** One per configured checkout, in the configured order. A checkout whose commit is in a file at the base commit has a null ref until resolveGate reads it. */
  checkouts: GateCheckout[];
  /** The gate's extra env for Linux (`env`, `linux-env`, `dev-debug`, `dev-strip`), only the names `gateEnvAllowed` keeps. */
  env: Record<string, string>;
  /** The gate's `cache-version`, which names its sccache store (`sccache/<version>`); null when it is not a plain name. */
  cacheVersion: string | null;
  /** The gate's `warm-command` (a bash command that builds what the gate builds); null when it is empty or too long. Only the warm producer runs it. */
  warmCommand: string | null;
  /** Env lines that were left out, for the task log. */
  dropped: string[];
};

/** Combines the call's inputs with the gate workflow's defaults for `repo`. Throws on a malformed package name or checkout input ref. */
export function gateEnv(call: GateCall, defaults: Record<string, string>, repo: string, checkouts: readonly ExtCheckout[] = []): GateEnv {
  const input = (k: string): string => call.with[k] ?? defaults[k] ?? "";
  const packages = [...new Set(input("packages").split(/\s+/).filter(Boolean))].sort();
  if (packages.length > MAX_PACKAGES) throw new Error(`gate lists ${packages.length} packages (limit ${MAX_PACKAGES})`);
  for (const p of packages) if (!PACKAGE.test(p)) throw new Error(`gate package name is not valid: ${p.slice(0, 60)}`);
  const gateCheckouts = checkouts.map((entry): GateCheckout => {
    const ref = entry.refInput === undefined ? "" : input(entry.refInput).trim();
    if (ref && !SHA.test(ref)) throw new Error(`gate ${entry.refInput} is not a full commit id`);
    return { entry, ref: ref || null, required: entry.requiredInput === undefined || input(entry.requiredInput).trim() !== "false" };
  });
  const reserved = reservedEnv(checkouts);
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  const debug = input("dev-debug").trim();
  if (debug && DEV_DEBUG.test(debug)) env.CARGO_PROFILE_DEV_DEBUG = debug;
  else if (debug) dropped.push("CARGO_PROFILE_DEV_DEBUG");
  if (input("dev-strip").trim() === "true") Object.assign(env, { CARGO_PROFILE_TEST_DEBUG: "0", CARGO_PROFILE_TEST_STRIP: "symbols" });
  for (const line of `${input("env")}\n${input("linux-env")}`.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const eq = t.indexOf("=");
    const name = eq > 0 ? t.slice(0, eq) : "";
    const value = t.slice(eq + 1);
    if (!ENV_NAME.test(name) || !gateEnvAllowed(repo, name, reserved) || value.includes("${{") || value.length > 1000 || value.includes("\0")) {
      dropped.push(name.slice(0, 60) || "(malformed line)");
      continue;
    }
    env[name] = value;
  }
  const cacheVersion = input("cache-version").trim();
  const warm = input("warm-command").trim();
  if (warm.length > MAX_WARM_COMMAND || warm.includes("\0")) dropped.push("warm-command");
  return {
    gateRef: call.ref, packages, checkouts: gateCheckouts, env, dropped,
    cacheVersion: CACHE_VERSION.test(cacheVersion) ? cacheVersion : null,
    warmCommand: warm && warm.length <= MAX_WARM_COMMAND && !warm.includes("\0") ? warm : null,
  };
}

const RAW = "https://raw.githubusercontent.com";

async function getText(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url.replace(RAW, "")}: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_YAML_BYTES) throw new Error(`${url.replace(RAW, "")}: file is too large`);
  return text;
}

/**
 * The gate environment of `repo` at `sha` (the task's base commit), with every configured checkout's commit, or null when no
 * gate workflow is configured, the repo has no `.github/workflows/ci.yml` or it does not call the gate. A network or HTTP
 * error throws, so a task never runs in a stock environment by accident.
 */
export async function resolveGate(repo: string, sha: string, slugOf: (repo: string) => string, config: GateConfig, fetchImpl: typeof fetch = fetch): Promise<GateEnv | null> {
  const workflow = config.workflow === null ? null : parseGateWorkflow(config.workflow);
  if (!workflow || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) || !SHA.test(sha)) return null;
  const ci = await getText(`${RAW}/${slugOf(repo)}/${sha}/.github/workflows/ci.yml`, fetchImpl);
  const call = ci === null ? null : parseGateCall(ci, config.workflow!);
  if (!call) return null;
  const gate = await getText(`${RAW}/${workflow.owner}/${workflow.repo}/${call.ref}/${workflow.path}`, fetchImpl);
  if (gate === null) throw new Error(`the gate workflow ${workflow.owner}/${workflow.repo}/${workflow.path} was not found at ${call.ref}`);
  const g = gateEnv(call, parseGateDefaults(gate), repo, config.checkouts);
  // A commit named in a file comes from the base commit, so a PR cannot make the host download a commit of its choosing.
  for (const c of g.checkouts) if (c.entry.refFile !== undefined) c.ref = await resolveRefFile(repo, sha, c.entry.refFile, slugOf, fetchImpl);
  return { ...g, gateSha256: createHash("sha256").update(gate).digest("hex") };
}

/** The commit in `file` at `sha` (the task's base commit), or null when the repo has no such file or it is not one commit id. */
export async function resolveRefFile(repo: string, sha: string, file: string, slugOf: (repo: string) => string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || !SHA.test(sha)) return null;
  const text = await getText(`${RAW}/${slugOf(repo)}/${sha}/${file}`, fetchImpl);
  const rev = text === null ? "" : text.replace(/\s+/g, "");
  return SHA.test(rev) ? rev : null;
}

/** The commits of a gate's checkouts, for reports and the warm env hash; with no gate, every configured checkout without one. */
export const checkoutRefs = (gate: GateEnv | null, checkouts: readonly ExtCheckout[]): CheckoutRef[] =>
  gate ? gate.checkouts.map((c) => ({ repo: c.entry.repo, ref: c.ref, mount: c.entry.mount })) : noCheckouts(checkouts);

/** The task log's words for the checkouts: `name commit` each, or "no extra checkouts". */
export const checkoutsLine = (refs: readonly CheckoutRef[]): string => refs.map((c) => `${c.repo} ${c.ref?.slice(0, 12) ?? "none"}`).join(", ") || "no extra checkouts";

export const isCommitId = (s: string): boolean => SHA.test(s);
