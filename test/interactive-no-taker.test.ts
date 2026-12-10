// The interactive-no-taker health check: Discord calls need a maintainer's or operator's ready Task Runner with an Interactive slot
// and settings that take them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { computeChecks } from "../src/health-checks.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { saveUserSettings } from "../src/data/runners/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });

test("warns when no ready runner has an interactive slot, ok when one does or Discord is off", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "interactive-no-taker-")), "t.db"));
  await db.run(db.k.insertInto("access").values({ login: "olga", role: "operator" }));
  const now = Date.now();
  const token = (await createToken(db, "olga", "helper", { kind: "runner" })).row.id;
  const status = (readiness: string) => parseStatus({ slots: 1, busy: 0, readiness, ...(readiness === "quota-held" && { until: new Date(now + 3600_000).toISOString() }), harness: "claude", models: { top: "opus", small: "haiku" }, reserve: { fiveHour: 0, weekly: 0 } });
  const check = async () => (await computeChecks(db, now)).find((c) => c.id === "interactive-no-taker")!;
  const saved = process.env.AUTOCRAFT_DISCORD_KEY_FILE;
  try {
    delete process.env.AUTOCRAFT_DISCORD_KEY_FILE;
    await storeStatus(db, token, "olga", status("quota-held"), now);
    assert.equal((await check()).state, "ok", "Discord off");

    process.env.AUTOCRAFT_DISCORD_KEY_FILE = "/x";
    const held = await check();
    assert.equal(held.state, "warn");
    assert.match(held.text, /holding for its reserve until/);
    assert.doesNotMatch(held.text, /olga/);

    await storeStatus(db, token, "olga", status("ready"), now);
    assert.equal((await check()).state, "ok");

    // The operator's runner goes offline; a maintainer's ready runner with Interactive slots takes Discord calls.
    await storeStatus(db, token, "olga", status("ready"), now - 3600_000);
    assert.equal((await check()).state, "warn");
    await db.run(db.k.insertInto("access").values({ login: "max", role: "maintainer" }));
    const max = (await createToken(db, "max", "helper", { kind: "runner" })).row.id;
    await saveUserSettings(db, "max", { interactiveSlots: 2 }, "max");
    await storeStatus(db, max, "max", status("ready"), now);
    assert.equal((await check()).state, "ok", "a maintainer's runner is a taker");
    await saveUserSettings(db, "max", { manualOnly: true }, "max");
    const manual = await check();
    assert.equal(manual.state, "warn");
    assert.match(manual.text, /Manual only/);
    assert.doesNotMatch(manual.text, /max/);
  } finally {
    if (saved === undefined) delete process.env.AUTOCRAFT_DISCORD_KEY_FILE; else process.env.AUTOCRAFT_DISCORD_KEY_FILE = saved;
  }
});
