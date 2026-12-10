// Read-only clones of the tracked repos an item's repo depends on (repo_deps), at UPSTREAM_DIR/<repo> in an implementation's
// workspace (the seed's `upstreams`), so its session reads an upstream's code and its history since the pin. A workspace has no
// network: a mirror pod on the workspace's volume (runMirrorPod, src/build/workspace-fetch.ts) fetches them through the crate
// mirror, which serves the same tracked repos to builds. The clones have no credentials, the workspace no network, and they are
// outside /work/src, so they are never part of a change. Each holds the files of the pinned commits and the default branch head,
// and the history between them as commits and trees: the branch is fetched back to the oldest pin's commit time (shallow-since),
// or UPSTREAM_DEPTH commits when no pin was fetched, without file contents (upstreamScript). A clone that fails never fails the
// task: the session is told what it holds. A seed whose clones already hold every pin and the heads AutoCraft last polled runs
// no pod.
import { UPSTREAM_CLONE_TOOL } from "../build/workspace-tools.ts";
import { loadEnvs, addWorkspaceCalls, loadToolCalls, markCalls, type WorkspaceRow } from "../data/build/index.ts";
import { loadRepoDeps } from "../data/deps/index.ts";
import { loadLatestMainHeads, loadRepos } from "../data/mirror/index.ts";
import { StoppedError } from "../agents/call.ts";
import { isFenced } from "../db/fence.ts";
import { envSettings } from "../build/envs.ts";
import { mirrorDown, runMirrorPod } from "../build/workspace-fetch.ts";
import { CALL_GRACE_MS, MAX_CALL_OUTPUT } from "../build/workspaces.ts";
import { slugsOf } from "../deps/policy.ts";
import type { DepPin } from "../deps/reader.ts";
import { parseBranch } from "../github/branch-name.ts";
import type { WorkspaceEnv } from "./workspace.ts";

export const UPSTREAM_DIR = "/work/deps";
/** Commits of the default branch fetched when no pinned commit could be, so the history has no date to start at. */
export const UPSTREAM_DEPTH = 200;
/**
 * The clones' time in the script inside the pod, well inside the pod's deadline. The upstreams are cloned at once, each within it.
 * The session starts only after the clone pod ends, so it waits for the whole pod, at most UPSTREAM_WAIT_MS. That wait counts
 * from before an earlier clone pod is removed, so when removal or the pod's start is slow it can end before the script's time.
 */
export const UPSTREAM_TOTAL_SEC = 180;
/**
 * The most the session waits for the clone pod, counted from before an earlier clone pod is removed: the script's
 * UPSTREAM_TOTAL_SEC and 90 s for that removal, the pod's start and the mirror wait. Those can take longer than 90 s together (the
 * removal up to 60 s, the start up to FETCH_START_MS, the mirror wait up to 30 s), and then the wait ends before the script's own
 * time is up. Past it the pod is deleted and the session starts without the clones, told they are missing.
 */
export const UPSTREAM_WAIT_MS = UPSTREAM_TOTAL_SEC * 1000 + 90_000;
/** The clone pod's name suffix: one per workspace, so a restarted job replaces an earlier clone pod (runMirrorPod `stable`). */
export const UPSTREAM_POD = "deps";
const STAGE = "/tmp/upstreams";

/** One upstream to clone: its tracked name, `owner/name`, default branch and pinned commits. */
export type UpstreamSpec = { repo: string; slug: string; branch: string; pins: string[] };
/** What the pod found for one upstream: the branch head it holds (null: not fetched) and the pinned commits it could not fetch. */
export type UpstreamFound = { head: string | null; missing: string[] };

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** The commits a default branch pins an upstream at: each pin's locked commit, or a rev that is a full commit id. */
export const pinnedCommits = (pins: readonly DepPin[]): string[] =>
  [...new Set(pins.map((p) => p.commit ?? (p.how === "rev" ? p.ref : null)).filter((c): c is string => !!c && SHA.test(c)))].sort();

/** The spec, or null when a part could reach the script as anything but a plain value (a name, branch or slug git would refuse). */
export function upstreamSpec(repo: string, slug: string, branch: string, pins: readonly DepPin[]): UpstreamSpec | null {
  if (!NAME.test(repo) || !SLUG.test(slug) || parseBranch(branch) === null) return null;
  return { repo, slug, branch, pins: pinnedCommits(pins) };
}

/** Where an upstream clone's origin points once it is made: a missing object read there fails at once (the workspace has no network). */
export const UPSTREAM_NO_REMOTE = "/nonexistent/upstream-clone-has-no-network";

/**
 * The script the mirror pod runs, with the clones at `root` and made in `stage`; its arguments are four per upstream (name, url,
 * branch, pins comma-separated). It prints one `UPSTREAM <name> <head|none> <missing pins comma-separated|->` line per upstream
 * and exits 0 whatever a fetch did. The upstreams are cloned at once, each within the script's time. Each clone is made anew in
 * the pod's own /tmp, so git never runs in a directory the session could have shaped, then moved to its place after that is
 * removed (a symlink there is removed, never followed). A session that changes UPSTREAM_DIR while the pod runs can still disturb
 * the move; the clones are only read, by the session itself. Clones of upstreams no longer named, and of upstreams whose head was
 * not fetched, are removed.
 *
 * A clone holds the files of the branch head and of each pin, and the commits and trees of the history between them without file
 * contents (a blob:none fetch): a busy upstream's history since an old pin can be many times the size of its tree. Its origin
 * then points nowhere and rename detection is off, so `git log`, `--name-status` and a diff of a pin and the head work without the
 * network, and a command that needs a file of a commit between fails at once.
 */
export const upstreamScript = (root: string, stage: string): string => `set -u
root=${root}
stage=${stage}
clean() { [ -L "$1" ] || [ ! -d "$1" ] || chmod -R u+w "$1" 2>/dev/null; rm -rf "$1"; }
if [ -L "$root" ] || { [ -e "$root" ] && [ ! -d "$root" ]; }; then rm -f "$root"; fi
mkdir -p "$root" "$stage" && chmod u+w "$root" || { echo "ERROR cannot write $root"; exit 2; }
keep=" "
k=0
for a in "$@"; do
  [ $((k % 4)) -eq 0 ] && keep="$keep$a "
  k=$((k + 1))
done
for d in "$root"/* "$root"/.[!.]*; do
  [ -e "$d" ] || [ -L "$d" ] || continue
  case "$keep" in *" \${d##*/} "*) ;; *) clean "$d" ;; esac
done
end=$(($(date +%s) + ${UPSTREAM_TOTAL_SEC}))
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$d" "$@"; }
f() {
  s=$((end - $(date +%s)))
  [ "$s" -gt 0 ] || { echo "$name: no time left" >&2; return 1; }
  out=$(timeout -k 5 "$s" git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$d" fetch --quiet --no-tags --no-recurse-submodules --no-write-fetch-head origin "$@" 2>&1) || { echo "$out" | tail -n 2 | sed "s|^|$name: |" >&2; return 1; }
}
one() {
  name=$1 url=$2 branch=$3 pins=$4
  d=$stage/$name
  t=$root/$name
  clean "$d"
  spec="+refs/heads/$branch:refs/remotes/origin/$branch"
  # The head's files first, then each pin's: a pin's fetch sends only what the head does not hold.
  if ! git init -q "$d" || ! g remote add origin "$url" || ! f --depth=1 "$spec"; then
    clean "$d"; clean "$t"; echo "UPSTREAM $name none \${pins:--}"; return
  fi
  missing=""
  since=""
  for p in $(echo "$pins" | tr , ' '); do
    g cat-file -e "$p^{commit}" 2>/dev/null || f --depth=1 "$p" || { missing="$missing,$p"; continue; }
    c=$(g log -1 --format=%ct "$p" 2>/dev/null) || continue
    if [ -z "$since" ] || [ "$c" -lt "$since" ]; then since=$c; fi
  done
  # The history back to the oldest pin, without file contents. A branch head older than the oldest pin selects no commits
  # since it: then a fixed depth.
  if [ -z "$since" ] || ! f --filter=blob:none --shallow-since="@$since +0000" "$spec"; then f --filter=blob:none --depth=${UPSTREAM_DEPTH} "$spec"; fi
  head=$(g rev-parse --verify --quiet "refs/remotes/origin/$branch^{commit}") || head=none
  [ "$head" = none ] || { g remote set-url origin ${UPSTREAM_NO_REMOTE} && g config diff.renames false && g -c advice.detachedHead=false checkout -q -f --detach "$head"; } || head=none
  clean "$t"
  if [ "$head" != none ]; then
    if mv -T "$d" "$t"; then chmod -R a-w "$t"; else clean "$t"; head=none; fi
  fi
  clean "$d"
  missing=\${missing#,}
  echo "UPSTREAM $name $head \${missing:--}"
}
while [ $# -ge 4 ]; do
  one "$1" "$2" "$3" "$4" &
  shift 4
done
wait
exit 0`;

/** The script the mirror pod runs (upstreamScript at UPSTREAM_DIR). */
export const UPSTREAM_SH = upstreamScript(UPSTREAM_DIR, STAGE);

/** The mirror pod's command for `specs`. */
export const upstreamCommand = (specs: readonly UpstreamSpec[]): string[] =>
  ["/bin/sh", "-c", UPSTREAM_SH, "upstreams", ...specs.flatMap((s) => [s.repo, `https://github.com/${s.slug}.git`, s.branch, s.pins.join(",")])];

/** The pod's report per upstream named in `specs`; an upstream without a line, or with one that does not read, holds nothing. */
export function parseUpstreamLog(log: string, specs: readonly UpstreamSpec[]): Map<string, UpstreamFound> {
  const out = new Map<string, UpstreamFound>();
  for (const line of log.split("\n")) {
    const m = /^UPSTREAM (\S+) ([0-9a-f]{40}|none) (\S+)$/.exec(line.trim());
    const spec = m && specs.find((s) => s.repo === m[1]);
    if (!m || !spec) continue;
    const missing = m[3] === "-" ? [] : m[3]!.split(",").filter((c) => spec.pins.includes(c));
    out.set(spec.repo, { head: m[2] === "none" ? null : m[2]!, missing });
  }
  for (const s of specs) if (!out.has(s.repo)) out.set(s.repo, { head: null, missing: s.pins });
  return out;
}

/**
 * One upstream as the session is told of it: where its clone is, the default branch, how the item's default branch pins it, the
 * branch head the clone holds (null: none), the pinned commits it lacks, and why it was not cloned at all (null: it was).
 */
export type Upstream = { repo: string; slug: string; dir: string; branch: string; pins: DepPin[]; head: string | null; missing: string[]; skipped: string | null };
/** The upstreams of a workspace's repo, and why none could be cloned (null: the pod ran). */
export type UpstreamClones = { upstreams: Upstream[]; problem: string | null };

/** What a clone call records beside its output: the specs it ran (its args) and what it found per upstream (its result). */
type CloneArgs = { upstreams: UpstreamSpec[] };
type CloneResult = { output: string; found?: Record<string, UpstreamFound> };

const readJson = <T>(text: string | null): Partial<T> => {
  try {
    const v: unknown = text ? JSON.parse(text) : null;
    return v && typeof v === "object" ? (v as Partial<T>) : {};
  } catch {
    return {};
  }
};

/**
 * What the workspace's clones hold when they already hold what `specs` want, else null: the workspace's latest clone call ran the
 * same specs, ended done, and found every pin and, per upstream, the head AutoCraft last polled on its default branch.
 */
async function alreadyHeld(env: WorkspaceEnv, w: WorkspaceRow, specs: readonly UpstreamSpec[]): Promise<Map<string, UpstreamFound> | null> {
  const last = (await loadToolCalls(env.db, w.id, { tool: UPSTREAM_CLONE_TOOL })).at(-1);
  if (last?.state !== "done" || JSON.stringify(readJson<CloneArgs>(last.args).upstreams) !== JSON.stringify(specs)) return null;
  const found = readJson<CloneResult>(last.result).found ?? {};
  const heads = await loadLatestMainHeads(env.db, specs.map((x) => x.repo));
  const out = new Map<string, UpstreamFound>();
  for (const x of specs) {
    const f = found[x.repo];
    if (!f?.head || f.missing?.length || heads.get(x.repo)?.head_sha !== f.head) return null;
    out.set(x.repo, { head: f.head, missing: [] });
  }
  return out;
}

/**
 * Clones the upstreams of workspace `w`'s repo (repo_deps of its default branch) into the workspace through the crate mirror,
 * recorded as a seed call of the workspace. Undefined when the repo depends on no tracked repo. Only public upstreams are
 * cloned: the mirror fetches without credentials. Never throws but for a stop or a lost leader fence: anything else that goes
 * wrong is the result's `problem`, with the call marked failed.
 */
export async function cloneUpstreams(env: WorkspaceEnv, w: WorkspaceRow): Promise<UpstreamClones | undefined> {
  const db = env.db;
  const now = env.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const upstreams: Upstream[] = [];
  let row: number | null = null;
  try {
    const deps = await loadRepoDeps(db, { repos: [w.repo] });
    if (!deps.length) return undefined;
    const names = deps.map((d) => d.upstream);
    const [repos, slugs] = await Promise.all([loadRepos(db, { names }), slugsOf(names)]);
    const specs: UpstreamSpec[] = [];
    for (const d of deps) {
      const r = repos.get(d.upstream);
      const slug = slugs.get(d.upstream) ?? null;
      const branch = r?.default_branch ?? "main";
      const spec = slug ? upstreamSpec(d.upstream, slug, branch, d.pins) : null;
      const skipped = r?.visibility !== "public" ? "it is not a public repository, and the crate mirror fetches only public ones"
        : spec ? null : "its owner, name or default branch is not known in a form AutoCraft fetches";
      upstreams.push({ repo: d.upstream, slug: slug ?? d.upstream, dir: `${UPSTREAM_DIR}/${d.upstream}`, branch, pins: d.pins, head: null, missing: pinnedCommits(d.pins), skipped });
      if (spec && !skipped) specs.push(spec);
    }
    if (!specs.length) return { upstreams, problem: null };
    const held = await alreadyHeld(env, w, specs);
    if (held) {
      for (const u of upstreams) Object.assign(u, held.get(u.repo) ?? {});
      env.log(`workspace ${w.id}: upstream clones kept (${specs.map((x) => x.repo).join(", ")})`);
      return { upstreams, problem: null };
    }
    const s = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null });
    if (!s.crateMirror) return { upstreams, problem: "the workspace's environment has no crate mirror" };
    await env.stop?.();
    row = (await addWorkspaceCalls(db, [{
      workspace_id: w.id, n: null, tool: UPSTREAM_CLONE_TOOL, args: JSON.stringify({ upstreams: specs } satisfies CloneArgs), state: "running", result: null, created_at: iso(), started_at: iso(),
      deadline_at: new Date(now() + UPSTREAM_WAIT_MS + CALL_GRACE_MS).toISOString(), finished_at: null, run_id: null,
    }]))[0]!;
    const r = await runMirrorPod(db, env.api, w.id, row, upstreamCommand(specs), { now, stable: UPSTREAM_POD, limitMs: UPSTREAM_WAIT_MS });
    const problem = "text" in r ? r.text
      : r.pod.status?.phase === "Succeeded" ? null
      : mirrorDown(r.pod) ? "the crate mirror did not accept connections within 30 s"
      : `the clone pod failed: ${r.log.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || r.pod.status?.reason || "no output"}`;
    const found = "text" in r ? new Map<string, UpstreamFound>() : parseUpstreamLog(r.log, specs);
    for (const u of upstreams) Object.assign(u, found.get(u.repo) ?? {});
    const result: CloneResult = { output: ("text" in r ? r.text : r.log).slice(0, MAX_CALL_OUTPUT), found: Object.fromEntries(found) };
    await markCalls(db, [{ id: row, set: { state: problem ? "failed" : "done", result: JSON.stringify(result), finished_at: iso() } }]);
    env.log(`workspace ${w.id}: upstream clones ${problem ? "failed" : "made"} (${specs.map((x) => x.repo).join(", ")})`);
    return { upstreams, problem };
  } catch (e) {
    if (e instanceof StoppedError || isFenced(e)) throw e;
    const problem = String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 300);
    if (row !== null) await markCalls(db, [{ id: row, set: { state: "failed", result: JSON.stringify({ output: problem } satisfies CloneResult), finished_at: iso() } }]).catch(() => {});
    env.log(`workspace ${w.id}: upstream clones failed (${problem})`);
    return { upstreams, problem };
  }
}
