// The Pipeline page on fake data: a few steps, jobs in every state and recent syncs.
import { mayRunMock } from "./adminMock";
import type { Api } from "../client";
import type { Job, JobDetail, PipelineOverview, PipelineState, PipelineStep, StageLimit, User } from "../types";
import { NOW, REPOS } from "./fixtures";
import { pausedBreakers } from "./maintainMock";
import { mayFlipMock } from "./repoSwitchMock";
import { heldAuthors, outside, releaseAuthor, resumeSurge } from "./outsideMock";

const wait = <T>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();

const STEPS: Omit<PipelineStep, "lastJob">[] = [
  {
    name: "classify-new", title: "Classify new and changed items", stage: 2, requires: "operator", unavailable: null,
    description: "Jev labels open items that have no verdict in the current classification run, or whose text changed since; Haiku gives a second opinion where Jev is under 90 % sure.",
    params: [{ name: "limit", label: "At most", kind: "int", min: 1, max: 5000, default: 500, required: false, help: "items per model in this job" }],
  },
  {
    name: "classify-all", title: "Classification pass", stage: 2, requires: "operator", unavailable: null,
    description: "Jev labels every open item of the tracked repos into the given run, then Haiku the ones Jev is unsure of. A stopped pass continues where it left off when started again with the same run id; once complete, the run becomes the current one.",
    params: [
      { name: "run", label: "Run id", kind: "run-id", required: true, help: "lowercase letters, digits and dashes" },
      { name: "limit", label: "At most", kind: "int", min: 1, max: 30000, default: 30000, required: false, help: "items per model in this job" },
    ],
  },
  {
    name: "embed", title: "Embed items", stage: 1, requires: "operator", unavailable: null,
    description: "Computes local sentence embeddings of new and changed items for similar items and semantic search. Runs on this machine; no model quota.",
    params: [{ name: "all", label: "Every item", kind: "enum", options: ["no", "yes"], default: "no", help: "yes embeds all items again, not only new and changed ones", required: false }, { name: "threads", label: "Threads", kind: "int", min: 1, max: 8, default: 4, required: false }],
  },
  {
    name: "labels-apply", title: "Apply labels on GitHub", stage: 4, requires: "operator", unavailable: null,
    description: "Puts the settled type label and flags of the current classification run, and the priority label of rated pull requests, onto the open items of one repo on GitHub, in a repo approved for labelling.",
    params: [{ name: "repo", label: "Repo", kind: "repo", options: REPOS, required: true }, { name: "limit", label: "At most", kind: "int", min: 1, max: 5000, default: 500, help: "items to label in this job", required: false }],
  },
  {
    name: "task", title: "Run an item task", stage: 6, requires: "operator", unavailable: null,
    description: "Runs one task of the item core: binds it to the Task Runner that may take it (the approver's or starter's first, then one whose user opted in for the repo and the task) and runs one try in the item's session, in a workspace pod, through the gate for any push. Its end goes back to the item. A try its job left unfinished ends as an infrastructure failure and is retried after a backoff.",
    params: [{ name: "repo", label: "Repo", kind: "repo", options: REPOS, required: true }, { name: "number", label: "Item", kind: "int", min: 1, max: 1000000000, required: true, help: "the item the task works" }, { name: "task", label: "Task", kind: "int", min: 1, max: 1000000000000, required: true, help: "the task's id" }, { name: "lane", label: "Lane", kind: "enum", options: ["approved"], default: "approved", help: "approved: one job per item, beside the repo's other items", required: false }],
  },
  {
    name: "merge", title: "Run merge passes and CI reads", stage: 6, requires: "operator", unavailable: null,
    description: "Reads the CI of pull requests with a goal whose read is due, then runs a merge pass for each repo with a merge queue or a batch in flight, or whose queue a PR entered or left: fresh pull requests merge directly, stale ones go to the repo's batch. What the merge did goes back to the items. Sends no other write. A job stops starting merge passes at half its deadline and leaves the rest to the next one.",
    params: [],
  },
  {
    name: "effects", title: "Send item writes", stage: 6, requires: "operator", unavailable: null,
    description: "Sends the item core's writes that are due (comments, status comments, merge checks, run approvals and reruns, closes, follow-up issues), each once, retried after 1, 5 and 15 minutes. A job stops starting writes at half its deadline and leaves the rest to the next one.",
    params: [],
  },
  {
    name: "status", title: "Queue status comments and merge checks", stage: 6, requires: "operator", unavailable: null,
    description: "After merge passes or writes, queues the status comment of each item whose row changed since the last pass and whose line differs from the posted one, and the merge check of each item in a repo where a row changed. The effects step writes them. Calls no model and writes nothing to GitHub itself.",
    params: [],
  },
  {
    name: "sweep", title: "Sweep the item core", stage: 6, requires: "operator", unavailable: null,
    description: "Every 10 minutes runs the item core's reducer for every item that is working, waiting or asking, and checks its invariants. A state the sweep changes is a missed event and is logged with its wait kind. Calls no model and writes nothing to GitHub.",
    params: [],
  },
];

const job = (id: number, step: string, state: Job["state"], startMin: number | null, minutes: number, extra: Partial<Job> = {}): Job => ({
  id, step, params: {}, requestedBy: "ochre-fox", requestedAt: iso((startMin ?? 0) + 1), state,
  startedAt: startMin === null ? null : iso(startMin), endedAt: state === "running" || state === "queued" || state === "waiting" ? null : iso((startMin ?? 0) - minutes),
  progress: null, summary: null, error: null, cancelRequested: false, usage: null,
  models: step.startsWith("classify") ? ["jev", "haiku"] : step === "task" ? ["opus"] : [], waiting: null, ...extra,
});

const pr = (repo: string, number: number, title: string) => ({ repo, number, kind: "pr" as const, state: "open" as const, title });
const JOB_ITEMS: Record<number, JobDetail["items"]> = {
  49: [{ ...pr("designcraft", 65, "Replace the fixed page grid with snap guides"), outcome: "merged" }],
  50: ["Fix overset detection for locked frames", "Add snap guides to the ruler", "Crash when ungrouping nested frames", "Export drops the bleed box", "Guides ignore locked layers", "Undo skips the last move", "Text frame loses its style on paste"].map((t, i) => ({
    ...pr("designcraft", 1484 + i * 3, t), outcome: i % 3 === 2 ? "labelled bugfix, needs-review" : "labelled bugfix", })),
};

function seed(): Job[] {
  return [
    job(49, "effects", "done", 3, 1, { requestedBy: "pipeline", summary: "Sent 2 writes; merged 1 pull request" }),
    job(50, "labels-apply", "done", 6, 1, { params: { repo: "designcraft" }, summary: "designcraft: labelled 7 items" }),
    job(52, "task", "waiting", null, 0, { params: { repo: "photocraft", number: 12031, task: 4, lane: "approved" }, requestedBy: "core", waiting: "Parked until the model call is taken (call 1840)" }),
    job(51, "task", "queued", null, 0, { params: { repo: "photocraft", number: 12040, task: 3, lane: "approved" }, requestedBy: "pipeline", waiting: "No Task Runner takes photocraft" }),
    job(48, "classify-new", "queued", null, 0, { params: { limit: 200 }, requestedBy: "pipeline" }),
    job(47, "classify-new", "running", 9, 0, { params: { limit: 200 }, requestedBy: "pipeline", progress: "Jev: 120 of 164 items", usage: { calls: 120, input: 98_400, output: 6_100, costUsd: null } }),
    job(46, "embed", "done", 25, 2, { params: { scope: "changed" }, requestedBy: "pipeline", summary: "embedded new and changed items" }),
    job(45, "classify-new", "done", 72, 6, { params: { limit: 200 }, requestedBy: "pipeline", summary: "Run org-1102: Jev classified 38 of 38 new or changed items; Haiku gave a second opinion on 9 of 9.", usage: { calls: 39, input: 61_200, output: 4_400, costUsd: 0.07 } }),
    job(44, "classify-all", "cancelled", 300, 41, { params: { run: "org-1102", limit: 30000 }, progress: "Jev: 6,400 of 21,310 items", usage: { calls: 6_400, input: 5_210_000, output: 330_000, costUsd: null } }),
    job(43, "classify-new", "failed", 1500, 1, { params: { limit: 500 }, error: "There is no classification run yet; start a classification pass first." }),
  ];
}

const LOG = `2026-11-02T10:31:02.114Z job 47: classify-new {"limit":200}, requested by pipeline
run org-1102: 21310 open items, 164 due for Jev, taking 164
Jev: 40 of 164 items
Jev: 80 of 164 items
jev: no valid answer for photocraft#2214
Jev: 120 of 164 items`;

/** `?mock=drain` on the page address starts the mock pipeline in the Draining state, for screenshots. */
const MOCK_DRAIN = typeof location !== "undefined" && /[?&]mock=drain\b/.test(location.search);
/** Steps whose deadline warning an operator acknowledged in this mock session; read by the Now mock. */
export const ackedDeadlines = new Set<string>();
/** Whether the mock pipeline is draining; read by the Now mock for its header warning. */
export const mockSwitch = { draining: MOCK_DRAIN };

export function createPipelineMock(me: User, changed: () => void): Pick<Api, "pipeline"> {
  const jobs = seed();
  const steps = structuredClone(STEPS);
  const flag = { enabled: !MOCK_DRAIN, draining: MOCK_DRAIN, changedBy: "ochre-fox" as string | null, changedAt: iso(300) as string | null };
  const limits: StageLimit[] = [
    ["embed", "Embed items", null, 0], ["classify-new", "Classify new and changed items", 2000, 412], ["prioritize", "Prioritize open items", null, 88],
    ["dupes", "Find duplicates", null, 40], ["dupes-compare", "Compare duplicate groups", 200, 200], ["labels-apply", "Apply labels on GitHub", null, 0],
  ].map(([step, title, perDay, usedToday]) => ({
    step: step as string, title: title as string, perDay: perDay as number | null, usedToday: usedToday as number,
    pausedReason: perDay !== null && (usedToday as number) >= (perDay as number) ? `daily limit of ${perDay} items reached` : null,
  }));
  const state = (): PipelineState => ({ ...flag, heartbeat: iso(0), limits, outside: { ...outside } });
  const requireOperator = () => {
    if (me.role !== "operator") throw new Error("only operators cancel pipeline steps and change the pipeline switch and limits");
  };
  const overview = (): PipelineOverview => {
    const withLast = steps.map((s) => ({ ...s, lastJob: jobs.find((j) => j.step === s.name) ?? null }));
    const active = (names: string[]) => jobs.find((j) => names.includes(j.step) && (j.state === "running" || j.state === "queued"));
    const stage = (n: number, name: string, automatic = false) => {
      const names = steps.filter((s) => s.stage === n).map((s) => s.name);
      const mode = automatic ? "automatic" : names.length ? "steps" : "planned";
      const a = active(names);
      const last = jobs.find((j) => names.includes(j.step) && (j.state === "done" || j.state === "failed"));
      const state = mode === "planned" ? "planned" : a ? (a.state === "running" ? "running" : "queued") : automatic || last?.state === "done" ? "ok" : last ? "failed" : "idle";
      return { n, name, mode, steps: names, state } as PipelineOverview["stages"][number];
    };
    return {
      stages: [stage(1, "Mirror", true), stage(2, "Classify"), stage(3, "Duplicates and conversations"), stage(4, "Label"), stage(5, "Review"), stage(6, "Integrate"), stage(7, "Fix issues")],
      steps: withLast,
      runner: { lastSeen: iso(0), alive: true },
      sync: {
        lastFinishedAt: iso(1),
        runs: Array.from({ length: 6 }, (_, i) => ({ startedAt: iso(i + 1.2), endedAt: iso(i + 1), mode: i === 4 ? "per-repo" : "search", items: [3, 0, 7, 1, 412, 2][i]!, error: null })),
      },
      counts: { queued: jobs.filter((j) => j.state === "queued").length, running: jobs.filter((j) => j.state === "running").length, waiting: jobs.filter((j) => j.state === "waiting").length },
    };
  };
  const find = (id: number) => {
    const j = jobs.find((x) => x.id === id);
    if (!j) throw new Error(`no job ${id}`);
    return j;
  };
  return {
    pipeline: {
      overview: () => wait(overview()),
      jobs: (f) => {
        const list = jobs.filter((j) => (!f.step || j.step === f.step) && (!f.state || j.state === f.state));
        return wait({ jobs: list.slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 50)), total: list.length });
      },
      job: (id) => {
        const j = find(id);
        const d: JobDetail = { ...j, items: JOB_ITEMS[j.id] ?? [], log: j.id === 47 ? LOG : j.startedAt ? `${j.startedAt} job ${j.id}: ${j.step}\n${j.summary ?? j.error ?? ""}` : "", logTruncated: false, db: null, canCancel: me.role === "operator" || (!!j.params.repo && mayRunMock(me, String(j.params.repo))) };
        return wait(d);
      },
      async cancel(id) {
        requireOperator();
        const j = find(id);
        if (j.state === "queued") Object.assign(j, { state: "cancelled", endedAt: new Date(NOW).toISOString(), cancelRequested: true });
        else if (j.state === "running") j.cancelRequested = true;
        else throw new Error(`job ${id} has already ended`);
        changed();
        return wait(j, 30);
      },
      state: () => wait(state()),
      async setEnabled(enabled) {
        requireOperator();
        mockSwitch.draining = false;
        Object.assign(flag, { enabled, draining: false, changedBy: me.login, changedAt: new Date(NOW).toISOString() });
        changed();
        return wait(state(), 30);
      },
      async resetLimit(step) {
        requireOperator();
        const hit = step === "all" ? limits : limits.filter((x) => x.step === step);
        if (!hit.length) throw new Error("no such stage");
        for (const l of hit) {
          l.usedToday = 0;
          l.pausedReason = l.perDay === 0 ? "paused: the daily limit is 0" : null;
        }
        changed();
        return wait(state(), 30);
      },
      async ackDeadline(step) {
        requireOperator();
        ackedDeadlines.add(step);
        changed();
        return { ok: true as const };
      },
      async heldAuthors() {
        requireOperator();
        return wait(heldAuthors(), 30);
      },
      async releaseAuthor(author) {
        requireOperator();
        const released = releaseAuthor(author);
        changed();
        return wait({ released }, 30);
      },
      async setOutsideLimits(input) {
        requireOperator();
        Object.assign(outside, input);
        changed();
        return wait({ ...outside }, 30);
      },
      async resumeTrip(stage) {
        if (stage.startsWith("merge:")) {
          if (!mayFlipMock(me, stage.slice("merge:".length))) throw new Error("only an operator, or a maintainer of its repo for a merge breaker, resumes the breaker");
          pausedBreakers.delete(stage);
          changed();
          return wait(state(), 30);
        }
        requireOperator();
        if (stage === "outside-surge") resumeSurge();
        changed();
        return wait(state(), 30);
      },
      async setLimit(step, input) {
        requireOperator();
        const l = limits.find((x) => x.step === step);
        if (!l) throw new Error("no such stage");
        if (input.perDay !== null && (!Number.isInteger(input.perDay) || input.perDay < 0)) throw new Error("perDay must be null or a whole number from 0 to 100000");
        l.perDay = input.perDay;
        l.pausedReason = l.perDay === 0 ? "paused: the daily limit is 0" : l.perDay !== null && l.usedToday >= l.perDay ? `daily limit of ${l.perDay} items reached` : null;
        changed();
        return wait(l, 30);
      },
    },
  };
}
