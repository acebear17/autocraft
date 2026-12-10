import type { TaskStep } from "./types.ts";

/** Whether a toolchain name (src/build/toolchain-choice.ts) is a Node one: node-<major>. */
export const isNodeToolchain = (t: string): boolean => /^node-\d+$/.test(t);

/** The package.json scripts a Node build runs, in this order, when the repo defines them. */
export const NODE_GATE_SCRIPTS = ["check", "lint", "build", "test"] as const;

/** The package.json scripts the gate runs before AutoCraft pushes a session's change in a Node repo, when the repo defines them. */
export const NODE_LINT_SCRIPTS = ["check", "lint"] as const;

/**
 * pnpm's package store and metadata cache: the networked fetch fills them and every offline install takes its packages from
 * them (pnpm checks the lockfile against the cached registry metadata). A build task keeps them on the task's volume; a
 * workspace on its own volume, beside the tree. Given as flags: pnpm 11 reads its settings from `pnpm_config_*` variables,
 * older releases from `npm_config_*`.
 */
export type PnpmDirs = { store: string; cache: string };
const BUILD_DIRS: PnpmDirs = { store: "/cache/pnpm-store", cache: "/cache/pnpm-cache" };
export const WORKSPACE_PNPM_DIRS: PnpmDirs = { store: "/work/pnpm/store", cache: "/work/pnpm/cache" };
const flags = (d: PnpmDirs): string => `--store-dir ${d.store} --cache-dir ${d.cache}`;
/** pnpm settings as variables, under both prefixes. */
const settings = (o: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).flatMap(([k, v]) => [[`npm_config_${k}`, v], [`pnpm_config_${k}`, v]]));
const assignments = (o: Record<string, string>): string => Object.entries(settings(o)).map(([k, v]) => `${k}=${v}`).join(" ");

/**
 * The networked fetch's hardening, as settings and again as flags (pnpm 11 reads flags where older releases read variables):
 * no lifecycle script, no pnpmfile, the public registry whatever .npmrc names, and no switch to another pnpm version.
 */
const FETCH_SETTINGS = { ignore_pnpmfile: "true", ignore_scripts: "true", pm_on_fail: "ignore", update_notifier: "false" };
const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const FETCH_FLAGS = `--ignore-pnpmfile --ignore-scripts --registry=${DEFAULT_REGISTRY}`;

/** The exit code of a fetch that SOURCE_CHECK_JS refused: a package source or a pnpm-workspace.yaml setting it does not fetch with. */
export const LOCK_SOURCE_EXIT = 4;
/** The line SOURCE_CHECK_JS prints, on stderr, for each source or setting it refuses: `AUTOCRAFT-REFUSED<tab><file><tab><value><tab><why>`. */
export const SOURCE_REFUSED = "AUTOCRAFT-REFUSED";

/**
 * The fetch's source check, run with node in the fetch's own copy of the tree before pnpm reaches the network:
 * `node -e SOURCE_CHECK_JS <phase> <repository root>` in a project's directory. Phase `pre` reads every package.json (the
 * dependency groups, overrides and resolutions) and pnpm-workspace.yaml (catalogs and overrides) of the tree and refuses a
 * specifier that names a source other than the default registry, https://registry.yarnpkg.com/, GitHub or a path inside the
 * repository, and a pnpm-workspace.yaml that sets lockfileDir, sharedWorkspaceLockfile, registries, a proxy, strictSsl,
 * configDependencies or a pnpmfile.
 * Phase `lock` parses the directory's pnpm-lock.yaml as YAML and checks every `resolution` (tarball, repo, url, directory,
 * type) and every importer's specifier the same way. A YAML form it does not read (anchors, aliases, tags, block or
 * multi-line scalars) is refused too, never guessed at. A refusal prints SOURCE_REFUSED lines and exits LOCK_SOURCE_EXIT;
 * otherwise it prints the package scopes it saw, one per line, with @jsr, which pnpm 11 maps to another registry by default:
 * the fetch pins each of them to the default registry, so no setting sends a scope's packages elsewhere.
 */
export const SOURCE_CHECK_JS = String.raw`const fs = require("node:fs"), path = require("node:path");
const [phase, rootArg] = process.argv.slice(1);
const root = path.resolve(rootArg || "."), cwd = process.cwd();
const ALLOWED = /^(https:\/\/registry\.npmjs\.org\/|https:\/\/registry\.yarnpkg\.com\/|https:\/\/github\.com\/|git\+https:\/\/github\.com\/|https:\/\/codeload\.github\.com\/)/;
const refused = [], scopes = new Set(["@jsr"]);
const rel = (f) => path.relative(root, f) || ".";
const refuse = (file, value, why) => { const r = [rel(file), String(value).replace(/[\t\n]/g, " ").slice(0, 300), why]; if (refused.length < 20 && !refused.some((x) => x.join("\t") === r.join("\t"))) refused.push(r); };
class Bad extends Error {}

// A YAML reader for the block style pnpm writes, which refuses what it does not read (anchors, aliases, tags, block
// scalars, multi-line scalars or flow collections, duplicate keys) instead of guessing.
function parseYaml(text) {
  const rows = [];
  text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n").forEach((l, i) => {
    if (/^\s*(#.*)?$/.test(l)) return;
    const lead = /^[ \t]*/.exec(l)[0];
    if (lead.includes("\t")) throw new Bad("line " + (i + 1) + ": a tab in the indentation");
    if (/^(---|\.\.\.)(\s|$)|^%/.test(l)) throw new Bad("line " + (i + 1) + ": a document marker or directive");
    rows.push({ ind: lead.length, text: uncomment(l.slice(lead.length), i + 1), n: i + 1 });
  });
  let p = 0;
  const bad = (n, why) => { throw new Bad("line " + n + ": " + why); };
  const isItem = (t) => t === "-" || t.startsWith("- ");
  const node = () => (isItem(rows[p].text) ? seq(rows[p].ind) : map(rows[p].ind));
  const child = (ind, inMap) => {
    if (p >= rows.length) return null;
    const r = rows[p];
    if (r.ind > ind) return node();
    if (inMap && r.ind === ind && isItem(r.text)) return seq(ind);
    return null;
  };
  function map(ind) {
    const out = Object.create(null);
    while (p < rows.length && rows[p].ind === ind && !isItem(rows[p].text)) {
      const r = rows[p++];
      const kv = keyOf(r.text, r.n);
      if (!kv) bad(r.n, "not a key and value");
      if (Object.hasOwn(out, kv[0])) bad(r.n, "the key " + JSON.stringify(kv[0]) + " twice");
      out[kv[0]] = kv[1] === "" ? child(ind, true) : scalar(kv[1], r.n);
    }
    if (p < rows.length && rows[p].ind > ind) bad(rows[p].n, "indentation AutoCraft does not read");
    return out;
  }
  function seq(ind) {
    const out = [];
    while (p < rows.length && rows[p].ind === ind && isItem(rows[p].text)) {
      const r = rows[p];
      const rest = r.text.slice(1).replace(/^ +/, "");
      if (rest === "") { p++; out.push(child(ind, false)); continue; }
      if (isItem(rest)) bad(r.n, "a sequence inside a sequence item");
      if (keyOf(rest, r.n)) { rows[p] = { ind: ind + r.text.length - rest.length, text: rest, n: r.n }; out.push(map(rows[p].ind)); continue; }
      p++;
      out.push(scalar(rest, r.n));
    }
    if (p < rows.length && rows[p].ind > ind) bad(rows[p].n, "indentation AutoCraft does not read");
    return out;
  }
  const value = rows.length ? node() : null;
  if (p < rows.length) bad(rows[p].n, "indentation AutoCraft does not read");
  return value;
}
function uncomment(t, n) {
  let q = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q === "'") { if (c === "'") { if (t[i + 1] === "'") i++; else q = null; } continue; }
    if (q === '"') { if (c === "\\") i++; else if (c === '"') q = null; continue; }
    if ((c === "'" || c === '"') && (i === 0 || /[\s\[{,:-]/.test(t[i - 1]))) q = c;
    else if (c === "#" && (i === 0 || /\s/.test(t[i - 1]))) return t.slice(0, i).replace(/\s+$/, "");
  }
  return t.replace(/\s+$/, "");
}
const INDICATOR = /^[&*!|>%@\x60?{\[]/;
// [key, rest] when the row is "key: rest" (rest "" when the value is on the following rows), else null.
function keyOf(t, n) {
  let key, rest;
  if (t[0] === "'" || t[0] === '"') {
    const s = new Str(t, 0);
    key = s.quoted(n);
    if (t[s.i] !== ":" || !(s.i + 1 === t.length || t[s.i + 1] === " ")) return null;
    rest = t.slice(s.i + 1).trim();
  } else {
    const m = /^([^\s].*?):(?: +(.*))?$/.exec(t);
    if (!m || m[1].includes(": ")) return null;
    if (INDICATOR.test(m[1]) || m[1] === "<<") throw new Bad("line " + n + ": the key " + JSON.stringify(m[1]) + " uses YAML AutoCraft does not read");
    key = m[1].trim();
    rest = (m[2] || "").trim();
  }
  return [key, rest];
}
class Str {
  constructor(t, i) { this.t = t; this.i = i; }
  ws() { while (this.t[this.i] === " ") this.i++; }
  quoted(n) {
    const t = this.t, q = t[this.i++];
    let out = "";
    for (;;) {
      if (this.i >= t.length) throw new Bad("line " + n + ": a quoted string that does not end on its line");
      const c = t[this.i++];
      if (q === "'" && c === "'") { if (t[this.i] === "'") { out += "'"; this.i++; continue; } return out; }
      if (q === '"' && c === '"') return out;
      if (q === '"' && c === "\\") {
        const e = t[this.i++], simple = { "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\x85", _: "\xa0", L: " ", P: " " };
        if (Object.hasOwn(simple, e)) { out += simple[e]; continue; }
        const len = { x: 2, u: 4, U: 8 }[e];
        const hex = len ? t.slice(this.i, this.i + len) : "";
        if (!len || !/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new Bad("line " + n + ": an escape AutoCraft does not read");
        out += String.fromCodePoint(parseInt(hex, 16));
        this.i += len;
        continue;
      }
      out += c;
    }
  }
  // A flow value: a {map}, a [sequence], a quoted string or a plain one, which ends at , [ ] { } or ": ".
  flow(n) {
    this.ws();
    const t = this.t, c = t[this.i];
    if (c === "{" || c === "[") {
      const close = c === "{" ? "}" : "]", out = c === "{" ? Object.create(null) : [];
      this.i++;
      for (;;) {
        this.ws();
        if (t[this.i] === close) { this.i++; return out; }
        if (this.i >= t.length) throw new Bad("line " + n + ": a flow collection that does not end on its line");
        if (close === "]") out.push(this.flow(n));
        else {
          const k = this.flow(n, true);
          if (typeof k !== "string") throw new Bad("line " + n + ": a key that is not a string");
          this.ws();
          let v = null;
          if (t[this.i] === ":") { this.i++; this.ws(); if (t[this.i] !== "," && t[this.i] !== "}") v = this.flow(n); }
          if (Object.hasOwn(out, k)) throw new Bad("line " + n + ": the key " + JSON.stringify(k) + " twice");
          out[k] = v;
        }
        this.ws();
        if (t[this.i] === ",") this.i++;
        else if (t[this.i] !== close) throw new Bad("line " + n + ": a flow collection AutoCraft does not read");
      }
    }
    if (c === "'" || c === '"') return this.quoted(n);
    if (c === undefined || /[&*!|>%@\x60?,\]}]/.test(c)) throw new Bad("line " + n + ": a value that uses YAML AutoCraft does not read");
    const start = this.i;
    while (this.i < t.length && !/[,\[\]{}]/.test(t[this.i]) && !(t[this.i] === ":" && (this.i + 1 === t.length || /[\s,\]}]/.test(t[this.i + 1])))) this.i++;
    const v = t.slice(start, this.i).trim();
    return v === "null" || v === "~" ? null : v;
  }
}
function scalar(rest, n) {
  if (INDICATOR.test(rest) && rest[0] !== "{" && rest[0] !== "[") throw new Bad("line " + n + ": a value that uses YAML AutoCraft does not read");
  const s = new Str(rest, 0);
  if (rest[0] === "{" || rest[0] === "[" || rest[0] === "'" || rest[0] === '"') {
    const v = rest[0] === "'" || rest[0] === '"' ? s.quoted(n) : s.flow(n);
    s.ws();
    if (s.i !== rest.length) throw new Bad("line " + n + ": text after a value");
    return v;
  }
  return rest === "null" || rest === "~" ? null : rest;
}

const inside = (from, p) => { const r = path.relative(root, path.resolve(from, p)); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
const objs = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const SCOPE = /^(@[a-z0-9][a-z0-9._~-]*)\//;
const scopeOf = (name) => { const m = SCOPE.exec(String(name).replace(/^\//, "")); if (m) scopes.add(m[1]); };
// A dependency specifier: registry ranges, tags, aliases, workspace and catalog references, paths inside the repo, GitHub
// and the allowed URLs pass; another scheme, a git host other than GitHub or a path out of the repo is refused.
function spec(file, dir, name, v) {
  if (typeof v !== "string") return;
  scopeOf(name);
  const s = v.trim();
  if (s.startsWith("npm:")) { const m = /^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/.exec(s); if (m) { scopeOf(m[1]); return spec(file, dir, m[1], m[2] || ""); } return refuse(file, s, "an npm alias AutoCraft does not read"); }
  if (/^(workspace|catalog):/.test(s)) return;
  const pm = /^(file|link|portal):(.*)$/.exec(s);
  if (pm) return path.isAbsolute(pm[2]) || !inside(dir, pm[2]) ? refuse(file, s, "a path outside the repository") : undefined;
  if (/^(\.{1,2}\/|\/|~\/)/.test(s)) return s[0] === "/" || s[0] === "~" || !inside(dir, s) ? refuse(file, s, "a path outside the repository") : undefined;
  if (/^github:[\w.-]+\/[\w.-]+(#.*)?$/.test(s)) return;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[\w.-]+@[\w.-]+:/.test(s)) return ALLOWED.test(s) ? undefined : refuse(file, s, "a package source outside the default registry and GitHub");
  if (/^[\w.-]+\/[\w.-]+(#.*)?$/.test(s)) return;
  if (s.includes("/") && !/^[\w.-]+\/[\w.-]+/.test(s)) return refuse(file, s, "a specifier AutoCraft does not read");
}
const DEP_GROUPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
function specMap(file, dir, m) { for (const [k, v] of Object.entries(objs(m))) spec(file, dir, k, v); }
function walk(dir, name, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, name, out);
    else if (e.isFile() && e.name === name) out.push(f);
  }
  return out;
}
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const yamlOf = (file) => { const t = read(file); if (t === null) return null; try { return parseYaml(t); } catch (e) { if (e instanceof Bad) { refuse(file, "", "it uses YAML AutoCraft does not read (" + e.message + ")"); return undefined; } throw e; } };
// Settings of pnpm-workspace.yaml that move the lockfile, point the fetch at another registry or host, or load code into pnpm
// (config dependencies and pnpmfiles: refused here whatever --ignore-pnpmfile covers).
const FORBIDDEN = (k) => { const n = k.toLowerCase().replace(/[-_]/g, ""); return ["lockfiledir", "sharedworkspacelockfile", "registries", "strictssl", "configdependencies"].includes(n) || n.includes("proxy") || n.includes("pnpmfile") || n.endsWith(":registry"); };

if (phase === "pre") {
  for (const f of walk(root, "pnpm-workspace.yaml", [])) {
    const y = objs(yamlOf(f));
    for (const k of Object.keys(y)) if (FORBIDDEN(k)) refuse(f, k, "a pnpm-workspace.yaml setting AutoCraft does not fetch with (it moves the lockfile, names another registry, proxy or TLS setting, or loads a config dependency or pnpmfile)");
    specMap(f, path.dirname(f), y.catalog);
    for (const c of Object.values(objs(y.catalogs))) specMap(f, path.dirname(f), c);
    specMap(f, path.dirname(f), y.overrides);
  }
  for (const f of walk(root, "package.json", [])) {
    let j;
    try { j = JSON.parse((read(f) || "").replace(/^﻿/, "")); } catch { continue; }
    const d = path.dirname(f);
    for (const g of DEP_GROUPS) specMap(f, d, objs(j)[g]);
    specMap(f, d, objs(j).overrides);
    specMap(f, d, objs(j).resolutions);
    specMap(f, d, objs(objs(j).pnpm).overrides);
  }
} else if (phase === "lock") {
  const f = path.join(cwd, "pnpm-lock.yaml");
  const y = fs.existsSync(f) ? yamlOf(f) : null;
  const TYPES = new Set(["git", "directory", "binary", "variations"]);
  const resolution = (r) => {
    if (Array.isArray(r)) return r.forEach(resolution);
    for (const [k, v] of Object.entries(objs(r))) {
      if (v && typeof v === "object") { resolution(v); continue; }
      if (typeof v !== "string") continue;
      if (k === "type") { if (!TYPES.has(v)) refuse(f, v, "a resolution type AutoCraft does not read"); continue; }
      if (k === "directory" || k === "path" || (k === "tarball" && (v.startsWith("file:") || !/^[a-z][a-z0-9+.-]*:/i.test(v)))) {
        const p = v.replace(/^file:/, "");
        if (path.isAbsolute(p) || !inside(cwd, p)) refuse(f, v, "a path outside the repository");
        continue;
      }
      if (k === "tarball" || k === "repo" || k === "url" || /:\/\//.test(v)) if (!ALLOWED.test(v)) refuse(f, v, "a package source outside the default registry and GitHub");
    }
  };
  const visit = (v) => {
    if (Array.isArray(v)) return v.forEach((x) => visit(x));
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      scopeOf(k);
      if (k === "resolution") resolution(x);
      else visit(x);
    }
  };
  if (y) {
    visit(y);
    for (const [imp, i] of Object.entries(objs(y.importers))) for (const g of ["dependencies", "devDependencies", "optionalDependencies"]) for (const [n, d] of Object.entries(objs(objs(i)[g]))) spec(f, path.join(cwd, imp), n, objs(d).specifier);
    for (const [n, s] of Object.entries(objs(y.specifiers))) spec(f, cwd, n, s);
    for (const c of Object.values(objs(y.catalogs))) for (const [n, d] of Object.entries(objs(c))) spec(f, cwd, n, objs(d).specifier);
  }
} else {
  process.stderr.write("unknown phase\n");
  process.exit(2);
}
if (refused.length) {
  process.stderr.write("AutoCraft refused the fetch: these package sources or settings are outside the default registry (https://registry.npmjs.org/), GitHub and the repository:\n");
  for (const r of refused) process.stderr.write("AUTOCRAFT-REFUSED\t" + r.join("\t") + "\n");
  process.exit(4);
}
process.stdout.write([...scopes].filter((s) => /^@[a-z0-9][a-z0-9._~-]*$/.test(s)).join("\n") + "\n");`;

/**
 * The networked fetch in `dir`, a copy of the tree the step may change: `pnpm fetch` reads only pnpm-lock.yaml and downloads
 * every package into the store; it runs no lifecycle script. The environment is empty apart from the paths and the
 * hardening settings, and the flags repeat them. What keeps the fetch from being pointed elsewhere:
 * - Every .npmrc and pnpmfile in the copy is removed, and the pnpmfile is ignored besides, so no repository code runs with
 *   network access.
 * - SOURCE_CHECK_JS runs first: a package.json or pnpm-workspace.yaml naming a source outside the allowed ones, or a
 *   pnpm-workspace.yaml setting a registry, proxy, TLS setting or another lockfile, is refused before pnpm runs; the
 *   lockfile's resolutions are checked before the fetch, after the resolve when there is one.
 * - The default registry is a flag, and every scope the tree names is pinned to it (`--config.@scope:registry=`), which
 *   wins over any registry setting pnpm still reads.
 * The positional arguments are the projects to fetch, directories relative to `dir` that hold a pnpm-lock.yaml (none: `dir`).
 * `virtualStore`: where the fetch links its packages (else the project's node_modules), so they can sit on the store's own volume.
 * `resolve`: first `pnpm install --lockfile-only` under the same hardening, so pnpm-lock.yaml takes the packages a changed
 * package.json adds; it resolves from the registry and installs nothing.
 */
export const nodeFetchScript = (dir: string, dirs: PnpmDirs, o: { virtualStore?: string; resolve?: boolean } = {}): string => [
  `cd ${dir} || exit 2`,
  `run="env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp ${assignments(FETCH_SETTINGS)}"`,
  String.raw`find . \( -name .npmrc -o -name .pnpmfile.cjs -o -name .pnpmfile.mjs \) ! -type d -exec rm -f {} +`,
  `check=$(cat <<'AUTOCRAFT_CHECK'\n${SOURCE_CHECK_JS}\nAUTOCRAFT_CHECK\n)`,
  `pins() { for s in $(printf '%s\\n' $1 | sort -u); do printf ' --config.%s:registry=${DEFAULT_REGISTRY}' "$s"; done; }`,
  "root=$(pwd)",
  "[ $# -gt 0 ] || set -- .",
  'pre=$($run node -e "$check" pre "$root") || exit $?',
  'for d in "$@"; do',
  "  (",
  '    cd "$d" || exit 2',
  ...(o.resolve ? [`    $run pnpm install --lockfile-only ${FETCH_FLAGS} $(pins "$pre") ${flags(dirs)} || exit $?`] : []),
  '    lock=$($run node -e "$check" lock "$root") || exit $?',
  `    exec $run pnpm fetch --frozen-lockfile ${FETCH_FLAGS} $(pins "$pre $lock") ${flags(dirs)}${o.virtualStore ? ` --virtual-store-dir ${o.virtualStore}` : ""}`,
  "  ) || exit $?",
  "done",
].join("\n");

/** A build task's fetch: the step's source overlay is discarded after it, so the removals change nothing else. */
export const NODE_FETCH_SCRIPT = nodeFetchScript("/src", BUILD_DIRS);

/** pnpm never switches to the version a `packageManager` field names (a download, which an offline step cannot do). */
const NO_PM_SWITCH = { pm_on_fail: "ignore" };
/** For a shell step that runs pnpm offline: exports NO_PM_SWITCH. */
export const NODE_OFFLINE_EXPORTS = `export ${assignments(NO_PM_SWITCH)}`;
/** node_modules from the store with no network; lifecycle scripts run, as in CI. Run it after NODE_OFFLINE_EXPORTS. */
export const nodeInstall = (dirs: PnpmDirs): string => `pnpm install --offline --frozen-lockfile ${flags(dirs)}`;
const runScript = (script: string): string => [NODE_OFFLINE_EXPORTS, `${nodeInstall(BUILD_DIRS)} || exit $?`, `exec pnpm run ${script}`].join("\n");

/**
 * The pnpm settings of a workspace pod of a Node repo: the store and cache on its volume, and offline, so the session's own
 * `pnpm install` takes the packages the harness fetched and never waits on a network the pod does not have.
 */
export const nodeWorkspaceEnv = (): Record<string, string> =>
  settings({ store_dir: WORKSPACE_PNPM_DIRS.store, cache_dir: WORKSPACE_PNPM_DIRS.cache, offline: "true", update_notifier: "false", ...NO_PM_SWITCH });

/** A direct dependency the licence step reads: `dir` the directory of its pnpm-lock.yaml ("." the root), `importer` relative to it. */
export type NpmLicenceTarget = { dir: string; importer: string; name: string; version: string; optional: boolean };
/** The key of a package in the licence step's output. */
export const licenceKey = (p: Pick<NpmLicenceTarget, "dir" | "importer" | "name">): string => `${p.dir}\u0000${p.importer}\u0000${p.name}`;

/**
 * The licence step's output: `{"licences": {"<licenceKey>": licence | null}, "skipped": {"<licenceKey>": note}}`, a package
 * whose package.json is missing left out of both.
 */
export const NODE_LICENCES_ARTIFACT = "npm-licences.json";
export const NODE_LICENCES_ERR_ARTIFACT = "npm-licences-err.txt";
/**
 * Reads `license` (a string or `{type}`), else the old `licenses` list, of each target of argv[1] from its node_modules. An
 * optional dependency the install left out (one for another platform) is read from pnpm's metadata cache when it is there,
 * else skipped with a note on stderr, the step's output.
 */
const READ_LICENCES = `const fs = require("node:fs"), path = require("node:path");
const type = (x) => (typeof x === "string" ? x : x && typeof x.type === "string" ? x.type : null);
const of = (p) => type(p.license) ?? (Array.isArray(p.licenses) ? p.licenses.map(type).filter(Boolean).join(" OR ") || null : null);
const cache = ${JSON.stringify(BUILD_DIRS.cache)};
const cached = (name, version) => {
  let dirs = [];
  try { dirs = fs.readdirSync(cache).filter((d) => d.startsWith("metadata")); } catch {}
  for (const d of dirs) {
    let hosts = [];
    try { hosts = fs.readdirSync(path.join(cache, d)); } catch {}
    for (const h of hosts) {
      let m;
      try { m = JSON.parse(fs.readFileSync(path.join(cache, d, h, name + ".json"), "utf8")); } catch { continue; }
      const v = m.versions && m.versions[version];
      const l = (v && of(v)) ?? of(m);
      if (l) return l;
    }
  }
  return null;
};
const out = { licences: {}, skipped: {} };
for (const [dir, importer, name, version, optional] of JSON.parse(process.argv[1])) {
  const key = dir + "\\u0000" + importer + "\\u0000" + name;
  let p;
  try { p = JSON.parse(fs.readFileSync(path.join("/src", dir, importer, "node_modules", name, "package.json"), "utf8")); } catch {}
  if (p) { out.licences[key] = of(p); continue; }
  if (!optional) continue;
  const l = cached(name, version.replace(/\\(.*$/, ""));
  if (l) { out.licences[key] = l; continue; }
  out.skipped[key] = name + "@" + version + " is an optional dependency the install left out on linux (one for another platform), and pnpm's metadata cache names no licence for it, so its licence was not checked";
  process.stderr.write(out.skipped[key] + "\\n");
}
process.stdout.write(JSON.stringify(out));`;

/**
 * The gate's licence lookup for npm packages, each a direct dependency of an importer of the pnpm-lock.yaml in its `dir`: the
 * fetch of each of those lockfiles, then an offline install in each directory with scripts and the pnpmfile off, and each
 * package's licence read from its package.json (the store's file, linked into node_modules).
 */
export function nodeLicencePlan(packages: readonly NpmLicenceTarget[]): TaskStep[] {
  const dirs = [...new Set(packages.map((p) => p.dir))];
  const script = [
    'js=$1 list=$2',
    "shift 2",
    NODE_OFFLINE_EXPORTS,
    'for d in "$@"; do',
    `  (cd "/src/$d" && pnpm install --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile ${flags(BUILD_DIRS)}) >> /out/${NODE_LICENCES_ERR_ARTIFACT} 2>&1 || exit $?`,
    "done",
    "cd /src || exit 2",
    `exec node -e "$js" "$list" > /out/${NODE_LICENCES_ARTIFACT}`,
  ].join("\n");
  const list = JSON.stringify(packages.map((p) => [p.dir, p.importer, p.name, p.version, p.optional]));
  return [
    { ...nodePlan([])[0]!, cmd: ["sh", "-c", NODE_FETCH_SCRIPT, "fetch", ...dirs] },
    { name: "licences", cmd: ["sh", "-c", script, "licences", READ_LICENCES, list, ...dirs], network: "none", timeoutSec: 900, artifacts: [NODE_LICENCES_ARTIFACT, NODE_LICENCES_ERR_ARTIFACT] },
  ];
}

/** The gate's lint step in a Node repo, and the artifacts it leaves per script: the end of its output and its exit code. */
export const NODE_LINT_STEP = "scripts";
export const nodeLintLog = (script: string): string => `${script}.log`;
export const nodeLintCode = (script: string): string => `${script}.code`;
/** Bytes of each script's output the lint step keeps, from its end. */
const LINT_LOG_BYTES = 256 * 1024;

/**
 * The gate's lint of a Node repo: the fetch, then one offline step that installs and runs each of the repo's lint scripts
 * (NODE_LINT_SCRIPTS that `scripts` names) to its end, whatever the one before it did, and leaves each one's output and exit
 * code as artifacts. The step fails only when the install does, so the gate compares every script's errors with the base's.
 */
export function nodeLintPlan(scripts: readonly string[]): TaskStep[] {
  const run = NODE_LINT_SCRIPTS.filter((s) => scripts.includes(s));
  const body = [
    NODE_OFFLINE_EXPORTS,
    `${nodeInstall(BUILD_DIRS)} || exit $?`,
    ...run.flatMap((s) => [
      `pnpm run ${s} > /tmp/${s}.log 2>&1; rc=$?`,
      `echo $rc > /out/${nodeLintCode(s)}`,
      `tail -c ${LINT_LOG_BYTES} /tmp/${s}.log > /out/${nodeLintLog(s)}`,
      `echo "pnpm run ${s} exited $rc"`,
    ]),
    "exit 0",
  ].join("\n");
  return [
    nodePlan([])[0]!,
    { name: NODE_LINT_STEP, cmd: ["sh", "-c", body], network: "none", timeoutSec: 3600, artifacts: run.flatMap((s) => [nodeLintLog(s), nodeLintCode(s)]) },
  ];
}

/**
 * A package.json test script (`test`, `test:*`). Node test runners set their concurrency from the CPU request, so its step is
 * marked `cpuFromRequest` (build pods size it from its CPU-seconds).
 */
const isTestScript = (script: string): boolean => script === "test" || script.startsWith("test:");

/**
 * Steps for a Node repo: `fetch deps` is the only step with network; each of the repo's gate scripts (NODE_GATE_SCRIPTS that
 * `scripts` names) then runs offline in its own step. Without any of them the plan installs only, which checks the lockfile.
 */
export function nodePlan(scripts: readonly string[], o: { fetchTimeoutSec?: number; stepTimeoutSec?: number } = {}): TaskStep[] {
  const steps: TaskStep[] = [{ name: "fetch deps", cmd: ["sh", "-c", NODE_FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 }];
  const run = NODE_GATE_SCRIPTS.filter((s) => scripts.includes(s));
  for (const s of run) steps.push({ name: s, cmd: ["sh", "-c", runScript(s)], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600, ...(isTestScript(s) ? { cpuFromRequest: true } : {}) });
  if (!run.length) steps.push({ name: "install", cmd: ["sh", "-c", `${NODE_OFFLINE_EXPORTS}\nexec ${nodeInstall(BUILD_DIRS)}`], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600 });
  return steps;
}

/** An extra package.json script a repo's CI runs after the gate steps (the `ci_scripts` setting), and whether a Postgres server runs beside it. */
export type ExtraScript = { script: string; postgres: boolean };
export const MAX_EXTRA_SCRIPTS = 10;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,59}$/;
// Gate scripts already have a step of that name, and `install` is the plan's own step and a lifecycle script.
const TAKEN = new Set<string>([...NODE_GATE_SCRIPTS, "install"]);

/** Reads a comma list of `name` or `name@postgres` entries; the first problem, if any. "" is no scripts. */
export function parseExtraScripts(text: string): ExtraScript[] | { problem: string } {
  const out: ExtraScript[] = [];
  for (const raw of text.split(",").map((x) => x.trim()).filter(Boolean)) {
    const [script = "", tag, ...rest] = raw.split("@");
    if (rest.length || (tag !== undefined && tag !== "postgres")) return { problem: `${raw}: the only tag is @postgres` };
    if (!SCRIPT_NAME.test(script)) return { problem: `${raw}: not a package.json script name` };
    if (TAKEN.has(script)) return { problem: `${script} already runs as a step of its own` };
    if (out.some((x) => x.script === script)) return { problem: `${script} is listed twice` };
    out.push({ script, postgres: tag === "postgres" });
  }
  if (out.length > MAX_EXTRA_SCRIPTS) return { problem: `at most ${MAX_EXTRA_SCRIPTS} scripts` };
  return out;
}

/** The setting's text for `scripts`, as parseExtraScripts reads it. */
export const extraScriptsText = (scripts: readonly ExtraScript[]): string => scripts.map((x) => `${x.script}${x.postgres ? "@postgres" : ""}`).join(",");

/** The offline steps of extra scripts, each named after its script, after a Node plan's gate steps. */
export const extraScriptSteps = (scripts: readonly ExtraScript[], o: { stepTimeoutSec?: number } = {}): TaskStep[] =>
  scripts.map((x) => ({
    name: x.script, cmd: ["sh", "-c", runScript(x.script)], network: "none", timeoutSec: o.stepTimeoutSec ?? 3600,
    ...(x.postgres ? { postgres: true } : {}), ...(isTestScript(x.script) ? { cpuFromRequest: true } : {}),
  }));
