// What a change to one Cargo.toml does, read from the parsed manifest on both sides, so a dotted key, a table the hunk does not
// show or a crate named like a package key reads the same as any other spelling. Pure.
import { riskySettings } from "../core/cargo-manifest.ts";
import { parseToml, type TomlTable } from "../core/toml.ts";

const isTable = (v: unknown): v is TomlTable => !!v && typeof v === "object" && !Array.isArray(v);

/** Both sides parsed (an absent file is an empty manifest), or null when either does not parse. */
function sides(before: string | null, after: string | null): [TomlTable, TomlTable] | null {
  const read = (t: string | null): TomlTable | null => {
    if (t === null) return {};
    const r = parseToml(t);
    return r.ok ? r.data : null;
  };
  const a = read(before), b = read(after);
  return a && b ? [a, b] : null;
}

const DEP_TABLES = ["dependencies", "dev-dependencies", "dev_dependencies", "build-dependencies", "build_dependencies"];

/** Every dependency entry by `<table>.<key>`: its key, the crate it names (`package` when renamed) and its spec. */
function dependencyEntries(data: TomlTable): Map<string, { name: string; crate: string; spec: string }> {
  const tables: [string, unknown][] = DEP_TABLES.map((t) => [t, data[t]]);
  const ws = isTable(data["workspace"]) ? data["workspace"] : {};
  tables.push(["workspace.dependencies", ws["dependencies"]]);
  if (isTable(data["target"])) for (const [t, v] of Object.entries(data["target"])) if (isTable(v)) for (const d of DEP_TABLES) tables.push([`target.${t}.${d}`, v[d]]);
  const out = new Map<string, { name: string; crate: string; spec: string }>();
  for (const [where, deps] of tables) {
    if (deps === undefined) continue;
    if (!isTable(deps)) { out.set(where, { name: where, crate: where, spec: JSON.stringify(deps) }); continue; }
    for (const [name, spec] of Object.entries(deps)) {
      const crate = isTable(spec) && typeof spec["package"] === "string" ? spec["package"] : name;
      out.set(`${where}.${name}`, { name, crate, spec: JSON.stringify(spec) });
    }
  }
  return out;
}

/** A dependency entry the change adds, removes or changes. `kept`: it is in the manifest after the change (its licence is looked up). */
export type DependencyChange = { name: string; crate: string; kept: boolean };

/** The dependency entries that differ between the two sides (null: no such file); null when a side does not parse. */
export function dependencyChanges(before: string | null, after: string | null): DependencyChange[] | null {
  const s = sides(before, after);
  if (!s) return null;
  const was = dependencyEntries(s[0]), now = dependencyEntries(s[1]);
  const out: DependencyChange[] = [];
  for (const [k, e] of now) if (was.get(k)?.spec !== e.spec) out.push({ name: e.name, crate: e.crate, kept: true });
  for (const [k, e] of was) if (!now.has(k)) out.push({ name: e.name, crate: e.crate, kept: false });
  return out;
}

/** Lint levels set in `[lints]` and `[workspace.lints]`, by `<root> <lint>` (`clippy::all`; rustc's own lints bare). */
function lintLevels(data: TomlTable): Map<string, { lint: string; level: string | null }> {
  const out = new Map<string, { lint: string; level: string | null }>();
  const ws = isTable(data["workspace"]) ? data["workspace"] : {};
  for (const [root, lints] of [["lints", data["lints"]], ["workspace.lints", ws["lints"]]] as const) {
    if (!isTable(lints)) continue;
    for (const [tool, table] of Object.entries(lints)) {
      if (!isTable(table)) continue;
      for (const [name, v] of Object.entries(table)) {
        const level = typeof v === "string" ? v : isTable(v) && typeof v["level"] === "string" ? v["level"] : null;
        const lint = tool === "rust" ? name : `${tool}::${name}`;
        out.set(`${root} ${lint}`, { lint, level });
      }
    }
  }
  return out;
}

/** The lints the change sets to `allow` (they were not before); null when a side does not parse. */
export function lintsAllowed(before: string | null, after: string | null): string[] | null {
  const s = sides(before, after);
  if (!s) return null;
  const was = lintLevels(s[0]);
  return [...lintLevels(s[1])].filter(([k, v]) => v.level === "allow" && was.get(k)?.level !== "allow").map(([, v]) => v.lint);
}

/**
 * The build-time and source settings (riskySettings: build script, links, proc-macro, `[patch]` and `[replace]`, git and
 * registry sources, paths out of the repository) the change adds or removes; null when a side does not parse. Which crates the
 * build dependencies are is left to the dependency step, which judges every dependency change.
 */
export function riskChanges(before: string | null, after: string | null, dir: string): string[] | null {
  const s = sides(before, after);
  if (!s) return null;
  const keep = (x: string) => !/(^|\.)build[-_]dependencies\.names=/.test(x);
  const was = riskySettings(s[0], dir).filter(keep), now = riskySettings(s[1], dir).filter(keep);
  const left = new Map<string, number>();
  for (const x of was) left.set(x, (left.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of now) {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    else out.push(`adds ${x}`);
  }
  for (const [x, n] of left) for (let i = 0; i < n; i++) out.push(`removes ${x}`);
  return out;
}
