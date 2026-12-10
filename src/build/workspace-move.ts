// A session build pod (workspace-build.ts) must run on its workspace's node, since it mounts the workspace's local-path volume.
// When that node has no room for it (Unschedulable for MOVE_UNSCHEDULABLE_MS) or takes no pods (cordoned, not ready or tainted
// when the command starts), a command whose result is only its output and exit status (movableWhy) runs on another node:
//
// 1. Node: the warm cache reaches a pod only through its node's claim `craft-warm-<node>`, a hostPath volume pinned to that
//    node (warm-mount.ts), so a moved pod's node is fixed when the pod is made, and AutoCraft chooses it. Candidates are the
//    other nodes whose fresh warm status holds the repository's key, whose version decideWarm accepts for the workspace's
//    toolchain, CI env and target, whose warm disk is not too full, and that take pods; a version built from the working tree's
//    Cargo.lock comes first, then the one with the most CPU not requested by the build namespace's pods. A version built from
//    another Cargo.lock serves too (moveWarmUse): step 3 brings the crates it lacks, and cargo rebuilds what the lock changed.
//    A moved pod Unschedulable for MOVE_UNSCHEDULABLE_MS is deleted and the next candidate tried; the last one waits ("waiting
//    for build room in the cluster"). A version the warm copy refuses (it started cold), and a moved pod that ends or cannot
//    pull its images before the tree arrives, count as tried too: the command goes on waiting, never fails for the move itself.
//    When the on-node pod is already gone (step 3), it is made again (onNodeBuildPod, as startBuildPod made it) before the moved
//    pod is deleted, so the call has a pod. Only a quota refusal deletes the moved pod first, to free its share: until the
//    on-node pod is made, the call has no pod and still reads as waiting (remakeWait). The call fails only when that pod cannot
//    be made again: the workspace is gone, not ready, on a new pod or set to a new commit, the moved pod names no command, or
//    the create is refused or still fails after REMAKE_LIMIT_MS (a conflict with the deleted pod, a quota refusal or a
//    transient error is tried again until then). A move that is stopped (the call killed) leaves the pods to the kill.
//    While it is made again the call counts as running for the workspace's other commands (remakingCalls), which wait behind it
//    (one build pod per workspace); the remake itself gives way, in the workspace's lane, to a pod another command made first.
// 2. Pod: movedBuildPodSpec (workspace-pods.ts) on a volume of its own, its target and CARGO_HOME filled from that node's warm
//    version by the workspace pod's init containers, with the on-node pod's image, env and resources. The on-node pod stays
//    while the moved one starts: if it gets its node first, the moved one is deleted and the command runs where it was.
// 3. Tree: once the moved pod runs, the on-node pod is deleted (a call the workspace's files then show started is left to it)
//    and SNAPSHOT_SH in the workspace pod lists the working tree through a temporary index (uncommitted and untracked files
//    included, ignored ones not; the session's branch, HEAD and index are untouched) and streams it as tar, with the external
//    checkouts, the command's stdin file, and the crate files, index entries and git databases the tree's Cargo.lock needs that
//    the moved pod's CARGO_HOME lacks (HAVE_SH lists them there), from the workspace's CARGO_HOME, which its dependency fetch
//    filled. The moved pod has no network. The job pipes that stream into RECEIVE_SH in the moved pod without holding more than
//    PIPE_HIGH_BYTES of it. Every file arrives with a new mtime, so cargo rebuilds the repository's own crates over the warm
//    target and keeps the warm dependencies; the tree then becomes a one-commit git repository for build scripts and tests that
//    call git. A failed unpack ends the snapshot. After three failed copies the on-node pod is made again and the moved pod
//    deleted: the command waits for the workspace's node.
// 4. Call: the moved pod runs the command with `ws run --build-pod` on its own volume. The job copies the call's files back
//    into the workspace's call files (READ_SH, WRITE_SH: the start in the workspace pod's clock, the log as it grows, the
//    duration, exit and kill), so the workspace's helper and the session's tool result read it as for an on-node build pod.
//    The pod waits for that copy before it ends. A call the workspace already ended (killed there) is killed in the pod.
//    Before the call's exit is copied, CHANGED_SH lists what the command changed in the moved pod's tree against its snapshot
//    commit: a Cargo.lock cargo rewrote is copied back (LOCK_SH) when the workspace's Cargo.lock is still the snapshot's, and
//    a note at the end of the call's log names the other files (`.snap.new` files, golden files a test wrote, ignored ones
//    included), which stay on that node, so the session knows to run the command again on its own node to get them. The note
//    is made once per call and kept on the moved pod's volume.
//
// Only cargo check, clippy, test, `nextest run` and `fmt --check` move (the moved pod carries cargo's state only). Besides the
// target they may write Cargo.lock and files in the tree, which step 4 brings back or names; anything else that may write
// outside the target waits for the workspace's node, and so does every command while the setting
// workspace_build_elsewhere is off, in a workspace without the CI layout, in a tree with submodules, and in a repository
// without a usable warm version. The mover of a call runs in the job that made its build pod and tries a failed look again; one
// that gives up, or a job that restarts, is followed by a new mover at the next look at the call, which resumes from the pods
// it finds (the tree's arrival and the copied log are on the volumes, not in memory).
import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { envVar } from "../env.ts";
import { loadEnvs } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { nodeRefusal, podRequest, toCapNode } from "./capacity.ts";
import { envSettings } from "./envs.ts";
import { KubeError, type CapacityApi, type ConfigMapApi, type ExecResult, type KPod, type KubeApi } from "./kube-api.ts";
import { PULL_LIMIT_MS, PULL_REASONS, quantity } from "./pods.ts";
import { repoSizing } from "./sizing.ts";
import { COPY_MARK_FILE, decideWarm, WARM_COPY_CONTAINER, type WarmInputs, type WarmUse } from "./warm-mount.ts";
import { STATUS_NAMESPACE, WarmStatus, type WarmNode } from "./warm-status.ts";
import { warmKeyOf } from "./tasks.ts";
import { WARM_NODE_MAX_FS_PCT, workspaceEnvHash, workspaceStorageBytes } from "./workspace-layout.ts";
import { ciLayoutOf } from "./workspace-launch.ts";
import { inLane, onNodeBuildPod } from "./workspace-build.ts";
import { BUILD_CALL_LABEL, BUILD_CONTAINER, buildCallOf, buildPodName, buildReseeds, buildSelector, MOVED_LABEL, MOVED_RELAYED_FILE, MOVED_TREE_FILE, MOVED_TREE_WAIT_SEC, movedBuildPodSpec } from "./workspace-pods.ts";
import { WS_POD_PATH } from "./workspace.ts";
import { cleanOutput, execInWorkspace, getWorkspace } from "./workspaces.ts";

/** How long a build pod waits Unschedulable before its command moves, and how often a mover looks. Tests shorten them. */
export const moveTiming = { unschedulableMs: 60_000, pollMs: 2000, relayMs: 1000, planEveryMs: 60_000 };
/** Bytes of the tree stream held between the workspace pod's exec and the moved pod's before the first is paused. */
const PIPE_HIGH_BYTES = 8 * 1024 * 1024;
/** Bytes of a call's log one copy pass moves. */
const RELAY_CHUNK = 1024 * 1024;
const CALLS = "/work/.ws/calls";
/** The tree copy's limit: inside the moved pod's own wait for the tree (MOVED_TREE_WAIT_SEC), so a copy never outlasts it. */
const TREE_TIMEOUT_MS = Math.max(60, MOVED_TREE_WAIT_SEC - 180) * 1000;

export type MoveIo = { db: Db; api: KubeApi; workspaceId: number };

// ---- which commands move ----------------------------------------------------------------------------------------

// The cargo subcommands whose result is their output and exit status: they write below the target dir and CARGO_HOME, which
// is all the moved pod carries, and may also rewrite Cargo.lock or leave files in the tree (insta's `.snap.new`, golden files
// a test writes); the relay copies Cargo.lock back when it can and names the others in the call's output (CHANGED_SH). Flags
// of them that write elsewhere.
const CARGO_READS = new Set(["check", "c", "clippy", "test", "t"]);
const CARGO_WRITES = /^--(?:target-dir|fix|bless|out-dir|artifact-dir|allow-dirty|allow-staged|config)(?:=|$)/;
// The env assignments a moved command may make: logging, output style, test threads and compiler flags. Any other one may
// move the target, bless snapshots into the tree or swap the compiler, so it waits.
const SAFE_ENV = /^(?:RUST_LOG|RUST_BACKTRACE|RUST_LIB_BACKTRACE|RUST_TEST_THREADS|RUST_TEST_NOCAPTURE|RUST_MIN_STACK|RUSTFLAGS|RUSTDOCFLAGS|CARGO_TERM_[A-Z_]+|CARGO_INCREMENTAL|CARGO_BUILD_JOBS|NEXTEST_[A-Z_]+|TERM|NO_COLOR|CLICOLOR(?:_FORCE)?|COLUMNS|LANG|LC_[A-Z]+|TZ|CI)=/;
// Compiler flags that write files of their own.
const FLAGS_WRITE = /emit|out-dir|incremental|(?:^|\s)-o/;
// Commands that may stand around a cargo one and only read (output filters and the like). sort, uniq and sed have their own
// checks; tee, xargs and find never move. git is not here: the moved pod's repository is a one-commit snapshot, so log,
// status and diff would print something else there.
const HARMLESS = new Set(["cd", "true", "false", "pwd", "echo", "tail", "head", "grep", "egrep", "fgrep", "rg", "wc", "cut", "tr", "cat", "ls", "test", "["]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const NESTED = "it redirects output or runs a nested command, which may write into the tree";
const UNCLEAR = "its quoting is not clear enough to tell what it runs";

/** `exp`: the shell expands the word after this check (`$`, a brace list or a glob outside single quotes). */
type Word = { word: string; raw: string; exp: boolean };
type Tok = Word | { op: string; fd?: string };
const isOp = (t: Tok | undefined): t is { op: string; fd?: string } => !!t && "op" in t;

/**
 * The words (unquoted value and source text) and operators of `s` as the shell splits them, or why it cannot be read with
 * confidence: unbalanced quotes, `$'…'`, and a nested command (`$(…)`, backticks, also inside double quotes) refuse.
 */
function shellTokens(s: string): Tok[] | string {
  const out: Tok[] = [];
  let word: string | null = null;
  let raw = "";
  let bare = "";
  let exp = false;
  const flush = () => {
    if (word !== null) out.push({ word, raw, exp: exp || /\{[^{}]*(?:,|\.\.)[^{}]*\}|[*?[]/.test(bare) });
    word = null;
    raw = "";
    bare = "";
    exp = false;
  };
  /** `how`: bare text (expanded: `$`, braces, globs), double-quoted (`$` expanded) or literal. */
  const add = (v: string, r: string, how: "bare" | "double" | "literal") => {
    word = (word ?? "") + v;
    raw += r;
    if (how === "bare") bare += v;
    if (how !== "literal" && v.includes("$")) exp = true;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    const rest = s.slice(i);
    if (c === " " || c === "\t") {
      flush();
      i++;
    } else if (c === "\n") {
      flush();
      out.push({ op: ";" });
      i++;
    } else if (c === "#" && word === null) {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "\\") {
      if (i + 1 >= s.length) return UNCLEAR;
      if (s[i + 1] !== "\n") add(s[i + 1]!, s.slice(i, i + 2), "literal");
      i += 2;
    } else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return UNCLEAR;
      add(s.slice(i + 1, j), s.slice(i, j + 1), "literal");
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let v = "";
      for (;;) {
        if (j >= s.length) return UNCLEAR;
        const d = s[j]!;
        if (d === '"') break;
        if (d === "`" || (d === "$" && s[j + 1] === "(")) return NESTED;
        if (d === "\\" && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1]!)) {
          if (s[j + 1] !== "\n") v += s[j + 1];
          j += 2;
          continue;
        }
        v += d;
        j++;
      }
      add(v, s.slice(i, j + 1), "double");
      i = j + 1;
    } else if (c === "`" || (c === "$" && s[i + 1] === "(")) {
      return NESTED;
    } else if (c === "$" && (s[i + 1] === "'" || s[i + 1] === '"')) {
      return UNCLEAR;
    } else {
      // A redirection, with the fd number that starts a word; `>&` and `<&` take the fd or `-` right after them.
      const r = /^(\d*)(&>>|&>|>>|>\||>&|>|<<<|<<|<>|<&|<)/.exec(rest);
      if (r && (r[1] === "" || word === null) && (r[1] !== "" || "<>&".includes(c))) {
        flush();
        i += r[0].length;
        out.push({ op: r[2]!, ...(r[1] ? { fd: r[1] } : {}) });
        if (r[2] === ">&" || r[2] === "<&") {
          const t = /^(?:\d+|-)(?![^\s;&|()<>])/.exec(s.slice(i));
          if (t) {
            out.push({ word: t[0], raw: t[0], exp: false });
            i += t[0].length;
          }
        }
        continue;
      }
      const o = /^(?:\|\||\|&|&&|;;|[|;&()])/.exec(rest);
      if (o) {
        flush();
        out.push({ op: o[0] });
        i += o[0].length;
      } else {
        add(c, c, "bare");
        i++;
      }
    }
  }
  flush();
  return out;
}

/** Null for a redirection that writes no file (to /dev/null, between stdout and stderr, stdin from /dev/null), else why not. */
function redirectWhy(op: string, target: Word | undefined): string | null {
  if (!target) return UNCLEAR;
  const t = target.word;
  if ([">", ">>", ">|", "&>", "&>>"].includes(op) && t === "/dev/null") return null;
  if (op === ">&" && (t === "1" || t === "2" || t === "/dev/null")) return null;
  if (op === "<" && t === "/dev/null") return null;
  return NESTED;
}

/** Null when the words of one command (env assignments stripped) are a cargo check, clippy, test, `nextest run` or `fmt --check`, else why not. */
function cargoWhy(words: string[]): string | null {
  let i = 1;
  for (; i < words.length && (words[i]!.startsWith("+") || words[i]!.startsWith("-")); i++) if (CARGO_WRITES.test(words[i]!)) return `${words[i]} writes outside the target`;
  const sub = words[i];
  if (sub === "fmt") {
    const args = words.slice(i + 1);
    if (args.some((w) => w.startsWith("--emit") || w.startsWith("--backup"))) return "cargo fmt with --emit or --backup writes files";
    return args.includes("--check") ? null : "cargo fmt without --check writes into the tree";
  }
  const ok = sub !== undefined && (CARGO_READS.has(sub) || (sub === "nextest" && words[i + 1] === "run"));
  if (!ok) return `cargo ${sub ?? ""} is not a check, clippy, test or fmt --check`.trim();
  const flag = words.slice(i + 1).find((w) => CARGO_WRITES.test(w));
  return flag ? `${flag} writes outside the target` : null;
}

// A sed script that only prints or deletes lines, or substitutes without the w and e flags: no file is written, nothing run.
const SED_SAFE = /^(?:(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?[pd]|s(?<d>[^\s\\\w])(?:(?!\k<d>).)*\k<d>(?:(?!\k<d>).)*\k<d>[gpI\d]*)$/;

/** Null when sed's words read only (no -i, -f or w/e commands), else why not. */
function sedWhy(words: string[]): string | null {
  const scripts: string[] = [];
  let positional = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "-e" || w === "--expression") scripts.push(words[++i] ?? "");
    else if (w.startsWith("--expression=")) scripts.push(w.slice("--expression=".length));
    else if (/^-[nErsuz]+$/.test(w) || ["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data"].includes(w)) continue;
    else if (w.startsWith("-") && w !== "-") return `sed ${w} may write files`;
    else if (!scripts.length && !positional) {
      scripts.push(w);
      positional = true;
    }
  }
  const bad = scripts.find((x) => !x.split(";").every((p) => SED_SAFE.test(p.trim())));
  return bad === undefined && scripts.length ? null : "its sed script may write files or run commands";
}

/** Null when sort's options are ones that only order its output (GNU sort takes abbreviated long options, so no prefixes), else why not. */
function sortWhy(words: string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") break;
    if (!w.startsWith("-") || w === "-") continue;
    if (/^--(?:numeric-sort|reverse|unique|human-numeric-sort|version-sort|ignore-case|ignore-leading-blanks|stable|(?:key|field-separator)=.*)$/.test(w)) continue;
    if (w === "--key" || w === "--field-separator") {
      i++;
      continue;
    }
    const m = /^-[nruhVfbs]*(?:([kt])(.*))?$/.exec(w);
    if (!m) return `sort ${w} is not understood`;
    if (m[1] && !m[2]) i++;
  }
  return null;
}

/** Null when uniq writes no output file (at most one file named), else why not. */
function uniqWhy(words: string[]): string | null {
  let files = 0;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") {
      files += words.length - i - 1;
      break;
    }
    if (["-f", "-s", "-w"].includes(w)) i++;
    else if (!w.startsWith("-") || w === "-") files++;
  }
  return files > 1 ? "uniq with an output file writes it" : null;
}

/** How a command's words go: "cargo" for a cargo command that moves, null for one that only reads, else why it may write. */
function commandWhy(ws: Word[]): "cargo" | null | string {
  let k = 0;
  // Transparent wrappers in front of the command, and env assignments before and between them.
  for (;;) {
    for (; k < ws.length && ASSIGN.test(ws[k]!.raw); k++) {
      const a = ws[k]!;
      const name = a.word.split("=")[0]!;
      if (!SAFE_ENV.test(a.word)) return `${name} may change what the command writes or runs`;
      if (/^RUST(?:DOC)?FLAGS$/.test(name) && (a.exp || FLAGS_WRITE.test(a.word.slice(name.length + 1)))) return `${name} may make the compiler write elsewhere`;
    }
    const w = ws[k]?.word;
    const next = () => ws[k]?.word;
    if (w === "env") {
      k++;
      if (next()?.startsWith("-")) return `env ${next()} is not understood`;
    } else if (w === "time") {
      k++;
      if (next() === "-p") k++;
    } else if (w === "nice") {
      k++;
      if (next() === "-n") {
        if (!/^-?\d+$/.test(ws[k + 1]?.word ?? "")) return "nice -n takes a number";
        k += 2;
      } else if (/^(?:-\d+|-n-?\d+|--adjustment=-?\d+)$/.test(next() ?? "")) k++;
    } else if (w === "command") {
      k++;
      if (next() === "-v" || next() === "-V") return null;
      if (next() === "-p") k++;
    } else if (w === "timeout") {
      k++;
      for (;;) {
        const o = next();
        if (o === "-s" || o === "-k" || o === "--signal" || o === "--kill-after") k += 2;
        else if (o !== undefined && (/^--(?:signal|kill-after)=/.test(o) || ["--preserve-status", "--foreground", "-v", "--verbose"].includes(o))) k++;
        else break;
      }
      if (!DURATION.test(next() ?? "")) return `timeout ${next() ?? ""} is not understood`.trim();
      k++;
    } else break;
  }
  // A wrapper's arguments, and those of the commands checked below, are checked as written: one the shell expands later
  // (`$X`, `{--a,--b}`, a glob) could become any flag. Read-only commands may print expansions (`echo exit=$?`).
  const wrapExp = ws.slice(0, k).find((x) => x.exp && !ASSIGN.test(x.raw));
  if (wrapExp) return `\`${wrapExp.raw}\` expands after this check`;
  const rest = ws.slice(k).map((x) => x.word);
  const cmd = rest[0];
  if (cmd === undefined || HARMLESS.has(cmd)) return cmd === "rg" && rest.some((x) => x.startsWith("--pre")) ? "rg --pre runs a command" : null;
  const shown = rest.join(" ");
  const short = shown.length > 60 ? `${shown.slice(0, 57)}...` : shown;
  const own = (why: string | null): string | null => (why ? `\`${short}\`: ${why}` : null);
  const expands = ws.slice(k).find((x) => x.exp);
  if (expands && ["sort", "uniq", "sed", "cargo"].includes(cmd)) return own(`${expands.raw} expands after this check`);
  if (cmd === "sort") return own(sortWhy(rest));
  if (cmd === "uniq") return own(uniqWhy(rest));
  if (cmd === "sed") return own(sedWhy(rest));
  if (cmd !== "cargo") return `\`${short}\` may write into the tree`;
  return own(cargoWhy(rest)) ?? "cargo";
}

/**
 * Null when `command` may move: cargo check, clippy, test, `nextest run` or `fmt --check`, alone or with `cd`, env
 * assignments, wrappers (`timeout`, `time`, `nice`, `command`, `env`) and read-only commands and filters; else why it waits for
 * the workspace's node. Cargo may still write Cargo.lock and files in the tree, which the relay brings back or names. The only
 * redirections allowed write no file: `2>&1`, `>&2`, to /dev/null and stdin from /dev/null. When unsure, it waits.
 */
export function movableWhy(command: string): string | null {
  const toks = shellTokens(command);
  if (typeof toks === "string") return toks;
  const parts: Word[][] = [[]];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (!isOp(t)) parts.at(-1)!.push(t);
    else if (t.op === "&") return "it sends a command to the background";
    else if (["|", "|&", "||", "&&", ";"].includes(t.op)) parts.push([]);
    else if (t.op === "(" || t.op === ")" || t.op === ";;") return UNCLEAR;
    else {
      const target = toks[i + 1];
      const why = redirectWhy(t.op, isOp(target) ? undefined : target);
      if (why) return why;
      i++;
    }
  }
  let cargo = false;
  for (const part of parts) {
    if (!part.length) continue;
    const why = commandWhy(part);
    if (why === "cargo") cargo = true;
    else if (why) return why;
  }
  return cargo ? null : "it runs no cargo check, clippy, test or fmt --check";
}

// ---- scripts --------------------------------------------------------------------------------------------------------

/** In the workspace pod (`$1` the tree): `lock <sha256 of Cargo.lock, or ->` and `submodules <count>`. */
const TREE_SH = `cd "$1" || exit 2
if [ -f Cargo.lock ]; then echo "lock $(sha256sum Cargo.lock | cut -d" " -f1)"; else echo "lock -"; fi
echo "submodules $(git ls-files -s 2>/dev/null | grep -c '^160000')"`;

/** CARGO_HOME of layout 2 (/cache/cargo) as seen through the volume's root, in the workspace pod and in a moved one. */
const VOLUME_CARGO_HOME = "cache/cargo";
/** In a moved pod's volume while an unpack runs: a cut-off one may leave a crate file short or a git database without all its objects. */
const MOVED_PARTIAL = ".ws/cargo-partial";
/** In a moved pod's volume: the sha256 of the Cargo.lock the working tree's copy brought, or `none`, written by RECEIVE_SH. */
const MOVED_TREE_LOCK = ".ws/tree-lock";
/** In a moved pod's volume: the note that ends the call's log, kept once made (endNote). */
const MOVED_NOTE = ".ws/tree-note";

/**
 * In the workspace pod (`$1` the volume's root, the rest paths below it to add; stdin the lines HAVE_SH printed): the working
 * tree as tar on stdout, its paths under `src/`, then the external checkouts (`ext/`), the extra paths, and from the
 * workspace's CARGO_HOME what the moved pod lacks: each `c` line's crate file and index cache entry, each `g` line's git
 * database holding that commit with its checkouts of it. The tree is what `git add -A` puts in a temporary index seeded from
 * the session's own (so only changed files are hashed): tracked and untracked files, not ignored ones, and Cargo.lock always.
 * The session's index, HEAD and branch are untouched; the tree id goes to stderr.
 */
export const SNAPSHOT_SH = `set -e
root=$1; shift
cd "$root/src"
t=$root/.ws/tmp; mkdir -p "$t"
idx=$(mktemp "$t/snap-index.XXXXXX"); lst=$(mktemp "$t/snap-list.XXXXXX"); want=$(mktemp "$t/snap-want.XXXXXX"); got=$(mktemp "$t/snap-got.XXXXXX")
trap 'rm -f "$idx" "$idx.lock" "$lst" "$want" "$got"' EXIT
cat >"$want"
if [ -f .git/index ]; then cp .git/index "$idx"; else rm -f "$idx"; fi
GIT_INDEX_FILE=$idx; export GIT_INDEX_FILE
git add -A >&2
if [ -f Cargo.lock ]; then git add -f Cargo.lock >&2; fi
echo "snapshot of tree $(git write-tree)" >&2
git ls-files -z >"$lst"
tar -c -f - --null --no-recursion -T "$lst" --transform 's,^,src/,S'
cd "$root"
if [ -d ext ]; then tar -c -f - ext; fi
if [ $# -gt 0 ]; then tar -c -f - -- "$@"; fi
h=${VOLUME_CARGO_HOME}; g() { git -c safe.directory='*' -C "$@" 2>/dev/null; }
while read -r k a b; do
  case $k in
  c) for f in "$h"/registry/cache/*/"$a" "$h"/registry/index/*/.cache/"$b"; do if [ -f "$f" ]; then echo "$f"; fi; done ;;
  g) for d in "$h"/git/db/*; do
       if g "$d" cat-file -e "$a^{commit}"; then
         echo "$d"
         for c in "$h/git/checkouts/\${d##*/}"/*; do if [ "$(g "$c" rev-parse HEAD)" = "$a" ]; then echo "$c"; fi; done
         break
       fi
     done ;;
  esac
done <"$want" | sort -u >"$got"
if [ -s "$got" ]; then tar -c -f - -T "$got"; fi`;

/**
 * In the moved pod (`$1` its CARGO_HOME, `$2` MOVED_PARTIAL; stdin lockWants' lines): the lines whose crate file (`c`) or git
 * commit (`g`) that CARGO_HOME lacks. A git that cannot answer counts as lacking, and so does everything after a cut-off unpack.
 */
export const HAVE_SH = `h=$1
if [ -e "$2" ]; then cat; exit 0; fi
while read -r k a b; do
  case $k in
  c) for f in "$h"/registry/cache/*/"$a"; do if [ -s "$f" ]; then continue 2; fi; done; echo "c $a $b" ;;
  g) for d in "$h"/git/db/*/; do if git -c safe.directory='*' -C "$d" cat-file -e "$a^{commit}" 2>/dev/null; then continue 2; fi; done; echo "g $a" ;;
  esac
done
exit 0`;

/** Cargo's index cache path of crate `name` (its sparse and git index layout). */
const indexPath = (name: string): string => {
  const n = name.toLowerCase();
  return n.length <= 2 ? `${n.length}/${n}` : n.length === 3 ? `3/${n[0]}/${n}` : `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
};

/**
 * What a moved pod's offline cargo needs in CARGO_HOME for Cargo.lock text `lock`, as HAVE_SH reads it: `c <crate file>
 * <index cache path>` per registry package and `g <commit>` per git one. Path packages are the tree's own.
 */
export function lockWants(lock: string): string[] {
  const out = new Set<string>();
  for (const block of lock.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const get = (k: string) => new RegExp(`^${k} = "([^"]*)"`, "m").exec(block)?.[1];
    const name = get("name"), version = get("version"), source = get("source");
    if (!name || !version || !source) continue;
    if (/^(?:registry|sparse)\+/.test(source)) {
      if (/^[A-Za-z0-9_-]+$/.test(name) && /^[0-9A-Za-z.+-]+$/.test(version)) out.add(`c ${name}-${version}.crate ${indexPath(name)}`);
    } else if (source.startsWith("git+")) {
      const rev = /#([0-9a-f]{40})$/.exec(source)?.[1];
      if (rev) out.add(`g ${rev}`);
    }
  }
  return [...out];
}

/**
 * In the moved pod (`$1` the volume's root): empties what an interrupted copy left (the target stays), unpacks the stream with
 * every file's mtime new (MOVED_PARTIAL marks the unpack until it ends well, so a retry sends every crate again), keeps the
 * sha256 of the Cargo.lock that came (MOVED_TREE_LOCK), and makes the tree a git repository of one commit of every file that
 * came (ignored ones the session's index tracks too), so build scripts and tests that call git work (best effort: a failure
 * there leaves the tree as it is).
 */
export const RECEIVE_SH = `set -e
cd "$1"
mkdir -p src ext .ws/tmp
find src/ -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
find ext -mindepth 2 -maxdepth 2 -exec rm -rf {} +
rm -f ${MOVED_TREE_LOCK} ${MOVED_NOTE}
: >${MOVED_PARTIAL}
tar -x -i -m -f - --no-same-owner --no-same-permissions --keep-directory-symlink
rm -f ${MOVED_PARTIAL}
if [ -f src/Cargo.lock ]; then sha256sum src/Cargo.lock | cut -d" " -f1 >${MOVED_TREE_LOCK}; else echo none >${MOVED_TREE_LOCK}; fi
cd src/
{ git init -q && echo /target >>.git/info/exclude && git add -A -f -- . ':(exclude)target' && git -c user.name=workspace -c user.email=workspace@localhost -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm snapshot; } >/dev/null 2>&1 || true`;

/**
 * In the moved pod: call `$2`'s state in calls dir `$1` and its log from byte `$3`, at most `$4` bytes. First line
 * `R <exit> <killed> <end> <start> <size> <bytes>` (`-` for a file not there), the bytes after it. The exit is read first, so
 * a log read with it is whole.
 */
export const READ_SH = `c=$1; n=$2; off=$3; cap=$4
v() { cat "$c/$n.$1" 2>/dev/null || echo -; }
x=$(v exit); k=0; [ -e "$c/$n.killed" ] && k=1; e=$(v end); s=$(v start)
sz=0; [ -f "$c/$n.log" ] && sz=$(wc -c <"$c/$n.log" | tr -d ' ')
take=$((sz - off)); [ "$take" -gt "$cap" ] && take=$cap; [ "$take" -lt 0 ] && take=0
printf 'R %s %s %s %s %s %s\\n' "$x" "$k" "$e" "$s" "$sz" "$take"
[ "$take" -gt 0 ] && tail -c +$((off + 1)) "$c/$n.log" | head -c "$take"
exit 0`;

/**
 * In the workspace pod: appends stdin to call `$2`'s log in calls dir `$1` when the log is `$3` bytes long (`?` only reports),
 * making the call first (`$4` the host, `$5` the limit, its start now in this pod's clock); with exit `$6` (not `-`) also ends
 * it: `$7` ms after its start, killed when `$8` is 1. Prints `size <log bytes|none>`, and ` done` once the call has an exit.
 * One copy at a time per call (a lock in the volume's locks dir, removed once the call has its exit), so the size check and
 * the append go together.
 */
export const WRITE_SH = `c=$1; n=$2; off=$3; host=$4; lim=$5; x=$6; dur=$7; k=$8
mkdir -p "$c/../locks" && exec 9>"$c/../locks/relay-$n" && flock 9 || exit 2
now() { read -r u _ </proc/uptime; f=\${u#*.}; case $f in 0?) f=\${f#0} ;; esac; echo $((\${u%.*} * 1000 + f * 10)); }
size() { wc -c <"$c/$n.log" | tr -d ' '; }
if [ ! -f "$c/$n.start" ]; then
  if [ "$off" != 0 ]; then cat >/dev/null; echo "size none"; exit 0; fi
  mkdir -p "$c" && echo "$lim" >"$c/$n.limit" && echo "$host" >"$c/$n.host" && : >"$c/$n.log" && now >"$c/$n.start" || exit 2
fi
unlock() { rm -f "$c/../locks/relay-$n"; }
if [ -f "$c/$n.exit" ]; then cat >/dev/null; unlock; echo "size $(size) done"; exit 0; fi
if [ "$off" = "?" ] || [ "$(size)" != "$off" ]; then cat >/dev/null; echo "size $(size)"; exit 0; fi
cat >>"$c/$n.log" || exit 2
if [ "$x" != - ]; then
  [ "$k" = 1 ] && : >"$c/$n.killed"
  echo $(($(cat "$c/$n.start") + dur)) >"$c/$n.end"
  echo "$x" >"$c/$n.exit.tmp" && mv "$c/$n.exit.tmp" "$c/$n.exit" || exit 2
  unlock; echo "size $(size) done"; exit 0
fi
echo "size $(size)"`;

/**
 * In the moved pod (`$1` the volume's root), once the command has ended: `lock <sha256 of src/Cargo.lock, or ->`, `was <what
 * RECEIVE_SH kept: a sha256 or none, or - when it kept nothing>`, then `status ok` and git's porcelain status (NUL-separated,
 * untracked and ignored files included, a wholly ignored directory as one entry, the target left out) of the tree against its
 * snapshot commit, or `status none` when the tree has no such commit.
 */
export const CHANGED_SH = `cd "$1/src" || exit 2
if [ -f Cargo.lock ]; then echo "lock $(sha256sum Cargo.lock | cut -d" " -f1)"; else echo "lock -"; fi
if [ -s "$1/${MOVED_TREE_LOCK}" ]; then echo "was $(cat "$1/${MOVED_TREE_LOCK}")"; else echo "was -"; fi
g() { git -c safe.directory='*' --no-optional-locks "$@"; }
if ! g rev-parse -q --verify HEAD >/dev/null 2>&1; then echo "status none"; exit 0; fi
echo "status ok"
g status --porcelain=v1 -z --untracked-files=all --ignored=matching --no-renames -- . ':(exclude)target' || exit 3`;

/**
 * In the workspace pod: replaces Cargo.lock `$1` with stdin when it still hashes to `$2` (the snapshot's, `-` for no file),
 * keeping its mode, through a file in the tree's .git (so one a killed shell leaves is not part of the tree) and a rename.
 * Stdin must hash to `$3`, so a cut-off one never replaces it. The check and the rename hold the lock the helper's write and
 * edit take for the file (in locks dir `$4`) and a flock on the file itself, which cargo takes; a writer that takes neither
 * is not held off. Prints `lock copied` (also when it already holds stdin) or `lock changed` (left as it is).
 */
export const LOCK_SH = `f=$1; want=$2; new=$3; locks=$4; t=
trap 'rm -f "$t"' EXIT
trap 'exit 2' HUP INT PIPE TERM
d=$(dirname "$f"); if [ -d "$d/.git" ]; then d=$d/.git; fi
t=$(mktemp "$d/.Cargo.lock.XXXXXX") || exit 2
cat >"$t" || exit 2
h() { if [ -f "$1" ]; then sha256sum "$1" | cut -d" " -f1; else echo -; fi; }
[ "$(h "$t")" = "$new" ] || { echo "the new Cargo.lock arrived incomplete" >&2; exit 2; }
key=$(printf '%s' "$(readlink -f -- "$f")" | sha256sum | cut -d" " -f1)
mkdir -p "$locks" && exec 9>"$locks/$key" && flock -w 30 9 || exit 2
if [ -f "$f" ]; then exec 8<"$f" && flock -w 30 8 || exit 2; fi
now=$(h "$f")
if [ "$now" = "$new" ]; then echo "lock copied"; exit 0; fi
if [ "$now" != "$want" ]; then echo "lock changed"; exit 0; fi
if [ -f "$f" ]; then mode=$(stat -c %a "$f") && chmod "$mode" "$t" || exit 2; else chmod =rw "$t" || exit 2; fi
mv -f "$t" "$f" || exit 2
echo "lock copied"`;

/**
 * CHANGED_SH's answer: Cargo.lock's hash now (null for none), what it was when the tree came (its hash, "none", or null for
 * unknown), and the changed paths (null when git could not tell).
 */
export type TreeChanges = { lock: string | null; was: string | null; files: string[] | null; more: boolean };

/** Reads CHANGED_SH's output; `truncated` when it was cut, so its last entry may be partial. Null when it is not CHANGED_SH's. */
export function parseTreeChanges(out: Buffer, truncated = false): TreeChanges | null {
  const head = /^lock (\S+)\nwas (\S+)\nstatus (ok|none)\n?/.exec(out.subarray(0, 200).toString("latin1"));
  if (!head) return null;
  const hash = (v: string) => (/^[0-9a-f]{64}$/.test(v) ? v : null);
  const base = { lock: hash(head[1]!), was: head[2] === "none" ? "none" : hash(head[2]!) };
  if (head[3] === "none") return { ...base, files: null, more: false };
  const entries = out.subarray(head[0].length).toString("utf8").split("\0");
  // Each entry is `XY path`; what follows the last NUL is empty, or an entry cut off with the output.
  entries.pop();
  const files = entries.filter((e) => e.length > 3).map((e) => e.slice(3)).filter((p) => p !== "target" && !p.startsWith("target/"));
  return { ...base, files, more: truncated };
}

/** What became of Cargo.lock when the moved command changed it: copied back, left since the workspace's changed, or why it could not be copied. */
export type LockCopy = "copied" | "changed" | { failed: string };

/** At most this many changed files are named in a note. */
const NOTE_FILES = 20;

/**
 * The note that ends a moved call's log: the files the command changed in the tree on `node`, which stay there (Cargo.lock
 * left out when `lock` says what became of it), and Cargo.lock's fate. `why`: why `files` is null. Empty when the command
 * changed nothing there.
 */
export function treeChangeNote(o: { node: string; files: string[] | null; more: boolean; lock: LockCopy | null; why?: string | null }): string {
  const files = (o.files ?? []).filter((f) => !(o.lock && f === "Cargo.lock"));
  const lines: string[] = [];
  const rerun = "run the command again with in_workspace to get them";
  if (o.files === null) lines.push(`Which files it changed in the tree there could not be read${o.why ? ` (${o.why.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim()})` : ""}: any it wrote there stay there; ${rerun}.`);
  else if (files.length || o.more) {
    const shown = files.slice(0, NOTE_FILES).map((f) => f.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?"));
    const rest = files.length - shown.length;
    const tail = o.more ? " and more" : rest > 0 ? ` and ${rest} more` : "";
    lines.push(`It changed these files in the tree there, which stay there and are not in the workspace: ${shown.join(", ")}${tail}; ${rerun}.`);
  }
  if (o.lock === "copied") lines.push("Cargo.lock: cargo's update was copied back to the workspace.");
  else if (o.lock === "changed") lines.push("Cargo.lock: cargo's update was not copied back, since the workspace's Cargo.lock changed after the command's copy of the tree; run the command again with in_workspace to get it.");
  else if (o.lock) lines.push(`Cargo.lock: cargo's update could not be copied back (${o.lock.failed}); run the command again with in_workspace to get it.`);
  if (!lines.length) return "";
  return `\n[autocraft] This command ran on ${o.node}, not on the workspace's node. ${lines.join(" ")}\n`;
}

// ---- the stream between two execs -----------------------------------------------------------------------------------

/** An async byte queue from one exec's stdout to another's stdin: `push` holds the writer while more than `high` bytes wait. */
class Pipe implements AsyncIterable<Buffer> {
  private q: Buffer[] = [];
  private bytes = 0;
  private ended = false;
  private closed = false;
  private err: Error | null = null;
  private wake: (() => void) | null = null;
  private room: { p: Promise<void>; release: () => void } | null = null;
  private readonly high: number;
  constructor(high: number) {
    this.high = high;
  }
  push(b: Buffer): Promise<void> | undefined {
    if (this.closed) return undefined;
    this.q.push(b);
    this.bytes += b.length;
    this.notify();
    if (this.bytes <= this.high) return undefined;
    if (!this.room) {
      let release = () => {};
      const p = new Promise<void>((r) => { release = r; });
      this.room = { p, release };
    }
    return this.room.p;
  }
  end(): void {
    this.ended = true;
    this.notify();
  }
  fail(e: Error): void {
    this.err = e;
    this.notify();
  }
  /** The reader is gone: what is queued and pushed later is dropped, and the writer is never held. */
  close(): void {
    this.closed = true;
    this.q = [];
    this.bytes = 0;
    this.freeRoom();
  }
  private notify(): void {
    this.wake?.();
    this.wake = null;
  }
  private freeRoom(): void {
    this.room?.release();
    this.room = null;
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
    for (;;) {
      if (this.err) throw this.err;
      const b = this.q.shift();
      if (b) {
        this.bytes -= b.length;
        if (this.bytes <= this.high / 2) this.freeRoom();
        yield b;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => { this.wake = r; });
    }
  }
}

// ---- the mover ----------------------------------------------------------------------------------------------------

type Relay = { off: number | null; tree: boolean | null; treeFailures: number };
type Move = {
  /** What the call waits for while it moves; null once the moved pod runs it and its files are copied back. */
  why: string | null;
  /** Why the call does not move (it waits for the workspace's node), or null. */
  note: string | null;
  ready: boolean;
  stopped: boolean;
  /** This mover deleted the call's on-node pod for the tree's copy, and has not made it again. */
  originalGone: boolean;
  /** What the call waits for from remakeOriginal's delete of the moved pod (quota) until a look lists the on-node pod; else null. */
  podless: string | null;
  /** remakeOriginal is under way: the call is about to have an on-node pod (and may have no live pod until it does). */
  remaking: boolean;
  /** The workspace's reseed count (buildReseeds) when this mover started: a pod it makes later is never made after the count moves. */
  reseed: number;
  relay: Relay;
  done: Promise<void>;
};
const moves = new Map<string, Move>();
/** Calls whose moved pod runs them and whose start is in the workspace's call files, oldest first (kept after their mover ends). */
const started = new Set<string>();
const markStarted = (k: string) => {
  started.add(k);
  if (started.size > 1000) started.delete(started.values().next().value!);
};
const failedAt = new Map<string, number>();
const keyOf = (id: number, n: number) => `${id}:${n}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown): string => cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300);
const isMoved = (p: KPod): boolean => !!p.metadata.labels?.[MOVED_LABEL];
const scheduled = (p: KPod): boolean => !!p.spec?.nodeName || p.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "True") === true;

/** When `p` was first found Unschedulable (its condition's transition time, else `seen`), or null while it is not. */
function unschedulableSince(p: KPod, seen: number): number | null {
  const c = p.status?.conditions?.find((x) => x.type === "PodScheduled");
  if (p.status?.phase !== "Pending" || c?.status !== "False" || c.reason !== "Unschedulable") return null;
  const t = Date.parse(c.lastTransitionTime ?? "");
  return Number.isFinite(t) ? Math.min(t, seen) : seen;
}

/**
 * Starts watching call `n`'s build pod in this process, unless something already does: it moves the call to another node when
 * its node has no room, and copies a moved call's files back. A watcher that failed is started again after 30 seconds.
 */
export function watchBuild(io: MoveIo, n: number): void {
  const k = keyOf(io.workspaceId, n);
  if (moves.has(k) || Date.now() - (failedAt.get(k) ?? -Infinity) < 30_000) return;
  const m: Move = { why: null, note: null, ready: false, stopped: false, originalGone: false, podless: null, remaking: false, reseed: buildReseeds.get(io.workspaceId) ?? 0, relay: { off: null, tree: null, treeFailures: 0 }, done: Promise.resolve() };
  moves.set(k, m);
  m.done = runMove(io, n, m).catch((e: unknown) => {
    failedAt.set(k, Date.now());
    m.note = `moving it failed: ${errText(e)}`;
  }).finally(() => {
    if (moves.get(k) === m) moves.delete(k);
  });
}

/**
 * What call `n` waits for when `pod` is its moved build pod: the mover's wait, or null once the pod runs the call and the
 * workspace has its files. Undefined for an on-node pod. A moved pod no mover in this process follows (the job restarted) gets one.
 */
export function moveWait(io: MoveIo, n: number, pod: KPod): string | null | undefined {
  if (!isMoved(pod)) return undefined;
  const k = keyOf(io.workspaceId, n);
  if (started.has(k)) return null;
  const m = moves.get(k);
  // A moved pod that ended before its tree arrived is not the call's end while a mover follows it: the mover makes the on-node
  // pod again (or the call's files show it started), so the call waits for that pod instead of reading the ended one as a start.
  if (ended(pod)) return m && !m.stopped && !m.ready && m.relay.tree !== true ? m.why ?? "waiting for its pod on the workspace's node" : null;
  if (!m) watchBuild(io, n);
  return m?.ready ? null : m?.why ?? `moving the build to ${pod.metadata.labels![MOVED_LABEL]}`;
}

/**
 * What call `n` waits for while it may have no pod listed, because its mover deleted the moved pod to free quota for the
 * on-node pod it makes again; null otherwise. A call with no pod and such a wait has not ended.
 */
export function remakeWait(io: MoveIo, n: number): string | null {
  const m = moves.get(keyOf(io.workspaceId, n));
  return m && !m.stopped ? m.podless : null;
}

/**
 * The calls of the workspace whose mover in this process has taken their on-node pod away, or has none to follow, and is about
 * to make it again (the moved pod has ended or was deleted for quota): they have no live pod for a while, yet hold the
 * workspace's one build pod. startBuildPod counts them as running.
 */
export function remakingCalls(io: MoveIo): number[] {
  const out: number[] = [];
  for (const [k, m] of moves) {
    if (!k.startsWith(`${io.workspaceId}:`) || m.stopped || m.ready) continue;
    if (m.remaking || m.originalGone || m.podless !== null) out.push(Number(k.slice(k.indexOf(":") + 1)));
  }
  return out;
}

/** Whether a mover in this process follows call `n`. */
export const watched = (io: MoveIo, n: number): boolean => moves.has(keyOf(io.workspaceId, n));

/** Why call `n` waits for its workspace's node instead of moving, or null. */
export const moveNote = (io: MoveIo, n: number): string | null => moves.get(keyOf(io.workspaceId, n))?.note ?? null;

/**
 * Stops the mover of call `n` (no new pod, no copy); waits for it at most `ms`. True when the mover had deleted the moved pod
 * to free quota (remakeWait), so the call may be left with no pod.
 */
export async function haltMove(io: MoveIo, n: number, ms = 20_000): Promise<boolean> {
  const m = moves.get(keyOf(io.workspaceId, n));
  if (!m) return false;
  m.stopped = true;
  await Promise.race([m.done, pause(ms)]);
  return m.podless !== null;
}

async function placeOf(io: MoveIo) {
  const w = await getWorkspace(io.db, io.workspaceId);
  if (!w) return null;
  const s = envSettings((await loadEnvs(io.db, { ids: [w.env_id] }))[0] ?? { settings: null });
  return { w, s, ns: s.namespace };
}
type Place = NonNullable<Awaited<ReturnType<typeof placeOf>>>;

async function runMove(io: MoveIo, n: number, m: Move): Promise<void> {
  const at = await placeOf(io);
  if (!at) return;
  const { ns } = at;
  // A node that takes no pods when the command starts moves it at once.
  let nodeBad: string | null = null;
  if (at.w.node) {
    try {
      const node = await io.api.getNode(at.w.node);
      nodeBad = node ? nodeRefusal(node) : null;
    } catch {
      // Not readable: the scheduler's verdict decides.
    }
  }
  const seen = new Map<string, number>();
  const tried: string[] = [];
  let candidates: WarmUse[] = [];
  let plannedAt = -Infinity;
  let failing: number | null = null;
  // Each look is tried again when it throws (the API server, an exec or the database busy or restarting); ten minutes of
  // failures end the mover, and the next look at the call starts a new one.
  for (;;) {
    if (m.stopped) return;
    let wait = moveTiming.pollMs;
    try {
      const r = await look();
      failing = null;
      if (r === "done") return;
      wait = r;
    } catch (e) {
      failing ??= Date.now();
      if (Date.now() - failing > 10 * 60_000) throw e;
    }
    await pause(wait);
  }

  /** One look: "done", or how long to wait before the next. */
  async function look(): Promise<"done" | number> {
    const pods = (await io.api.listPods(ns, buildSelector(io.workspaceId, n))).filter((p) => !p.metadata.deletionTimestamp);
    const onNode = pods.find((p) => !isMoved(p));
    const moved = pods.find(isMoved);
    if (onNode) m.podless = null;
    if (moved) {
      const r = await followMoved(io, at!, n, m, moved, onNode, tried, candidates.length > 0);
      return r === "done" ? "done" : r === "copied" ? moveTiming.relayMs : r === "current" ? moveTiming.relayMs * 3 : moveTiming.pollMs;
    }
    if (!onNode || onNode.status?.phase !== "Pending" || scheduled(onNode)) return "done";
    const since = unschedulableSince(onNode, seen.get(onNode.metadata.name) ?? Date.now());
    if (since === null) seen.delete(onNode.metadata.name);
    else seen.set(onNode.metadata.name, since);
    if (nodeBad === null && (since === null || Date.now() - since < moveTiming.unschedulableMs)) return moveTiming.pollMs;
    if (Date.now() - plannedAt >= moveTiming.planEveryMs) {
      plannedAt = Date.now();
      const plan = await planMove(io, at!, onNode, tried).catch((e: unknown) => ({ candidates: [] as WarmUse[], why: `the move could not be planned: ${errText(e)}` }));
      candidates = plan.candidates;
      m.note = plan.why;
    }
    const use = candidates[0];
    if (!use || m.stopped) return moveTiming.pollMs;
    const made = await createMoved(io, at!, onNode, use);
    if (made === "quota") m.why = "waiting for build quota (the namespace's resource quota is used up)";
    else {
      candidates.shift();
      if (made !== "ok") {
        tried.push(use.node);
        m.note = made;
      } else m.why = `moving the build to ${use.node}: waiting for its pod to start there`;
    }
    return moveTiming.pollMs;
  }
}

/** The other nodes call `onNode`'s command may move to, best first, or why it waits for its own node. */
async function planMove(io: MoveIo, at: Place, onNode: KPod, tried: readonly string[]): Promise<{ candidates: WarmUse[]; why: string | null }> {
  const none = (why: string) => ({ candidates: [], why });
  if (!(await readConfig(io.db, [SETTINGS.workspaceBuildElsewhere.name])).workspaceBuildElsewhere) return none("the setting workspace_build_elsewhere is off");
  const call = buildCallOf(onNode);
  const container = onNode.spec?.containers?.[0] as { image?: string; resources?: { limits?: Record<string, string> } } | undefined;
  if (!call || !container?.image) return none("its build pod names no command");
  const no = movableWhy(call.command);
  if (no) return none(no);
  const w = await getWorkspace(io.db, io.workspaceId);
  const ci = w ? ciLayoutOf(w) : null;
  if (!w || !ci) return none("the workspace does not build at the CI paths");
  const sizing = await repoSizing(io.db, w.repo);
  if (sizing.warmTarget === "none") return none("the repository has no warm cache");
  const warm = warmOf(io.api);
  if (!warm) return none("the warm caches cannot be read");
  await warm.refresh();
  const tree = await treeState(io);
  if (!tree) return none("the working tree could not be read");
  if (tree.submodules) return none("the working tree has submodules, which the copy to another node leaves out");
  const lock = tree.lock;
  if (!lock) return none("the working tree has no Cargo.lock");
  const key = warmKeyOf(w.repo);
  const { free, refused } = await nodesOf(io.api, at.ns);
  const out: WarmUse[] = [];
  let why: string | null = null;
  for (const n of warm.warmNodesFor(key)) {
    if (n.node === w.node || tried.includes(n.node)) continue;
    if (n.fsUsedPct > WARM_NODE_MAX_FS_PCT) {
      why ??= `the warm disk of ${n.node} is over ${WARM_NODE_MAX_FS_PCT}% full`;
      continue;
    }
    const no = refused.get(n.node);
    if (no) {
      why ??= `${n.node} is ${no}`;
      continue;
    }
    const d = moveWarmUse(n, lock, {
      target: sizing.warmTarget, key, image: container.image, toolchain: warm.toolchainOf(container.image), envHash: workspaceEnvHash(ci.prepared),
      checkout: ci.checkout, memoryLimitBytes: quantity(container.resources?.limits?.memory ?? "0"), memoryRoomBytes: null, nodeMaxBytes: null,
    });
    if (d.use) out.push(d.use);
    else why ??= d.why;
  }
  // A version built from the tree's own Cargo.lock needs no crates copied and rebuilds no dependency: it comes first.
  out.sort((a, b) => Number(b.sameLock) - Number(a.sameLock) || (free.get(b.node) ?? -Infinity) - (free.get(a.node) ?? -Infinity) || a.node.localeCompare(b.node));
  return out.length ? { candidates: out, why: null } : none(why ?? (tried.length ? `it was tried on ${tried.join(", ")}` : `no other node holds a warm copy of ${key}`));
}

/**
 * Whether warm version `n` serves a moved pod of a tree whose Cargo.lock hashes to `lock`, or why not. A version built from
 * another Cargo.lock serves too: the job copies the crates the tree's lock needs and the version's CARGO_HOME lacks along with
 * the tree (cargoWanted), and cargo rebuilds over the warm target what the lock changed. Only a version built from the same
 * lock (`sameLock`) has warm-copy check it again.
 */
export function moveWarmUse(n: WarmNode, lock: string, i: Omit<WarmInputs, "node" | "status" | "cargoLock">): ReturnType<typeof decideWarm> {
  const d = decideWarm({ ...i, node: n.node, status: { ...n, cargoLock: lock }, cargoLock: lock });
  return d.use ? { use: { ...d.use, sameLock: n.cargoLock === lock }, why: null } : d;
}

const warmStatuses = new WeakMap<object, WarmStatus>();
/** This process's read of the nodes' warm status, or null when the API cannot list ConfigMaps. */
function warmOf(api: KubeApi): WarmStatus | null {
  const cm = api as KubeApi & Partial<ConfigMapApi>;
  if (typeof cm.listConfigMaps !== "function") return null;
  let w = warmStatuses.get(api);
  if (!w) {
    w = new WarmStatus({ listConfigMaps: cm.listConfigMaps.bind(cm) }, { namespace: envVar("WARM_STATUS_NAMESPACE") ?? STATUS_NAMESPACE });
    warmStatuses.set(api, w);
  }
  return w;
}

/** Each node's CPU (millicores) that the build namespace's pods do not request, and the nodes that take no pods with why. */
async function nodesOf(api: KubeApi, ns: string): Promise<{ free: Map<string, number>; refused: Map<string, string> }> {
  const cap = api as KubeApi & Partial<CapacityApi>;
  const free = new Map<string, number>(), refused = new Map<string, string>();
  if (typeof cap.listNodes !== "function" || typeof cap.listNamespacePods !== "function") return { free, refused };
  try {
    const [nodes, pods] = await Promise.all([cap.listNodes(), cap.listNamespacePods(ns)]);
    const used = new Map<string, number>();
    for (const p of pods) if (p.spec?.nodeName) used.set(p.spec.nodeName, (used.get(p.spec.nodeName) ?? 0) + podRequest(p.spec).cpu);
    for (const n of nodes) {
      free.set(n.metadata.name, toCapNode(n).allocatable.cpu - (used.get(n.metadata.name) ?? 0));
      const why = nodeRefusal(n);
      if (why) refused.set(n.metadata.name, why);
    }
  } catch {
    // Unknown room: the warm order stands, and the scheduler's verdict decides.
  }
  return { free, refused };
}

/** The working tree's Cargo.lock hash (null without one) and how many submodules it has; null when it cannot be read. */
async function treeState(io: MoveIo): Promise<{ lock: string | null; submodules: number } | null> {
  const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", TREE_SH, "tree", "/work/src"], { maxOut: 4096, timeoutMs: 120_000 });
  const m = /^lock (\S+)\nsubmodules (\d+)/.exec(r.stdout.toString("utf8"));
  if (r.exitCode !== 0 || !m) return null;
  return { lock: /^[0-9a-f]{64}$/.test(m[1]!) ? m[1]! : null, submodules: Number(m[2]) };
}

/** Makes the moved pod of `onNode`'s call on `use.node`: "ok", "quota" (try again), or why it could not. */
async function createMoved(io: MoveIo, at: Place, onNode: KPod, use: WarmUse): Promise<"ok" | "quota" | string> {
  const w = await getWorkspace(io.db, io.workspaceId);
  const ci = w ? ciLayoutOf(w) : null;
  const call = buildCallOf(onNode);
  const container = onNode.spec?.containers?.[0] as { image?: string; env?: unknown; resources?: { requests?: Record<string, string>; limits?: Record<string, string> } } | undefined;
  const appImage = (onNode.spec?.initContainers?.[0] as { image?: string } | undefined)?.image;
  const lock = (await treeState(io))?.lock;
  if (!w || !ci || !call || !container?.image || !appImage || !lock) return "the workspace or its build pod changed";
  const spec = movedBuildPodSpec({
    s: at.s, name: `${onNode.metadata.name}-m${Date.now().toString(36)}`, labels: onNode.metadata.labels ?? {}, appImage, ci, use, cargoLock: lock,
    storageBytes: workspaceStorageBytes(quantity(at.s.workspaceStorage), "pvc", use.bytes),
    container: { image: container.image, env: container.env, resources: container.resources }, ...call,
  });
  try {
    await io.api.createPod(at.ns, spec);
    return "ok";
  } catch (e) {
    if (e instanceof KubeError && e.status === 403 && /exceeded quota/i.test(e.message)) return "quota";
    return `its pod on ${use.node} could not be made: ${errText(e)}`;
  }
}

const execMoved = (io: MoveIo, ns: string, pod: string, argv: string[], o: { stdin?: Buffer | AsyncIterable<Buffer>; maxOut?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> =>
  io.api.exec(ns, pod, BUILD_CONTAINER, argv, { maxOut: o.maxOut ?? 64 * 1024, timeoutMs: o.timeoutMs ?? 60_000, ...(o.stdin ? { stdin: o.stdin } : {}), ...(o.signal ? { signal: o.signal } : {}) });

const ended = (p: KPod): boolean => p.status?.phase === "Succeeded" || p.status?.phase === "Failed";

/** Whether call `n` has a start in the workspace's call files: the on-node pod ran it. Throws when that cannot be read. */
async function workspaceStarted(io: MoveIo, n: number): Promise<boolean> {
  const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", '[ -e "$1" ] && echo yes || echo no', "started", `${CALLS}/${n}.start`], { maxOut: 4096, timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error(`the workspace's call files could not be read (${r.error ?? `exit ${r.exitCode}`})`);
  return r.stdout.toString("utf8").trim() === "yes";
}

/**
 * One look at moved pod `moved`: "done" when nothing more is to do; else "copied" (the call's new output was copied back),
 * "current" (the copy is up to date) or "wait" (a pod deleted for the next node included). Throws on a failed read or exec,
 * which the mover tries again.
 */
async function followMoved(io: MoveIo, at: Place, n: number, m: Move, moved: KPod, onNode: KPod | undefined, tried: string[], more: boolean): Promise<"done" | "wait" | "copied" | "current"> {
  const node = moved.metadata.labels![MOVED_LABEL]!;
  const name = moved.metadata.name;
  const st = m.relay;
  const drop = async (why: string | null) => {
    await io.api.deletePod(at.ns, name, { graceSec: 1 }).catch(() => {});
    if (!tried.includes(node)) tried.push(node);
    if (why) m.note = why;
    m.why = null;
    Object.assign(st, { off: null, tree: null, treeFailures: 0 });
  };
  if (m.stopped) return "done";
  // Until the tree is in the moved pod, the on-node pod is the fallback: when it gets its node first the command runs there,
  // and a moved pod that ended or cannot pull its images is given up (the next node, or the workspace's own, takes the call).
  if (st.tree !== true) {
    if (onNode && scheduled(onNode)) {
      await drop(null);
      return "done";
    }
    const pull = [...(moved.status?.initContainerStatuses ?? []), ...(moved.status?.containerStatuses ?? [])].find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    const startedAt = Date.parse(moved.status?.startTime ?? "");
    if (ended(moved) || (pull && Number.isFinite(startedAt) && Date.now() - startedAt > PULL_LIMIT_MS)) {
      const why = `its pod on ${node} ${pull && !ended(moved) ? `could not start ${pull.name} (${pull.state!.waiting!.reason})` : `ended before it ran the command (${moved.status?.reason ?? moved.status?.phase})`}`;
      // The on-node pod was deleted for the tree's copy (or before a restarted job's mover looked): the call waits for the
      // workspace's node in a pod made again, unless the workspace's files show the call started.
      if ((m.originalGone || !onNode) && !started.has(keyOf(io.workspaceId, n)) && !(await workspaceStarted(io, n))) {
        m.why = `making its pod on ${at.w.node ?? "the workspace's node"} again (${why})`;
        const no = await remakeOriginal(io, n, m, moved);
        if (no !== null) {
          if (m.stopped) return "done";
          m.note = `${why}, and ${no}`;
          await deleteCallPods(io, at.ns, n);
          return "done";
        }
        await drop(why);
        return "wait";
      }
      await drop(why);
      return onNode ? "wait" : "done";
    }
  }
  if (!scheduled(moved)) {
    const sched = moved.status?.conditions?.find((c) => c.type === "PodScheduled");
    const t = Date.parse(sched?.lastTransitionTime ?? moved.metadata.creationTimestamp ?? "");
    if (more && onNode && Number.isFinite(t) && Date.now() - t >= moveTiming.unschedulableMs) {
      await drop(null);
      return "wait";
    }
    const msg = sched?.message ? ` (${cleanOutput(Buffer.from(sched.message)).slice(0, 200)})` : "";
    m.why = more ? `moving the build to ${node}: waiting for room there${msg}` : `waiting for build room in the cluster: none on ${at.w.node ?? "the workspace's node"} nor on ${node}${msg}`;
    return "wait";
  }
  const phase = moved.status?.phase;
  if (phase === "Pending") {
    m.why = `moving the build to ${node}: its pod is starting and copying the warm cache`;
    return "wait";
  }
  // Ended after the tree arrived: the call's end is what the session's tool reports from here.
  if (phase !== "Running") return "done";
  if (st.tree === null) {
    const r = await execMoved(io, at.ns, name, ["sh", "-c", '[ -e "$1" ] && echo yes || echo no', "has", MOVED_TREE_FILE]);
    if (r.exitCode !== 0) throw new Error(`the moved pod could not be read (${r.error ?? `exit ${r.exitCode}`})`);
    st.tree = r.stdout.toString("utf8").trim() === "yes";
  }
  if (!st.tree) {
    if (onNode) {
      // A cold start would rebuild everything: another node, or the workspace's own, does better.
      const mark = await execMoved(io, at.ns, name, ["sh", "-c", 'cat "$1" 2>/dev/null; exit 0', "mark", `/work/${COPY_MARK_FILE}`]);
      type Mark = { state?: string; why?: string };
      let copy: Mark | null;
      try {
        copy = JSON.parse(mark.stdout.toString("utf8")) as Mark | null;
      } catch {
        copy = null;
      }
      if (copy?.state !== "done") {
        await drop(`the warm copy on ${node} started cold${copy?.why ? ` (${copy.why})` : ""}`);
        return "wait";
      }
      // The scheduler may place the on-node pod at any moment until it is gone: one more look first, and after the delete a
      // look at the workspace's call files, where a run the on-node pod started shows.
      const now = (await io.api.listPods(at.ns, buildSelector(io.workspaceId, n))).find((p) => p.metadata.name === onNode.metadata.name);
      if (m.stopped) return "done";
      if ((now && scheduled(now)) || await workspaceStarted(io, n)) {
        await drop(null);
        return "done";
      }
      if (now) {
        await io.api.deletePod(at.ns, now.metadata.name, { graceSec: 0 });
        m.originalGone = true;
      }
      if (await workspaceStarted(io, n)) {
        await drop(null);
        return "done";
      }
    }
    if (m.stopped) return "done";
    m.why = `moving the build to ${node}: copying the working tree there`;
    const stdinFile = buildCallOf(moved)?.stdinFile ?? null;
    const err = await sendTree(io, at.ns, name, stdinFile, await cargoWanted(io, at.ns, moved));
    if (err) {
      // The pod waits for the tree; three failed copies give it up, and the call waits for the workspace's node in its on-node
      // pod, made again before the moved one goes (a quota refusal aside: remakeOriginal). It fails only when that pod cannot be made.
      if (++st.treeFailures >= 3) {
        const why = `the working tree could not be copied to ${node}: ${err}`;
        const no = await remakeOriginal(io, n, m, moved);
        if (no !== null) {
          // A killed call keeps its pods: stopBuildCall deletes them and marks the call killed.
          if (m.stopped) return "done";
          m.note = `${why}, and ${no}`;
          await deleteCallPods(io, at.ns, n);
          return "done";
        }
        await drop(why);
        return "wait";
      }
      return "wait";
    }
    const ok = await execMoved(io, at.ns, name, ["sh", "-c", ': >"$1"', "ok", MOVED_TREE_FILE]);
    if (ok.exitCode !== 0) throw new Error(`the moved pod could not be told the tree arrived (${ok.error ?? `exit ${ok.exitCode}`})`);
    st.tree = true;
    // The moved pod has its own copy of the command's stdin.
    if (stdinFile) await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", 'rm -f "$1"', "stdin", stdinFile], { maxOut: 4096, timeoutMs: 30_000 }).catch(() => undefined);
  }
  if (m.stopped) return "done";
  const r = await relayPass(io, at.ns, moved, n, st);
  if (r !== "waiting") {
    markStarted(keyOf(io.workspaceId, n));
    m.ready = true;
    m.why = null;
  }
  if (r !== "done") return r === "waiting" ? "wait" : r;
  await execMoved(io, at.ns, name, ["sh", "-c", ': >"$1"', "relayed", MOVED_RELAYED_FILE]).catch(() => undefined);
  return "done";
}

/** How long a remake of an on-node pod tries again while the deleted one still terminates, the quota holds it back or the create fails for a moment. */
const REMAKE_LIMIT_MS = 60_000;

/**
 * Makes call `n`'s on-node build pod again from moved pod `moved` (its call, stdin file included, which stays on the
 * workspace's volume until a tree copy succeeds), as startBuildPod made it: null once it exists, else why not (the workspace
 * gone, not ready, on a new pod or set to a new commit, the mover stopped, or the create refused). A create that conflicts with
 * the deleted pod still terminating, that the namespace's quota refuses, or that fails with no answer of the API server's (a
 * timeout, a dropped connection, a server error) is tried again for REMAKE_LIMIT_MS; the workspace and the mover are looked at
 * again before each try. A quota refusal frees the moved pod's share first (the moved pod is not needed once the remake is
 * wanted), so the retries wait for room that no pod of this call holds; the call's readers take that wait from remakeWait.
 */
async function remakeOriginal(io: MoveIo, n: number, m: Move, moved: KPod): Promise<string | null> {
  // Counted by startBuildPod as running until the pod exists (remakingCalls): another command does not make its pod meanwhile.
  m.remaking = true;
  try {
    return await remakeTries(io, n, m, moved);
  } finally {
    m.remaking = false;
  }
}

async function remakeTries(io: MoveIo, n: number, m: Move, moved: KPod): Promise<string | null> {
  const at = await placeOf(io);
  if (!at) return "the workspace is gone";
  const { w, s, ns } = at;
  if (w.state !== "ready" || !w.pod) return `the workspace is ${w.state}`;
  if (!moved.metadata.name.startsWith(`${buildPodName(w.pod, n)}-m`)) return "the workspace moved to a new pod";
  const call = buildCallOf(moved);
  if (!call || call.n !== n) return "its moved pod names no command";
  const pod = await onNodeBuildPod(io.db, w, s, call);
  if (typeof pod === "string") return `its pod on ${w.node ?? "the workspace's node"} could not be made again: ${pod}`;
  const reseeded = (): boolean => (buildReseeds.get(io.workspaceId) ?? 0) !== m.reseed;
  const until = Date.now() + REMAKE_LIMIT_MS;
  let freed = false;
  for (let first = true; ; first = false) {
    if (m.stopped) return "the move was stopped";
    // A park, a new workspace pod or a reseed during the retries: the old command's pod must not be made on the new tree.
    if (reseeded()) return "the workspace was set to a new commit";
    if (!first) {
      const cur = await getWorkspace(io.db, io.workspaceId);
      if (!cur) return "the workspace is gone";
      if (cur.state !== "ready" || !cur.pod) return `the workspace is ${cur.state}`;
      if (cur.pod !== w.pod) return "the workspace moved to a new pod";
    }
    try {
      // In the workspace's lane, as startBuildPod's check and create are: a command that made its pod just before the flag was
      // set has it listed here, and the remake gives way to it (the one build pod of a workspace) until it ends or the limit.
      const busy = await inLane(io.workspaceId, async (): Promise<boolean> => {
        const pods = await io.api.listPods(ns, buildSelector(io.workspaceId));
        if (pods.some((p) => p.metadata.labels?.[BUILD_CALL_LABEL] !== String(n) && !p.metadata.deletionTimestamp && p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed")) return true;
        await pod.create(io.api, ns);
        return false;
      });
      if (busy) {
        if (Date.now() >= until) return `its pod on ${w.node ?? "the workspace's node"} could not be made again: another build command of the workspace still runs`;
        await pause(moveTiming.pollMs);
        continue;
      }
      if (reseeded()) {
        await io.api.deletePod(ns, pod.name, { graceSec: 1 }).catch(() => {});
        return "the workspace was set to a new commit";
      }
      m.originalGone = false;
      return null;
    } catch (e) {
      const conflict = e instanceof KubeError && e.status === 409;
      const quota = e instanceof KubeError && e.status === 403 && /exceeded quota/i.test(e.message);
      // A refusal (a 4xx other than a conflict or the quota) ends it; no answer, or a server's error, may be a blip.
      if (!conflict && !quota && e instanceof KubeError && e.status >= 400 && e.status < 500) return `its pod on ${w.node ?? "the workspace's node"} could not be made again: ${errText(e)}`;
      if (conflict || !quota) {
        // A transient error may follow a create the API accepted: a live pod of that name counts as made.
        const pods = await io.api.listPods(ns, buildSelector(io.workspaceId, n)).catch(() => [] as KPod[]);
        if (pods.some((p) => p.metadata.name === pod.name && !p.metadata.deletionTimestamp)) {
          m.originalGone = false;
          return null;
        }
      }
      if (quota && !freed && !m.stopped) {
        freed = true;
        // Set before the delete: a look at the call must never find neither a pod nor this wait.
        m.podless = `waiting for build quota to make its pod on ${w.node ?? "the workspace's node"} again`;
        await io.api.deletePod(ns, moved.metadata.name, { graceSec: 1 }).catch(() => {});
      }
      if (Date.now() >= until) return `its pod on ${w.node ?? "the workspace's node"} could not be made again: ${errText(e)}`;
    }
    await pause(moveTiming.pollMs);
  }
}

/** Deletes every pod of call `n`. */
async function deleteCallPods(io: MoveIo, ns: string, n: number): Promise<void> {
  for (const p of await io.api.listPods(ns, buildSelector(io.workspaceId, n)).catch(() => [] as KPod[])) await io.api.deletePod(ns, p.metadata.name, { graceSec: 1 }).catch(() => {});
}

/** Env var `name` of a moved pod's warm-copy container. */
function warmCopyEnv(p: KPod, name: string): string | undefined {
  const env = (p.spec?.initContainers as { name?: string; env?: { name: string; value?: string }[] }[] | undefined)?.find((c) => c.name === WARM_COPY_CONTAINER)?.env ?? [];
  return env.find((e) => e.name === name)?.value;
}

/** The sha256 the working tree's Cargo.lock had when moved pod `p` was made (its warm-copy container's), or null. */
const podLockOf = (p: KPod): string | null => warmCopyEnv(p, "AUTOCRAFT_WARM_CARGO_LOCK") ?? null;

/** The Cargo.lock sha256 a moved pod's warm version was built from, as its warm-copy container checks it, or null when it differs from the tree's. */
const sameLockOf = (p: KPod): string | null => (warmCopyEnv(p, "AUTOCRAFT_WARM_SAME_LOCK") === "1" ? podLockOf(p) : null);

/**
 * HAVE_SH's lines for moved pod `moved`: the crates and git commits the working tree's Cargo.lock needs that the pod's
 * CARGO_HOME (its node's warm version) lacks, so the tree's copy brings them. None when the version was built from the tree's
 * Cargo.lock as it is now. Throws when a read fails.
 */
async function cargoWanted(io: MoveIo, ns: string, moved: KPod): Promise<Buffer> {
  const same = sameLockOf(moved);
  if (same && (await treeState(io))?.lock === same) return Buffer.alloc(0);
  const pod = moved.metadata.name;
  const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", 'cat "$1" 2>/dev/null; exit 0', "lock", "/work/src/Cargo.lock"], { maxOut: 32 * 1024 * 1024, timeoutMs: 60_000 });
  if (r.exitCode !== 0 || r.truncated) throw new Error(`the working tree's Cargo.lock could not be read (${r.error ?? (r.truncated ? "too large" : `exit ${r.exitCode}`)})`);
  const wants = lockWants(r.stdout.toString("utf8"));
  if (!wants.length) return Buffer.alloc(0);
  const have = await execMoved(io, ns, pod, ["sh", "-c", HAVE_SH, "have", `/work/${VOLUME_CARGO_HOME}`, `/work/${MOVED_PARTIAL}`], { stdin: Buffer.from(`${wants.join("\n")}\n`), maxOut: 16 * 1024 * 1024, timeoutMs: 120_000 });
  if (have.exitCode !== 0 || have.truncated) throw new Error(`the moved pod's crates could not be listed (${have.error ?? (have.truncated ? "too many" : `exit ${have.exitCode}`)})`);
  // Only lines it was asked about go on to the workspace's snapshot.
  const asked = new Set(wants);
  const lacking = have.stdout.toString("utf8").split("\n").filter((l) => asked.has(l));
  return Buffer.from(lacking.length ? `${lacking.join("\n")}\n` : "");
}

/** Streams the workspace's tree, and `cargo` (HAVE_SH's lines) from its CARGO_HOME, into moved pod `pod`; null when both ends finished well, else why not. */
async function sendTree(io: MoveIo, ns: string, pod: string, stdinFile: string | null, cargo: Buffer): Promise<string | null> {
  const pipe = new Pipe(PIPE_HIGH_BYTES);
  // An unpack that fails ends the snapshot, which would otherwise stream into nothing.
  const stop = new AbortController();
  const extra = stdinFile?.startsWith("/work/") ? [stdinFile.slice("/work/".length)] : [];
  const recv = execMoved(io, ns, pod, ["sh", "-c", RECEIVE_SH, "receive", "/work"], { stdin: pipe, timeoutMs: TREE_TIMEOUT_MS }).finally(() => pipe.close());
  void recv.then((r) => { if (r.exitCode !== 0 || r.error) stop.abort(); }, () => stop.abort());
  const send = execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", SNAPSHOT_SH, "snapshot", "/work", ...extra], {
    stdin: cargo, onStdout: (b) => pipe.push(b), maxOut: 64 * 1024, timeoutMs: TREE_TIMEOUT_MS, signal: stop.signal,
  }).then((r) => {
    if (r.exitCode === 0 && !r.error) pipe.end();
    else pipe.fail(new Error(r.error ?? `exit ${r.exitCode}`));
    return r;
  }, (e: unknown) => {
    pipe.fail(e instanceof Error ? e : new Error(String(e)));
    throw e;
  });
  const [s, r] = await Promise.allSettled([send, recv]);
  const bad = (x: PromiseSettledResult<ExecResult>, side: string): string | null => {
    if (x.status === "rejected") return `${side}: ${errText(x.reason)}`;
    if (x.value.exitCode === 0 && !x.value.error) return null;
    return `${side}: ${x.value.error ?? `exit ${x.value.exitCode}`}${x.value.stderr.length ? ` (${cleanOutput(x.value.stderr).trim().slice(-200)})` : ""}`;
  };
  return bad(r, "the unpack in the moved pod") ?? bad(s, "the snapshot in the workspace");
}

/**
 * After moved pod `moved`'s command ended: copies the Cargo.lock it rewrote back to the workspace when the workspace's is still
 * the one the tree's copy brought (the pod's own record of the tree's lock when RECEIVE_SH kept none), and returns the note
 * naming what it changed in the tree there (treeChangeNote). A failed read is named in the note with its reason, and what
 * CHANGED_SH said before it failed or was cut off still counts: the call's end is copied all the same.
 */
async function treeNote(io: MoveIo, ns: string, moved: KPod): Promise<string> {
  const node = moved.metadata.labels?.[MOVED_LABEL] ?? "another node";
  const pod = moved.metadata.name;
  let c: TreeChanges | null = null;
  let why: string | null = null;
  try {
    const r = await execMoved(io, ns, pod, ["sh", "-c", CHANGED_SH, "changed", "/work"], { maxOut: 1024 * 1024, timeoutMs: 120_000 });
    c = parseTreeChanges(r.stdout, r.truncated);
    // A cut-off answer has no exit status: what came of it stands.
    if (!r.truncated && r.exitCode !== 0) {
      const said = cleanOutput(r.stderr).trim().slice(-200);
      why = `${r.error ?? `exit ${r.exitCode}`}${said ? `: ${said}` : ""}`;
      if (c) c = { ...c, files: null, more: false };
    } else if (!c) why = "its answer could not be read";
    else if (c.files === null) why = "the tree there has no snapshot commit";
  } catch (e) {
    why = errText(e);
  }
  if (!c) return treeChangeNote({ node, files: null, more: false, lock: null, why });
  const base = c.was ?? podLockOf(moved);
  let lock: LockCopy | null = null;
  if (c.lock && base && c.lock !== base) {
    try {
      const got = await execMoved(io, ns, pod, ["sh", "-c", 'cat "$1"', "lock", "/work/src/Cargo.lock"], { maxOut: 32 * 1024 * 1024, timeoutMs: 60_000 });
      if (got.exitCode !== 0 || got.truncated) throw new Error(`its Cargo.lock could not be read (${got.error ?? (got.truncated ? "too large" : `exit ${got.exitCode}`)})`);
      const args = ["/work/src/Cargo.lock", base === "none" ? "-" : base, createHash("sha256").update(got.stdout).digest("hex"), "/work/.ws/locks"];
      const put = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", LOCK_SH, "lock", ...args], { stdin: got.stdout, maxOut: 4096, timeoutMs: 90_000 });
      const said = /^lock (copied|changed)$/m.exec(put.stdout.toString("utf8"))?.[1] as "copied" | "changed" | undefined;
      if (put.exitCode !== 0 || !said) throw new Error(`the workspace's Cargo.lock could not be written (${put.error ?? `exit ${put.exitCode}`})`);
      lock = said;
    } catch (e) {
      lock = { failed: errText(e) };
    }
  }
  return treeChangeNote({ node, files: c.files, more: c.more, lock, why });
}

/** The notes made or being made in this process, by moved pod, oldest first. */
const notes = new Map<string, Promise<Buffer>>();

/**
 * The bytes that end the log of moved pod `moved`'s call (treeNote's), made once per call, so Cargo.lock is not copied twice
 * and every write of the call's end has the same note: a second relay of this process (a kill's finishMoved beside the mover)
 * shares the first one's, and one after a restart reads the note kept on the pod's volume (MOVED_NOTE).
 */
function endNote(io: MoveIo, ns: string, moved: KPod): Promise<Buffer> {
  const k = `${ns}/${moved.metadata.name}`;
  let note = notes.get(k);
  if (!note) {
    note = keptNote(io, ns, moved);
    notes.set(k, note);
    note.catch(() => notes.delete(k));
    if (notes.size > 1000) notes.delete(notes.keys().next().value!);
  }
  return note;
}

/** MOVED_NOTE of moved pod `moved`, or treeNote's, which is then kept there. Throws when the volume cannot be read. */
async function keptNote(io: MoveIo, ns: string, moved: KPod): Promise<Buffer> {
  const pod = moved.metadata.name;
  const file = `/work/${MOVED_NOTE}`;
  const r = await execMoved(io, ns, pod, ["sh", "-c", 'if [ -f "$1" ]; then echo yes; cat "$1"; else echo no; fi', "note", file]);
  if (r.exitCode !== 0) throw new Error(`the moved pod's note could not be read (${r.error ?? `exit ${r.exitCode}`})`);
  if (r.stdout.toString("utf8", 0, 4) === "yes\n") return r.stdout.subarray(4);
  const note = Buffer.from(await treeNote(io, ns, moved));
  // Not kept: this process still holds it.
  await execMoved(io, ns, pod, ["sh", "-c", 'cat >"$1.tmp" && mv "$1.tmp" "$1"', "keep", file], { stdin: note }).catch(() => undefined);
  return note;
}

/**
 * One copy of call `n`'s files from moved pod `moved` to the workspace: "waiting" while the pod has not started the call,
 * "copied" when new output was copied, "current" when there was none, "done" once the call's end is in the workspace. The
 * call's end comes with treeNote's note, so the workspace's log may then be longer than the pod's. A call the workspace already
 * ended (killed there) is killed in the moved pod. Throws when a read or write fails.
 */
async function relayPass(io: MoveIo, ns: string, moved: KPod, n: number, st: Relay): Promise<"waiting" | "copied" | "current" | "done"> {
  const pod = moved.metadata.name;
  const write = async (off: string, extra: string[], stdin: Buffer): Promise<{ size: number | null; done: boolean }> => {
    const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", WRITE_SH, "write", CALLS, String(n), off, ...extra], { stdin, maxOut: 4096, timeoutMs: 60_000 })
      .catch((e: unknown) => ({ exitCode: null, stdout: Buffer.alloc(0), error: errText(e) }));
    const m = /^size (\d+|none)( done)?/.exec(r.stdout.toString("utf8"));
    if (r.exitCode !== 0 || !m) {
      // An append whose answer was lost may have happened: the next pass asks for the size again.
      st.off = null;
      throw new Error(`the workspace's call files could not be written (${"error" in r && r.error ? r.error : `exit ${r.exitCode}`})`);
    }
    return { size: m[1] === "none" ? null : Number(m[1]), done: !!m[2] };
  };
  const kill = () => execMoved(io, ns, pod, [WS_POD_PATH, "kill", String(n)], { timeoutMs: 30_000 }).catch(() => undefined);
  const host = pod.slice(0, 63);
  if (st.off === null) {
    const w = await write("?", [host, "0", "-", "0", "0"], Buffer.alloc(0));
    if (w.done) {
      await kill();
      return "done";
    }
    st.off = w.size;
  }
  const off = st.off ?? 0;
  const r = await execMoved(io, ns, pod, ["sh", "-c", READ_SH, "read", CALLS, String(n), String(off), String(RELAY_CHUNK)], { maxOut: RELAY_CHUNK + 4096, timeoutMs: 60_000 });
  const nl = r.stdout.indexOf(10);
  const h = nl < 0 ? null : /^R (\S+) ([01]) (\S+) (\S+) (\d+) (\d+)$/.exec(r.stdout.subarray(0, nl).toString("utf8"));
  if (r.exitCode !== 0 || !h) throw new Error(`the moved pod's call files could not be read (${r.error ?? `exit ${r.exitCode}`})`);
  const [, exit, killed, end, start, size, take] = h;
  if (start === "-") return "waiting";
  const bytes = r.stdout.subarray(nl + 1);
  if (bytes.length !== Number(take)) throw new Error("the moved pod's log came back short");
  // Past the pod's log, the workspace's holds some or all of the note: a write that appended and did not set the exit.
  const last = exit !== "-" && off + bytes.length >= Number(size);
  const dur = last && /^\d+$/.test(end!) && /^\d+$/.test(start!) ? String(Math.max(0, Number(end) - Number(start))) : "0";
  const limit = String(buildCallOf(moved)?.limitSec ?? 0);
  // What the command changed in the tree there goes into the log with its last bytes, before its exit.
  const tail = last ? Buffer.concat([bytes, (await endNote(io, ns, moved)).subarray(Math.max(0, off - Number(size)))]) : bytes;
  const w = await write(String(off), [host, limit, last ? exit! : "-", dur, killed!], tail);
  st.off = w.size;
  if (w.done) {
    if (!last) await kill();
    return "done";
  }
  return bytes.length ? "copied" : "current";
}

/**
 * Copies the end of call `n` from moved pod `pod` to the workspace after a kill there, and lets the pod end. False when the
 * workspace still lacks the call's end.
 */
export async function finishMoved(io: MoveIo, ns: string, pod: KPod, n: number): Promise<boolean> {
  const st: Relay = { off: null, tree: true, treeFailures: 0 };
  for (let i = 0; i < 10; i++) {
    if ((await relayPass(io, ns, pod, n, st).catch(() => "waiting" as const)) === "done") {
      await execMoved(io, ns, pod.metadata.name, ["sh", "-c", ': >"$1"', "relayed", MOVED_RELAYED_FILE]).catch(() => undefined);
      return true;
    }
    await pause(500);
  }
  return false;
}
