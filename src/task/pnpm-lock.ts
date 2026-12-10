// The direct dependencies a pnpm-lock.yaml records for each importer (the root package and each workspace package), read
// line by line: the gate's dependency step (src/task/gate.ts) compares them between the base and the commit. Pure.

/**
 * A direct dependency of one importer: `version` as the lockfile resolves it (`1.2.3`, `1.2.3(peer@1.0.0)`, `link:../x`);
 * `optional` when it is in the importer's optionalDependencies.
 */
export type LockedDependency = { importer: string; name: string; version: string; optional: boolean };
/** A direct dependency the change adds or resolves to another version (`kept`, `version` without its peer suffix), or removes. */
export type NpmDependencyChange = { importer: string; name: string; kept: boolean; version: string | null; optional: boolean };

const GROUPS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const KEY = /^( *)(?:'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)"|([^\s'"#][^:]*?)):(?:\s+(.*?))?\s*$/;
const unquote = (v: string): string => v.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");

/**
 * The importers' direct dependencies, by `importer\0name`; null when the text is not a pnpm lockfile (no lockfileVersion). A
 * lockfile with an `importers` map (lockfile v6 workspaces and every v9 lockfile) and one with the root's groups at the top
 * level (v5 and v6 single packages, `name: version` or `name: {specifier, version}`) both read.
 */
export function lockedDependencies(yaml: string): Map<string, LockedDependency> | null {
  const lines = yaml.replace(/^﻿/, "").replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => /^lockfileVersion:/.test(l))) return null;
  const out = new Map<string, LockedDependency>();
  let top = "", importer: string | null = null, importerIndent = -1, group = false, groupName = "", groupIndent = -1, dep: LockedDependency | null = null, depIndent = -1;
  for (const l of lines) {
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    const m = KEY.exec(l);
    if (!m) continue;
    const indent = m[1]!.length, key = m[2]?.replace(/''/g, "'") ?? m[3] ?? m[4]!, value = m[5] ?? "";
    if (indent === 0) {
      top = key;
      importer = top === "importers" ? null : GROUPS.has(top) ? "." : null;
      importerIndent = -1;
      group = GROUPS.has(top);
      groupName = top;
      groupIndent = group ? 0 : -1;
      dep = null;
      continue;
    }
    if (top !== "importers" && !GROUPS.has(top)) continue;
    if (dep && indent > depIndent) {
      if (key === "version") dep.version = unquote(value);
      continue;
    }
    dep = null;
    if (top === "importers" && (importerIndent < 0 || indent <= importerIndent)) {
      importer = key;
      importerIndent = indent;
      group = false;
      groupIndent = -1;
      continue;
    }
    if (importer === null) continue;
    if (groupIndent < 0 || indent <= groupIndent) {
      group = GROUPS.has(key);
      groupName = key;
      groupIndent = indent;
      continue;
    }
    if (!group) continue;
    const d: LockedDependency = { importer, name: key, version: value && !value.startsWith("{") ? unquote(value) : "", optional: groupName === "optionalDependencies" };
    const inline = /\bversion:\s*([^,}]+)/.exec(value);
    if (inline) d.version = unquote(inline[1]!.trim());
    out.set(`${importer}\0${key}`, d);
    dep = d;
    depIndent = indent;
  }
  return out;
}

/** A resolved version without its peer suffix: `1.2.3(react@18.0.0)` is 1.2.3, whichever peers it resolved against. */
const ownVersion = (v: string): string => v.replace(/\(.*$/, "");

/**
 * The direct dependencies that differ between the two sides (null: no such file); null when a side is not a pnpm lockfile.
 * A change of only the peer suffix is no change of the dependency.
 */
export function npmDependencyChanges(before: string | null, after: string | null): NpmDependencyChange[] | null {
  const was = before === null ? new Map<string, LockedDependency>() : lockedDependencies(before);
  const now = after === null ? new Map<string, LockedDependency>() : lockedDependencies(after);
  if (!was || !now) return null;
  const out: NpmDependencyChange[] = [];
  for (const [k, d] of now) {
    const w = was.get(k);
    if (w === undefined || ownVersion(w.version) !== ownVersion(d.version)) out.push({ importer: d.importer, name: d.name, kept: true, version: ownVersion(d.version), optional: d.optional });
  }
  for (const [k, d] of was) if (!now.has(k)) out.push({ importer: d.importer, name: d.name, kept: false, version: null, optional: d.optional });
  return out;
}

/** pnpm-workspace.yaml settings a change may make freely, as it may change package.json's dependencies. */
export const PNPM_WORKSPACE_FREE_KEYS: ReadonlySet<string> = new Set(["catalog", "catalogs", "allowBuilds", "onlyBuiltDependencies", "packages"]);
const TOP_KEY = /^(?:'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)"|([^\s'"#\-?:&*!|>%@`{[][^:]*?)):(?:\s|$)/;
/** A node that YAML reads as an anchor, alias or tag, or a merge key, outside quoted text. */
const INDIRECT = /(^|[\s:[{,-])[&*!][^\s,\]}]|<<\s*:/;

/** pnpm-workspace.yaml's top-level entries, each with its block's text (comment lines left out); null for a form not read this way. */
function topBlocks(t: string | null): Map<string, string> | null {
  const out = new Map<string, string[]>();
  if (t === null) return new Map();
  let key: string | null = null;
  for (const l of t.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(#.*)?$/.test(l)) continue;
    if (INDIRECT.test(l.replace(/'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"/g, "''"))) return null;
    if (/^\s/.test(l)) {
      if (key === null) return null;
      out.get(key)!.push(l.replace(/\s+$/, ""));
      continue;
    }
    const m = TOP_KEY.exec(l);
    if (!m) return null;
    key = m[1]?.replace(/''/g, "'") ?? m[2] ?? m[3]!.trim();
    if (out.has(key)) return null;
    out.set(key, [l.slice(m[0].length).replace(/\s+$/, "")]);
  }
  return new Map([...out].map(([k, v]) => [k, v.join("\n")]));
}

/**
 * The pnpm-workspace.yaml settings outside PNPM_WORKSPACE_FREE_KEYS that differ between the two sides (null: no such file),
 * compared by each top-level entry's text; null when a side uses a form this reading does not follow (anchors, aliases, tags,
 * merge keys, a document that is not a mapping of keys, a key twice).
 */
export function pnpmWorkspaceChanges(before: string | null, after: string | null): string[] | null {
  const was = topBlocks(before), now = topBlocks(after);
  if (!was || !now) return null;
  return [...new Set([...was.keys(), ...now.keys()])].filter((k) => !PNPM_WORKSPACE_FREE_KEYS.has(k) && was.get(k) !== now.get(k));
}
