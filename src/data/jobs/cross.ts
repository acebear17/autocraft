// reads: control.stage_limits, runners.remote_calls, inference.agent_runs
// loadLaneInputs joins the stage limits' reset times into the daily item counts; a job's end reads what it left in the other two
// (jobLeftovers). Everything else goes through loaders, fragments and `together`.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";

/** Items of jobs started since `max(day, the step's reset)`, per step; `day` is the UTC day start. */
export function itemsStartedSince(db: Db, day: string) {
  const k = queryDb(db).k;
  return k.selectFrom("main.jobs as j").leftJoin("main.stage_limits as sl", "sl.step", "j.step")
    .select((e) => ["j.step", e.fn.coalesce(e.fn.sum<number>("j.items"), e.lit(0)).as("n")])
    .where("j.started_at", ">=", day)
    .where((e) => e("j.started_at", ">=", e.case().when(e.and([e("sl.reset_at", "is not", null), e("sl.reset_at", ">", day)])).then(e.ref("sl.reset_at")).else(e.val(day)).end()))
    .groupBy("j.step");
}

/**
 * Whether job `id` left a remote call open (queued or leased) or done with its reply unread, or a model run running: what its end
 * withdraws, clears or fails (runner/lifecycle.ts dropJobCalls). One statement; joins the caller's wave.
 */
export async function jobLeftovers(db: Db, id: number): Promise<boolean> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectNoFrom((eb) => {
    const t = kx.schemaEb(eb);
    const calls = t.selectFrom("main.remote_calls as c").select(eb.lit(1).as("one")).where("c.job_id", "=", id)
      .where((e) => e.or([e("c.state", "in", ["queued", "leased"]), e.and([e("c.state", "=", "done"), e("c.reply", "is not", null)])]));
    const runs = t.selectFrom("main.agent_runs as r").select(eb.lit(1).as("one")).where("r.job_id", "=", id).where("r.state", "=", "running");
    return eb.case().when(eb.or([eb.exists(calls), eb.exists(runs)])).then(eb.lit(1)).else(eb.lit(0)).end().as("left");
  }), { label: "jobs.jobLeftovers" });
  return Number(row?.left ?? 0) === 1;
}

/** The daily-limit reset time per step. */
export const limitResets = (db: Db) => queryDb(db).k.selectFrom("main.stage_limits as sr").select(["sr.step", "sr.reset_at"]).where("sr.reset_at", "is not", null);
