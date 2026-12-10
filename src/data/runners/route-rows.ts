// The rows the runner routing view reads (src/runner/core-route.ts loadRouteView), in one statement: one column per query of the
// loaders it is made of (the runner snapshot, its permission denials, the live run lanes, the settings, and what the caches of the
// prompts and the score do not hold), each mapped by its loader's own mapper.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { runnerDenialsQuery } from "../access/index.ts";
import { envsColumns } from "../build/index.ts";
import { settingsQuery } from "../control/index.ts";
import { activeQuery } from "../prompts/index.ts";
import { estimatesQuery, mergeOddsQuery } from "../sched/index.ts";
import { runLanesColumns } from "../task/index.ts";
import { snapshotColumns } from "./runner-snapshot.ts";

/**
 * What a route view read takes beside its fixed queries: the settings `keys` no settings snapshot holds, the prompts counter and
 * rows unless the rows held were read at `held` (undefined: the prompts cache reads by itself), and the score's estimates, merge odds
 * and build environments when its caches do not hold them.
 */
export type RouteNeeds = { settings: readonly string[]; prompts?: { held: number | null }; estimates: boolean; odds: boolean; envs: boolean };

/** The columns of a route view read, by name; `kx.readColumns` reads them, or a statement that adds them to its own. */
export function routeColumns(db: Db, nowMs: number, n: RouteNeeds): Record<string, kx.ColumnRead> {
  const lanes = runLanesColumns(db);
  const cols: Record<string, kx.ColumnRead> = { ...snapshotColumns(db, nowMs), denials: runnerDenialsQuery(db, nowMs), lanes: lanes.lanes, queued: lanes.queued };
  if (n.settings.length) cols.settings = settingsQuery(db, n.settings);
  if (n.prompts) {
    const k = queryDb(db).k, held = n.prompts.held;
    cols.promptsSeq = k.selectFrom("change_seq").select("seq").where("topic", "=", "prompts");
    cols.prompts = held === null ? activeQuery(db)
      : { query: activeQuery(db), skip: (eb) => eb(eb.fn.coalesce(eb.selectFrom("change_seq").select("seq").where("topic", "=", "prompts"), eb.lit(0)), "=", held) };
  }
  if (n.estimates) cols.estimates = estimatesQuery(db);
  if (n.odds) cols.odds = mergeOddsQuery(db);
  if (n.envs) {
    const e = envsColumns(db);
    cols.envs = e.envs;
    cols.envTasks = e.running;
    cols.envLogSteps = e.logSteps;
  }
  return cols;
}

/** The rows of routeColumns by column name, in one statement. */
export function readRouteRows(db: Db, nowMs: number, n: RouteNeeds): Promise<Record<string, Record<string, unknown>[] | null>> {
  return kx.readColumns(db, routeColumns(db, nowMs, n), "runners.readRouteRows");
}
