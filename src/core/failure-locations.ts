// The places a CI failure log names: compiler errors (`error...` followed by `--> file:line`) and Rust panics
// (`panicked at file:line`), and the failing tests of test summaries (cargo, nextest, node:test). Read by the batch trace, the CI
// fix, Fix red main and No new failures. The log is untrusted: only paths that look like plain repo paths are kept, a test name
// only when it is a Rust path, and a node:test one (`<file>: <name>`) only when it is short and free of control characters. A
// node:test name is the test's suite path (`<suite> > ... > <name>`) where scripts/test.ts's `failing tests (N):` list gives it, else
// the leaf name of node:test's spec output. A node:test file that failed as a whole (killed at its timeout), or that only
// scripts/test.ts's `failures by file` list names, is keyed by its path.

export type Location = { file: string; line: number; what: "error" | "panic" };
/** A location with the test whose thread panicked there (`thread '<test>' panicked at`), when the log names one. */
export type TestLocation = Location & { test: string | null };

// Colour codes: raw, in the caret notation (`^[[1m`), or with the escape byte lost on the way (`[0m[31;1m`).
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]|\[[0-9;]*m/g;
const ARROW = /^\s*-->\s+(\S+?):(\d+)(?::\d+)?\s*$/;
// `thread 'x' panicked at src/a.rs:3:5:` (Rust 1.73 on) and `panicked at 'msg', src/a.rs:3:5` (before).
// The path may start with a Windows drive (`D:\a\app\app\src\a.rs:3:5`); its colon is not the line's.
const PANIC = /panicked at (?:'.*?', |".*?", )?((?:[A-Za-z]:)?[^\s:'"]+\.rs):(\d+)(?::\d+)?/;
// Newer toolchains print the thread id: `thread 'a::tests::b' (437684) panicked at`.
const THREAD = /thread '([^'\n]*)'(?: \(\d+\))? panicked at /;
const TEST_NAME = /^[A-Za-z_]\w*(::[A-Za-z_]\w*)*$/;
const ERROR = /^\s*error(\[E\d+\])?:/;
/**
 * A runner's checkout prefix (`/home/runner/work/<repo>/<repo>/`, `D:\a\<repo>\<repo>\`), cut so the path is the repo's.
 * Only an absolute path has one: a relative path such as `crates/work/x/y/lib.rs` is already the repo's.
 */
const CHECKOUT = /^(?:\/|[A-Za-z]:[/\\])(?:.*?[/\\])?(?:work|a)[/\\][^/\\]+[/\\][^/\\]+[/\\]/;

/** A path inside the repo, or null: relative, no `..`, no option-like or odd characters, not a dependency's source. */
export function repoPath(raw: string): string | null {
  const p = raw.replace(CHECKOUT, "").replace(/\\/g, "/");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,250}$/.test(p)) return null;
  if (p.split("/").some((part) => part === ".." || part === "." || part === "")) return null;
  if (/(^|\/)(\.cargo|\.rustup|target)\//.test(p)) return null;
  return p;
}

/** The error and panic locations of a failure's log text, first seen first, without repeats; at most `max`. */
export function failureLocations(text: string, max = Infinity): Location[] {
  return testLocations(text, max).places.map((l) => ({ file: l.file, line: l.line, what: l.what }));
}

/**
 * failureLocations with the panicking test's name (`main`, no test thread, and names that are no Rust path are null), and
 * whether more than `max` were named (`capped`). `byTest`: one place per named test and per location of an unnamed one, so two
 * tests that panic at one line are both kept (a comparison of failures needs every test; a trace needs every line once).
 */
export function testLocations(text: string, max = Infinity, byTest = false): { places: TestLocation[]; capped: boolean } {
  const out: TestLocation[] = [];
  const seen = new Set<string>();
  let capped = false;
  const add = (raw: string, line: string, what: Location["what"], test: string | null) => {
    const file = repoPath(raw);
    const n = Number(line);
    if (!file || !Number.isInteger(n) || n < 1) return;
    const key = byTest && test ? `test ${test}` : `${file}:${n}`;
    if (seen.has(key)) return;
    if (out.length >= max) { capped = true; return; }
    seen.add(key);
    out.push({ file, line: n, what, test });
  };
  let sinceError = Infinity;
  for (const line of text.replace(ANSI, "").split(/\r?\n/)) {
    sinceError = ERROR.test(line) ? 0 : sinceError + 1;
    const p = PANIC.exec(line);
    if (p) {
      const name = THREAD.exec(line)?.[1] ?? null;
      add(p[1]!, p[2]!, "panic", name && name !== "main" && TEST_NAME.test(name) ? name : null);
    }
    // A `-->` belongs to the diagnostic above it; only an error's counts (a warning names lines that compiled).
    const a = ARROW.exec(line);
    if (a && sinceError <= 3) add(a[1]!, a[2]!, "error", null);
  }
  return { places: out, capped };
}

/** Characters of one line locatedLines reads; a panic or `-->` line is far shorter. */
const LINE_SCAN = 2000;

/**
 * The indices of the lines in [from, to) that name a failure location as testLocations reads them: a panic line, or a compiler error's
 * `-->` line with the error line above it. First seen first, one per location, at most `max` locations. `at` gives line `i`.
 */
export function locatedLines(at: (i: number) => string, from: number, to: number, max: number): number[] {
  const out: number[] = [];
  const seen = new Set<string>();
  let lastError = -Infinity;
  const fresh = (raw: string, line: string): boolean => {
    const file = repoPath(raw);
    const key = `${file}:${line}`;
    if (!file || seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  for (let i = from; i < to && seen.size < max; i++) {
    // The log is untrusted: a line is cut before the regexes, so one huge line costs no more than LINE_SCAN characters.
    const line = at(i).slice(0, LINE_SCAN).replace(ANSI, "");
    if (ERROR.test(line)) lastError = i;
    const p = PANIC.exec(line);
    if (p) {
      if (fresh(p[1]!, p[2]!)) out.push(i);
      continue;
    }
    const a = ARROW.exec(line);
    if (a && i - lastError <= 3 && fresh(a[1]!, a[2]!)) {
      if (lastError >= from && !out.includes(lastError)) out.push(lastError);
      out.push(i);
    }
  }
  return out;
}

const CARGO_FAILURES = /^failures:\s*$/;
const CARGO_NAME = /^\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*$/;
const CARGO_RESULT = /^test result: FAILED\b/;
// nextest's lines for a failed test: `FAIL [   0.004s] my-crate tests::a`, also `TRY 2 FAIL`, `SIGSEGV`, `TIMEOUT` and `(  3/120)` counters.
const NEXTEST = /^\s*(?:TRY \d+ )?(?:FAIL|TIMEOUT|SIGSEGV|SIGABRT|SIGBUS|SIGKILL|ABORT|LEAK-FAIL)\s+\[\s*[\d.]+m?s\]\s+(?:\(\s*\d+\/\s*\d+\)\s+)?\S+\s+(\S+)\s*$/;

// cargo's line for each test binary that failed (also one that crashed without a summary), and its `error: N targets failed:` list.
const CARGO_TARGET = /^\s*error: test failed, to rerun pass `([^`\n]{1,200})`/;
const CARGO_TARGETS = /^\s*error: \d+ targets? failed:\s*$/;
const CARGO_LISTED = /^\s+`([^`\n]{1,200})`\s*$/;
// A test binary that died: cargo's report of its exit, and Rust's own abort message (stack overflow and the like).
const CRASH = /process didn't exit successfully|fatal runtime error/;

/** The test targets cargo reports failed in a log (`-p core --lib`, ...), first seen first. */
export function failedTargets(text: string): string[] {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const out = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const t = CARGO_TARGET.exec(lines[i]!);
    if (t) { out.add(t[1]!); continue; }
    if (!CARGO_TARGETS.test(lines[i]!)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const m = CARGO_LISTED.exec(lines[j]!);
      if (!m) break;
      out.add(m[1]!);
    }
  }
  return [...out];
}

/** Whether a log reports a test binary that did not exit normally. */
export const crashed = (text: string): boolean => text.replace(ANSI, "").split(/\r?\n/).some((l) => CRASH.test(l));

/** Whether a failing test's name is a Rust path (`a::tests::b`), as cargo, nextest and panics name tests. */
export const isRustTest = (name: string): boolean => TEST_NAME.test(name);

/** Whether a failure's id is a node:test key: `<file>: <name>`, or a file's bare path (no Rust name and no `file:line`). */
export const isNodeTest = (id: string): boolean => /^[^\s:]+: /.test(id) || (!isRustTest(id) && repoPath(id) === id);

// node:test's closing section (`✖ failing tests:`): each failure as `test at <file>:<line>:<col>`, then `✖ <name> (<n>ms)` within two
// lines. Its stack lines (`at TestContext.<anonymous> (file:///…:73:10)`) move between runs and are never read.
const NODE_FAILING = /^\s*✖ failing tests:\s*$/;
const NODE_AT = /^\s*test at (\S+?):(\d+:\d+)\s*$/;
// The duration after a name, matched against the line's last ` (` alone: one regex over the whole line backtracks quadratically.
const NODE_DURATION = /^\([\d.]+m?s\)$/;
// scripts/test.ts prints this after a failing-tests section it cut short.
const NODE_CUT = /^\(cut short: the whole output is in /;
// scripts/test.ts's `failures by file (N files):` list: `<count>  <file>[  -- <first error or why it was killed>]` per file.
const FILE_FAILURES = /^\s*failures by file \(\d+ files?\):\s*$/;
// The text after ` -- ` is not matched: matching it backtracks quadratically on a run of spaces before U+2028 or a lone CR,
// which `.` does not match and which lines are not split on.
const FILE_LINE = /^\s*\d+\s+(\S+)(?:\s+--\s|\s*$)/;
const FILE_ENTRY = /^\s*\d+\s+\S/;
// scripts/test.ts's `failing tests (N):` list: `<file>: <suite> > ... > <name>` per failing test, up to a blank line. The reporter
// prints its header at column 0, while the spec output indents error text, so a header inside an error message is not read.
const FAIL_LIST = /^failing tests \((\d+)\):\s*$/;
/** The longest node:test name kept, and the longest suite or test name in a list entry's suite path: keys are shown in item text. */
const NODE_NAME_MAX = 200;
/** The longest suite path of a `failing tests (N):` list entry kept. */
const NODE_PATH_MAX = 1000;
// Control characters (C0, DEL and C1): a name with one is dropped.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The name on a `✖ <name> (<n>ms)` line, without the duration. */
export function nodeName(line: string): string {
  return nodeNameAndDuration(line).name;
}

/** The name on a `✖` line, and whether the line ends in its `(<n>ms)` duration. */
function nodeNameAndDuration(line: string): { name: string; timed: boolean } {
  const text = line.trimStart().slice(1).trim();
  const at = text.lastIndexOf(" (");
  return at >= 0 && NODE_DURATION.test(text.slice(at + 1)) ? { name: text.slice(0, at).trim(), timed: true } : { name: text, timed: false };
}

/**
 * Whether the `✖` line at `j` with no duration starts a name that runs onto the next lines, rather than a test cancelled before it
 * started (node prints no duration for it): that one is followed, past blank lines, by an indented error line with no duration, or
 * by the next `test at` line. Any other next line, or none, continues the name.
 */
function nameRunsOn(lines: readonly string[], j: number): boolean {
  let k = j + 1;
  while (k < lines.length && lines[k]!.trim() === "") k++;
  const next = lines[k];
  if (next === undefined) return true;
  if (NODE_AT.test(next)) return false;
  return !/^\s/.test(next) || nodeNameAndDuration(`✖ ${next}`).timed;
}

/**
 * node:test's failing tests as `<file>: <name>` (a test named after its file, which is how a whole file fails, as the bare path):
 * from every `failing tests (N):` list of scripts/test.ts, whose names are suite paths, or, when the log has none, from every
 * `✖ failing tests:` section of the spec output, whose names are leaf names (the line and column left out, since they move with
 * edits). Then each file a `failures by file` list names that has no test there, as its bare path. `missed`: why these are not all
 * the failures (a section or list cut short, a failure with no key, such as a name that runs onto another line, or two failures that share a key: of one name at two positions in
 * a file in the spec output, or one entry twice in a list), else null. Null when the log has neither section nor list.
 */
function nodeTests(lines: readonly string[]): { tests: string[]; missed: string | null } | null {
  const out = new Set<string>();
  const files = new Set<string>();
  let cut = false, dropped = false, repeated = false;
  // `path`: the name is a list entry's suite path, whose each name is held to NODE_NAME_MAX and the whole to NODE_PATH_MAX.
  const key = (rawFile: string, name: string, path = false): string | null => {
    const file = repoPath(rawFile);
    const long = path ? name.length > NODE_PATH_MAX || name.split(" > ").some((s) => s.length > NODE_NAME_MAX) : name.length > NODE_NAME_MAX;
    if (!file || !name || long || CONTROL.test(name)) { dropped = true; return null; }
    files.add(file);
    const k = repoPath(name) === file ? file : `${file}: ${name}`;
    out.add(k);
    return k;
  };
  let lists = 0;
  for (let i = 0; i < lines.length; i++) {
    const head = FAIL_LIST.exec(lines[i]!);
    if (!head) continue;
    lists++;
    let n = 0;
    // The reporter lists each failing test once, so a key repeated in one list is two tests of one suite path in a file. Two lists
    // (two suites in one log) may each name the same test.
    const seen = new Set<string>();
    for (i++; i < lines.length && lines[i]!.trim(); i++, n++) {
      const entry = lines[i]!.trim();
      const colon = entry.indexOf(": ");
      if (colon < 0) { dropped = true; continue; }
      const k = key(entry.slice(0, colon), entry.slice(colon + 2).trim(), true);
      if (k === null) continue;
      if (seen.has(k)) repeated = true;
      seen.add(k);
    }
    if (n < Number(head[1])) cut = true;
    else if (n > Number(head[1])) dropped = true;
  }
  const section = lines.findIndex((l) => NODE_FAILING.test(l));
  // Each key's position (`line:col`), to tell two failures of one name in a file apart.
  const at = new Map<string, string>();
  for (let i = section + 1; !lists && section >= 0 && i < lines.length; i++) {
    if (NODE_CUT.test(lines[i]!)) cut = true;
    const m = NODE_AT.exec(lines[i]!);
    if (!m) continue;
    // A failing TODO test has a `⚠` line instead: it is no failure.
    const j = [i + 1, i + 2].find((k) => /^\s*✖ /.test(lines[k] ?? ""));
    if (j === undefined) continue;
    const { name, timed } = nodeNameAndDuration(lines[j]!);
    // A name that runs onto another line, which its first line alone does not key, shows as a `✖` line with no duration (the
    // duration ends the name's last line, whether the next line is indented, blank or not), or one followed by an unindented line.
    // A cancelled test also has no duration, but an error line follows it: that name is whole.
    const more = timed ? /^\S/.test(lines[j + 1] ?? "") : nameRunsOn(lines, j);
    if (more) { dropped = true; continue; }
    const k = key(m[1]!, name);
    if (k === null) continue;
    const place = at.get(k);
    if (place !== undefined && place !== m[2]) repeated = true;
    at.set(k, m[2]!);
  }
  let list = false, inList = false;
  for (const line of lines) {
    if (FILE_FAILURES.test(line)) { list = inList = true; continue; }
    if (!line.trim()) inList = false;
    if (!inList) continue;
    const m = FILE_LINE.exec(line);
    const file = m ? repoPath(m[1]!) : null;
    if (!file) dropped ||= FILE_ENTRY.test(line);
    else if (!files.has(file)) out.add(file);
  }
  if (section < 0 && !list && !lists) return null;
  const missed = cut ? "its log cuts the node:test failures short"
    : dropped ? "its log has a node:test failure that cannot be keyed"
    : repeated ? "its log has two node:test failures of one name in a file" : null;
  return { tests: [...out], missed };
}

/** Why summaryTests does not name every node:test failure of a log, so the log cannot be compared; null when it does. */
export const missedTests = (text: string): string | null => nodeTests(text.replace(ANSI, "").split(/\r?\n/))?.missed ?? null;

/**
 * The failing tests of a log's test summaries: cargo's `failures:` list right before `test result: FAILED` and nextest's failed-test
 * lines (Rust paths), and node:test's failing tests (`<file>: <name>`, the name a suite path where scripts/test.ts lists one) with the
 * files only scripts/test.ts's `failures by file` list names (by path). Null when the log has none of them. The log is untrusted:
 * cargo and nextest names are kept only when they are Rust paths, node:test names only when short and free of control characters,
 * and files only when they are plain repo paths.
 */
export function summaryTests(text: string): string[] | null {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const node = nodeTests(lines);
  const out = new Set<string>(node?.tests ?? []);
  let found = node !== null;
  for (let i = 0; i < lines.length; i++) {
    const n = NEXTEST.exec(lines[i]!);
    if (n) { found = true; if (TEST_NAME.test(n[1]!)) out.add(n[1]!); continue; }
    if (!CARGO_FAILURES.test(lines[i]!)) continue;
    const names: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const m = CARGO_NAME.exec(lines[j]!);
      if (m) names.push(m[1]!);
      else if (lines[j]!.trim()) break;
    }
    if (names.length && j < lines.length && CARGO_RESULT.test(lines[j]!)) { found = true; for (const x of names) out.add(x); }
  }
  return found ? [...out] : null;
}
