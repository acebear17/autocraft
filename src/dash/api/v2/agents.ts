// The Work queue on the new core: queued and running tasks and the newest ended ones, from tasks and task_runs. GET /api/v2/agents
import { loadCards, loadLatestRuns, loadLiveTasks, loadRecentTasks, loadRunnerCosts } from "../../../data/views/core-items.ts";
import type { Task, TaskRun } from "../../../task/contract.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veiled } from "./common.ts";
import type { AgentTask, AgentsResponse } from "./shapes.ts";

const LIVE = 200;
const RECENT = 50;
const DAY_MS = 24 * 3600 * 1000;

export async function get(db: Db, req: Req): Promise<AgentsResponse> {
  const repos = await visibleRepos(db, req);
  const r = await reader(db, req);
  const [live, recent] = await Promise.all([loadLiveTasks(db, repos, LIVE), loadRecentTasks(db, repos, RECENT)]);
  const all = [...live, ...recent];
  const [runs, cards, costs] = await Promise.all([loadLatestRuns(db, all.map((t) => t.id)), loadCards(db, all.map((t) => t.item)), loadRunnerCosts(db, new Date(Date.now() - DAY_MS).toISOString())]);
  const shape = (t: Task, run: TaskRun | undefined): AgentTask => ({
    id: t.id, item: t.item, kind: t.kind, scope: t.scope, pushes: t.pushes, state: t.state, title: veiled(r, t.item) ? null : cards.get(refOf(t.item))?.title ?? null,
    requestedBy: t.requestedBy?.login ?? null, createdAt: t.createdAt, notBefore: t.notBefore, runner: r.staff ? run?.runner?.login ?? null : null,
    claimedAt: run?.claimedAt ?? null, turns: run?.turns ?? 0, cost: run?.cost ?? 0, ...(run?.costUnreported && { costUnreported: run.costUnreported }),
    outcome: t.outcome, layer: run?.end?.end === "infra" ? run.end.layer : null, endedAt: t.endedAt,
  });
  const running = live.filter((t) => t.state === "running").map((t) => shape(t, runs.get(t.id)));
  const byRunner = new Map<string, number>();
  if (r.staff) for (const a of running) if (a.runner) byRunner.set(a.runner, (byRunner.get(a.runner) ?? 0) + 1);
  const logins = r.staff ? new Set([...byRunner.keys(), ...costs.keys()]) : new Set<string>();
  return {
    queued: live.filter((t) => t.state === "queued").map((t) => shape(t, runs.get(t.id))), running, recent: recent.map((t) => shape(t, runs.get(t.id))),
    byRunner: [...logins].map((login) => {
      const c = costs.get(login);
      return { login, running: byRunner.get(login) ?? 0, cost24h: c?.cost ?? 0, ...(c?.costUnreported && { costUnreported24h: c.costUnreported }) };
    }),
  };
}
