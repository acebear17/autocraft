// autocraft-server jobworker serve | status: the job worker process (src/jobworker/main.ts) and what the job workers report.
const USAGE = `usage: autocraft-server jobworker serve
       autocraft-server jobworker status`;

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function serve(args: string[]): Promise<void> {
  if (args.length) die(USAGE);
  const { jobWorkerMain } = await import("./main.ts");
  process.exit(await jobWorkerMain());
}

/** The setting job_host and each worker's row: version, saved-state version, beat age, jobs of its room, memory, delay, draining. */
async function status(args: string[]): Promise<void> {
  if (args.length) die(USAGE);
  const [{ openDb }, { readConfig, SETTINGS }, { loadJobWorkers }] = await Promise.all([import("../db/open.ts"), import("../data/control/index.ts"), import("../data/jobs/index.ts")]);
  const db = await openDb();
  const [cfg, rows] = await Promise.all([readConfig(db, [SETTINGS.jobHost.name]), loadJobWorkers(db)]);
  console.log(`job_host is ${cfg.jobHost}`);
  if (!rows.length) console.log("no job workers");
  for (const r of rows) {
    const age = r.beat_at ? `${Math.max(0, Math.round((Date.now() - Date.parse(r.beat_at)) / 1000))} s ago` : "never";
    console.log(`${r.id.padEnd(32)} version ${r.version ?? "-"} (saved state ${r.saved_version ?? "-"})  beat ${age}  jobs ${r.active ?? 0}/${r.room ?? 0}  rss ${r.rss_mb ?? "-"} MB  lag ${r.lag_ms ?? "-"} ms${r.draining ? "  draining" : ""}`);
  }
  await db.close();
}

export const commands = {
  jobworker: {
    summary: "run a job worker (serve), or show the job workers (status)",
    run: async (args: string[]): Promise<void> => {
      const [sub, ...rest] = args;
      if (sub === "serve") await serve(rest);
      else if (sub === "status") await status(rest);
      else die(USAGE);
    },
  },
};
