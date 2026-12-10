// Stage limits (M06 control-b).
import { limitsChanged } from "./core-events.ts";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { addAudit } from "./audit.ts";
import type { LimitRow, StageDefaults } from "./types.ts";

/** One row per step. A row with `limit_set = 0` only records a reset, so it takes the step default; with `defaults`, a step without a row appears with its default too. */
export async function loadStageLimits(db: Db, defaults?: StageDefaults): Promise<Map<string, LimitRow>> {
  return stageLimitsOf(await queryDb(db).all(stageLimitsQuery(db)), defaults);
}

/** The stored limits' rows: loadStageLimits's statement, for a reader that runs it inside a larger one. */
export const stageLimitsQuery = (db: Db) =>
  queryDb(db).k.selectFrom("main.stage_limits").select(["step", "per_day", "updated_by", "updated_at", "reset_at", "limit_set"]).orderBy("step");

/** The limits of stageLimitsQuery's rows over `defaults`, by step. */
export function stageLimitsOf(rows: readonly { step: string; per_day: number | null; updated_by: string | null; updated_at: string | null; reset_at: string | null; limit_set: number }[], defaults?: StageDefaults): Map<string, LimitRow> {
  const out = new Map<string, LimitRow>();
  for (const [step, perDay] of Object.entries(defaults ?? {})) out.set(step, { step, perDay, updatedBy: null, updatedAt: null, resetAt: null });
  for (const r of rows) out.set(r.step, { step: r.step, perDay: r.limit_set === 0 ? defaults?.[r.step] ?? null : r.per_day, updatedBy: r.updated_by, updatedAt: r.updated_at, resetAt: r.reset_at });
  return out;
}

/** `step=per_day:reset_at` joined by commas, for the planner tick wave: it changes when a limit or a reset does. */
export async function limitsSignature(db: Db): Promise<string> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.stage_limits").select(["step", "per_day", "reset_at", "limit_set"]).orderBy("step"));
  return rows.map((r) => `${r.step}=${r.limit_set === 0 ? "d" : r.per_day ?? "n"}:${r.reset_at ?? ""}`).join(",");
}

/** Upsert with `limit_set = 1` plus the `stage-limit` audit row; validation stays in feature code. */
export async function setStageLimit(db: Db, step: string, perDay: number | null, by: string): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const at = new Date().toISOString();
    await q.run(q.k.insertInto("main.stage_limits").values({ step, per_day: perDay, updated_by: by, updated_at: at, limit_set: 1 })
      .onConflict((oc) => oc.column("step").doUpdateSet(kx.excluded(["per_day", "updated_by", "updated_at", "limit_set"]))));
    await addAudit(db, [{ login: by, action: "stage-limit", target: `step:${step}`, details: { perDay }, at }]);
  });  await limitsChanged(db, [step]);
}

/**
 * One multi-row upsert that sets `reset_at`. A step without a row gets one with `limit_set = 0` (the step default applies,
 * stored as its `per_day`); an operator's limit stays as it is. One `limit-reset` audit row: `step:<step>` for one step, else `step:all`.
 */
export async function resetLimitCounts(db: Db, steps: string[], at: string, defaults: StageDefaults, by: string): Promise<void> {
  if (!steps.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto("main.stage_limits").values(steps.map((step) => ({ step, per_day: defaults[step] ?? null, reset_at: at, limit_set: 0 })))
      .onConflict((oc) => oc.column("step").doUpdateSet(kx.excluded(["reset_at"]))));
    await addAudit(db, [{ login: by, action: "limit-reset", target: steps.length === 1 ? `step:${steps[0]}` : "step:all", details: { steps }, at }]);
  });  await limitsChanged(db, steps);
}

/** `per_day` of `act`, the step default when nobody set one. */
export async function loadActLimit(db: Db, defaults?: StageDefaults): Promise<number | null> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("main.stage_limits").select(["per_day", "limit_set"]).where("step", "=", "act"));
  return row && row.limit_set === 1 ? row.per_day : defaults?.act ?? null;
}
