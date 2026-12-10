// A repo's merge queue in dry run (setting merge_dry_run): the train works out the next car in AutoCraft's clone, records on each item
// what it would do, and pushes, opens and merges nothing. Its cars in flight are left as they are until dry run goes off.
import type { Db } from "../db/index.ts";
import { freshConfig, REPO_SETTINGS, saveSettings, settingKey } from "../data/control/index.ts";
import { refs } from "../item/contract.ts";

/** Whether the repo's merge queue runs dry, read past any snapshot: it guards GitHub writes. */
export async function mergeDryRun(db: Db, repo: string): Promise<boolean> {
  return (await freshConfig(db, [settingKey(REPO_SETTINGS.mergeDryRun.name, repo)])).repo(repo).mergeDryRun;
}

/**
 * Turns the repo's dry run on or off, audited as `merge-dry-run`. Its queued items are re-checked: they hold on the dry run
 * while it is on (`paused`, ref `dry-run:<repo>`), and go back to the queue's own wait once it is off.
 */
export async function setMergeDryRun(db: Db, repo: string, on: boolean, by: string): Promise<void> {
  if ((await mergeDryRun(db, repo)) === on) return;
  await saveSettings(db, [{ key: REPO_SETTINGS.mergeDryRun.name, repo, value: on ? "on" : null }], by, { action: "merge-dry-run", target: repo, details: { on } });
  try {
    const { emit } = await import("../item/events.ts");
    // A queued item holds on the queue (`ci`) or on the dry run.
    await emit(db, { kind: "switch-changed", repo, at: new Date().toISOString(), keys: [{ kind: "paused", ref: refs.dryRun(repo) }, { kind: "ci", ref: refs.queue(repo) }] });
  } catch (e) {
    // The sweep re-runs every waiting item: a lost re-check is a delay.
    console.error(`merge: dry-run re-check not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}
