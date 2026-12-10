// Drops all of a Postgres suite run's databases (`t_<run>_*`) on the server of AUTOCRAFT_TEST_PG_URL:
//
//   node test/pg-drop-run.ts <run>
//
// test/pg-suite.ts runs it with spawnSync from the 'exit' handler of the process that owns the run. It is a process of its own
// because an 'exit' handler cannot wait for a query, and dropping on 'beforeExit' instead removed the databases whenever a
// test's event loop emptied for a moment. Errors go to stderr with a non-zero exit.
import pg from "pg";

const server = process.env.AUTOCRAFT_TEST_PG_URL;
const run = process.argv[2] ?? "";
if (!server) throw new Error("pg-drop-run: AUTOCRAFT_TEST_PG_URL is not set");
if (!/^[a-z0-9]+$/.test(run)) throw new Error(`pg-drop-run: not a run id: ${JSON.stringify(run)}`);

const prefix = `t_${run}_`;
const c = new pg.Client({ connectionString: server, application_name: "autocraft-test-suite" });
await c.connect();
try {
  // All at once: DROP DATABASE ... FORCE waits 100 ms for the connections of each database in turn.
  await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE starts_with(datname, $1)", [prefix]);
  const rows = (await c.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [prefix])).rows as { datname: string }[];
  for (const r of rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
} finally {
  await c.end();
}
