// The Stats page's work, spend and model-call rates, from tasks, task_runs and agent_runs.
// GET /api/v2/stats, GET /api/v2/stats/headline, GET /api/v2/stats/cost (operators and maintainers), GET /api/v2/stats/rates
import { rates as loadRates } from "../../../agents/runs.ts";
import { loadCallSpend, type SpendRow } from "../../../data/inference/index.ts";
import { headlineFacts, taskStats } from "../../../data/views/funnel.ts";
import type { TaskKind } from "../../../task/contract.ts";
import type { Req } from "../../types.ts";
import { HttpError } from "../../server/util.ts";
import { canSeeInternals } from "../staff.ts";
import { stepTitle } from "../step-title.ts";
import { hiddenRepos, visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import type { CostResponse, HeadlineResponse, RatesResponse, SpendTotals, StatsResponse } from "./shapes.ts";

const DAYS = 7;
const DAY_MS = 86_400_000;
const COST_PERIODS = [7, 30, 90] as const;
const HEADLINE_PERIODS = [7, 30] as const;

/** The start of the UTC day `days - 1` days before now: a period of `days` UTC days with today last. */
const periodStart = (now: number, days: number) => Math.floor(now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;

/** Merges per UTC day and the period's reviews, implementations and backlog change, over the repos the reader sees. */
export async function headline(db: Db, req: Req): Promise<HeadlineResponse> {
  const days = Number(req.query.get("days") ?? DAYS);
  if (!(HEADLINE_PERIODS as readonly number[]).includes(days)) throw new HttpError(400, `days must be one of ${HEADLINE_PERIODS.join(", ")}`);
  const now = Date.now();
  const start = periodStart(now, days);
  const from = new Date(start).toISOString();
  const f = await headlineFacts(db, await visibleRepos(db, req), from);
  const perDay = Array.from({ length: days }, (_, i) => ({ day: new Date(start + i * DAY_MS).toISOString().slice(0, 10), ours: 0, others: 0 }));
  const at = new Map(perDay.map((d) => [d.day, d]));
  for (const m of f.merged) {
    const d = at.get(m.day);
    if (d) d[m.ours ? "ours" : "others"] += m.n;
  }
  return {
    now: new Date(now).toISOString(), days, from, perDay,
    merged: perDay.reduce((a, d) => a + d.ours + d.others, 0), mergedOurs: perDay.reduce((a, d) => a + d.ours, 0),
    reviewed: f.reviewed, implemented: f.implemented, backlog: f.open, backlogChange: f.created - f.closed,
  };
}

export async function get(db: Db, req: Req): Promise<StatsResponse> {
  const repos = await visibleRepos(db, req);
  const r = await reader(db, req);
  const now = Date.now();
  const s = await taskStats(db, repos, new Date(now - DAYS * 24 * 3600_000).toISOString());
  return { now: new Date(now).toISOString(), days: DAYS, kinds: s.kinds.map((k) => ({ ...k, kind: k.kind as TaskKind })), queued: s.queued, running: s.running, cost: r.staff ? s.cost : null, ...(r.staff && s.costUnreported > 0 && { costUnreported: s.costUnreported }) };
}

const ZERO: SpendTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0 };
const add = (a: SpendTotals, b: SpendRow): SpendTotals => ({ calls: a.calls + b.calls, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, usd: a.usd + b.usd, unpriced: a.unpriced + b.unpriced });
const totalsOf = ({ calls, input, output, cacheRead, cacheWrite, usd, unpriced }: SpendRow): SpendTotals => ({ calls, input, output, cacheRead, cacheWrite, usd, unpriced });
const bySpend = (a: SpendTotals, b: SpendTotals) => b.usd - a.usd || b.calls - a.calls;

/** Spend of the model calls that ended in the last `days` UTC days (today included), over the repos the reader sees. */
export async function cost(db: Db, req: Req): Promise<CostResponse> {
  if (!canSeeInternals(req)) throw new HttpError(403, "operators and maintainers only");
  const days = Number(req.query.get("days") ?? DAYS);
  if (!(COST_PERIODS as readonly number[]).includes(days)) throw new HttpError(400, `days must be one of ${COST_PERIODS.join(", ")}`);
  const now = Date.now();
  const start = periodStart(now, days);
  const from = new Date(start).toISOString();
  const s = await loadCallSpend(db, { from, vis: { hidden: await hiddenRepos(db, req), staff: true } });

  const perDay = Array.from({ length: days }, (_, i) => ({ day: new Date(start + i * DAY_MS).toISOString().slice(0, 10), usd: 0, calls: 0, models: [] as { model: string; usd: number }[], steps: [] as { step: string; usd: number }[] }));
  const dayAt = new Map(perDay.map((d) => [d.day, d]));
  const models = new Map<string, SpendTotals>();
  let total = ZERO;
  for (const r of s.dayModel) {
    total = add(total, r);
    models.set(r.model, add(models.get(r.model) ?? ZERO, r));
    const d = dayAt.get(r.day);
    if (!d) continue;
    d.usd += r.usd;
    d.calls += r.calls;
    if (r.usd > 0) d.models.push({ model: r.model, usd: r.usd });
  }
  for (const r of s.daySteps) {
    const d = dayAt.get(r.day);
    if (d && r.usd > 0) d.steps.push({ step: r.step, usd: r.usd });
  }
  for (const d of perDay) {
    d.models.sort((a, b) => b.usd - a.usd);
    d.steps.sort((a, b) => b.usd - a.usd);
  }
  return {
    now: new Date(now).toISOString(), days, from, total, perDay,
    models: [...models].map(([model, t]) => ({ model, ...t })).sort(bySpend),
    steps: s.steps.map((r) => ({ step: r.step, title: stepTitle(r.step), ...totalsOf(r) })).sort(bySpend),
    repos: s.repos.map((r) => ({ repo: r.repo, ...totalsOf(r) })).sort(bySpend),
  };
}

/** Model calls per step per hour (24h) or day (7d), over the repos the reader sees. */
export async function rates(db: Db, req: Req): Promise<RatesResponse> {
  const window = req.query.get("window") ?? "24h";
  if (window !== "24h" && window !== "7d") throw new HttpError(400, "window must be 24h or 7d");
  const r = await loadRates(db, window, Date.now(), await hiddenRepos(db, req));
  return { ...r, stages: r.stages.map((s) => ({ ...s, title: stepTitle(s.step) })) };
}
