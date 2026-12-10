// Repair of AutoCraft's clone of a repo (src/github/git.ts, the clones under fixupDir()) when it holds a commit without all the
// objects under it. A fetch cut off partway (its process killed mid-write) can leave a commit and its top tree in the clone but
// blobs or trees under it missing; git then counts the commit as present, so later fetches of it bring nothing, and every `git
// archive` of it fails. The repair fetches the commit alone (`--depth=1`) into a fresh temporary bare repository with no
// alternates, so the negotiation cannot claim the incomplete commit, and copies the missing objects across (`pack-objects
// --stdout | unpack-objects`), a missing tree with everything under it. A missing tree hides the objects under it, so the clone is
// listed again after each copy, for at most REPAIR_ROUNDS rounds. Loose-object temporary files a killed write left
// (`objects/??/tmp_obj_*`) older than a fetch's time limit are removed first.
//
// The seed (src/build/workspace-launch.ts withArchive), the size measure and the session's workspace call it once when the tree
// cannot be read, and the push path (src/task/gate.ts pushRepairing, with `history`) calls it for each parent of the commit when
// git could not read an object of it while pushing; objects still missing after it, or a push that still cannot read them, are
// CloneIncompleteError, which ends the task's run on the named `clone-incomplete` hold for that head (src/task/session.ts runTask,
// src/item/next.ts queuedHold), never another workspace.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EXEC_TIMEOUT_MS } from "../github/exec.ts";
import { exec, GIT_ENV, gitDirEnv, Git, HARDENING, NETWORK_GIT_TIMEOUT_MS } from "../github/git.ts";
import { sweepLooseLeftovers } from "../github/fetch-lock.ts";
import { ownerOf } from "../owners.ts";
import { LocalInputError } from "./kube-api.ts";

/** Rounds of listing and copying one repair makes at most: a missing tree hides what is under it until it is copied. */
export const REPAIR_ROUNDS = 3;
/** Rounds a repair that also restores lost history makes at most (`history`): each fetches and copies the commits lost so far, one generation further down. */
export const REPAIR_HISTORY_ROUNDS = 20;
/** Missing object ids an error text names at most; a stored end and a wait keep no more than these. */
export const NAMED_MISSING = 3;

/**
 * `git archive` of `sha` in AutoCraft's clone of `repo` failed, for `reason` (git's last stderr line). A LocalInputError: an exec
 * streaming it to a pod did not fail on its connection.
 */
export class SourceArchiveError extends LocalInputError {
  readonly repo: string;
  readonly sha: string;
  readonly reason: string;
  constructor(repo: string, sha: string, reason: string) {
    super(`git archive failed: ${reason}`);
    this.repo = repo;
    this.sha = sha;
    this.reason = reason;
  }
}

/**
 * AutoCraft's clone of `repo` lacks `missing`, objects of the tree of `sha`, and a fresh fetch of the commit did not bring them
 * (`ending`: what the text says instead of that, when no fetch of the commit was made).
 * Neither an infra failure nor a reason to make another workspace: the same commit fails the same way.
 */
export class CloneIncompleteError extends Error {
  readonly repo: string;
  readonly sha: string;
  readonly missing: string[];
  constructor(repo: string, sha: string, missing: string[], ending?: string) {
    super(cloneIncompleteText(repo, sha, missing, ending));
    this.repo = repo;
    this.sha = sha;
    this.missing = missing;
  }
}

/** What an incomplete clone says: the commit, how many objects it lacks and the first of them. */
export const cloneIncompleteText = (repo: string, sha: string, missing: string[], ending = "and fetching the commit again did not bring them"): string =>
  `AutoCraft's clone of ${repo} lacks ${missing.length} object${missing.length === 1 ? "" : "s"} of ${sha.slice(0, 8)} (${missing.slice(0, NAMED_MISSING).join(", ")}${missing.length > NAMED_MISSING ? ", …" : ""}), ${ending}`;

/**
 * Whether an error text (a failed workspace's) is an incomplete clone's (cloneIncompleteText). Only its start is read: a stored
 * failure is cut to a few hundred characters, which can drop the end of a long repo name's text.
 */
export const isCloneIncompleteText = (text: string): boolean => /AutoCraft's clone of \S+ lacks \d+ objects? of [0-9a-f]+ \(/.test(text);

/**
 * git's words for a local object it cannot read (a missing or broken object in the clone). `unable to read` and `could not read`
 * leave out git's credential prompts and a remote that went away (`unable to read askpass response`, `unable to read credential`,
 * `could not read Username`, `could not read from remote repository`), which are no object's.
 */
export const GIT_READ_ERROR = /unable to read(?! (?:askpass|credential))|could not read(?! (?:username|password|from remote))|bad object|bad tree|invalid object|not a valid object|missing (?:blob|tree|commit)|could not parse (?:commit|tree|object)/i;

/** Fetches commit `sha` of `repo` into the bare repository at `dir` (empty, made for the repair); throws when the fetch fails. */
export type RepairFetch = (dir: string, repo: string, sha: string) => Promise<void>;

/** The repair's fetch: the commit alone from GitHub, as AutoCraft's clones fetch it (src/build/workspace-launch.ts cloneWith). */
export const githubRepairFetch: RepairFetch = async (dir, repo, sha) => {
  const g = new Git(exec, dirname(dir), basename(dir));
  await g.must(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${ownerOf(repo)}/${repo}.git`, `+${sha}:refs/repair/head`]);
};

/**
 * The objects of the tree of commit `sha` that the clone lacks (`rev-list --objects --missing=print`), only that commit's own
 * tree (`--no-walk`): what an archive and the size measure read. A missing tree hides the objects under it. Throws when git
 * cannot list them.
 */
export async function missingObjects(g: Pick<Git, "must">, sha: string): Promise<string[]> {
  const out = await g.must(["rev-list", "--objects", "--missing=print", "--no-walk", sha]);
  return out.split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1).trim()).filter(Boolean);
}

/**
 * The commits reachable from `sha` that the clone lacks (`rev-list --missing=print`, commits only, the whole history), a parent a
 * fetch cut off partway never wrote. Throws when git cannot list them.
 */
export async function missingCommits(g: Pick<Git, "must">, sha: string): Promise<string[]> {
  const out = await g.must(["rev-list", "--missing=print", sha]);
  return out.split("\n").filter((l) => l.startsWith("?")).map((l) => l.slice(1).trim()).filter(Boolean);
}

/** Repairs running in this process, per clone and commit: a second caller waits for the first one's answer. */
const running = new Map<string, Promise<RepairResult>>();

/** `restored`: objects copied into the clone (a missing tree's with all under it); `missing`: what it still lacks after the repair (empty when it is whole). */
export type RepairResult = { restored: number; missing: string[] };

/**
 * Repairs AutoCraft's clone `g` of `repo` for commit `sha`: removes loose-object temporary files older than a fetch's time limit,
 * lists the objects of the commit's tree it lacks, and when there are any fetches the commit into a temporary repository and
 * copies them across, until none are missing or a round restores nothing new (at most REPAIR_ROUNDS). A clone that lacks nothing
 * fetches nothing. A failed fetch throws (a network failure is the network's, not the clone's); a fetch that does not bring the
 * objects leaves them in `missing`. The temporary repository is removed afterwards.
 *
 * `history`: the commits behind `sha` that the clone lacks are restored too (each fetched alone, with its tree, one round per
 * generation of lost parents, at most REPAIR_HISTORY_ROUNDS) and named in `missing` when they stay lost: a merge of the commit
 * reads its ancestors.
 */
export async function repairClone(g: Git, repo: string, sha: string, o: { fetch?: RepairFetch; history?: boolean } = {}): Promise<RepairResult> {
  const key = `${g.dir}\0${sha}\0${o.history ? "history" : ""}`;
  const known = running.get(key);
  if (known) return await known;
  const p = repair(g, repo, sha, o.fetch ?? githubRepairFetch, !!o.history);
  running.set(key, p);
  try {
    return await p;
  } finally {
    running.delete(key);
  }
}

async function repair(g: Git, repo: string, sha: string, fetch: RepairFetch, history: boolean): Promise<RepairResult> {
  await sweepLooseLeftovers(g.dir, NETWORK_GIT_TIMEOUT_MS);
  const lostOf = async (): Promise<string[]> => history ? await missingCommits(g, sha) : [];
  let missing = [...await missingObjects(g, sha), ...await lostOf()];
  if (!missing.length) return { restored: 0, missing };
  const root = await mkdtemp(join(tmpdir(), "clone-repair-"));
  const dir = join(root, "repo.git");
  let restored = 0;
  try {
    await mkdir(dir);
    await new Git(exec, root, "repo.git").must(["init", "--bare", "--quiet", "."]);
    const tried = new Set<string>();
    let head = false;
    for (let round = 0; round < (history ? REPAIR_HISTORY_ROUNDS : REPAIR_ROUNDS) && missing.some((m) => !tried.has(m)); round++) {
      const want = missing.filter((m) => !tried.has(m));
      for (const m of want) tried.add(m);
      // The head's own objects come with a fetch of the head; a lost commit is fetched by its id.
      const lost = history ? new Set(await lostOf()) : new Set<string>();
      if (!head && want.some((m) => !lost.has(m))) { await fetch(dir, repo, sha); head = true; }
      for (const m of want) if (lost.has(m)) await fetch(dir, repo, m);
      // The missing objects the fetched repository has, each with everything under it.
      const have = await gitIn(dir, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], want.join("\n") + "\n");
      if (have.code !== 0) throw new Error(`git cat-file failed in the repair's fetch: ${lastLine(have.err) || `exit ${have.code}`}`);
      const found = have.out.split("\n").filter((l) => /^[0-9a-f]{40,64} (blob|tree|commit|tag)$/.test(l)).map((l) => l.split(" ")[0]!);
      if (!found.length) break;
      const list = await gitIn(dir, ["rev-list", "--objects", "--no-walk", "--stdin"], found.join("\n") + "\n");
      if (list.code !== 0) throw new Error(`git rev-list failed in the repair's fetch: ${lastLine(list.err) || `exit ${list.code}`}`);
      const ids = [...new Set(list.out.split("\n").map((l) => l.split(" ")[0]!).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))];
      await copyObjects(dir, g.dir, ids);
      restored += ids.length;
      missing = [...await missingObjects(g, sha), ...await lostOf()];
    }
  } finally {
    // A snapshot of the commit stays in the temp directory when this fails: the operator is told where.
    await rm(root, { recursive: true, force: true }).catch((e: unknown) => console.error(`clone repair: ${root} was not removed: ${(e as Error).message}`));
  }
  return { restored, missing };
}

const envOf = (dir: string): NodeJS.ProcessEnv => ({ ...process.env, ...GIT_ENV, ...gitDirEnv(dir) });
const lastLine = (s: string): string => s.trim().split("\n").filter((l) => l.trim()).pop() ?? "";

/** A local git command in the bare repository `dir`, with `input` on stdin. */
function gitIn(dir: string, args: string[], input: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok, fail) => {
    const p = spawn("git", [...HARDENING, ...args], { env: envOf(dir), stdio: ["pipe", "pipe", "pipe"], timeout: EXEC_TIMEOUT_MS });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", fail);
    p.on("close", (code) => ok({ code: code ?? 1, out, err }));
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}

/** Copies objects `ids` from the repository `from` into `to`: `pack-objects --stdout` in one, `unpack-objects` in the other. */
async function copyObjects(from: string, to: string, ids: string[]): Promise<void> {
  const pack = spawn("git", [...HARDENING, "pack-objects", "--stdout", "-q"], { env: envOf(from), stdio: ["pipe", "pipe", "pipe"], timeout: EXEC_TIMEOUT_MS });
  const unpack = spawn("git", [...HARDENING, "unpack-objects", "-q"], { env: envOf(to), stdio: ["pipe", "ignore", "pipe"], timeout: EXEC_TIMEOUT_MS });
  let packErr = "", unpackErr = "";
  pack.stderr.on("data", (d) => (packErr += d));
  unpack.stderr.on("data", (d) => (unpackErr += d));
  const closed = (p: typeof pack | typeof unpack) => new Promise<number | string | null>((ok) => {
    p.on("close", (code, signal) => ok(code ?? signal));
    p.on("error", () => ok(null));
  });
  const [packed, unpacked] = [closed(pack), closed(unpack)];
  // An unpack that ends before it read the whole pack unpipes it: pack-objects would block on a full pipe and never end.
  let stopped = false;
  const stopPack = (): void => { if (pack.exitCode === null && pack.signalCode === null) { stopped = true; pack.kill(); } };
  unpack.on("close", (code) => { if (code !== 0) stopPack(); });
  unpack.on("error", stopPack);
  pack.stdin.on("error", () => {});
  unpack.stdin.on("error", () => {});
  pack.stdout.pipe(unpack.stdin);
  pack.stdin.end(ids.join("\n") + "\n");
  const [a, b] = await Promise.all([packed, unpacked]);
  if (a !== 0 && !stopped) throw new Error(`git pack-objects failed: ${lastLine(packErr) || `exit ${a}`}`);
  if (b !== 0) throw new Error(`git unpack-objects failed: ${lastLine(unpackErr) || `exit ${b}`}`);
}
