// A job's database statements by call site (jobs.db_sites): what each run's meters counted per site (DbStats.sites), added to the
// record of the job's earlier runs, with the top sites kept and the rest folded into one entry, so the record adds up to the
// job's db_statements and db_round_trips.
import type { JobDbSite } from "../../../web/src/api/types.ts";
import type { DbSiteStats } from "../../db/index.ts";

export type { JobDbSite };

/**
 * How many sites a job's record keeps by name: enough that a task job's run loop, spread over many sites, shows in it by name
 * rather than in "other".
 */
export const TOP_SITES = 60;
/** The entry the sites past the top ones fold into. */
export const OTHER_SITE = "other";

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A stored record (jobs.db_sites); an unreadable one, or none, reads as no sites. */
export function parseDbSites(text: string | null | undefined): JobDbSite[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e: unknown) => {
    if (!e || typeof e !== "object") return [];
    const r = e as Record<string, unknown>;
    if (typeof r.site !== "string") return [];
    return [{ site: r.site, statements: num(r.statements), roundTrips: num(r.roundTrips), rows: num(r.rows), ms: num(r.ms) }];
  });
}

/**
 * The record of `before` (the stored text of the earlier runs) and this run's sites (`runs`, each meter's DbStats.sites): the sums per
 * site, the TOP_SITES with the most round trips, then statements, and the rest, with the earlier "other", as one "other" entry last.
 * Each number is the sum of the parts, so the record's statements add up to everything the runs counted; ms keep three decimals
 * (jobDb rounds them for readers), so rounding does not add up over the runs.
 */
export function mergeDbSites(before: string | null | undefined, ...runs: readonly ReadonlyMap<string, DbSiteStats>[]): JobDbSite[] {
  const all = new Map<string, JobDbSite>();
  const add = (site: string, s: DbSiteStats): void => {
    let e = all.get(site);
    if (!e) all.set(site, (e = { site, statements: 0, roundTrips: 0, rows: 0, ms: 0 }));
    e.statements += s.statements;
    e.roundTrips += s.roundTrips;
    e.rows += s.rows;
    e.ms += s.ms;
  };
  for (const e of parseDbSites(before)) add(e.site, e);
  for (const run of runs) for (const [site, s] of run) add(site, s);
  const other = all.get(OTHER_SITE) ?? { site: OTHER_SITE, statements: 0, roundTrips: 0, rows: 0, ms: 0 };
  all.delete(OTHER_SITE);
  const ranked = [...all.values()].sort((a, b) => b.roundTrips - a.roundTrips || b.statements - a.statements || a.site.localeCompare(b.site));
  for (const e of ranked.slice(TOP_SITES)) {
    other.statements += e.statements;
    other.roundTrips += e.roundTrips;
    other.rows += e.rows;
    other.ms += e.ms;
  }
  const out = ranked.slice(0, TOP_SITES);
  if (other.statements || other.roundTrips || other.rows || other.ms) out.push(other);
  return out.map((e) => ({ ...e, ms: Math.round(e.ms * 1000) / 1000 }));
}
