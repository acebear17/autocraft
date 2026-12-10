// The item core switched on for surface tests: core_v2 on and an item_state row for each mirror item the test seeds, as the
// mirror creates it when it first sees an open item.
import { saveSettings, SETTINGS } from "../../src/data/control/index.ts";
import { ensureItemRow } from "../../src/data/item/index.ts";
import type { Db } from "./raw-db.ts";

/** Switches the item core on, or back off with `on` false. */
export async function coreOn(db: Db, on = true): Promise<void> {
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: on ? "1" : null }], "test");
}

/** Creates the core rows of the mirror's items that have none yet. */
export async function coreRows(db: Db): Promise<void> {
  const at = new Date().toISOString();
  for (const r of await db.all(db.k.selectFrom("main.items").select(["repo", "number", "kind"]))) {
    await ensureItemRow(db, { repo: r.repo, number: Number(r.number) }, r.kind === "pr" ? "pr" : "issue", at);
  }
}

/** The items a person started (item_state.started_by set), as `repo#n`, sorted. */
export async function startedItems(db: Db): Promise<string[]> {
  const rows = await db.all(db.k.selectFrom("main.item_state").select(["repo", "number"]).where("started_by", "is not", null));
  return rows.map((r) => `${r.repo}#${r.number}`).sort();
}
