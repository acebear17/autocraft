// Paths no automated change writes to: unsafe paths, build scripts and the trust paths (src/core/trust-paths.ts). Pure, no
// Node imports: the gate (src/task/gate.ts) and the dashboard build read it.
import { isTrustPath } from "../core/trust-paths.ts";
import { joinPath, packageBuild } from "../core/cargo-manifest.ts";

/** Paths a fix may touch: relative, inside the repo, no `..`, not under .git. */
export function safePath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\0") || p.startsWith("-")) return false;
  return p.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git");
}

/**
 * Files no model patch of any lane writes to: build scripts, CI workflows, cargo and tool configuration, files that
 * run on a contributor's or CI machine, files that instruct coding agents, git metadata files and unsafe paths.
 * Every model-patch lane (fix-up, CI fix, issue fix, operator fix-up, conflict resolution) refuses these.
 */
export function trustPath(path: string, scripts: BuildScripts = null): boolean {
  return !safePath(path) || isBuildScript(path, scripts) || isTrustPath(path);
}

/**
 * The build scripts of a checkout (paths Cargo runs at build time), or null when the checkout is unknown. With null every
 * file named `build.rs` counts as a build script.
 */
export type BuildScripts = ReadonlySet<string> | null;

export function isBuildScript(path: string, scripts: BuildScripts): boolean {
  if (scripts === null) return path.toLowerCase() === "build.rs" || path.toLowerCase().endsWith("/build.rs");
  return scripts.has(path);
}

/**
 * The build scripts Cargo runs in a checkout, from its file list and a reader of file contents: for every Cargo.toml with a
 * package, the path its `build` key names, `build.rs` beside it when the key is absent, nothing for `build = false`. A
 * manifest that does not parse, or whose `build` value is unclear, makes every Rust file of its crate outside `src/` a build script.
 */
export function buildScripts(files: string[], read: (path: string) => string | null): Set<string> {
  const out = new Set<string>();
  for (const f of files) {
    if (f !== "Cargo.toml" && !f.endsWith("/Cargo.toml")) continue;
    const toml = read(f);
    if (toml === null) continue;
    const b = packageBuild(toml);
    if (b === null || b === false) continue;
    const dir = f.slice(0, -"Cargo.toml".length).replace(/\/$/, "");
    if (b === "unreadable") {
      const pre = dir ? `${dir}/` : "";
      for (const g of files) if (g.startsWith(pre) && g.endsWith(".rs") && !g.startsWith(`${pre}src/`)) out.add(g);
      continue;
    }
    const p = joinPath(dir, b ?? "build.rs");
    if (p !== null) out.add(p);
  }
  return out;
}

/** The build scripts at commit `sha` of a bare repository; null when it can't be read (callers then refuse every build.rs). */
// A structural type, not Git itself: this file is part of the web build, which must not pull in the git module graph.
export type TreeReader = {
  git(args: string[]): Promise<{ code: number | null; stdout: string }>;
  file(sha: string, path: string): Promise<{ ok: true; content: string } | { ok: false }>;
};

export async function buildScriptsAt(git: TreeReader, sha: string): Promise<BuildScripts> {
  const ls = await git.git(["ls-tree", "-r", "--name-only", sha]);
  if (ls.code !== 0) return null;
  const files = ls.stdout.split("\n").filter(Boolean);
  const tomls = files.filter((f) => f === "Cargo.toml" || f.endsWith("/Cargo.toml"));
  const text = new Map<string, string>();
  for (const f of tomls) {
    const r = await git.file(sha, f);
    if (r.ok) text.set(f, r.content);
    else return null;
  }
  return buildScripts(files, (p) => text.get(p) ?? null);
}

/** Licence, copyright, notice and ownership files (`LICENSE-MIT`, `COPYING.LESSER`, `NOTICE`, `AUTHORS`, `CODEOWNERS`): no automated change edits them. */
const LICENCE_OR_OWNERSHIP = /^(licen[cs]e|copying|copyright|notice|patents|authors|contributors|maintainers|owners|codeowners)([-._][^/]*)?$/i;

export const isLicenceOrOwnership = (path: string): boolean => LICENCE_OR_OWNERSHIP.test(path.split("/").pop() ?? "");
