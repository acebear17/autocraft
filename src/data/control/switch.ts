// The repo switch (control): one per tracked repo, `tracked_repos.pipeline`. It gates AutoCraft's automatic work: on, AutoCraft also works
// the items nobody started (triage, reviews, fix-ups, the automatic merge rule); off, only what a person started, approved or asked for
// runs there. The global switch (settings `pipeline_enabled`) stays above it.
import type { SelectQueryBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { repoInScope } from "../../core/scope.ts";
import { repoScopeCols, repoScopeOf } from "./scope.ts";
import { MAINFIX_APPROVAL_STEP } from "./mainfix-approval.ts";
import { SETTINGS } from "./settings.ts";
import type { RepoGuard, RepoSwitchRow, SwitchedOn, TrackedRepo } from "./types.ts";

type RepoKeys = string[] | KeySource;

/** The distinct repos a key set names, as a one-column select. A list of names is bound as one JSON parameter. */
function repoSet(db: Db, repos: RepoKeys): SelectQueryBuilder<any, any, { repo: string }> {
  const k = queryDb(db).k as any;
  const names = repos as unknown[];
  if (Array.isArray(repos) && (!names.length || typeof names[0] === "string")) return k.selectFrom(kx.valuesTable(db, [...new Set(names as string[])].map((repo) => ({ repo })), { repo: "text" }, "rk")).select("rk.repo");
  return k.selectFrom(resolveKeys(db, repos as KeySource, "kk")).select("kk.repo").distinct();
}

const isEmpty = (repos: RepoKeys): boolean => Array.isArray(repos) && repos.length === 0;

/** The switch of each tracked repo of `repos` (`"all"`: every tracked repo). An untracked repo has no entry. */
export async function loadRepoSwitches(db: Db, repos: RepoKeys | "all"): Promise<Map<string, RepoSwitchRow>> {
  if (repos !== "all" && isEmpty(repos)) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.tracked_repos").select(["name", "pipeline", "switched_by", "switched_at"])
    .$if(repos !== "all", (b) => b.where("name", "in", repoSet(db, repos as RepoKeys))).orderBy("name"));
  return new Map(rows.map((r) => [r.name, { repo: r.name, on: Number(r.pipeline) === 1, by: r.switched_by, at: r.switched_at }]));
}

/** The repos of `repos` (`"all"`: every tracked repo) whose switch is on. */
export async function onRepos(db: Db, repos: readonly string[] | "all"): Promise<Set<string>> {
  return new Set([...await loadRepoSwitches(db, repos === "all" ? repos : [...repos])].filter(([, s]) => s.on).map(([name]) => name));
}

/** Whether the repo's switch is on (false for an untracked repo). */
export const repoOn = async (db: Db, repo: string): Promise<boolean> => (await onRepos(db, [repo])).has(repo);

/**
 * The repo switches, the global switch and the Fix red main approvals a GitHub write is gated on, read now and never from the snapshot.
 * Every repo asked for has an entry; an untracked one is off. The global switch counts as on while the pipeline is on or draining, as the
 * guard has always read it.
 */
export async function loadRepoGuards(db: Db, repos: RepoKeys): Promise<Map<string, RepoGuard>> {
  const out = new Map<string, RepoGuard>();
  if (isEmpty(repos)) return out;
  const q = queryDb(db);
  const [rows, sw] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(repoSet(db, repos).as("rk")).leftJoin("main.tracked_repos as t", "t.name", "rk.repo")
      .leftJoin("main.repo_step_approvals as fa", (j) => j.onRef("fa.repo", "=", "rk.repo").on("fa.step", "=", MAINFIX_APPROVAL_STEP))
      .select(["rk.repo as repo", "t.pipeline as pipeline", "t.name as tracked", "fa.repo as mainFix"])),
    q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", "pipeline_enabled")),
  ]));
  const pipelineOn = SETTINGS.pipelineWrites.read(sw?.value ?? undefined) as boolean;
  for (const r of rows) out.set(r.repo, { on: Number(r.pipeline) === 1, pipelineOn, mainFix: r.tracked !== null && r.mainFix !== null });
  return out;
}

/**
 * Why Act cannot run for each repo, null when it can: the pipeline is off or draining, the repo is out of scope for cards (off, with no
 * live workflow and no close a person asked for), or the Act limit is 0. `defaults` are the step defaults of the daily limits, for an Act
 * limit nobody set.
 */
export async function loadActBlocked(db: Db, repos: RepoKeys, defaults?: Record<string, number | null>): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (isEmpty(repos)) return out;
  const q = queryDb(db);
  const [rows, sw, act] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(repoSet(db, repos).as("rk")).leftJoin("main.tracked_repos as t", "t.name", "rk.repo")
      .select((eb) => ["rk.repo as repo", "t.name as tracked", ...repoScopeCols(eb, "t")])),
    q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", "pipeline_enabled")),
    q.get(q.k.selectFrom("main.stage_limits").select(["per_day", "limit_set"]).where("step", "=", "act")),
  ]));
  const raw = sw?.value ?? undefined;
  const off = SETTINGS.pipelineEnabled.read(raw) ? null : SETTINGS.pipelineDraining.read(raw) ? "the pipeline is draining" : "the pipeline is off";
  const perDay = act && act.limit_set === 1 ? act.per_day : defaults?.act ?? null;
  for (const r of rows) {
    const inScope = repoInScope(r.tracked === null ? undefined : repoScopeOf(r as any), "cards");
    out.set(r.repo, off ?? (!inScope ? `automatic work is off for ${r.repo}` : perDay === 0 ? "the daily limit of Act is 0" : null));
  }
  return out;
}

/** Who switched the tracked repo on and when, null while it is off; a switch nobody flipped since it was recorded counts as its adder's. */
export const switchedOn = (t: TrackedRepo | undefined): SwitchedOn | null =>
  (t?.on ? { by: t.switchedBy ?? t.addedBy ?? "", at: t.switchedAt ?? t.addedAt ?? "" } : null);

/** Why Act cannot run for the repo now; null when it can. */
export const actBlocked = async (db: Db, repo: string): Promise<string | null> => (await loadActBlocked(db, [repo])).get(repo) ?? null;
