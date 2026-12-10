// Health problems on fake data.
import type { Api } from "../client";
import type { Health } from "../types";
import { NOW } from "./fixtures";
import { ackedDeadlines, mockSwitch } from "./pipelineMock";

const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const HEALTH: Health = {
  pipeline: { enabled: true, by: "operator", at: at(60 * 30) },
  problems: [
    { id: "user-token:own", area: "account", tone: "bad", text: "AutoCraft can no longer act as you on GitHub. Authorize again", to: "/auth/authorize-app", fullPage: true, since: at(5 * 3600) },
    { id: "user-tokens", area: "account", tone: "warn", text: "AutoCraft can no longer act on GitHub as operator until they authorize it again", to: "/admin/github-app", since: at(5 * 3600) },
    { id: "worker:sandbox", area: "workers", tone: "bad", text: "Build worker Sandbox has not reported for 4 h", to: "/envs", since: at(4 * 3600) },
    { id: "build-queue", area: "workers", tone: "bad", text: "3 build tasks have waited over 10 min for a worker", to: "/envs", since: at(1500) },
    { id: "sync-repo:stencilcraft", area: "sync", tone: "warn", text: "storytold/stencilcraft no longer resolves on GitHub (moved, renamed or deleted)", to: "/repos", since: at(3 * 3600) },
    { id: "main-ci:designcraft", area: "main-ci", tone: "bad", text: "Main is red in designcraft: Tests, Clippy", to: "/main-ci", since: at(95) },
    { id: "jobs", area: "jobs", tone: "warn", text: "2 jobs failed in the last hour: Item work", to: "/pipeline", since: null },
    { id: "core", area: "liveness", tone: "warn", text: "Item core: 3 delayed waits (ci 2, runner 1)", to: "/items", since: at(30 * 3600) },
    { id: "deadline:task", area: "deadline", tone: "warn", text: "Item work was stopped (job 641: stopped: ran past 60 min)", to: "/pipeline/641", since: at(40), ackStep: "task" },
  ],
};

/** The header problems now: the static ones, minus acknowledged deadline stops, plus the Draining warning. */
const healthNow = (): Health => ({
  pipeline: { ...HEALTH.pipeline, enabled: !mockSwitch.draining },
  problems: [
    ...(mockSwitch.draining ? [{ id: "pipeline", area: "pipeline" as const, tone: "warn" as const, text: "Pipeline is draining, switched to drain by operator", to: "/pipeline", since: at(12) }] : []),
    ...HEALTH.problems.filter((p) => !(p.ackStep && ackedDeadlines.has(p.ackStep))),
  ],
});

export function createHealthMock(): Pick<Api, "health"> {
  return {
    health: () => new Promise((r) => setTimeout(() => r(structuredClone(healthNow())), 60)),
  };
}
