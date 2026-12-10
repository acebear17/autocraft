// The Cargo reader: git dependencies on GitHub from the root Cargo.toml (dependencies of every kind and target,
// [workspace.dependencies], [patch]) and Cargo.lock (every git package the build resolved, members' manifests included). The
// merge train's repin also reads members' manifests themselves (cargoTreePins) and moves or blanks their pins.
// Only the TOML that dependency tables use is read: table headers, `key = "string"` and one-line inline tables.
import { normalizeRepo } from "../cratemirror/git.ts";
import type { DepPin, DepReader } from "./reader.ts";

const DEP_TABLES = new Set(["dependencies", "dev-dependencies", "build-dependencies"]);
const PIN_KEYS = ["git", "rev", "branch", "tag", "package"] as const;
type Fields = Partial<Record<(typeof PIN_KEYS)[number], string>>;

/** The line without a trailing comment (a `#` outside a string). */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\" && quote === "\"") i++;
      else if (c === quote) quote = null;
    } else if (c === "\"" || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

/** A table header's dotted key, its quoted parts unquoted: `target.'cfg(unix)'.dependencies` → three parts. */
function headerParts(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

/** The pin fields of an inline table or a run of `key = "value"` lines. */
function fieldsOf(text: string): Fields {
  const out: Fields = {};
  for (const m of text.matchAll(/(?:^|[{,\s])(git|rev|branch|tag|package)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g)) out[m[1] as keyof Fields] = m[2] ?? m[3] ?? "";
  return out;
}

const repoOfUrl = (url: string): string | null => {
  const m = /^(?:git\+)?https:\/\/github\.com\/([^?#\s]+)/i.exec(url.trim());
  return m ? normalizeRepo(m[1]!) ?? null : null;
};

const howOf = (f: Fields): Pick<DepPin, "how" | "ref"> =>
  f.rev !== undefined ? { how: "rev", ref: f.rev } : f.branch !== undefined ? { how: "branch", ref: f.branch } : f.tag !== undefined ? { how: "tag", ref: f.tag } : { how: "default", ref: null };

type Found = { repo: string; how: DepPin["how"]; ref: string | null; crate: string; patch: boolean };

/**
 * Where a header's parts name a dependency table (or, one part on, a crate's table in it): first, after `workspace` or after
 * `target.X`; -1 for any other table, such as a `dependencies` table in package or workspace metadata.
 */
function depTableAt(parts: readonly string[]): number {
  const at = parts[0] === "workspace" ? 1 : parts[0] === "target" ? 2 : 0;
  return DEP_TABLES.has(parts[at] ?? "") && parts.length <= at + 2 ? at : -1;
}

/** The GitHub git dependencies a Cargo.toml declares, with the crate name each is known by. */
export function manifestPins(text: string): Found[] {
  const out: Found[] = [];
  // The table a `[dependencies.foo]`-style header opened: its keys are read until the next header.
  let section: { kind: "deps" | "patch"; crate: string | null } | null = null;
  let open: { crate: string; patch: boolean; text: string } | null = null;
  const close = (): void => {
    if (!open) return;
    const f = fieldsOf(open.text);
    const repo = f.git ? repoOfUrl(f.git) : null;
    if (repo) out.push({ repo, ...howOf(f), crate: f.package ?? open.crate, patch: open.patch });
    open = null;
  };
  for (const raw of text.split("\n")) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      close();
      const parts = headerParts(header[1]!);
      const depAt = depTableAt(parts);
      // [dependencies], [target.X.dependencies], [workspace.dependencies]; one part more names a crate's own table.
      if (depAt >= 0) section = { kind: "deps", crate: parts[depAt + 1] ?? null };
      else if (parts[0] === "patch" && parts.length >= 2 && parts.length <= 3) section = { kind: "patch", crate: parts[2] ?? null };
      else section = null;
      if (section?.crate) open = { crate: section.crate, patch: section.kind === "patch", text: "" };
      continue;
    }
    if (!section) continue;
    if (open) { open.text += ` ${line}`; continue; }
    const entry = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(\{.*\})\s*$/.exec(line);
    if (!entry) continue;
    const crate = entry[1]!.replace(/^["']|["']$/g, "");
    const f = fieldsOf(entry[2]!);
    const repo = f.git ? repoOfUrl(f.git) : null;
    if (repo) out.push({ repo, ...howOf(f), crate: f.package ?? crate, patch: section.kind === "patch" });
  }
  close();
  return out;
}

/** The GitHub git packages a Cargo.lock resolved: `source = "git+https://github.com/o/r?rev=x#<commit>"`. */
export function lockPins(text: string): (Found & { commit: string })[] {
  const out: (Found & { commit: string })[] = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
    const source = /^source\s*=\s*"git\+(https:\/\/github\.com\/[^"]+)"/m.exec(block)?.[1];
    if (!name || !source) continue;
    const m = /^https:\/\/github\.com\/([^?#]+)(?:\?([^#]*))?#([0-9a-f]{7,64})$/i.exec(source);
    const repo = m ? normalizeRepo(m[1]!) : undefined;
    if (!m || !repo) continue;
    const q = new URLSearchParams(m[2] ?? "");
    const f: Fields = {};
    for (const k of ["rev", "branch", "tag"] as const) { const v = q.get(k); if (v !== null) f[k] = v; }
    out.push({ repo, ...howOf(f), crate: name, patch: false, commit: m[3]!.toLowerCase() });
  }
  return out;
}

/** The root manifest's pins, each with the commit the lockfile resolved it to, and the lockfile's other git packages. */
export function cargoPins(manifest: string | undefined, lock: string | undefined): DepPin[] {
  return cargoTreePins(manifest === undefined ? [] : [manifest], lock);
}

/** The pins of several manifests of one tree (the root's and members'), each with the commit the lockfile resolved it to, and the lockfile's other git packages. */
export function cargoTreePins(manifests: readonly string[], lock: string | undefined): DepPin[] {
  const byKey = new Map<string, DepPin>();
  const keyOf = (f: { repo: string; how: string; ref: string | null }): string => `${f.repo}\n${f.how}\n${f.ref ?? ""}`;
  const add = (f: Found, commit: string | null): void => {
    const k = keyOf(f);
    const p = byKey.get(k) ?? byKey.set(k, { repo: f.repo, how: f.how, ref: f.ref, commit: null, crates: [], patch: false }).get(k)!;
    if (!p.crates.includes(f.crate)) p.crates.push(f.crate);
    if (f.patch) {
      p.patch = true;
      if (!p.patched?.includes(f.crate)) (p.patched ??= []).push(f.crate);
    }
    if (commit && !p.commit) p.commit = commit;
  };
  for (const manifest of manifests) for (const f of manifestPins(manifest)) add(f, null);
  for (const f of lockPins(lock ?? "")) add(f, f.commit);
  for (const p of byKey.values()) { p.crates.sort(); p.patched?.sort(); }
  return [...byKey.values()];
}

/**
 * `text` (a Cargo.toml) with the `rev` of every git dependency on `slug` set to `commit`: dependencies of every kind and target,
 * [workspace.dependencies] and [patch], in one-line inline tables and in crate tables. A source on `slug` by branch, tag or the
 * default branch stays as it is. The rest of the text is kept byte for byte.
 */
export function setCargoRev(text: string, slug: string, commit: string): string {
  const want = slug.toLowerCase();
  return rewriteRevs(text, (repo) => (repo === want ? commit : null));
}

/**
 * `text` (a Cargo.toml) with the `rev` of every GitHub git dependency that setCargoRev moves set to `_`; a `rev` anywhere else
 * (another table, a source not on GitHub) is kept. Only the inside of lines changes: the blanked text has the same lines.
 */
export function blankCargoRevs(text: string): string {
  return rewriteRevs(text, () => "_");
}

/**
 * `text` with the `rev` of every GitHub git dependency in dependency tables of every kind and target, [workspace.dependencies]
 * and [patch] set to `pick(repo)` (`owner/name`, lower case), or kept where it gives null. Only `rev` values change, each within
 * its line; the rest of the text is kept byte for byte.
 */
function rewriteRevs(text: string, pick: (repo: string) => string | null): string {
  const lines = text.split("\n");
  const setRev = (line: string, to: string): string => line.replace(/(^|[{,\s])(rev\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*')/, (_m, pre: string, key: string) => `${pre}${key}"${to}"`);
  const target = (f: Fields): string | null => {
    const repo = f.git && f.rev !== undefined ? repoOfUrl(f.git) : null;
    return repo ? pick(repo) : null;
  };
  // A crate table (`[dependencies.foo]`, `[patch.x.foo]`) is read whole before its `rev` line is set: `git` may come after it.
  let table: number[] | null = null;
  const closeTable = (): void => {
    if (!table) return;
    const to = target(fieldsOf(table.map((i) => stripComment(lines[i]!)).join(" ")));
    if (to !== null) {
      for (const i of table) if (/^\s*rev\s*=/.test(stripComment(lines[i]!))) lines[i] = setRev(lines[i]!, to);
    }
    table = null;
  };
  let inDeps = false;
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]!).trim();
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      closeTable();
      const parts = headerParts(header[1]!);
      const depAt = depTableAt(parts);
      const deps = depAt >= 0;
      const patch = parts[0] === "patch" && parts.length >= 2 && parts.length <= 3;
      const crate = deps ? parts[depAt + 1] : patch ? parts[2] : undefined;
      inDeps = (deps || patch) && !crate;
      if (crate) table = [];
      continue;
    }
    if (table) { table.push(i); continue; }
    if (!inDeps) continue;
    const entry = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(\{.*\})\s*$/.exec(line);
    if (!entry) continue;
    const to = target(fieldsOf(entry[2]!));
    if (to !== null) lines[i] = setRev(lines[i]!, to);
  }
  closeTable();
  return lines.join("\n");
}

const isManifest = (path: string): boolean => path === "Cargo.toml" || path.endsWith("/Cargo.toml");

export const cargoReader: DepReader = {
  ecosystem: "cargo",
  files: ["Cargo.toml", "Cargo.lock"],
  read(files) {
    const manifest = files.get("Cargo.toml"), lock = files.get("Cargo.lock");
    if (manifest === undefined && lock === undefined) return null;
    return cargoPins(manifest, lock);
  },
  repin: {
    lock: "Cargo.lock",
    manifest: isManifest,
    pins: (files) => cargoTreePins([...files].filter(([path]) => isManifest(path)).map(([, text]) => text), files.get("Cargo.lock")),
    setPin: setCargoRev,
    // Only the moved packages are updated; cargo adds what the new commit brings with them. With none named (every moved crate
    // comes through [patch]), `--workspace` re-resolves the moved sources without updating every other package.
    lockCommand: (names) => (names.length ? ["cargo", "update", ...[...new Set(names)].sort().flatMap((n) => ["-p", n])] : ["cargo", "update", "--workspace"]),
  },
};
