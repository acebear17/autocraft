// The extra scripts of a repo's AutoCraft CI: the repo setting `ci_scripts` lists package.json scripts that run after a Node
// repo's gate steps, each in its own offline step; `name@postgres` runs beside a Postgres server with a database of its own
// (src/build/pods.ts), so only an environment with a postgres image takes the run's task. A Node run's offline steps (the gate's
// and the extra scripts) need only the fetched dependencies and each copies the source for itself, so they form one parallel run
// after `fetch deps`: build pods run them at the same time. They share the pod's one server and its roles and one 127.0.0.1, so
// fixed ports, fixed database names and server-wide objects can collide.
import type { Db } from "../db/index.ts";
import type { TaskStep } from "../../web/src/api/types.ts";
import { REPO_SETTINGS, loadTrackedRepos, readConfig, saveSettings, settingKey } from "../data/control/index.ts";
import { loadEnvs, type EnvRecord } from "../data/build/index.ts";
import { envSettings } from "../build/envs.ts";
import { buildTestPlanOf, isNodeToolchain, type ToolchainChoice } from "../build/toolchain-choice.ts";
import { extraScriptSteps, extraScriptsText, parseExtraScripts, type ExtraScript } from "../worker/node.ts";

/** Each repo's extra scripts. */
export async function ciScriptsOf(db: Db, repos: readonly string[]): Promise<Map<string, ExtraScript[]>> {
  const cfg = await readConfig(db, repos.map((r) => settingKey(REPO_SETTINGS.ciScripts.name, r)));
  return new Map(repos.map((r) => [r, cfg.repo(r).ciScripts]));
}

/** The environment runs a step beside a Postgres server: its reported services, or a cluster environment's postgresImage setting. */
const hasPostgres = (e: EnvRecord): boolean => !!e.capabilities?.services?.includes("postgres") || (e.kind === "kubernetes" && !!envSettings(e).postgresImage);

/** The parallel key of a Node run's offline steps. */
export const CI_PARALLEL = "ci";

/**
 * A run's plan: the repo's gate build in its toolchain, then, for a Node toolchain, the repo's extra scripts; there, the offline
 * steps after `fetch deps`, when there are two or more, share one parallel key (CI_PARALLEL). Each `@postgres` step gets its own
 * database, but the run's steps share one Postgres server and its roles and one 127.0.0.1: fixed ports, fixed database names and
 * server-wide objects can collide.
 */
export async function ciPlanOf(db: Db, repo: string, tc: Pick<ToolchainChoice, "toolchain" | "scripts">): Promise<TaskStep[]> {
  return ciPlanWith(tc, isNodeToolchain(tc.toolchain) ? (await ciScriptsOf(db, [repo])).get(repo)! : []);
}

/** ciPlanOf with the repo's extra scripts read (ciScriptsOf). */
export function ciPlanWith(tc: Pick<ToolchainChoice, "toolchain" | "scripts">, scripts: readonly ExtraScript[]): TaskStep[] {
  const base = buildTestPlanOf(tc);
  if (!isNodeToolchain(tc.toolchain)) return base;
  const plan = [...base, ...extraScriptSteps(scripts)];
  const first = plan.findIndex((s) => s.network === "none");
  if (first < 0 || plan.length - first < 2 || plan.slice(first).some((s) => s.network !== "none")) return plan;
  return plan.map((s, i) => (i >= first ? { ...s, parallel: CI_PARALLEL } : s));
}

/**
 * Sets the repo's extra scripts from a comma list of `name` or `name@postgres` ("none" clears them). Audited as `ci-scripts-setting`.
 * Returns the stored list and whether it changed. `@postgres` is refused while no build environment has a postgres image: no
 * environment would take the run's task.
 */
export async function setCiScripts(db: Db, by: string, repo: string, input: string): Promise<{ scripts: ExtraScript[]; changed: boolean }> {
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${repo} is not tracked`);
  const parsed = parseExtraScripts(input.trim() === "none" ? "" : input);
  if (!Array.isArray(parsed)) throw new Error(parsed.problem);
  if (parsed.some((x) => x.postgres) && !(await loadEnvs(db)).some(hasPostgres)) {
    throw new Error("no build environment has a postgres image, so no environment would take a run with @postgres scripts: set postgresImage on a build environment first");
  }
  const before = (await ciScriptsOf(db, [repo])).get(repo)!;
  const text = extraScriptsText(parsed);
  if (extraScriptsText(before) === text) return { scripts: parsed, changed: false };
  await saveSettings(db, [{ key: REPO_SETTINGS.ciScripts.name, repo, value: text || null }], by, { action: "ci-scripts-setting", target: repo, details: { scripts: text || null } });
  return { scripts: parsed, changed: true };
}
