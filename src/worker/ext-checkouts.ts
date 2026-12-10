// The instance's CI gate configuration, which the server sends with each build task: the reusable gate workflow a repo's
// CI calls (setting `build_gate_workflow`) and the extra read-only checkouts that gate gives every offline step (setting
// `build_ext_checkouts`). Each checkout names a repo, where its commit comes from (a gate input, or a file at the task's
// base commit), the absolute path it is mounted at, and the env vars that name that dir and say the steps must find it.

/** One extra checkout of the gate, as an operator configures it. */
export type ExtCheckout = {
  /** Repo name, resolved to `owner/name` through the owners the task carries. */
  repo: string;
  /** The gate input holding the commit; a value that is not a full commit id fails the task. */
  refInput?: string;
  /** The file at the task's base commit holding the commit; a missing file or one that is not a commit id means no checkout. */
  refFile?: string;
  /** Where the steps find it, read-only: `/<name>`. */
  mount: string;
  /** Set to `mount` while the checkout is there. */
  dirEnv: string;
  /** Set to "1" while the checkout is there and required. */
  requiredEnv: string;
  /** The gate input that makes the checkout optional when it is "false"; without one it is always required. */
  requiredInput?: string;
};

export type GateConfig = {
  /** `owner/repo/.github/workflows/<file>.yml`, the reusable workflow a repo's CI calls; null: no repo has a gate. */
  workflow: string | null;
  checkouts: ExtCheckout[];
};

export const NO_GATE: GateConfig = { workflow: null, checkouts: [] };

/** One configured checkout's commit for a task (null: the gate gave none) and where it is mounted. Every configured checkout has one, in the configured order. */
export type CheckoutRef = { repo: string; ref: string | null; mount: string };

export const MAX_CHECKOUTS = 8;
const SHA = /^[0-9a-f]{40}$/;
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const INPUT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,9}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A mount is one path segment under `/`. */
export const MOUNT = /^\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Paths a step or its image needs: a checkout mounted there would hide them. */
const SYSTEM_MOUNTS = new Set(["/bin", "/boot", "/cache", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/media", "/mnt", "/opt", "/out", "/proc", "/root", "/run", "/sbin", "/src", "/srv", "/sys", "/target", "/tmp", "/usr", "/var", "/work", "/keys", "/scratch"]);
/** Env names the steps or the toolchain read for themselves. */
const TOOL_ENV = /^(PATH|HOME|CI|USER|SHELL|LANG|TERM|TMPDIR|(CARGO|RUST|RUSTC|RUSTUP|RUSTDOC|LD|GIT|SSH|HTTP|HTTPS|ALL|NO|LC|XDG|SCCACHE|AUTOCRAFT|WGPU|VK|MESA|LP)_.*|RUSTFLAGS|RUSTDOCFLAGS)$/;

export const isMount = (s: string): boolean => MOUNT.test(s) && !SYSTEM_MOUNTS.has(s);

/** The checkouts setting's value, checked; throws with the first problem. */
export function parseExtCheckouts(v: unknown): ExtCheckout[] {
  if (!Array.isArray(v)) throw new Error("the checkouts are a JSON list");
  if (v.length > MAX_CHECKOUTS) throw new Error(`at most ${MAX_CHECKOUTS} checkouts`);
  const out: ExtCheckout[] = [];
  const seen = new Set<string>();
  const once = (kind: string, s: string) => {
    if (seen.has(`${kind}:${s}`)) throw new Error(`${kind} ${s} is named twice`);
    seen.add(`${kind}:${s}`);
  };
  for (const [i, x] of v.entries()) {
    const at = `checkout ${i + 1}`;
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error(`${at} is not an object`);
    const o = x as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => !["repo", "refInput", "refFile", "mount", "dirEnv", "requiredEnv", "requiredInput"].includes(k));
    if (extra.length) throw new Error(`${at}: unknown field ${extra[0]}`);
    const str = (k: string, re: RegExp, what: string, optional = false): string | undefined => {
      const s = o[k];
      if (s === undefined && optional) return undefined;
      if (typeof s !== "string" || !re.test(s)) throw new Error(`${at}: ${k} must be ${what}`);
      return s;
    };
    const repo = str("repo", REPO_NAME, "a repo name (no owner)")!;
    const refInput = str("refInput", INPUT, "a gate input name", true);
    const refFile = str("refFile", FILE, "a relative file path", true);
    if ((refInput === undefined) === (refFile === undefined)) throw new Error(`${at}: give one of refInput and refFile`);
    if (refFile?.split("/").some((p) => p === "." || p === "..")) throw new Error(`${at}: refFile must be a relative file path`);
    const mount = str("mount", MOUNT, "an absolute path of one segment, such as /name")!;
    if (!isMount(mount)) throw new Error(`${at}: mount ${mount} is a system path`);
    const dirEnv = str("dirEnv", ENV, "an upper-case env name")!;
    const requiredEnv = str("requiredEnv", ENV, "an upper-case env name")!;
    for (const e of [dirEnv, requiredEnv]) if (TOOL_ENV.test(e)) throw new Error(`${at}: ${e} is an env name tools read`);
    if (dirEnv === requiredEnv) throw new Error(`${at}: dirEnv and requiredEnv must differ`);
    const requiredInput = str("requiredInput", INPUT, "a gate input name", true);
    once("repo", repo); once("mount", mount); once("env", dirEnv); once("env", requiredEnv);
    out.push({ repo, ...(refInput !== undefined ? { refInput } : { refFile: refFile! }), mount, dirEnv, requiredEnv, ...(requiredInput !== undefined ? { requiredInput } : {}) });
  }
  return out;
}

const WORKFLOW = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/(\.github\/workflows\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}\.ya?ml)$/;

/** `owner/repo/.github/workflows/<file>.yml` split into its parts; null when it is not of that form. */
export function parseGateWorkflow(s: string): { owner: string; repo: string; path: string } | null {
  const m = WORKFLOW.exec(s);
  return m && m[2] !== "." && m[2] !== ".." ? { owner: m[1]!, repo: m[2]!, path: m[3]! } : null;
}

/** The task's gate configuration, checked: anything malformed counts as absent, as from a server that sends none. */
export function gateConfigOf(v: unknown): GateConfig {
  if (!v || typeof v !== "object" || Array.isArray(v)) return NO_GATE;
  const o = v as Record<string, unknown>;
  const workflow = typeof o.workflow === "string" && parseGateWorkflow(o.workflow) ? o.workflow : null;
  let checkouts: ExtCheckout[] = [];
  try { checkouts = parseExtCheckouts(o.checkouts ?? []); } catch { checkouts = []; }
  return { workflow, checkouts };
}

/** Env names a gate may not set: each checkout's env names, and every name sharing their prefix up to the last `_`. */
export function reservedEnv(checkouts: readonly ExtCheckout[]): (name: string) => boolean {
  const prefixes = checkouts.flatMap((c) => [c.dirEnv, c.requiredEnv]).map((n) => (n.includes("_") ? n.slice(0, n.lastIndexOf("_") + 1) : n));
  const names = new Set(checkouts.flatMap((c) => [c.dirEnv, c.requiredEnv]));
  return (name) => names.has(name) || prefixes.some((p) => p.endsWith("_") && name.startsWith(p));
}

/** No checkout commits: one entry per configured checkout, each with no commit. */
export const noCheckouts = (checkouts: readonly ExtCheckout[]): CheckoutRef[] => checkouts.map((c) => ({ repo: c.repo, ref: null, mount: c.mount }));

const LEGACY_FIELD = /^([a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+)(Ref|Rev)$/;

/**
 * The checkouts of a record (a source pod's report, a workspace's gate, a task's environment): its `checkouts`, or for one
 * written before they were configured, its `<camelName>Ref` / `<camelName>Rev` commit fields in their order, each naming
 * the repo `<kebab-name>` mounted at `/<kebab-name>`. Undefined when a field is malformed.
 */
export function checkoutsOf(o: Record<string, unknown>): CheckoutRef[] | undefined {
  if (o.checkouts !== undefined) {
    const v = o.checkouts;
    if (!Array.isArray(v) || v.length > MAX_CHECKOUTS) return undefined;
    const out: CheckoutRef[] = [];
    for (const x of v as Record<string, unknown>[]) {
      if (!x || typeof x !== "object" || typeof x.repo !== "string" || !REPO_NAME.test(x.repo)) return undefined;
      const ref = x.ref === null || x.ref === undefined ? null : typeof x.ref === "string" && SHA.test(x.ref) ? x.ref : undefined;
      const mount = x.mount === undefined ? `/${x.repo}` : typeof x.mount === "string" && isMount(x.mount) ? x.mount : undefined;
      if (ref === undefined || mount === undefined) return undefined;
      out.push({ repo: x.repo, ref, mount });
    }
    return out;
  }
  const out: CheckoutRef[] = [];
  for (const [k, x] of Object.entries(o)) {
    const m = LEGACY_FIELD.exec(k);
    if (!m) continue;
    if (x !== null && x !== undefined && (typeof x !== "string" || !SHA.test(x))) return undefined;
    const repo = m[1]!.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    out.push({ repo, ref: (x as string | null | undefined) ?? null, mount: `/${repo}` });
  }
  return out;
}
