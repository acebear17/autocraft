// The instance's CI gate configuration (src/worker/ext-checkouts.ts): read for each build task and workspace, set by an
// operator with `envs gate-workflow` and `envs ext-checkouts`.
import type { Db } from "../db/index.ts";
import { readConfig, saveSettings, SETTINGS } from "../data/control/index.ts";
import { parseExtCheckouts, parseGateWorkflow, type ExtCheckout, type GateConfig } from "../worker/ext-checkouts.ts";
import { BuildError } from "./envs.ts";

const KEYS = [SETTINGS.buildGateWorkflow.name, SETTINGS.buildExtCheckouts.name];

/** The gate configuration a build task or workspace runs with now. */
export async function gateConfig(db: Db): Promise<GateConfig> {
  const c = await readConfig(db, KEYS);
  return { workflow: c.buildGateWorkflow, checkouts: c.buildExtCheckouts };
}

/** Sets the gate workflow (`owner/repo/.github/workflows/<file>.yml`), or clears it with "none". */
export async function setGateWorkflow(db: Db, input: string, by: string): Promise<string | null> {
  const v = input.trim();
  const value = v === "none" ? null : v;
  if (value !== null && !parseGateWorkflow(value)) throw new BuildError(400, "the gate workflow is written owner/repo/.github/workflows/<file>.yml");
  const was = (await gateConfig(db)).workflow;
  if (value !== was) await saveSettings(db, [{ key: SETTINGS.buildGateWorkflow.name, value }], by, { action: "build-gate-workflow", target: "builds", details: { workflow: value, was } });
  return value;
}

/** Sets the extra checkouts from their JSON list, or clears them with "none". Throws with the first problem. */
export async function setExtCheckouts(db: Db, input: string, by: string): Promise<ExtCheckout[]> {
  let list: ExtCheckout[] = [];
  if (input.trim() !== "none") {
    let v: unknown;
    try { v = JSON.parse(input); } catch { throw new BuildError(400, "the checkouts are a JSON list"); }
    try { list = parseExtCheckouts(v); } catch (e) { throw new BuildError(400, (e as Error).message); }
  }
  const value = list.length ? JSON.stringify(list) : null;
  const was = (await gateConfig(db)).checkouts;
  if (JSON.stringify(was) !== JSON.stringify(list)) await saveSettings(db, [{ key: SETTINGS.buildExtCheckouts.name, value }], by, { action: "build-ext-checkouts", target: "builds", details: { checkouts: list } });
  return list;
}
