import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TaskStep } from "./types.ts";
import { CLIPPY_COMMAND, WORKSPACE_BUILD_TARGETS, WORKSPACE_TEST_TARGETS } from "./rust-targets.ts";
import type { TaskStep as PlanStep } from "../../web/src/api/types.ts";

export type RustPlanOptions = {
  /** Cargo arguments shared by build and test, e.g. ["--workspace"] or ["-p", "app"]. */
  cargoArgs?: string[];
  test?: boolean;
  fetchTimeoutSec?: number;
  buildTimeoutSec?: number;
  testTimeoutSec?: number;
  /** Globs under /out to return from the test step. */
  testArtifacts?: string[];
};

/**
 * The networked fetch runs with the image's own default toolchain, no repository cargo config and an
 * empty environment except the toolchain paths, so neither a toolchain file, a config wrapper, a
 * credential helper nor a git or cargo variable can start a program with network access (git is never
 * run: cargo fetches with its built-in client). The source overlay is discarded after the step, so
 * deleting the config files is local to it. The toolchain is the image's active one, read outside the
 * checkout (an image may pin it, as the nightly image does with RUSTUP_TOOLCHAIN).
 * `commands` are fixed command lines (never repository input), each run in that environment in turn. The CA variables
 * and CARGO_NET_RETRY that a `mirror` build pod sets pass through; the repository cannot set them.
 */
export function fetchScript(commands: string[]): string {
  const env = 'env -i PATH=/usr/local/cargo/bin:/usr/bin:/bin HOME=/tmp CARGO_HOME=/cache/cargo RUSTUP_HOME="${RUSTUP_HOME:-/usr/local/rustup}" RUSTUP_TOOLCHAIN="$tc" ' +
    "RUSTC=/usr/local/cargo/bin/rustc CARGO_REGISTRY_GLOBAL_CREDENTIAL_PROVIDERS=cargo:token CARGO_NET_GIT_FETCH_WITH_CLI=false " +
    '${CARGO_HTTP_CAINFO:+"CARGO_HTTP_CAINFO=$CARGO_HTTP_CAINFO"} ${GIT_SSL_CAINFO:+"GIT_SSL_CAINFO=$GIT_SSL_CAINFO"} ${SSL_CERT_FILE:+"SSL_CERT_FILE=$SSL_CERT_FILE"} ${CARGO_NET_RETRY:+"CARGO_NET_RETRY=$CARGO_NET_RETRY"}';
  return [
    "cd /tmp",
    "tc=$(/usr/local/cargo/bin/rustup show active-toolchain 2>/dev/null | cut -d' ' -f1)",
    'if [ -z "$tc" ]; then echo "no active rust toolchain in the image; refusing to run cargo with a toolchain chosen by the repository" >&2; exit 1; fi',
    "cd /src",
    "rm -f .cargo/config .cargo/config.toml",
    // A command that fails ends the step with its own exit status (cargo's 101, not a generic 1), so the step's result names it.
    ...commands.map((c, i) => (i === commands.length - 1 ? `exec ${env} ${c}` : `${env} ${c} || exit $?`)),
  ].join("\n");
}

export const FETCH_SCRIPT = fetchScript(["/usr/local/cargo/bin/cargo fetch --locked"]);

/** Whether the checkout can use a locked plan (`--locked` needs Cargo.lock). */
export function hasCargoLock(checkoutDir: string): boolean {
  return existsSync(join(checkoutDir, "Cargo.lock"));
}

/**
 * Steps for a Rust repo: `fetch deps` is the only step with network; build and
 * test run offline on the crates it downloaded. The source is mounted
 * read-only, so the lock file must already be right (`--locked`).
 * `cargo fetch` runs no build scripts or proc macros. The crate cache and its
 * poisoning rules are described in cache.ts.
 */
export function rustPlan(o: RustPlanOptions = {}): TaskStep[] {
  const extra = o.cargoArgs ?? [];
  const workspace = extra.length === 1 && extra[0] === "--workspace";
  const steps: TaskStep[] = [
    { name: "fetch deps", cmd: ["sh", "-c", FETCH_SCRIPT], network: "fetch", timeoutSec: o.fetchTimeoutSec ?? 900 },
    { name: "build", cmd: ["cargo", "build", "--offline", "--locked", ...(workspace ? WORKSPACE_BUILD_TARGETS : ["--all-targets", ...extra])], network: "none", timeoutSec: o.buildTimeoutSec ?? 3600 },
  ];
  if (o.test ?? true) {
    steps.push({ name: "test", cmd: ["cargo", "test", "--offline", "--locked", ...(workspace ? WORKSPACE_TEST_TARGETS : extra)], network: "none", timeoutSec: o.testTimeoutSec ?? 3600, artifacts: o.testArtifacts });
  }
  return steps;
}

/**
 * The warm producer's build of a default-branch head: the CI gate's `warm-command` when it has one (AUTOCRAFT_WARM_COMMAND,
 * set by the build pod from the gate at that head; run with bash, as the gate does), else AutoCraft's whole-workspace build
 * (WORKSPACE_BUILD_TARGETS, WORKSPACE_TEST_TARGETS).
 * Offline: the pod sets CARGO_NET_OFFLINE, since a warm-command does not say --offline.
 */
export const WARM_BUILD_SCRIPT = [
  'if [ -n "${AUTOCRAFT_WARM_COMMAND:-}" ]; then echo "warm build: the CI gate\'s warm-command"; exec bash --noprofile --norc -eo pipefail -c "$AUTOCRAFT_WARM_COMMAND"; fi',
  "echo \"warm build: AutoCraft's workspace build (the gate has no warm-command)\"",
  `cargo test --locked --no-run ${WORKSPACE_TEST_TARGETS.join(" ")} || exit $?`,
  `exec cargo build --locked ${WORKSPACE_BUILD_TARGETS.join(" ")}`,
].join("\n");

/** Longest the warm clippy runs, under its own `timeout` (below the step's cap, so the step itself is not killed). */
const WARM_CLIPPY_MAX_SEC = 3300;
/** What the warm clippy leaves of the pod's time for the publish and the gc. */
const WARM_CLIPPY_RESERVE_SEC = 1200;
/** Clippy's least useful run: with less time left than this the step is skipped. */
const WARM_CLIPPY_MIN_SEC = 60;

/**
 * The warm producer's clippy: the lint task's invocation (CLIPPY_COMMAND) with `--keep-going`, which changes no unit's
 * fingerprint but lets cargo build the units after one that fails (a lint error on the default branch). It runs under its
 * own `timeout`, the shorter of WARM_CLIPPY_MAX_SEC and the pod's time left (AUTOCRAFT_POD_ENDS_AT, set by the pod's spec) less
 * WARM_CLIPPY_RESERVE_SEC, and the step always exits 0: a finding, a failure or its timeout must not fail the warm build,
 * which would drop the publish. The step's log has the exit status and, on failure, the tail of clippy's stderr.
 */
export const WARM_CLIPPY_SCRIPT = [
  `max=${WARM_CLIPPY_MAX_SEC}`,
  'if [ -n "${AUTOCRAFT_POD_ENDS_AT:-}" ]; then left=$((AUTOCRAFT_POD_ENDS_AT - $(date +%s) - ' + WARM_CLIPPY_RESERVE_SEC + ')); if [ "$left" -lt "$max" ]; then max=$left; fi; fi',
  `if [ "$max" -lt ${WARM_CLIPPY_MIN_SEC} ]; then echo "warm clippy: skipped, the pod has too little time left before the publish"; exit 0; fi`,
  `timeout -k 10 "$max" ${CLIPPY_COMMAND.replace(" -- ", " --keep-going -- ")} > /dev/null 2> /tmp/warm-clippy.err; s=$?`,
  'echo "warm clippy: exit $s (limit $max s)"',
  'if [ "$s" -ne 0 ]; then tail -n 40 /tmp/warm-clippy.err; fi',
  "exit 0",
].join("\n");

/**
 * The plan of a warm producer task: fetch the dependencies (through the crate mirror when the environment has one), build,
 * then run the lint task's clippy (WARM_CLIPPY_SCRIPT) in the same pod and target, so the published target holds clippy's
 * check units and a warm start's first clippy in a build pod rebuilds only what changed. It is bounded and never fails the
 * step, so the publish follows whatever clippy does.
 */
export function warmPlan(o: { mirror: boolean }): PlanStep[] {
  return [
    { name: "fetch deps", cmd: ["sh", "-c", FETCH_SCRIPT], network: o.mirror ? "mirror" : "fetch", timeoutSec: 900 },
    { name: "warm build", cmd: ["sh", "-c", WARM_BUILD_SCRIPT], network: "none", timeoutSec: 7200 },
    { name: "warm clippy", cmd: ["sh", "-c", WARM_CLIPPY_SCRIPT], network: "none", timeoutSec: 3600 },
  ];
}
