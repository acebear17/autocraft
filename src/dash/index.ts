import { scopeToTracked } from "../repos.ts";
import { ConfigError, loadConfig } from "./server/config.ts";
import { startServer } from "./server/index.ts";
import { connectDb } from "../db/open.ts";
import { startPathFlush } from "../db/path-meter.ts";

/** How long a helper route waits for the write lock (or, for a lone write on Postgres, a row lock) before it answers 503. */
const REMOTE_BUSY_MS = 2_000;

async function serve(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`dash serve: ${e.message}`);
    process.exit(2);
  }
  const db = await connectDb(config.dbTarget, { role: "dashboard" });
  await scopeToTracked(db);
  // The helper routes' own connection: they wait at most REMOTE_BUSY_MS for a write lock and then answer 503. Their lone
  // writes (heartbeats, status, the liveness stamp, token use) are row-local and take no writer lock.
  const remoteDb = await connectDb(config.dbTarget, { busyTimeoutMs: REMOTE_BUSY_MS, role: "dashboard-remote", rowWrites: true });
  let started;
  try {
    started = await startServer({ config, db, remoteDb });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`dash serve: ${e.message}`);
    process.exit(2);
  }
  const { url, close } = started;
  console.log(`dashboard listening on ${url}${config.devAuth ? " (development sign-in)" : ""}`);
  // The `dashboard` and `mcp` paths' minutes and this process's reading (src/db/path-meter.ts), written once a minute and at the stop.
  const paths = startPathFlush(db, "dashboard");
  const stop = () => void close().then(async () => {
    await paths.stop();
    await remoteDb.close();
    await db.close();
    process.exit(0);
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

export const dashCommands: Record<string, (args: string[]) => Promise<void> | void> = { serve };

export const commands = {
  dash: {
    summary: "dashboard: serve",
    run: async (args: string[]) => {
      const f = args[0] ? dashCommands[args[0]] : undefined;
      if (!f) {
        console.error(`usage: autocraft-server dash ${Object.keys(dashCommands).join("|")}`);
        process.exit(1);
      }
      await f(args.slice(1));
    },
  },
};
