// Which toolchain image a repo's build tasks, workspaces and fetch pods run in. One decision per repo, made from the root files
// of its default branch's latest head (read by the sync's default-branch poll, src/build/mirror-sources.ts, and stored), with
// the per-repo `toolchain` setting as an operator's override:
//  - rust-toolchain.toml or rust-toolchain names a channel → rust-stable (a nightly channel too: rust-nightly is chosen only by
//    the repo's setting, so the repo keeps its warm builds);
//  - a root Cargo.toml → rust-stable (also when there is a package.json);
//  - a root package.json with a root pnpm-lock.yaml → node-<major>, the major from engines.node, else .nvmrc, else .node-version,
//    else NODE_DEFAULT_MAJOR; a package.json without pnpm-lock.yaml (npm, Yarn) gets no Node build;
//  - nothing of these: no signal.
// A detected Rust toolchain counts only when an enabled environment has an image for it, a Node one falls back to the nearest
// node-* image there is; with no usable image, no signal or no read yet, the repo gets DEFAULT_TOOLCHAIN, which is what every
// repo ran in before toolchains were detected (a Node repo has no build there: no Cargo.toml).
import type { Db } from "../db/index.ts";
import { readConfig, saveSettings } from "../data/control/index.ts";
import { loadRepoToolchains, type StoredToolchain } from "../data/build/index.ts";
import { listEnvs } from "./envs.ts";
import type { BuildEnv } from "../../web/src/api/types.ts";
import { isNodeToolchain, NODE_GATE_SCRIPTS, nodePlan } from "../worker/node.ts";
import { rustPlan } from "../worker/rust.ts";
import type { TaskStep } from "../worker/types.ts";

export const DEFAULT_TOOLCHAIN = "rust-stable";
export const NODE_DEFAULT_MAJOR = 24;
/** The root files the decision reads. */
export const TOOLCHAIN_FILES: readonly string[] = ["rust-toolchain.toml", "rust-toolchain", "Cargo.toml", "package.json", "pnpm-lock.yaml", ".nvmrc", ".node-version"];
/** Files read for their presence only (their text is large and not used). */
export const PRESENCE_FILES: readonly string[] = ["pnpm-lock.yaml"];

export { isNodeToolchain };
export const isRustToolchain = (t: string): boolean => t.startsWith("rust-");

/** The channel a rust-toolchain(.toml) file names: `channel = "…"` (TOML form) or the file's one line (legacy form). */
function rustChannel(text: string): string | null {
  const toml = /^\s*channel\s*=\s*["']([^"']+)["']/m.exec(text);
  if (toml) return toml[1]!.trim();
  if (/^\s*\[/m.test(text)) return null;
  const line = text.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  return line && /^[A-Za-z0-9._-]+$/.test(line) ? line : null;
}

type Version = number; // major * 1e12 + minor * 1e6 + patch
const ver = (a: number, b = 0, c = 0): Version => a * 1e12 + b * 1e6 + c;
const MAJOR_CAP = 99;

/** A partial version `20`, `20.9`, `20.9.1`, `20.x`: its numbers (missing or wildcard ones left out). */
function partial(t: string): number[] | null {
  const m = /^[v=]?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+][0-9A-Za-z.+-]*)?$/.exec(t);
  if (!m) return null;
  const out: number[] = [];
  for (const g of [m[1], m[2], m[3]]) { if (g === undefined || /[xX*]/.test(g)) break; out.push(Number(g)); }
  return out;
}
const floorOf = (p: number[]): Version => ver(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0);
/** The first version past everything `p` matches (20 → 21.0.0, 20.9 → 20.10.0, 20.9.1 → 20.9.2); null for `*`. */
const ceilOf = (p: number[]): Version | null =>
  p.length === 0 ? null : p.length === 1 ? ver(p[0]! + 1) : p.length === 2 ? ver(p[0]!, p[1]! + 1) : ver(p[0]!, p[1]!, p[2]! + 1);

/** The versions one comparator admits, as [lo, hi) (hi null: no upper bound); null when it is not a range we read. */
function comparator(t: string): [Version, Version | null] | null {
  const op = /^(>=|<=|>|<|\^|~>?|=)?\s*(.*)$/.exec(t)!;
  const p = partial(op[2]!);
  if (!p) return null;
  switch (op[1]) {
    case ">=": return [floorOf(p), null];
    case ">": return [ceilOf(p) ?? ver(MAJOR_CAP + 1), null];
    case "<": return [0, floorOf(p)];
    case "<=": return [0, ceilOf(p)];
    case "^": {
      const [a = 0, b, c] = p;
      const hi = a > 0 || p.length === 1 ? ver(a + 1) : b === undefined ? ver(1) : (b > 0 || c === undefined) ? ver(0, b + 1) : ver(0, 0, (c) + 1);
      return [floorOf(p), p.length === 0 ? null : hi];
    }
    case "~": case "~>": return [floorOf(p), p.length === 0 ? null : p.length === 1 ? ver(p[0]! + 1) : ver(p[0]!, p[1]! + 1)];
    default: return [floorOf(p), ceilOf(p)];
  }
}

/** The versions one `||` alternative admits, as [lo, hi); null when unreadable or empty. */
function alternative(alt: string): [Version, Version | null] | null {
  const hy = /^(\S+)\s+-\s+(\S+)$/.exec(alt);
  const toks = hy ? null : alt.split(/\s+/).filter(Boolean).reduce<string[]>((o, t) => { if (/^(>=|<=|>|<|\^|~>?|=)$/.test(t)) o.push(t); else if (o.length && /^(>=|<=|>|<|\^|~>?|=)$/.test(o[o.length - 1]!)) o[o.length - 1] += t; else o.push(t); return o; }, []);
  let lo: Version = 0;
  let hi: Version | null = null;
  const parts: ([Version, Version | null] | null)[] = hy
    ? (() => { const a = partial(hy[1]!); const b = partial(hy[2]!); return [a && b ? [floorOf(a), ceilOf(b)] as [Version, Version | null] : null]; })()
    : toks!.map(comparator);
  if (!parts.length) return null;
  for (const c of parts) {
    if (!c) return null;
    lo = Math.max(lo, c[0]);
    if (c[1] !== null) hi = hi === null ? c[1] : Math.min(hi, c[1]);
  }
  return hi !== null && hi <= lo ? null : [lo, hi];
}

/**
 * The Node major a version spec asks for. Every `||` alternative is read as a semver range (comparators, `^`, `~`, `20.x`,
 * `a - b`); when any admits NODE_DEFAULT_MAJOR that is the answer, else the highest major one admits (an alternative with no
 * upper bound counts as its lower bound's major). `lts/*`, `node` and other words give null.
 */
export function nodeMajor(spec: string): number | null {
  let best: number | null = null;
  for (const alt of spec.trim().split("||")) {
    const r = alternative(alt.trim());
    if (!r) continue;
    const [lo, hi] = r;
    const first = Math.floor(lo / 1e12);
    const last = hi === null ? first : Math.floor((hi - 1) / 1e12);
    if (first <= NODE_DEFAULT_MAJOR && (hi === null ? true : last >= NODE_DEFAULT_MAJOR)) return NODE_DEFAULT_MAJOR;
    best = Math.max(best ?? 0, Math.min(last, MAJOR_CAP));
  }
  return best;
}

/** `scripts`: the gate scripts (NODE_GATE_SCRIPTS) a root package.json defines. */
export type ToolchainRead = { toolchain: string | null; why: string; scripts?: string[] };

function gateScripts(pkg: unknown): string[] {
  const scripts = (pkg as { scripts?: unknown } | null)?.scripts;
  if (!scripts || typeof scripts !== "object") return [];
  return NODE_GATE_SCRIPTS.filter((n) => typeof (scripts as Record<string, unknown>)[n] === "string");
}

/** The toolchain the root files ask for (path → text; an absent file is not in the map). */
export function detectToolchain(files: ReadonlyMap<string, string>): ToolchainRead {
  const pkg = files.get("package.json");
  let parsed: unknown = null;
  try { parsed = pkg === undefined ? null : JSON.parse(pkg); } catch { parsed = null; }
  const scripts = pkg === undefined ? {} : { scripts: gateScripts(parsed) };
  return { ...readFiles(files, pkg, parsed), ...scripts };
}

function readFiles(files: ReadonlyMap<string, string>, pkg: string | undefined, parsed: unknown): ToolchainRead {
  for (const f of ["rust-toolchain.toml", "rust-toolchain"]) {
    const text = files.get(f);
    if (text === undefined) continue;
    const ch = rustChannel(text);
    if (ch) return { toolchain: "rust-stable", why: `${f} names channel ${ch}${ch.startsWith("nightly") ? " (rust-nightly is chosen by the repo's toolchain setting only)" : ""}` };
  }
  if (files.has("Cargo.toml")) return { toolchain: "rust-stable", why: `Cargo.toml at the root${files.has("package.json") ? " (and a package.json)" : ""}` };
  if (pkg === undefined) return { toolchain: null, why: "no Cargo.toml, package.json or rust-toolchain file at the root" };
  if (!files.has("pnpm-lock.yaml")) return { toolchain: null, why: "package.json at the root without a pnpm-lock.yaml (only pnpm repos get a Node build)" };
  const engines = (parsed as { engines?: { node?: unknown } } | null)?.engines?.node;
  const specs: [string, string | undefined][] = [["engines.node", typeof engines === "string" ? engines : undefined], [".nvmrc", files.get(".nvmrc")], [".node-version", files.get(".node-version")]];
  for (const [where, spec] of specs) {
    const major = spec === undefined ? null : nodeMajor(spec);
    if (major !== null) return { toolchain: `node-${major}`, why: `package.json at the root, ${where} ${spec!.trim().slice(0, 40)}` };
  }
  return { toolchain: `node-${NODE_DEFAULT_MAJOR}`, why: "package.json at the root, no Node version named" };
}

/** `setting`: the repo's override; `detected`: the default branch's files; `default`: no usable detection. `scripts`: as read (ToolchainRead). */
export type ToolchainChoice = { toolchain: string; source: "setting" | "detected" | "default"; why: string; scripts: string[] };

/** Of the node-* toolchains in `available`, the one for a Node repo that wants `want`: the default, else the nearest major (the higher on a tie). */
export function nearestNodeToolchain(want: string, available: ReadonlySet<string>): string | null {
  const majors = [...available].filter(isNodeToolchain).map((t) => Number(t.slice(5)));
  if (!majors.length) return null;
  const wanted = Number(want.slice(5));
  if (majors.includes(NODE_DEFAULT_MAJOR)) return `node-${NODE_DEFAULT_MAJOR}`;
  majors.sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted) || b - a);
  return `node-${majors[0]}`;
}

/** The decision from the stored read (null: not read yet), the repo's override (null: none) and the toolchains that have an image. */
export function chooseToolchain(read: Pick<StoredToolchain, "toolchain" | "why" | "scripts"> | null, override: string | null, available: ReadonlySet<string>): ToolchainChoice {
  const scripts = read?.scripts ?? [];
  if (override) return { toolchain: override, source: "setting", why: "the repo's toolchain setting", scripts };
  if (!read) return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: "the default branch's files are not read yet", scripts };
  if (!read.toolchain) return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: read.why, scripts };
  if (read.toolchain === DEFAULT_TOOLCHAIN || available.has(read.toolchain)) return { toolchain: read.toolchain, source: "detected", why: read.why, scripts };
  if (isNodeToolchain(read.toolchain)) {
    const near = nearestNodeToolchain(read.toolchain, available);
    if (near) return { toolchain: near, source: "detected", why: `${read.why}; no ${read.toolchain} image, so ${near}`, scripts };
    return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: `${read.why}, but no build environment has a node-* image, so the repo has no build`, scripts };
  }
  return { toolchain: DEFAULT_TOOLCHAIN, source: "default", why: `${read.why}, but no enabled build environment has a ${read.toolchain} image`, scripts };
}

/** The root file a tree needs for AutoCraft's build and test in `toolchain` (buildTestPlanOf). */
export const buildManifestOf = (toolchain: string): string => (isNodeToolchain(toolchain) ? "pnpm-lock.yaml" : "Cargo.toml");

/** What CI would run for the repo, in its toolchain: the package.json gate scripts for Node, the whole workspace's build and test for Rust. */
export const buildTestPlanOf = (c: Pick<ToolchainChoice, "toolchain" | "scripts">): TaskStep[] =>
  isNodeToolchain(c.toolchain) ? nodePlan(c.scripts) : rustPlan({ cargoArgs: ["--workspace"] });

/**
 * The toolchains an enabled build environment that takes a repo's builds (not a warm writer) has an image for; with `envId`,
 * only that environment's (a workspace or fetch pod looks its image up there).
 */
export async function availableToolchains(db: Db, envId?: string): Promise<Set<string>> {
  return toolchainsOf(await listEnvs(db), envId);
}

/** availableToolchains of environments `envs` (as listEnvs gives them). Pure. */
export function toolchainsOf(envs: readonly BuildEnv[], envId?: string): Set<string> {
  const out = new Set<string>();
  for (const e of envs) {
    if (!e.enabled || e.settings?.warmWriter || (envId !== undefined && e.id !== envId)) continue;
    for (const [t, img] of Object.entries(e.settings?.toolchainImages ?? {})) if (img) out.add(t);
    for (const t of e.capabilities?.toolchains ?? []) out.add(t);
  }
  return out;
}

/** The toolchain of each of `repos`; `available`: the toolchains that have an image (default: those of any environment). */
export async function repoToolchains(db: Db, repos: readonly string[], available?: ReadonlySet<string>): Promise<Map<string, ToolchainChoice>> {
  const names = [...new Set(repos)];
  const out = new Map<string, ToolchainChoice>();
  if (!names.length) return out;
  const reads = await loadRepoToolchains(db, names);
  const cfg = await readConfig(db, names.map((r) => `toolchain:${r}`));
  const have = available ?? await availableToolchains(db);
  for (const r of names) out.set(r, chooseToolchain(reads.get(r) ?? null, cfg.repo(r).toolchain, have));
  return out;
}

/** The toolchain of `repo` (see repoToolchains for `available`). */
export async function repoToolchain(db: Db, repo: string, available?: ReadonlySet<string>): Promise<ToolchainChoice> {
  return (await repoToolchains(db, [repo], available)).get(repo)!;
}

const TOOLCHAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;

/** Sets the repo's toolchain override, or clears it with "auto" (the detected one applies again). Returns the stored value. */
export async function setRepoToolchain(db: Db, repo: string, input: string, by: string): Promise<string | null> {
  const v = input.trim();
  const value = v === "auto" ? null : v;
  if (value !== null && !TOOLCHAIN_NAME.test(value)) throw new Error("a toolchain is a short name such as rust-stable or node-24, or auto");
  if (value !== null) {
    const have = await availableToolchains(db);
    if (!have.has(value)) throw new Error(`no build environment has a ${value} image; available: ${[...have].sort().join(", ") || "none"}`);
  }
  const was = (await readConfig(db, [`toolchain:${repo}`])).repo(repo).toolchain;
  if (value !== was) await saveSettings(db, [{ key: `toolchain:${repo}`, value }], by, { action: "repo-toolchain", target: repo, details: { toolchain: value, was } });
  return value;
}
