// `autocraft-server core migrate|export-intent` (design 10.3–10.5): the cut-over migration and the rollback export. T1.12.
import { openDb } from "../db/open.ts";
import { migrate } from "./migrate.ts";
import { exportIntent } from "./export-intent.ts";
import { SETTINGS, readConfig, saveSettings } from "../data/control/index.ts";

const USAGE = "usage: core on | core migrate [--dry-run] | core export-intent --since <iso time> [--dry-run]";

export const commands = {
  core: {
    summary: "core on | core migrate [--dry-run] | core export-intent --since <iso> [--dry-run]: core v2 cut-over migration and rollback export",
    run: async (args: string[]) => {
      const [what, ...rest] = args;
      const dryRun = rest.includes("--dry-run");
      if (what === "on") {
        // The migration runs before the reducer is on (and refuses once it is), so the switch comes after it.
        const db = await openDb();
        if ((await readConfig(db, [SETTINGS.coreV2.name])).coreV2) { console.log("core_v2 is already on"); return; }
        const now = new Date().toISOString();
        const dry = await migrate(db, { dryRun: true, now });
        console.log(JSON.stringify(dry, null, 2));
        if (dry.refused.length) process.exit(1);
        const report = await migrate(db, { dryRun: false, now: new Date().toISOString() });
        console.log(JSON.stringify(report, null, 2));
        if (report.refused.length) process.exit(1);
        await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "cli", { action: "core-on", target: "core_v2" });
        console.log("core_v2 is on");
        return;
      }
      if (what === "migrate") {
        const report = await migrate(await openDb(), { dryRun, now: new Date().toISOString() });
        console.log(JSON.stringify(report, null, 2));
        if (!dryRun && report.refused.length) process.exit(1);
        return;
      }
      if (what === "export-intent") {
        const i = rest.indexOf("--since");
        const since = i >= 0 ? rest[i + 1] : undefined;
        if (!since || Number.isNaN(Date.parse(since))) { console.error(USAGE); process.exit(2); }
        // Stored times are ISO strings compared as text: the bound is written the same way.
        const report = await exportIntent(await openDb(), { since: new Date(since).toISOString(), dryRun });
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.error(USAGE);
      process.exit(2);
    },
  },
};
