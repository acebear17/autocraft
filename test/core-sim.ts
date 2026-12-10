// What a simulated world needs beyond test/sim to run the real core steps (src/runner/core-steps.ts): the simulated clock
// for what the steps stamp, the session's inputs from the simulator instead of GitHub, the merge train over the simulated
// GitHub, a red head's failed log as the simulated check names it, writes made as the person through
// the GitHub App, an enabled environment so pods can start, Task Runners that report their status, and stand-ins for the
// task kinds whose tracks build them.
import { itemId, type ItemId, type ItemKey } from "../src/item/contract.ts";
import type { Db } from "../src/db/index.ts";
import { loadItems, refKey } from "../src/data/mirror/index.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { TASK_KINDS, type KindModule, type RunEnd, type TaskKind } from "../src/task/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { KINDS } from "../src/task/kinds/index.ts";
import { mergedSeed, type CiFixDeps } from "../src/task/kinds/ci-fix.ts";
import { harnessError } from "../src/task/kinds/update.ts";
import { commandsFrom } from "../src/task/kinds/review.ts";
import { runTask } from "../src/task/session.ts";
import { gate } from "../src/task/gate.ts";
import type { Git } from "../src/github/git.ts";
import { emit } from "../src/item/events.ts";
import { loadItemRow } from "../src/data/item/index.ts";
import { addResolution, recordRefusal } from "../src/data/landing/index.ts";
import { reaches, sha, SIM_APP, SIM_CHECK, simRunId, type Sim } from "./sim/world.ts";
import { trainMerge, type RealMerge, type TrainPassRunner } from "./sim/merge-real.ts";
import type { HeadRead } from "../src/mainci/no-new.ts";

/**
 * Stand-ins for the task kinds: each seeds at the item's head (an issue at the default branch), and its end is the
 * session's report as it came, with a recommendation's commands written as text read as the review kind reads them; a fix's push fixes the parts it was asked to, an implementation names the PR its push
 * opened, and that PR takes the issue's intent (implement and merge: a full review, then merge, approved by the issue's
 * approver), as the implement kind hands it over. What a kind adds beyond that (its prompt, its own reading of the pod) is
 * the kind's own and not what the wiring test checks.
 */
function standIns(world: Sim, opened: ReadonlyMap<ItemId, number>, forkWorkflows: boolean): Record<TaskKind, KindModule> {
  const kinds = Object.fromEntries(TASK_KINDS.map((kind): [TaskKind, KindModule] => [kind, {
    kind,
    seed: kind === "ci-fix" ? KINDS["ci-fix"].seed : (task) => ({ at: task.headAtStart ? "head" : "default-head", ref: null }),
    prompt: () => kind,
    scopeSentence: () => null,
    end: kind === "plan" ? KINDS.plan.end : (task, r): RunEnd => {
      if (r.outcome === "failed") return { end: "outcome", outcome: "failed", why: r.summary, ...(r.cannot ? { cannot: r.cannot } : {}) };
      const pr = kind === "implement" && r.outcome === "pushed" ? opened.get(itemId(task.item)) : undefined;
      const fixed = kind === "fix" && r.outcome === "pushed" ? task.trigger.parts : undefined;
      const rec = r.recommendation;
      const recommendation = rec && { text: rec.text, commands: Array.isArray(rec.commands) ? rec.commands : commandsFrom(rec.commands, task.item.repo) ?? [] };
      return {
        end: "outcome", outcome: r.outcome,
        result: { summary: r.summary, reply: r.reply, findings: r.findings, followUps: r.followUps, question: r.question, recommendation, accepted: r.accepted, notThePrs: r.notThePrs, ...(pr !== undefined && { openedPr: pr }), ...(fixed && { fixedParts: fixed }) },
      };
    },
  }])) as Record<TaskKind, KindModule>;
  // A CI fix is seeded where the kind seeds it (runCiFix: the merge a failing pull_request run tested, else the head): the
  // simulated world reproduces a failure that shows only merged with the default branch only there (G12).
  const ciFix = kinds["ci-fix"];
  kinds["ci-fix"] = {
    ...ciFix,
    run: async (db, task, run, deps) => {
      let merged: Awaited<ReturnType<typeof mergedSeed>>;
      try {
        merged = await mergedSeed(db, task, simMergeSeams(world));
      } catch (e) {
        return harnessError(e);
      }
      const m = merged;
      const end = await runTask(db, task, run, m ? { ...ciFix, seed: () => ({ at: "merge-commit", ref: m.commit }) } : ciFix, deps.session);
      // With `forkWorkflows`, a fix of a fork PR's own CI at such a merge records the branch's landing refusal (runCiFix).
      if (!forkWorkflows || !m || task.trigger.failedBatch || end.end !== "outcome" || end.outcome === "failed" || !world.state.items.get(itemId(task.item))?.fork || !task.headAtStart) return end;
      const landing = { why: "fork-workflows" as const, detail: ".github/workflows/ci.yml" };
      await recordRefusal(db, { ...task.item, head: task.headAtStart }, { ...landing, taskId: task.id, at: world.clock.now() });
      return { ...end, result: { ...end.result, landing } };
    },
  };
  // With `forkWorkflows`, a fork PR's merge of the default branch always brings in workflow changes: its update and conflict
  // tasks push nothing and record the branch's landing refusal (landsOwnSide), and the PR goes on through a batch. A conflict
  // resolved for the batch (`batchResolve`, runConflict) runs its session and gate, pushes the resolved commit to AutoCraft's side
  // instead of the PR's branch, records it, and settles the PR's conflicts with what the default branch holds now.
  for (const kind of forkWorkflows ? (["update", "conflict"] as const) : []) {
    const base = kinds[kind];
    kinds[kind] = {
      ...base,
      run: async (db, task, run, deps) => {
        const it = world.state.items.get(itemId(task.item));
        if (!it?.fork) return await runTask(db, task, run, base, deps.session);
        if (!task.trigger.batchResolve) {
          const landing = { why: "fork-workflows" as const, detail: ".github/workflows/ci.yml" };
          if (task.headAtStart) await recordRefusal(db, { ...task.item, head: task.headAtStart }, { ...landing, taskId: task.id, at: world.clock.now() });
          return { end: "outcome", outcome: "nothing-to-do", result: { summary: "The fork's branch cannot take the workflow changes.", landing } };
        }
        const repo = world.state.repos.get(task.item.repo)!;
        const keep = { ...deps.gate, push: async (input: { commit: string }) => ({ ok: true as const, head: input.commit }) };
        const end = await runTask(db, task, run, base, { ...deps.session, gate: (d, input) => gate(d, input, keep) });
        if (end.end !== "outcome" || end.outcome !== "pushed" || !end.pushedHead) return end;
        world.state.resolutions.set(end.pushedHead, { item: itemId(task.item), against: new Set(repo.landed.keys()) });
        const resolution = { commit: end.pushedHead, base: repo.mainHead, remote: `sim/${task.item.repo}`, branch: `autocraft/resolved-${task.item.number}` };
        if (task.headAtStart) await addResolution(db, { ...task.item, head: task.headAtStart }, { ...resolution, taskId: task.id, at: world.clock.now() });
        return { end: "outcome", outcome: "pushed", result: { ...end.result, resolution } };
      },
    };
  }
  return kinds;
}

/**
 * The seams of the ci-fix seed over the simulated GitHub: every simulated check is a pull_request run, so a red head was tested
 * merged with the default branch head; AutoCraft's clone is a fake whose merge is clean unless GitHub calls the PR conflicting.
 */
function simMergeSeams(world: Sim): Omit<CiFixDeps, "session"> {
  const { state } = world;
  return {
    tested: async (repo, number, head) => ({ merge: state.items.get(itemId({ repo, number }))?.ci.get(head)?.state === "red", base: null }),
    identity: async () => ({ name: SIM_APP, email: "sim@example.invalid" }),
    source: async (_db, task) => {
      const it = state.items.get(itemId(task.item));
      const r = state.repos.get(task.item.repo);
      if (!it || !r || !task.headAtStart) throw new Error(`sim: no merge source for ${itemId(task.item)}`);
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      const git = {
        git: async (args: string[]) => (args[0] === "merge-base" && args[1] === "--is-ancestor" && args[2] !== args[3] ? { code: 1, stdout: "", stderr: "" } : ok()),
        must: async (args: string[]) => (args[0] === "merge-base" ? r.mainHead : ""),
        // A conflict resolution AutoCraft keeps for a batch merges cleanly.
        mergeTreeOf: async (a: string) => ({ clean: it.mergeable !== "conflicting" || state.resolutions.has(a), tree: sha(state, `${itemId(it.key)}:merge-tree`), conflicted: [] }),
        commitMerge: async () => sha(state, `${itemId(it.key)}:ci-fix-seed`),
      } as unknown as Git;
      return { git, head: task.headAtStart, defaultBranch: r.defaultBranch, defaultHead: r.mainHead };
    },
  };
}

/**
 * A red head's failed check as GitHub's log would show it: a cargo test summary naming the scenario's failing tests, and a
 * panic line per failing location. A transient failure (a time-out) names nothing. A head the simulator never saw red has
 * no failed check.
 */
function simHeadRead(world: Sim): HeadRead {
  return async (_db, repo, head) => {
    const it = [...world.state.items.values()].find((i) => i.key.repo === repo && i.ci.has(head));
    const ci = it?.ci.get(head);
    if (!ci || ci.state !== "red") return { kind: "failure", failure: { head, checks: [] } };
    const tests = ci.failing.filter((f) => f.id.startsWith("test ")).map((f) => f.id.slice(5));
    const places = ci.failing.flatMap((f) => (f.id.startsWith("test ") ? [] : [f.location ?? f.id]));
    const tail = ci.transient ? "The job has exceeded the maximum execution time." : [
      ...places.map((p) => `thread 'main' panicked at ${p}:1:`),
      ...(tests.length ? ["", "failures:", ...tests.map((t) => `    ${t}`), "", `test result: FAILED. 0 passed; ${tests.length} failed`] : []),
    ].join("\n");
    return { kind: "failure", failure: { head, checks: [{ name: SIM_CHECK, conclusion: ci.transient ? "timed_out" : "failure", runId: simRunId(head), steps: [{ job: "test", step: "test", tail }] }] } };
  };
}


/**
 * `freshness` adds a rule to the world's own (the simulated day's stale CI); without both every head's CI is fresh. `realMerge`
 * runs the real merge mechanics (src/merge) over the simulated GitHub instead of the simulator's stand-in merge queue.
 * `forkWorkflows` makes every fork PR's branch one that cannot take the default branch (its update and conflict push nothing).
 * `train` runs the merge train (src/merge/train) over the simulated GitHub instead (`trainPass` replaces its pass, for tests).
 */
export async function coreSimDeps(world: Sim, o: { realMerge?: boolean; forkWorkflows?: boolean; train?: boolean; trainPass?: TrainPassRunner } = {}): Promise<RealMerge | null> {
  const { q, clock } = world.state;
  const opened = new Map<ItemId, number>();
  const push = world.deps.gate.push;
  const inputs = {
    prDiff: async () => null, ciLogs: async () => [], ownerStatements: async () => [],
    // The discussion is the mirror's title and body (GitHub's live read has no simulated counterpart); no maintainer documents.
    item: async (db: Db, k: ItemKey) => {
      const row = (await loadItems(db, [k], "text")).get(refKey(k.repo, k.number));
      return { title: row?.title ?? "", body: row?.body ?? "", comments: [] };
    },
    repoDocs: async () => [], reference: async () => false,
    defaultHead: async (_db: unknown, repo: string) => world.state.repos.get(repo)!.mainHead,
  };
  world.deps = {
    ...world.deps,
    session: { ...world.deps.session, inputs },
    gate: {
      ...world.deps.gate,
      // An implementation's push opens its PR: the stand-in kind names it.
      push: async (input, db) => {
        const r = await push(input, db);
        const issue = input.task.item;
        const pr = [...world.state.items.values()].find((i) => i.closes && itemId(i.closes) === itemId(issue));
        if (!pr || opened.has(itemId(issue))) return r;
        opened.set(itemId(issue), pr.key.number);
        const approver = (await loadItemRow(world.db, issue))?.approved;
        if (approver) {
          const at = clock.now();
          await emit(world.db, { item: pr.key, at, key: `implement-handover:${itemId(issue)}:${pr.key.number}`, kind: "command", by: { login: approver.login, at, via: approver.via }, commands: [{ word: "merge", fullReview: true }], text: `The implementation of ${itemId(issue)} takes its intent` });
        }
        return r;
      },
    },
    now: () => clock.now(),
    kinds: standIns(world, opened, o.forkWorkflows === true),
  };
  // The simulated commits touch no workflow file: the own-diff reader the fork-run check uses needs no git. Nor does the
  // tested-tree containment: CI at a simulated head tested every earlier default-branch head it is compared with, and the
  // current one only when the head holds it.
  const real = o.train || o.realMerge ? trainMerge(world.state, world.github, o.trainPass ? { pass: o.trainPass } : {}) : null;
  if (real) world.deps = { ...world.deps, merge: real.adapter };
  installFactsDeps({ readHead: simHeadRead(world), ownDiffs: async () => ({ ok: true, before: "", after: "" }),
    tested: async (repo, _n, head, shas) => new Set(shas.filter((s) => s !== world.state.repos.get(repo)?.mainHead || reaches(world.state, head, s))), sensitive: async () => [],
    // A running review's start head is read in the simulated history, not AutoCraft's clone.
    startsUnder: async (_repo, _n, head, shas) => new Set(shas.filter((s) => reaches(world.state, head, s))),
    // The simulated build pods run AutoCraft's build and test at every head.
    knownBuild: async () => true,
  });
  await saveSettings(world.db, [{ key: "github_identity", value: "app" }], "test");
  await q.run(q.k.insertInto("main.build_envs").values({ id: "sim", label: "sim", kind: "kubernetes", enabled: 1, slots: 8, key_hash: "sim", created_at: clock.now() }));
  // A connected Task Runner reports its status every few minutes; the fake writes it only on connect and disconnect.
  const beat = (): void => {
    clock.at(clock.ms() + 4 * 60_000, async () => {
      await q.run(q.k.updateTable("main.remote_helpers").set({ reported_at: clock.ms() }).where("readiness", "=", "ready"));
      beat();
    });
  };
  beat();
  return real;
}
