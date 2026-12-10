// AutoCraft CI's extra scripts (src/autoci/scripts.ts): a `name@postgres` script becomes a step whose task only an environment
// with a postgres image takes, and whose pod runs the Postgres sidecar before it with DATABASE_URL naming the step's own database
// in its env. A Node run's offline steps run at the same time, as the containers of one pod.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ciPass } from "../src/autoci/index.ts";
import { setCiScripts } from "../src/autoci/scripts.ts";
import { satisfies } from "../src/build/choose.ts";
import { createEnv } from "../src/build/envs.ts";
import { DEFAULT_SETTINGS, groupsOf, kubeCapabilities, parallelRun, stepPod, type Prepared } from "../src/build/pods.ts";
import type { Requires, TaskStep } from "../web/src/api/types.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; });

type Container = { name: string; restartPolicy?: string; command?: string[]; env?: { name: string; value: string }[] };

const PG_IMAGE = "postgres:18@sha256:" + "0".repeat(64);
const settings = { ...DEFAULT_SETTINGS, toolchainImages: { "node-24": "node-24:test" }, postgresImage: PG_IMAGE };

/** A tracked Node repo with AutoCraft CI and an environment with a postgres image; `before` runs before that environment exists. */
async function ciRepo(before?: (w: World) => Promise<void>): Promise<World> {
  const w = (current = await (await world()).repo());
  const head = "1".repeat(40);
  await w.db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'running', '[]', '[]', ?, ?, ?)").run(head, T0, T0, T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft'), ('toolchain:app', 'node-24')").run();
  await before?.(w);
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "node-24": "node-24:test" }, postgresImage: PG_IMAGE } }, "op");
  return w;
}

/** Queues a run and reads its task's plan and requirements. */
async function runPlan(w: World): Promise<{ plan: TaskStep[]; requires: Requires }> {
  await ciPass(w.db, { mint: async () => "token", exec: async () => ({ code: 0, stdout: JSON.stringify({ id: 1 }), stderr: "" }) });
  const [row] = await w.rows("SELECT plan, requires FROM build_tasks WHERE step = 'autocraft-ci'");
  return { plan: JSON.parse(row!.plan as string) as TaskStep[], requires: JSON.parse(row!.requires as string) as Requires };
}

/** The pod of the group that runs plan step `at`, with all its containers. */
function podOf(plan: TaskStep[], at: number) {
  const group = groupsOf(plan).find((g) => g.steps.includes(at))!;
  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [], cacheVersion: null };
  const pod = stepPod({ s: settings, envId: "pods", taskId: 1, stage: 3, name: "p", pvc: "v", deadlineSec: 600 }, "node-24:test", "autocraft:test", plan, group, prepared, false, "app") as unknown as { spec: { initContainers: Container[]; containers: Container[] } };
  const all = [...pod.spec.initContainers, ...pod.spec.containers];
  const env = (i: number) => Object.fromEntries((all.find((c) => c.name === `step-${i}`)!.env ?? []).map((e) => [e.name, e.value]));
  return { group, pod, all, env };
}

test("a @postgres script runs in a pod with the Postgres sidecar before it, on an environment that has the image", async () => {
  const w = await ciRepo(async (w) => {
    await assert.rejects(setCiScripts(w.db, "test", "app", "test:pg:ci@postgres"), /no build environment has a postgres image/, "no environment would take the run");
  });
  await assert.rejects(setCiScripts(w.db, "test", "app", "test@postgres"), /already runs/);
  await setCiScripts(w.db, "test", "app", "test:pg:ci@postgres");

  const { plan, requires } = await runPlan(w);
  const at = plan.findIndex((s) => s.name === "test:pg:ci");
  assert.ok(at > 0 && plan[at]!.postgres, "the script is a postgres step after the gate steps");
  assert.equal(satisfies(kubeCapabilities({ ...DEFAULT_SETTINGS, toolchainImages: { "node-24": "node-24:test" } }), requires), false, "an environment without the image does not take it");
  assert.ok(satisfies(kubeCapabilities(settings), requires));

  const offline = plan.map((p, i) => i).filter((i) => plan[i]!.network === "none");
  assert.ok(offline.length >= 2 && new Set(offline.map((i) => plan[i]!.parallel)).size === 1 && plan[at]!.parallel, "the run's offline steps share one parallel key");
  const { group, pod, all, env } = podOf(plan, at);
  assert.deepEqual(parallelRun(plan, group), offline);
  const names = all.map((c) => c.name);
  const sidecar = pod.spec.initContainers.find((c) => c.name === "postgres");
  assert.equal(sidecar?.restartPolicy, "Always", "the server is a native sidecar that runs beside the later containers");
  assert.ok(names.indexOf("postgres") < names.indexOf("postgres-wait") && names.indexOf("postgres-wait") < names.indexOf(`step-${at}`), "the step starts after the server is ready");
  assert.match(env(at).DATABASE_URL ?? "", /^postgres:\/\/[^@]+@127\.0\.0\.1:\d+\//);
  assert.deepEqual(pod.spec.containers.map((c) => c.name), offline.map((i) => `step-${i}`), "every offline step is a regular container: they start together");
  assert.ok(pod.spec.initContainers.some((c) => c.name === "postgres-wait"), "the server is ready before any of them starts");
  for (const i of offline.filter((i) => i !== at)) {
    assert.equal("DATABASE_URL" in env(i), false, "a step without the flag gets no database");
  }
});

test("two @postgres steps of one parallel run get different databases, which the wait creates; a step without the flag gets none", async () => {
  const w = await ciRepo();
  await setCiScripts(w.db, "test", "app", "test:pg:a@postgres,test:pg:b@postgres");
  const { plan } = await runPlan(w);
  const a = plan.findIndex((s) => s.name === "test:pg:a");
  const b = plan.findIndex((s) => s.name === "test:pg:b");
  assert.ok(a > 0 && b > 0 && plan[a]!.postgres && plan[b]!.postgres);
  const { group, pod, env } = podOf(plan, a);
  const run = parallelRun(plan, group) ?? [];
  const gate = run.find((i) => !plan[i]!.postgres);
  assert.ok(run.includes(a) && run.includes(b) && gate !== undefined, "both postgres steps run at the same time as a gate step");

  const [ea, eb] = [env(a), env(b)];
  assert.ok(ea.PGDATABASE && eb.PGDATABASE && ea.PGDATABASE !== eb.PGDATABASE, "each postgres step has a database of its own");
  for (const e of [ea, eb]) {
    assert.ok(e.DATABASE_URL!.endsWith(`/${e.PGDATABASE}`), "DATABASE_URL names the step's own database");
    assert.equal(new URL(e.DATABASE_URL!).username, e.PGUSER, "DATABASE_URL connects as the step's PGUSER");
  }
  const wait = pod.spec.initContainers.find((c) => c.name === "postgres-wait")!;
  const createdAs = wait.command!.join(" ").match(/createdb .*?-U (\S+)/)?.[1];
  assert.equal(createdAs, ea.PGUSER, "the user that creates the databases is the one the steps connect as, so they may drop and create databases too");
  assert.ok(wait.command!.includes(ea.PGDATABASE!) && wait.command!.includes(eb.PGDATABASE!), "the wait creates both databases before the run starts");
  const g = env(gate!);
  assert.equal("DATABASE_URL" in g || "PGDATABASE" in g, false, "a step without the flag gets no database");
});
