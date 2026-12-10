// `autocraft-server db copy|verify`: whole-database copies between SQLite and Postgres, and digest comparisons. `db row-writes`:
// the switch of the writes that take only their row locks (WriteOptions.rows in src/db/index.ts). `db lock-domains`: the
// writer-lock domain classes in effect (src/db/domains.ts). `db write-mode`: how Postgres writes keep apart (src/db/write-mode.ts).
import { parseArgs } from "node:util";

const USAGE = `usage:
  autocraft-server db copy --from <sqlite path|postgres url> --to <sqlite path|postgres url> [--verify] [--batch N] [--replace] [--skip-extra]
  autocraft-server db verify --from <...> --to <...> [--batch N] [--skip-extra]
  autocraft-server db row-writes [on|off]
  autocraft-server db lock-domains [<class>[,<class>...]|none]
  autocraft-server db write-mode [lock|serializable]`;

export const commands = {
  db: {
    summary: "db copy|verify --from <db> --to <db>: copy a whole database between SQLite and Postgres; compare two by row digests. db row-writes [on|off]: row-lock-only writes, or all writes under the writer lock. db lock-domains [classes|none]: writer-lock domains in effect. db write-mode [lock|serializable]: the writer lock, or serializable writes run again on a conflict",
    run: async (args: string[]) => {
      const [sub, ...rest] = args;
      if (sub === "row-writes") {
        const [to, ...more] = rest;
        if (more.length || (to !== undefined && to !== "on" && to !== "off")) {
          console.error(USAGE);
          process.exit(2);
        }
        const [{ openDb }, { SETTINGS, readConfig, saveSettings }] = await Promise.all([import("./open.ts"), import("../data/control/index.ts")]);
        const db = await openDb();
        const key = SETTINGS.rowWrites.name;
        if (to !== undefined) await saveSettings(db, [{ key, value: to === "on" ? null : "off" }], "cli", { action: "row-writes", target: key, details: { on: to === "on" } });
        console.log(`row_writes is ${(await readConfig(db, [key])).rowWrites ? "on" : "off"}`);
        return;
      }
      if (sub === "lock-domains") {
        const [to, ...more] = rest;
        const { DOMAIN_CLASSES, parseDomainClasses } = await import("./domains.ts");
        const names = to?.split(",").map((n) => n.trim()).filter(Boolean) ?? [];
        if (more.length || (to !== undefined && to !== "none" && (!names.length || names.some((n) => !(DOMAIN_CLASSES as readonly string[]).includes(n))))) {
          console.error(`${USAGE}\nclasses: ${DOMAIN_CLASSES.join(", ")}`);
          process.exit(2);
        }
        const [{ openDb }, { SETTINGS, readConfig, saveSettings }] = await Promise.all([import("./open.ts"), import("../data/control/index.ts")]);
        const db = await openDb();
        const key = SETTINGS.writerLockDomains.name;
        if (to !== undefined) {
          const value = to === "none" ? null : [...parseDomainClasses(to)].join(",");
          await saveSettings(db, [{ key, value }], "cli", { action: "lock-domains", target: key, details: { classes: value ?? "none" } });
        }
        console.log(`writer_lock_domains is ${(await readConfig(db, [key])).writerLockDomains}`);
        return;
      }
      if (sub === "write-mode") {
        const [to, ...more] = rest;
        if (more.length || (to !== undefined && to !== "lock" && to !== "serializable")) {
          console.error(USAGE);
          process.exit(2);
        }
        const [{ openDb }, { SETTINGS, readConfig, saveSettings }] = await Promise.all([import("./open.ts"), import("../data/control/index.ts")]);
        const db = await openDb();
        const key = SETTINGS.pgWriteMode.name;
        if (to !== undefined) await saveSettings(db, [{ key, value: to }], "cli", { action: "write-mode", target: key, details: { mode: to } });
        console.log(`pg_write_mode is ${(await readConfig(db, [key])).pgWriteMode}`);
        return;
      }
      let values: { from?: string; to?: string; verify?: boolean; replace?: boolean; batch?: string; "skip-extra"?: boolean };
      try {
        ({ values } = parseArgs({
          args: rest,
          options: { from: { type: "string" }, to: { type: "string" }, verify: { type: "boolean" }, replace: { type: "boolean" }, batch: { type: "string" }, "skip-extra": { type: "boolean" } },
          strict: true,
        }));
      } catch (e) {
        console.error(`${(e as Error).message}\n${USAGE}`);
        process.exit(2);
      }
      if ((sub !== "copy" && sub !== "verify") || !values.from || !values.to || (sub === "verify" && (values.verify || values.replace))) {
        console.error(USAGE);
        process.exit(2);
      }
      const batch = values.batch === undefined ? undefined : Number(values.batch);
      const { copyDatabase, verifyDatabases } = await import("./copy.ts");
      if (sub === "verify") {
        const r = await verifyDatabases(values.from, values.to, { batch, skipExtra: values["skip-extra"] });
        process.exit(r.ok ? 0 : 1);
      }
      const r = await copyDatabase({ from: values.from, to: values.to, verify: values.verify, replace: values.replace, batch, skipExtra: values["skip-extra"] });
      process.exit(r.verify && !r.verify.ok ? 1 : 0);
    },
  },
};
