// Sorts a PR head's CI failure before any CI fix session (design 2.7 checks 17 and 18), from the failed logs' text alone, no
// model: a network or runner error with no error in the code is transient (its jobs are rerun), and failed tests that nothing in
// the log ties to the PR's changed files look flaky (rerun once before a code fix). Anything unclear is the CI fix's.
import type { CheckFailures } from "../data/merge/index.ts";
import { isRustTest } from "../core/failure-locations.ts";

/** A network, runner or service error: the run broke whatever the PR contains. */
const INFRA_LOG = /the operation was canceled|has exceeded the maximum execution time|the job was not acquired by runner|could not resolve host|temporary failure in name resolution|connection (reset|timed out|refused)|network is unreachable|tls handshake|failed to download|unable to access 'https|spurious network error|\b50[234] (bad gateway|service unavailable|gateway time-?out)|rate limit exceeded|runner has received a shutdown signal|lost communication with the server|no space left on device|ETIMEDOUT|ECONNRESET|failed to fetch|error: failed to get `|couldn't connect to server/i;
/** A compiler, clippy or test failure in the code (case sensitive: `Error: Process completed` is the runner's line). */
const CODE_MARK = /^\s*error(\[E\d+\])?: |test result: FAILED|panicked at|^failures:$|could not compile|assertion `|-D warnings/m;
/** A build, compile or lint error: any of these means the failure is no flaky test. */
const BUILD_MARK = /^\s*error(\[E\d+\])?: (?!test failed, to rerun pass|process didn't exit successfully)|could not compile|-D warnings/m;
/** The gate runner's own summary line (`error: ci failed at \`fmt\``): it names the failed stage and says nothing about the code. */
const GATE_SUMMARY = /^\s*error: ci failed at .*$/gm;
/** Source paths in panics and backtraces: `panicked at <path>:<line>`, `at <path>:<line>`. */
const LOCATION = /(?:^|\s)(?:panicked at |at )(\S+\.rs):\d+/gm;

/** What one failed check's log text says beside its failing tests (stored with the head's read). */
export function logSignals(text: string): { infra: boolean; build: boolean; places: string[] } {
  const t = text.replace(GATE_SUMMARY, "");
  return { infra: INFRA_LOG.test(t) && !CODE_MARK.test(t), build: BUILD_MARK.test(t), places: [...new Set([...t.matchAll(LOCATION)].map((m) => m[1]!))] };
}

/** Whether `printed` (a path as a log prints it, absolute or crate-relative) and the repo-relative `file` can name the same file. */
const samePath = (printed: string, file: string): boolean => {
  const p = printed.replace(/^\.\//, "");
  return p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`);
};

/** Every failing check whose read shows a network or runner error and no error in the code. */
export function infraOnly(read: Readonly<Record<string, CheckFailures>>, failing: readonly string[]): boolean {
  return failing.length > 0 && failing.every((c) => read[c]?.signals?.infra === true);
}

/**
 * The failing tests, when the failure is tests only and nothing in the log ties them to the PR's changed files (`prFiles`,
 * repo-relative): every failing check was read with its signals, none shows a build or lint error, each names a failed test, every
 * failed test is a Rust path and none's module path is a changed file's, and no panic or backtrace location is in a changed file.
 * Empty otherwise.
 */
export function unrelatedTests(read: Readonly<Record<string, CheckFailures>>, failing: readonly string[], prFiles: readonly string[]): string[] {
  if (!failing.length || !prFiles.length) return [];
  const checks = failing.map((c) => read[c]);
  if (checks.some((c) => !c || c.bad || !c.signals || c.signals.build || !c.tests.length)) return [];
  const tests = [...new Set(checks.flatMap((c) => c!.tests))];
  // Only a Rust test's module path ties it to a file: a node:test failure (`<file>: <name>`) is never taken for flaky.
  if (!tests.every(isRustTest)) return [];
  // `a::b::tests::c` lives in `a/b.rs` or `a/b/mod.rs` (or in a file of an integration test named `a`).
  const modules = prFiles.map((p) => p.replace(/\.rs$/, "").replace(/\/mod$/, ""));
  const tied = tests.some((n) => {
    const path = n.split("::").filter((x) => x !== "tests").slice(0, -1).join("/");
    return !!path && modules.some((m) => m === path || m.endsWith(`/${path}`));
  });
  if (tied) return [];
  if (checks.some((c) => c!.signals!.places.some((p) => prFiles.some((f) => samePath(p, f))))) return [];
  return tests;
}
