// Runs the test suite: `pnpm test` on SQLite, `pnpm test:pg:suite` (scripts/pg-test.sh suite, which starts the server) on
// Postgres.
//
//   node scripts/test.ts [--concurrency N] [--slowest N] [--file-timeout MIN] [test files...]
//
// Without files it runs every test/**/*.test.ts, the longest of the last run first, so the last ones to finish are short; on
// Postgres without those of test/no-database.txt. Without times of a last run (a fresh checkout, a CI pod) the files of
// test/long-files.txt start first, in its order. Over `node --test` it saves what every test process would do again: the
// migrated SQLite database that new ones are copies of is built once, and the compiled modules are kept in .test-cache.
// Prints the totals, the failures per file and the slowest files and tests; the spec output goes to a log file. A test file
// whose process still runs after --file-timeout minutes (default 10, 0 for none) is killed with the processes it started and
// fails, so a hung file is named and the run goes on: node:test's own timeout fails a hung test but waits for its process.
import { createWriteStream, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { parseArgs, promisify } from "node:util";
import { buildTemplate } from "../test/db-template.ts";
import { noDatabaseFiles } from "../test/no-database.ts";
import { report } from "./test-report.ts";

const ROOT = resolve(import.meta.dirname, "..");
process.chdir(ROOT);

const pg = !!process.env.AUTOCRAFT_TEST_PG_URL;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { concurrency: { type: "string" }, slowest: { type: "string" }, "file-timeout": { type: "string" } },
});
const guaranteed = guaranteedCpus();
const auto = Math.max(2, Math.min(guaranteed?.cpus ?? Infinity, availableParallelism() - 1));
const concurrency = Number(values.concurrency ?? process.env.AUTOCRAFT_TEST_CONCURRENCY ?? auto);
// Tests that spread work over processes of their own (test/core-property.test.ts) use as many as the container has CPUs.
if (guaranteed) process.env.AUTOCRAFT_TEST_CPUS ??= String(guaranteed.cpus);
const concurrencyWhy = values.concurrency ? "--concurrency" : process.env.AUTOCRAFT_TEST_CONCURRENCY ? "AUTOCRAFT_TEST_CONCURRENCY"
  : `${guaranteed ? `${guaranteed.why}, ` : ""}${availableParallelism()} CPUs seen`;
if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency needs a number of test files to run at once");
const slowest = Number(values.slowest ?? 15);
const fileTimeoutMin = Number(values["file-timeout"] ?? process.env.AUTOCRAFT_TEST_FILE_TIMEOUT ?? 10);
if (!(fileTimeoutMin >= 0)) throw new Error("--file-timeout needs a number of minutes (0 for none)");

const CACHE = join(ROOT, ".test-cache");
/** The most of the failing-tests section a failed run prints. */
const FAILURE_LINES = 300, FAILURE_BYTES = 24_000;
mkdirSync(CACHE, { recursive: true });
const TIMES = join(CACHE, `times-${pg ? "postgres" : "sqlite"}.json`);

/**
 * The CPUs this process's container is guaranteed, from its cgroup v2 at the root of its cgroup namespace (a host process
 * sees the host root there, which has neither file): the CPU request behind cpu.weight, capped by the cpu.max quota. A pod
 * on a busy node gets its request, not the CPUs it sees, so more test files at once only slows each one down.
 */
function guaranteedCpus(): { cpus: number; why: string } | undefined {
  const read = (name: string): string | undefined => {
    try {
      return readFileSync(join("/sys/fs/cgroup", name), "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const found: { cpus: number; why: string }[] = [];
  const weight = Number(read("cpu.weight"));
  // 100 is the default weight of a cgroup nobody set a request for.
  if (Number.isInteger(weight) && weight > 0 && weight !== 100) {
    const milli = requestOfWeight(weight);
    if (milli) found.push({ cpus: Math.max(1, Math.round(milli / 1000)), why: `cpu.weight ${weight} = ${milli / 1000} CPUs requested` });
  }
  const [quota, period] = (read("cpu.max") ?? "max").split(" ");
  if (quota !== "max" && Number(quota) > 0 && Number(period) > 0) {
    const cpus = Number(quota) / Number(period);
    found.push({ cpus: Math.max(1, Math.floor(cpus)), why: `cpu.max quota ${cpus} CPUs` });
  }
  return found.sort((a, b) => a.cpus - b.cpus)[0];
}

/**
 * The CPU request (millicores) that Kubernetes turned into this cgroup v2 cpu.weight, by way of cpu.shares (1024 a CPU).
 * runc and crun changed the shares-to-weight formula from linear to a curve that keeps 1024 shares at the default weight
 * 100, so a node may run either: the request is the one on a 50-millicore grid that either formula maps to exactly this
 * weight, the roundest if both do.
 */
function requestOfWeight(weight: number): number | undefined {
  const linear = (shares: number) => 1 + Math.floor(((shares - 2) * 9999) / 262142);
  const curve = (shares: number) => {
    const l = Math.log2(shares);
    return Math.min(10_000, Math.ceil(10 ** ((l * l + 125 * l) / 612 - 7 / 34)));
  };
  const roundness = (milli: number) => [1000, 500, 250, 100].findIndex((step) => milli % step === 0) >>> 0;
  let best: number | undefined;
  for (let milli = 50; milli <= 256_000; milli += 50) {
    const shares = Math.max(2, Math.floor((milli * 1024) / 1000));
    if (linear(shares) !== weight && curve(shares) !== weight) continue;
    if (best === undefined || roundness(milli) < roundness(best)) best = milli;
  }
  return best;
}

/** Seconds per file of the last runs on this backend. */
function lastTimes(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(TIMES, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

/** test/long-files.txt: each listed file with its place in the list. */
function longFiles(): Map<string, number> {
  const names = readFileSync(join(ROOT, "test/long-files.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const missing = names.filter((n) => !existsSync(join(ROOT, "test", n)));
  if (missing.length) throw new Error(`test/long-files.txt names files that do not exist: ${missing.join(", ")}`);
  return new Map(names.map((n, i) => [`test/${n}`, i]));
}

const times = lastTimes();
const listed = new Set(noDatabaseFiles());
const files = positionals.length
  ? positionals.map((f) => relative(ROOT, resolve(f)))
  : globSync("test/**/*.test.ts").filter((f) => !pg || !listed.has(f));
const left = !positionals.length && pg ? listed.size : 0;
// A file that has not been timed goes by the long-files list, else by its size: it may be long.
const long = longFiles();
const weight = new Map(files.map((f) => [f, times[f] ?? (long.has(f) ? 10_000 - long.get(f)! : statSync(f).size / 1000)]));
files.sort((a, b) => weight.get(b)! - weight.get(a)!);

const scratch = join(homedir(), ".cache/autocraft-scratch");
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, "suite-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(1));

const template = join(dir, "template.db");
buildTemplate(template);
process.env.AUTOCRAFT_TEST_DB_TEMPLATE = template;
process.env.NODE_COMPILE_CACHE ??= join(CACHE, "compile");
const preload = `--import=${join(ROOT, "test/suite-preload.ts")}`;
// NODE_OPTIONS on Postgres: processes the tests spawn (the CLI, workers' children) redirect too.
if (pg) process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" ");

const log = join(mkdtempSync(join(tmpdir(), "autocraft-test-")), "spec.log");
console.error(`${files.length} test files on ${pg ? "Postgres" : "SQLite"}, ${concurrency} at once (${concurrencyWhy}; load ${loadavg()[0]!.toFixed(0)})${left ? `, ${left} files without a database left to the SQLite suite` : ""}; spec output in ${log}`);

const events = run({ files, concurrency, execArgv: ["--no-warnings", ...(pg ? [] : [preload])] });
const fails = (): void => void (process.exitCode = 1);
events.on("test:fail", (d) => {
  if (d.todo === undefined || d.todo === false) fails();
});
const specOut = events.compose(spec).pipe(createWriteStream(log));

const seconds: Record<string, number> = {};
let done = 0;
events.on("test:summary", (d) => {
  if (!d.file) return;
  seconds[relative(ROOT, d.file)] = d.duration_ms / 1000;
  if (++done % 25 === 0) console.error(`  ${done} of ${files.length} files done`);
});

const killed = fileTimeoutMin > 0 ? watchFiles(fileTimeoutMin) : null;
const why = (file: string) => killed?.files.includes(file) ? `killed: still running after ${fileTimeoutMin} min` : undefined;
for await (const text of events.compose(report(slowest, why))) process.stdout.write(text as string);
killed?.stop();
if (process.exitCode) await showFailures();
writeFileSync(TIMES, JSON.stringify({ ...times, ...seconds }, null, 1));

/**
 * Prints the start of the spec output's failing-tests section, each failure with its full error: a CI pod's log is the only
 * copy of a run there, and the summary keeps one line per file.
 */
async function showFailures(): Promise<void> {
  await finished(specOut).catch(() => undefined);
  const text = readFileSync(log, "utf8");
  const at = text.lastIndexOf("✖ failing tests:");
  if (at < 0) return;
  const lines = text.slice(at).split("\n");
  const shown = lines.slice(0, FAILURE_LINES).join("\n").slice(0, FAILURE_BYTES);
  process.stdout.write(`\n${shown}\n${lines.length > FAILURE_LINES || shown.length === FAILURE_BYTES ? `(cut short: the whole output is in ${log})\n` : ""}`);
}

/**
 * Kills each test file process (a child of this one, `node ... <file>`) that has run longer than `min`, with every process
 * under it (the job processes a test starts are detached into groups of their own), and names its file. Polls `ps`.
 */
function watchFiles(min: number): { files: string[]; stop: () => void } {
  const ms = min * 60_000;
  const byArg = new Map(files.flatMap((f) => [[resolve(f), f], [f, f]] as const));
  const seen = new Map<number, number>();
  const killedFiles: string[] = [];
  const done = new Set<number>();
  let busy = false;
  const check = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const { stdout } = await promisify(execFile)("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { maxBuffer: 64 << 20 });
      const procs = stdout.split("\n").flatMap((l) => {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
        return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }] : [];
      });
      const now = Date.now();
      const live = new Set<number>();
      for (const p of procs) {
        if (p.ppid !== process.pid) continue;
        const file = byArg.get(p.args.slice(p.args.lastIndexOf(" ") + 1));
        if (!file || done.has(p.pid)) continue;
        live.add(p.pid);
        if (!seen.has(p.pid)) seen.set(p.pid, now);
        if (now - seen.get(p.pid)! < ms) continue;
        const tree = [p.pid];
        for (let i = 0; i < tree.length; i++) for (const c of procs) if (c.ppid === tree[i]) tree.push(c.pid);
        for (const pid of tree) {
          try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        }
        done.add(p.pid);
        killedFiles.push(file);
        process.exitCode = 1;
        console.error(`  ${file}: still running after ${min} min, killed`);
      }
      for (const pid of seen.keys()) if (!live.has(pid)) seen.delete(pid);
    } catch (e) {
      console.error(`  file timeout: cannot list processes: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void check(), Math.min(10_000, ms / 4));
  timer.unref();
  return { files: killedFiles, stop: () => clearInterval(timer) };
}
