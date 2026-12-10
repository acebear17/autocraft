/**
 * The SQLite test suite on Postgres (`pnpm test:pg:suite`). test/suite-preload.ts calls `install()` in every process
 * when AUTOCRAFT_TEST_PG_URL is set; from then on `connectDb(<SQLite path or :memory:>)` opens a Postgres database:
 *
 * - The same resolved path gives the same database, so a test that reopens a file (or a child process given the path
 *   in AUTOCRAFT_DB) sees its data. `:memory:` always gives a new one.
 * - Each database is a copy of a template migrated to the app schema and triggers once per server and schema stamp
 *   (`t_tmpl_<stamp>`), so opening one costs a CREATE DATABASE, not a migration. The copy is of files (STRATEGY
 *   FILE_COPY), about a third of the cost of the default copy through the WAL.
 * - Names are `t_<run>_<key>`: the first process that opens one sets AUTOCRAFT_TEST_PG_RUN, children it spawns inherit
 *   it and share its databases, and that process drops all of the run's databases when it exits: its 'exit' handler runs
 *   test/pg-drop-run.ts with spawnSync. Not on 'beforeExit': that also fires whenever the event loop empties for a moment
 *   while a test waits (an unref'd timer beside a promise that holds no handle), and the test then goes on without them.
 * - The process's database role becomes "dashboard" (8 connections per handle), not the CLI's single connection.
 *
 * Tests that need SQLite itself skip here with `sqliteOnly(reason)` from test/test-db.ts. Code that opens SQLite without
 * connectDb (`connect()`, `new DatabaseSync`, `dbFor`) still gets SQLite.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { setDbRole, setTestDbRedirect } from "../src/db/role.ts";

const SERVER = process.env.AUTOCRAFT_TEST_PG_URL || undefined;

/** Whether this process runs the suite on Postgres. */
export let pgSuite = false;

/** A session-scoped advisory lock key for building the template ("actmpl"). */
const TEMPLATE_LOCK = 0x6163746d706c;

const urlOf = (name: string): string => {
  const u = new URL(SERVER!);
  u.pathname = `/${name}`;
  return u.toString();
};

async function withClient<T>(url: string, fn: (c: import("pg").Client) => Promise<T>): Promise<T> {
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: url, application_name: "autocraft-test-suite" });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

let template: Promise<string> | undefined;

/** The migrated template database's name, built under a lock by the first process that needs it. */
function templateDb(): Promise<string> {
  return (template ??= (async () => {
    // Loaded with the first database: this module is in every process of the run, and the schema modules read environment
    // variables on import that a test file sets first, and take a second to load in a process that opens no database.
    const { migratePg, pgStamp } = await import("../src/db/pg-triggers.ts");
    const name = `t_tmpl_${pgStamp()}`;
    await withClient(SERVER!, async (c) => {
      await c.query(`SELECT pg_advisory_lock(${TEMPLATE_LOCK})`);
      try {
        if ((await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) return;
        const build = `${name}_build`;
        await c.query(`DROP DATABASE IF EXISTS ${build} WITH (FORCE)`);
        await c.query(`CREATE DATABASE ${build}`);
        await withClient(urlOf(build), (b) => migratePg(b));
        // The rename publishes it: other processes see either no template or a complete one.
        await c.query(`ALTER DATABASE ${build} RENAME TO ${name}`);
      } finally {
        await c.query(`SELECT pg_advisory_unlock(${TEMPLATE_LOCK})`);
      }
    });
    return name;
  })());
}

/** Creates the database `name` on the test server as a copy of the migrated template. */
export async function createFromTemplate(name: string): Promise<void> {
  const tmpl = await templateDb();
  await withClient(SERVER!, (c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${tmpl} STRATEGY FILE_COPY`));
}

let run = process.env.AUTOCRAFT_TEST_PG_RUN;
let memory = 0;
const created = new Map<string, Promise<string>>();

function runId(): string {
  if (!run) {
    run = `${process.pid.toString(36)}${randomBytes(2).toString("hex")}`;
    process.env.AUTOCRAFT_TEST_PG_RUN = run;
    process.on("exit", dropRunOnExit);
  }
  return run;
}

/** The Postgres URL for a SQLite target. */
async function redirect(target: string): Promise<string> {
  const key = target === ":memory:" || target === "" ? `m${process.pid.toString(36)}_${memory++}` : createHash("sha256").update(resolve(target)).digest("hex").slice(0, 16);
  const name = `t_${runId()}_${key}`;
  let url = created.get(name);
  if (!url) {
    created.set(name, (url = (async () => {
      await createFromTemplate(name).catch((e) => {
        // Another process of the run (a child given the same path) created it first.
        if ((e as { code?: string }).code !== "42P04") throw e;
      });
      return urlOf(name);
    })()));
    void url.catch(() => created.delete(name));
  }
  return url;
}

/** How long the drop may take before the process gives up on it and fails. */
const DROP_TIMEOUT_MS = 60_000;

/**
 * Drops the run's databases from the owning process's 'exit' handler, in a child process it waits for. The child gets
 * neither the suite preload nor the run, so it opens nothing of its own; its stdout is not inherited, since a test file's
 * stdout carries node:test's reports to the runner. A drop that fails fails the process: the databases would fill the
 * server's tmpfs.
 */
function dropRunOnExit(): void {
  const preload = `--import=${join(import.meta.dirname, "suite-preload.ts")}`;
  const env = { ...process.env };
  delete env.AUTOCRAFT_TEST_PG_RUN;
  const options = (env.NODE_OPTIONS ?? "").split(/\s+/).filter((o) => o && o !== preload).join(" ");
  if (options) env.NODE_OPTIONS = options;
  else delete env.NODE_OPTIONS;
  const r = spawnSync(process.execPath, ["--no-warnings", join(import.meta.dirname, "pg-drop-run.ts"), run!], {
    env, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: DROP_TIMEOUT_MS,
  });
  if (r.status === 0) return;
  const why = r.error ? r.error.message : r.signal ? `killed by ${r.signal}` : `exit code ${r.status}`;
  process.stderr.write(`test/pg-suite.ts: dropping the databases of run ${run} failed (${why})${r.stderr ? `:\n${r.stderr}` : ""}\n`);
  process.exitCode = 1;
}

export function install(): void {
  if (!SERVER || pgSuite) return;
  pgSuite = true;
  setDbRole("dashboard");
  setTestDbRedirect(redirect);
}
