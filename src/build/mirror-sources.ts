// The crate mirror's derived git allowlist. Workspace and build pods fetch git dependencies only through the mirror, which
// serves only the repositories on its allowlist (src/cratemirror/git.ts). Besides the hand-kept list (ConfigMap
// MIRROR_ALLOWLIST_CONFIGMAP), the mirror reads MIRROR_DERIVED_CONFIGMAP, which this module keeps: the GitHub repositories
// named as git sources by the root Cargo.lock on the default branch of every tracked repo.
//  - The sync's default-branch poll (src/mainci pollMainCi) reads a repo's Cargo.lock when its head moved and stores the
//    sources it names (build_state rows; no live topic, so nothing is planned from them).
//  - The runner writes the ConfigMap when the list changed. It never creates it: the cluster's configuration does, once.
// Only default branches count, so a source added by an unmerged pull request is never served. A derived entry must be on
// github.com (the only host the mirror fetches from), belong to the owner of a tracked repo or of a hand-listed one, and be
// public (the mirror fetches without credentials): a source's visibility is checked when a Cargo.lock first names it, and a
// tracked repo whose `repos` row is private or internal is left out.
import { saveHalving } from "../async-seq.ts";
import type { Db } from "../db/index.ts";
import { normalizeRepo } from "../cratemirror/git.ts";
import { loadMirrorSources, loadRepoToolchains, saveMirrorSources, saveRepoToolchains, type MirrorSources } from "../data/build/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { loadPinnedTargets, saveRepoDeps } from "../data/deps/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { startedByPerson, type ItemRow } from "../item/contract.ts";
import { isFork } from "../github/pushable.ts";
import { depsBackoffMs, slugsOf } from "../deps/policy.ts";
import { DEP_FILES, readDeps, trackedPins } from "../deps/reader.ts";
import { envVar } from "../env.ts";
import { loadRepos } from "../data/mirror/index.ts";
import type { Head } from "../mainci/index.ts";
import type { Querier } from "../mirror.ts";
import { perAlias, type Answer, type Field } from "../github/aliased.ts";
import { MIRROR_ALLOWLIST_CONFIGMAP, MIRROR_ALLOWLIST_DATA_KEY, MIRROR_DERIVED_CONFIGMAP, parseAllowlist } from "./caches.ts";
import type { ConfigMapApi } from "./kube-api.ts";
import { detectToolchain, PRESENCE_FILES, TOOLCHAIN_FILES } from "./toolchain-choice.ts";

export { MIRROR_DERIVED_CONFIGMAP };
/** The runner compares the list with the ConfigMap at most this often. */
export const WRITE_EVERY_MS = 60_000;
/** Cargo.lock blobs per query: they can be several hundred KB each. */
const LOCKS_PER_QUERY = 10;

/** The GitHub repositories (`owner/repo`, lower case) that a Cargo.lock names as git sources, sorted. */
export function cargoLockGitRepos(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/^source = "git\+https:\/\/github\.com\/([^"?#]+)/gm)) {
    const r = normalizeRepo(m[1]!);
    if (r) out.add(r);
  }
  return [...out].sort();
}

/** Repositories per visibility query. */
const REPOS_PER_QUERY = 30;

/** The visibility of `owner/repo`. */
export const visibilityField = (repo: string): Field => {
  const [owner, name] = repo.split("/") as [string, string];
  return { vars: { o: owner, n: name }, decl: "$o: String!, $n: String!", body: "repository(owner: $o, name: $n) { visibility }" };
};

const BLOB = "__typename ... on Blob { text isTruncated }";
const PRESENT = "__typename ... on Blob { byteSize }";
/** The dependency manifests (src/deps/reader.ts) and the toolchain files (src/build/toolchain-choice.ts) read with Cargo.lock, each under the alias `f<j>`. */
const OTHER_FILES = [...new Set([...DEP_FILES, ...TOOLCHAIN_FILES])].filter((p) => p !== "Cargo.lock");
const fileVar = (j: number): string => `x${String.fromCharCode(97 + j)}`;

/** The Cargo.lock blob of a repo at a commit (`object`), with the other dependency manifests (`f<j>`). */
export const lockField = (owner: string, name: string, sha: string): Field => ({
  vars: { o: owner, n: name, e: `${sha}:Cargo.lock`, ...Object.fromEntries(OTHER_FILES.map((p, j) => [fileVar(j), `${sha}:${p}`])) },
  decl: `$o: String!, $n: String!, $e: String!${OTHER_FILES.map((_, j) => `, $${fileVar(j)}: String!`).join("")}`,
  body: `repository(owner: $o, name: $n) { object(expression: $e) { ${BLOB} }${OTHER_FILES.map((_, j) => ` f${j}: object(expression: $${fileVar(j)}) { ${PRESENCE_FILES.includes(OTHER_FILES[j]!) ? PRESENT : BLOB} }`).join("")} }`,
});

type LockObject = { __typename?: string; text?: string | null; isTruncated?: boolean } | null | undefined;

/** The sources a Cargo.lock answer names, or why it could not be read (the older sources are then kept). */
function lockSources(a: Answer): { repos: string[] } | { note: string } {
  if ("error" in a) return { note: `the repository could not be read: ${a.error}` };
  if (!a.node) return { note: "the repository could not be read" };
  const obj = a.node.object as LockObject;
  if (!obj) return { repos: [] };
  if (obj.__typename !== "Blob") return { note: `Cargo.lock is a ${obj.__typename?.toLowerCase() ?? "path"}, not a file` };
  if (obj.isTruncated) return { note: "the Cargo.lock is too large to read" };
  if (typeof obj.text !== "string") return { note: "the Cargo.lock is not text" };
  return { repos: cargoLockGitRepos(obj.text) };
}

/** The dependency manifests and toolchain files an answer holds, by path; null when the repository could not be read. */
export function depFiles(a: Answer): Map<string, string> | null {
  if ("error" in a || !a.node) return null;
  const node = a.node;
  const out = new Map<string, string>();
  const put = (path: string, o: LockObject): void => {
    if (o?.__typename !== "Blob") return;
    if (PRESENCE_FILES.includes(path)) out.set(path, "");
    else if (typeof o.text === "string" && !o.isTruncated) out.set(path, o.text);
  };
  put("Cargo.lock", node.object as LockObject);
  OTHER_FILES.forEach((p, j) => put(p, node[`f${j}`] as LockObject));
  return out;
}

/**
 * Of `repos`, those the mirror can fetch: public on GitHub. A repo with a `repos` row takes the visibility stored there; any
 * other is asked from GitHub, and one GitHub does not show (gone, or private to AutoCraft) is left out.
 */
async function publicRepos(db: Db, client: Querier, repos: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!repos.length) return out;
  const known = new Map<string, string | null>();
  for (const r of (await loadRepos(db, { all: true })).values()) known.set(`${r.owner}/${r.name}`.toLowerCase(), r.visibility?.toLowerCase() ?? null);
  const ask: string[] = [];
  for (const r of repos) {
    const v = known.get(r);
    if (v === "public") out.add(r);
    else if (v == null) ask.push(r);
  }
  for (let i = 0; i < ask.length; i += REPOS_PER_QUERY) {
    const chunk = ask.slice(i, i + REPOS_PER_QUERY);
    const answers = await perAlias(client, chunk.map(visibilityField));
    chunk.forEach((r, j) => {
      const a = answers[j]!;
      if ("node" in a && a.node?.visibility === "PUBLIC") out.add(r);
    });
  }
  return out;
}

/**
 * Reads the Cargo.lock of every head whose sha differs from the one its stored sources (or its stored toolchain) were read at,
 * and stores the public git sources it names, the dependency map and the toolchain its root files ask for. Returns the repos read.
 */
export async function refreshMirrorSources(db: Db, client: Querier, heads: Head[], log: (line: string) => void = () => {}, now: () => number = Date.now): Promise<number> {
  if (!heads.length) return 0;
  const [stored, rows, toolchains] = await db.together(() => Promise.all([loadMirrorSources(db, heads.map((h) => h.repo)), loadRepos(db, { names: heads.map((h) => h.repo), all: true }), loadRepoToolchains(db, heads.map((h) => h.repo))]));
  // A repo without a `repos` row has no owner to read its lockfile from.
  // A head whose dependencies or toolchain were never read under this code is read once more, and one whose read failed after its backoff.
  const at = new Date(now()).toISOString();
  const retry = (s: MirrorSources | undefined): boolean => s?.deps === false && (!s.depsAt || Date.parse(at) - Date.parse(s.depsAt) >= depsBackoffMs(s.depsFails ?? 1));
  const due = heads.filter((h) => { const s = stored.get(h.repo); return (s?.sha !== h.sha || s.deps === undefined || retry(s) || (s.deps === true && toolchains.get(h.repo)?.sha !== h.sha)) && rows.has(h.repo); });
  const tracked = due.length ? [...(await loadTrackedRepos(db)).keys()] : [];
  // What the reads found, stored once after the last of them (also when a read fails, for those before it).
  const saves: Parameters<typeof saveMirrorSources>[1] = [], depRows: Parameters<typeof saveRepoDeps>[1] = [], toolchainRows: Parameters<typeof saveRepoToolchains>[1] = [];
  try {
    await readSources();
  } finally {
    // A row the database rejects is logged and skipped, read again on the next poll; a failed save never hides a failed read.
    const skipped = (what: string) => (r: { repo: string }, e: unknown) => log(`crate mirror: ${r.repo}: ${what} not stored: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    try {
      await saveHalving(saves, (part) => saveMirrorSources(db, [...part]), skipped("git sources"));
      await saveHalving(depRows, (part) => saveRepoDeps(db, [...part], at), skipped("dependencies"));
      await saveHalving(toolchainRows, (part) => saveRepoToolchains(db, [...part]), skipped("toolchain"));
    } catch (e) {
      log(`crate mirror: saving the reads: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
  }
  return due.length;

  async function readSources(): Promise<void> {
    for (let i = 0; i < due.length; i += LOCKS_PER_QUERY) {
      const chunk = due.slice(i, i + LOCKS_PER_QUERY);
      const answers = await perAlias(client, chunk.map((h) => lockField(rows.get(h.repo)!.owner, h.repo, h.sha)));
      const read = chunk.map((h, j) => ({ h, was: stored.get(h.repo), got: lockSources(answers[j]!), files: depFiles(answers[j]!) }));
      // A source already stored was public when it was first named; only new ones are checked.
      const fresh = [...new Set(read.flatMap(({ was, got }) => ("repos" in got ? got.repos.filter((r) => !was?.repos.includes(r)) : [])))];
      const open = await publicRepos(db, client, fresh);
      const save = read.map(({ h, was, got, files }) => {
        const label = `${h.repo}@${h.sha.slice(0, 8)}`;
        if ("note" in got) {
          if (got.note !== was?.note) log(`crate mirror: ${label}: ${got.note}`);
          const fails = files !== null ? {} : { depsFails: was?.sha === h.sha && was.deps === false ? (was.depsFails ?? 1) + 1 : 1, depsAt: at };
          return { repo: h.repo, sources: { sha: h.sha, repos: was?.repos ?? [], note: got.note, deps: files !== null, ...fails } };
        }
        const keep = got.repos.filter((r) => was?.repos.includes(r) || open.has(r));
        const added = keep.filter((r) => !was?.repos.includes(r));
        const closed = got.repos.filter((r) => !keep.includes(r));
        if (added.length) log(`crate mirror: ${label} names git source${added.length === 1 ? "" : "s"} ${added.join(", ")}`);
        if (closed.length) log(`crate mirror: ${label} names git source${closed.length === 1 ? "" : "s"} the mirror cannot fetch (not public): ${closed.join(", ")}`);
        return { repo: h.repo, sources: { sha: h.sha, repos: keep, note: null, deps: true } };
      });
      // The tracked repos each default branch depends on, and how (src/deps). A repo that could not be read keeps its last map.
      const slugs = await slugsOf(tracked);
      const deps = read.flatMap(({ h, files }) => (files ? [{ repo: h.repo, sha: h.sha, deps: trackedPins(readDeps(files).pins, tracked, (n) => slugs.get(n) ?? null) }] : []));
      // The toolchain the root files ask for; a repo that could not be read keeps its last read.
      const reads = read.flatMap(({ h, files }) => (files ? [{ repo: h.repo, read: { sha: h.sha, ...detectToolchain(files) } }] : []));
      for (const r of reads) if (r.read.toolchain !== toolchains.get(r.repo)?.toolchain) log(`toolchain: ${r.repo}@${r.read.sha.slice(0, 8)}: ${r.read.toolchain ?? "none detected"} (${r.read.why})`);
      saves.push(...save);
      depRows.push(...deps);
      toolchainRows.push(...reads);
    }
  }
}

/** The derived allowlist: the stored git sources of the tracked repos that pass the owner and visibility rules, sorted. `listed`: the hand-kept list. */
export async function derivedAllowlist(db: Db, listed: Iterable<string>): Promise<string[]> {
  const tracked = [...(await loadTrackedRepos(db)).keys()];
  const [sources, rows] = await db.together(() => Promise.all([loadMirrorSources(db, tracked), loadRepos(db, { names: tracked, all: true })]));
  const owners = new Set<string>();
  const privateRepos = new Set<string>();
  for (const name of tracked) {
    const row = rows.get(name);
    if (!row) continue;
    const full = `${row.owner}/${name}`.toLowerCase();
    owners.add(full.split("/")[0]!);
    if (row.visibility && row.visibility.toLowerCase() !== "public") privateRepos.add(full);
  }
  for (const r of listed) owners.add(r.split("/")[0]!.toLowerCase());
  const out = new Set<string>();
  for (const s of sources.values()) for (const r of s.repos) if (owners.has(r.split("/")[0]!) && !privateRepos.has(r)) out.add(r);
  return [...out].sort();
}

/** The pull requests of one repo the derived list names at most: the newest are kept. */
export const PULLS_PER_REPO = 50;

/**
 * The PRs open items pin (src/data/deps loadPinnedTargets) whose repo the mirror serves (`served`: `owner/repo`, lower case), as
 * `owner/repo/pull/N`, sorted: a PR that pins a commit of one builds only when the mirror holds its head, also after a squash
 * merge. A fork's PR counts only once a person started or approved it, since the mirror would otherwise fetch any fork's code.
 * At most PULLS_PER_REPO per repo, the newest.
 */
export async function derivedPulls(db: Db, served: ReadonlySet<string>): Promise<string[]> {
  const pinned = await loadPinnedTargets(db);
  const slugs = await slugsOf(pinned.map((t) => t.repo));
  const targets = pinned.flatMap((t) => {
    const slug = slugs.get(t.repo)?.toLowerCase();
    return slug && served.has(slug) ? [{ ...t, slug }] : [];
  });
  const forks = targets.filter((t) => isFork({ repo: t.repo, head_repo: t.headRepo }));
  const rows = forks.length ? await loadItemRows(db, forks) : new Map<string, ItemRow>();
  const byPerson = (t: { repo: string; number: number }): boolean => {
    const r = rows.get(`${t.repo}#${t.number}`);
    return !!r && startedByPerson(r);
  };
  const perRepo = new Map<string, number[]>();
  for (const t of targets) {
    if (forks.includes(t) && !byPerson(t)) continue;
    (perRepo.get(t.slug) ?? perRepo.set(t.slug, []).get(t.slug)!).push(t.number);
  }
  return [...perRepo].flatMap(([slug, ns]) => ns.sort((a, b) => b - a).slice(0, PULLS_PER_REPO).map((n) => `${slug}/pull/${n}`)).sort();
}

/** The ConfigMap text of a derived list, read back by parseAllowlist and the mirror's readAllowlist; `pulls` add no repo. */
export const derivedText = (repos: string[], pulls: string[] = []): string =>
  `# Written by AutoCraft: the git sources named by the default-branch Cargo.lock of the tracked repos, and the open pull requests\n# that pull requests of tracked repos pin.\n${[...repos, ...pulls].map((r) => `${r}\n`).join("")}`;

/** The runner's half: writes MIRROR_DERIVED_CONFIGMAP when the derived list differs from what it holds. */
export class MirrorAllowlistWriter {
  private at = -Infinity;
  private lastNote: string | null = null;
  /** Why the last pass could not write (null when it could). */
  note: string | null = null;
  private readonly api: Pick<ConfigMapApi, "getConfigMap" | "patchConfigMap">;
  private readonly o: { namespace: string; now: () => number; log: (line: string) => void };
  constructor(api: Pick<ConfigMapApi, "getConfigMap" | "patchConfigMap">, o: { namespace: string; now: () => number; log: (line: string) => void }) {
    this.api = api;
    this.o = o;
  }

  private warn(m: string) {
    if (m !== this.lastNote) this.o.log(`crate mirror: ${m}`);
    this.lastNote = m;
    this.note = m;
  }

  async pass(db: Db): Promise<void> {
    if (this.o.now() - this.at < WRITE_EVERY_MS) return;
    this.at = this.o.now();
    const ns = this.o.namespace;
    try {
      const listed = (await this.api.getConfigMap(ns, envVar("MIRROR_ALLOWLIST_CONFIGMAP") ?? MIRROR_ALLOWLIST_CONFIGMAP))?.data?.[MIRROR_ALLOWLIST_DATA_KEY];
      const repos = await derivedAllowlist(db, parseAllowlist(listed ?? ""));
      const cm = await this.api.getConfigMap(ns, MIRROR_DERIVED_CONFIGMAP);
      if (!cm) return this.warn(`ConfigMap ${MIRROR_DERIVED_CONFIGMAP} is missing in ${ns}, so the mirror serves only its hand-kept git allowlist`);
      const was = cm.data?.[MIRROR_ALLOWLIST_DATA_KEY];
      const next = derivedText(repos, await derivedPulls(db, new Set([...repos, ...parseAllowlist(listed ?? "")])));
      if (next !== was) {
        await this.api.patchConfigMap(ns, MIRROR_DERIVED_CONFIGMAP, { data: { [MIRROR_ALLOWLIST_DATA_KEY]: next } });
        const before = new Set(parseAllowlist(was ?? ""));
        const now = new Set(repos);
        const added = repos.filter((r) => !before.has(r)), removed = [...before].filter((r) => !now.has(r));
        this.o.log(`crate mirror: derived git allowlist${added.length ? ` added ${added.join(", ")}` : ""}${removed.length ? ` removed ${removed.join(", ")}` : ""}`);
      }
      this.lastNote = null;
      this.note = null;
    } catch (e) {
      this.warn((e as Error).message.slice(0, 300));
    }
  }
}
