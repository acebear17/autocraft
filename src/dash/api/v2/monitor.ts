// The monitor: the current problems across the repos the reader sees, ranked by impact, with each repo's train line and, for staff,
// the capacity line (src/eval/monitor.ts; no model call). GET /api/v2/monitor?repo=&since=; the MCP and CLI `monitor` read the same.
import { loadOverviewFacts } from "../../../data/views/overview.ts";
import { findProblems } from "../../../eval/monitor.ts";
import type { Req } from "../../types.ts";
import { HttpError } from "../../server/util.ts";
import { allVisibleRepos, visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import { capacity, service } from "./overview.ts";
import type { MonitorCapacity, MonitorResponse } from "./shapes.ts";

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `since`: an ISO time, or a duration before now (`90m`, `6h`, `2d`); null when absent. */
export function sinceOf(raw: string | null | undefined, nowMs: number): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const d = /^(\d{1,5})([mhd])$/.exec(raw.trim());
  if (d) return nowMs - Number(d[1]) * UNIT_MS[d[2]!]!;
  const t = Date.parse(raw);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(t)) throw new HttpError(400, "since must be an ISO time or a duration such as 90m, 6h or 2d");
  return t;
}

/** The monitor for the reader: findings and train lines over the repos they see; the capacity line and findings tied to no repo for staff only. */
export async function get(db: Db, req: Req): Promise<MonitorResponse> {
  const [repos, readable, r] = await Promise.all([visibleRepos(db, req), allVisibleRepos(db, req), reader(db, req)]);
  const nowMs = Date.now();
  const repo = req.query.get("repo") || null;
  if (repo !== null && !repos.includes(repo)) throw new HttpError(404, `${repo} is not a repository you can see`);
  const sinceMs = sinceOf(req.query.get("since"), nowMs);
  const [found, capacity] = await Promise.all([
    findProblems(db, { nowMs, repos, readable, repo, sinceMs, staff: r.staff, quiet: r.quiet }, console.log),
    r.staff ? capacityLine(db, repos, nowMs) : Promise.resolve(null),
  ]);
  return { now: new Date(nowMs).toISOString(), repo, since: sinceMs === null ? null : new Date(sinceMs).toISOString(), ...found, capacity };
}

/** The Overview's capacity numbers: Task Runners and call slots, model calls waiting and the oldest, build and workspace pod room. */
async function capacityLine(db: Db, repos: readonly string[], nowMs: number): Promise<MonitorCapacity> {
  const f = await loadOverviewFacts(db, repos, nowMs, { staff: true });
  const s = service(f), c = capacity(f, true);
  return {
    runners: c.runners?.n ?? 0, slots: { total: c.slots?.total ?? 0, busy: c.slots?.busy ?? 0 }, waiting: c.waiting.n, oldestWait: c.waiting.oldest,
    buildPods: { inUse: s.buildPods.inUse, slots: s.buildPods.slots }, workspacePods: { inUse: s.workspacePods.inUse, slots: s.workspacePods.slots },
  };
}
