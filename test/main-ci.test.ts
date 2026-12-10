// CI on the default branch: the state of a head from its checks, the culprit and red_since from the heads seen,
// and what the branch counts as while its newest head's checks run.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classify, derive, prNumberOf, type HeadRow, type MainCheck } from "../src/mainci/classify.ts";
import { mainCiRepos, pollMainCi, redMainHeads, settledMainHeads } from "../src/mainci/index.ts";
import { loadTrip, loadTrips, tripStage } from "../src/data/control/index.ts";
import { Transient, type Querier } from "../src/mirror.ts";
import { loadLatestMainHeads, loadMainCiAt, saveMainHeads } from "../src/data/mirror/mainci.ts";
import { saveMainFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { mainFailingAt } from "../src/mainci/no-new.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

const c = (name: string, state: MainCheck["state"]): MainCheck => ({ name, state, url: null });

test("classify: gate failures are red, optional failures are not, pending is running", () => {
  assert.equal(classify([]), "none");
  assert.equal(classify([c("gate / test", "success"), c("lint", "skipped")]), "green");
  assert.equal(classify([c("gate / test", "failure"), c("lint", "success")]), "red");
  assert.equal(classify([c("gate / test", "success"), c("sonar", "failure")]), "optional");
  assert.equal(classify([c("gate / test", "pending"), c("sonar", "failure")]), "running");
  assert.equal(classify([c("gate / test", "failure"), c("other", "pending")]), "red");
  assert.equal(classify([c("build", "failure")]), "red", "no gate check: any failure counts");
  assert.equal(classify([c("build", "success"), c("sonar", "failure")], ["sonar"]), "optional");
  assert.equal(classify([c("build", "failure"), c("sonar", "failure")], ["sonar"]), "red");
  assert.equal(classify([c("build", "success"), c("sonarcloud / SonarCloud Scan", "failure")], ["sonarcloud / SonarCloud Scan"]), "optional", "no gate check: only listed checks failed");
  assert.equal(classify([c("build", "success"), c("sonarcloud / SonarCloud Scan", "failure")]), "red", "unlisted");
  assert.equal(classify([c("build", "success"), c("sonarcloud / Tests 1/4", "failure")], ["sonarcloud / *"]), "optional", "a prefix entry matches the workflow's jobs");
  assert.equal(classify([c("build", "success"), c("sonar-other", "failure")], ["sonarcloud / *"]), "red", "a name outside the prefix still counts");
  assert.equal(classify([c("build", "success"), c("sonar", "failure")], ["*"]), "red", "a bare * matches nothing");
});

test("classify: a run whose turn passed and whose gate legs were all skipped is superseded, not green", () => {
  const legs = (state: MainCheck["state"]) => [c("ci / gate (ubuntu-24.04)", state), c("ci / gate (windows-2025)", state)];
  assert.equal(classify([c("ci / main CI turn", "success"), ...legs("skipped")]), "superseded");
  assert.equal(classify(legs("skipped")), "green", "no turn check: a run from before it existed keeps its result");
  assert.equal(classify([c("ci / main CI turn", "success"), ...legs("success")]), "green", "the gate legs ran");
  assert.equal(classify([c("ci / main CI turn", "success"), c("ci / gate (ubuntu-24.04)", "success"), c("ci / gate (windows-2025)", "pending")]), "running");
  assert.equal(classify([c("ci / main CI turn", "success"), c("ci / gate (ubuntu-24.04)", "failure"), c("ci / gate (windows-2025)", "skipped")]), "red");
  assert.equal(classify([c("ci / main CI turn", "success"), ...legs("skipped")], [], ["AutoCraft CI"]), "running", "an expected check that has not reported keeps the head running");
  assert.equal(classify([c("ci / main CI turn", "success"), ...legs("skipped"), c("lint", "failure")]), "superseded", "a failed non-gate check does not show on a run that tested nothing");
});

test("prNumberOf reads merge commits and squash titles", () => {
  assert.equal(prNumberOf("Merge pull request #412 from fork/x"), 412);
  assert.equal(prNumberOf("Fix export (#88)"), 88);
  assert.equal(prNumberOf("Bump version"), null);
});

const row = (sha: string, state: HeadRow["state"], at: string): HeadRow => ({ sha, state, committedAt: at, headline: `Change ${sha} (#${sha.length})`, firstSeenAt: at, stateChangedAt: at });

test("derive: the culprit is the first red head after the last green one", () => {
  const d = derive([row("a", "green", "2026-01-01"), row("b", "running", "2026-01-02"), row("c", "red", "2026-01-03"), row("d", "red", "2026-01-04")])!;
  assert.equal(d.current.sha, "d");
  assert.equal(d.lastGreenSha, "a");
  assert.equal(d.culprit?.sha, "c");
  assert.equal(d.redSince, "2026-01-03");
  assert.equal(d.culprit?.pr, 1);
});

test("derive: a green head ends the red run; with no green head the oldest red head is the culprit", () => {
  const green = derive([row("a", "red", "2026-01-01"), row("b", "green", "2026-01-02")])!;
  assert.equal(green.redSince, null);
  assert.equal(green.culprit, null);
  assert.equal(green.lastGreenSha, "b");
  const never = derive([row("a", "red", "2026-01-01"), row("b", "red", "2026-01-02")])!;
  assert.equal(never.culprit?.sha, "a");
  assert.equal(never.lastGreenSha, null);
  assert.equal(derive([]), null);
});

test("derive: a superseded head tested nothing: it neither ends nor starts a red streak and is never the last green head", () => {
  const red = derive([row("a", "green", "2026-01-01"), row("b", "red", "2026-01-02"), row("c", "superseded", "2026-01-03")])!;
  assert.deepEqual([red.state, red.settled.sha, red.culprit?.sha, red.lastGreenSha], ["red", "b", "b", "a"]);
  const after = derive([row("a", "green", "2026-01-01"), row("b", "superseded", "2026-01-02")])!;
  assert.deepEqual([after.state, after.lastGreenSha], ["superseded", "a"]);
  const fixed = derive([row("a", "red", "2026-01-01"), row("b", "superseded", "2026-01-02"), row("c", "green", "2026-01-03")])!;
  assert.deepEqual([fixed.state, fixed.culprit, fixed.lastGreenSha], ["green", null, "c"]);
});

test("a red branch stays red while a head's checks run, also a rerun of the red head, comparing with its red head, until a head goes green", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const at = (min: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + min * 60_000).toISOString();
  const ms = (min: number) => Date.parse(at(min));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: at(0), pipeline: 1 }));
  // A poll reading `sha` (committed at `committed`) in `state` at minute `min`.
  const poll = async (sha: string, committed: number, state: string, min: number, failing: string[] = []) => await saveMainHeads(db, [{
    repo: "app", sha, branch: "main", state, failing: JSON.stringify(failing.map((name) => ({ name, url: null }))), checks: "[]", committed_at: at(committed), headline: `Change ${sha}`,
  }], at(min));
  // Red, and the head a PR's failures are compared with.
  const held = async (nowMs: number) => (await redMainHeads(db, nowMs)).get("app")?.sha === "b";
  const row = async (nowMs: number) => (await mainCiRepos(db, [], nowMs))[0]!;

  await poll("a", 0, "green", 0);
  await poll("b", 10, "red", 10, ["gate / test"]);
  // The red head's failed jobs are rerun: the same head runs again.
  await poll("b", 10, "running", 12);
  assert.equal(await held(ms(13)), true);
  assert.deepEqual([(await row(ms(13))).state, (await row(ms(13))).headState, (await row(ms(13))).culprit?.sha], ["red", "running", "b"]);
  await poll("b", 10, "red", 14, ["gate / test"]);

  await poll("c", 20, "running", 20);
  await poll("d", 30, "running", 30);
  assert.equal(await held(ms(35)), true);
  const r = await row(ms(35));
  assert.deepEqual([r.state, r.headState, r.headSha, r.culprit?.sha, r.failing.map((f) => f.name)], ["red", "running", "d", "b", ["gate / test"]]);

  // A head without checks may still be registering them; past that it is a repo without CI and holds nothing.
  await poll("e", 40, "none", 40);
  assert.equal(await held(ms(45)), true);
  const until = (await redMainHeads(db, ms(45))).get("app")?.until;
  assert.ok(until && until > ms(45) && until <= ms(60), "the hold names when its grace ends");
  assert.equal(await held(ms(60)), false);

  await poll("f", 70, "green", 70);
  assert.equal(await held(ms(75)), false);
  assert.equal((await row(ms(75))).culprit, null);
});

test("a superseded head after a red one keeps the branch red at the red head and is not a settled head", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const at = (min: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + min * 60_000).toISOString();
  const ms = (min: number) => Date.parse(at(min));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: at(0), pipeline: 1 }));
  const poll = async (sha: string, min: number, state: string, failing: string[] = []) => await saveMainHeads(db, [{
    repo: "app", sha, branch: "main", state, failing: JSON.stringify(failing.map((name) => ({ name, url: null }))), checks: "[]", committed_at: at(min), headline: `Change ${sha}`,
  }], at(min));
  await poll("a", 0, "green");
  await poll("b", 10, "red", ["ci / gate (ubuntu-24.04)"]);
  await poll("c", 20, "superseded");
  assert.equal((await redMainHeads(db, ms(25))).get("app")?.sha, "b");
  const r = (await mainCiRepos(db, [], ms(25)))[0]!;
  assert.deepEqual([r.state, r.headState, r.headSha, r.culprit?.sha, r.lastGreenSha], ["red", "superseded", "c", "b", "a"]);
  assert.equal((await settledMainHeads(db, ms(25))).has("app"), false);
});

test("a superseded head after a green one lists none of its run's failed non-gate checks", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const at = (min: number) => new Date(Date.parse("2026-01-01T00:00:00Z") + min * 60_000).toISOString();
  const ms = (min: number) => Date.parse(at(min));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: at(0), pipeline: 1 }));
  const poll = async (sha: string, min: number, state: string, failing: string[] = []) => await saveMainHeads(db, [{
    repo: "app", sha, branch: "main", state, failing: JSON.stringify(failing.map((name) => ({ name, url: null }))), checks: "[]", committed_at: at(min), headline: `Change ${sha}`,
  }], at(min));
  await poll("a", 0, "green");
  await poll("b", 10, "superseded", ["lint"]);
  const r = (await mainCiRepos(db, [], ms(15)))[0]!;
  assert.deepEqual([r.state, r.headState, r.headSha, r.lastGreenSha], ["superseded", "superseded", "b", "a"]);
  assert.deepEqual(r.failing, []);
  assert.equal((await redMainHeads(db, ms(15))).has("app"), false);
});

test("a red main after AutoCraft's merge trips no merge breaker, and the cut-over retires the old core's push and merge breakers", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const t = (min: number) => new Date(Date.now() - 60 * 60_000 + min * 60_000).toISOString();
  for (const name of ["app", "svc"]) {
    await db.run(db.k.insertInto("tracked_repos").values({ name, added_by: "op", added_at: t(0), pipeline: 1 }));
    await putRepos(db, { name, visibility: "public", synced_at: t(0) });
    await db.run(db.k.insertInto("merges").values({ repo: name, number: 7, head_oid: "h7", at: t(1), run_id: "r", path: "rule", outcome: "merged" }));
  }
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (_q, vars) => Object.fromEntries(Object.entries(vars).map(([k, owner]) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: {
      oid: "a1", committedDate: new Date().toISOString(), messageHeadline: `Merge pull request #7 from ${owner}/x`,
      statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "gate / test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null }] } } } } }])) as never,
  };
  await pollMainCi(db, client);
  assert.equal((await mainCiRepos(db)).filter((r) => r.state === "red" && r.culprit?.pr === 7).length, 2);
  assert.deepEqual([...(await loadTrips(db)).keys()], []);

  // Trips the old core left: merges after red mains, a post-merge defect, a push stage everywhere; and the outside-surge breaker.
  await tripStage(db, [{ key: "merge:app", reason: "main CI of app is red after our merge of #1", evidence: ["main-ci:app#1@e1e1e1e1"], at: t(2) }]);
  await tripStage(db, [{ key: "merge:lib", reason: "the post-merge review of lib#3 found 1 defect", evidence: ["lib#3"], at: t(2) }]);
  await tripStage(db, [{ key: "cifix", reason: "broken pushes in 2 repos", evidence: ["app#2@a2a2a2a2", "svc#4@b4b4b4b4"], at: t(2) }]);
  await tripStage(db, [{ key: "outside-surge", reason: "too many outside items", evidence: [], at: t(2) }]);
  const { migrate } = await import("../src/item/migrate.ts");
  const keys = (r: { breakers: { key: string }[] }) => r.breakers.map((b) => b.key).sort();
  assert.deepEqual(keys(await migrate(db, { dryRun: true, now: t(3) })), ["cifix", "merge:app", "merge:lib"]);
  assert.equal((await loadTrip(db, "merge:app"))?.active, true, "a dry run retires nothing");
  assert.deepEqual(keys(await migrate(db, { dryRun: false, now: t(3) })), ["cifix", "merge:app", "merge:lib"]);
  assert.deepEqual([...(await loadTrips(db)).keys()], ["outside-surge"]);
  assert.equal((await loadTrip(db, "merge:lib"))?.clearedBy, "migration");
});

test("a head whose run the next head superseded is read again after the branch moved on and stored as superseded", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: ago(180), pipeline: 1 }));
  await putRepos(db, { name: "app", visibility: "public", synced_at: ago(180) });
  // The head before: red, its failures read.
  const a0 = "0".repeat(40), a1 = "a".repeat(40), b2 = "b".repeat(40);
  await saveMainHeads(db, [{ repo: "app", sha: a0, branch: "main", state: "red", failing: JSON.stringify([{ name: "ci / gate (ubuntu-24.04)", url: null }]), checks: "[]", committed_at: ago(120), headline: "Change 0" }], ago(110));
  const check: CheckFailures = { steps: [{ step: "test", keys: ["test a::t1"], targets: [], crash: false }], tests: ["a::t1"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(db, { repo: "app", headSha: a0, state: "read", keys: { "ci / gate (ubuntu-24.04)": check }, reason: null, readAt: ago(100) });

  const run = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: null });
  const commit = (oid: string, committed: number, legs: "pending" | "skipped") => ({
    oid, committedDate: ago(committed), messageHeadline: `Change ${oid.slice(0, 1)}`,
    statusCheckRollup: { contexts: { nodes: [run("ci / main CI turn", "COMPLETED", "SUCCESS"),
      ...["ci / gate (ubuntu-24.04)", "ci / gate (windows-2025)"].map((n) => legs === "pending" ? run(n, "IN_PROGRESS", null) : run(n, "COMPLETED", "SKIPPED"))] } },
  });
  let tip = commit(a1, 30, "pending"), a1Now = tip;
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (q, v) => {
      const vars = v as Record<string, string>;
      if (q.includes("defaultBranchRef")) return Object.fromEntries(Object.keys(vars).map((k) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: tip } }])) as never;
      if (q.includes("object(oid:")) return Object.fromEntries(Object.keys(vars).filter((k) => k.startsWith("s")).map((k) => [`a${k.slice(1)}`, { object: vars[k] === a1 ? a1Now : null }])) as never;
      return {} as never;
    },
  };
  await pollMainCi(db, client);
  assert.equal((await loadMainCiAt(db, [{ repo: "app", sha: a1 }])).get(`app@${a1}`)?.state, "running");
  assert.deepEqual(await mainFailingAt(db, "app", a1), [], "a running head carries no failures");

  // The branch moves on to b2; a1's run then skips its gate legs.
  tip = commit(b2, 10, "pending");
  a1Now = commit(a1, 30, "skipped");
  await pollMainCi(db, client);
  const row = (await loadMainCiAt(db, [{ repo: "app", sha: a1 }])).get(`app@${a1}`)!;
  assert.deepEqual([row.state, row.settled_state], ["superseded", null]);
  assert.equal((await loadLatestMainHeads(db, ["app"])).get("app")?.head_sha, b2, "the tip is still the head the poll read last");
  assert.deepEqual(await mainFailingAt(db, "app", a1), [{ id: "a::t1" }], "the baseline at a1 is the tested head before it");
});

test("a head read again whose gate runs were cancelled when the branch moved on is stored superseded, not red", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: ago(180), pipeline: 1 }));
  await putRepos(db, { name: "app", visibility: "public", synced_at: ago(180) });
  const a1 = "a".repeat(40), b2 = "b".repeat(40);
  const run = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: null });
  const commit = (oid: string, committed: number, gate: [string, string | null]) => ({
    oid, committedDate: ago(committed), messageHeadline: `Change ${oid.slice(0, 1)}`,
    statusCheckRollup: { contexts: { nodes: [run("ci / gate (ubuntu-24.04)", gate[0], gate[1])] } },
  });
  let tip = commit(a1, 30, ["IN_PROGRESS", null]), a1Now = tip;
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (q, v) => {
      const vars = v as Record<string, string>;
      if (q.includes("defaultBranchRef")) return Object.fromEntries(Object.keys(vars).map((k) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: tip } }])) as never;
      if (q.includes("object(oid:")) return Object.fromEntries(Object.keys(vars).filter((k) => k.startsWith("s")).map((k) => [`a${k.slice(1)}`, { object: vars[k] === a1 ? a1Now : null }])) as never;
      return {} as never;
    },
  };
  await pollMainCi(db, client);
  tip = commit(b2, 10, ["IN_PROGRESS", null]);
  a1Now = commit(a1, 30, ["COMPLETED", "CANCELLED"]);
  await pollMainCi(db, client);
  const row = (await loadMainCiAt(db, [{ repo: "app", sha: a1 }])).get(`app@${a1}`)!;
  assert.deepEqual([row.state, row.settled_state], ["superseded", null], "cancelled is no result");
  assert.equal((await redMainHeads(db)).has("app"), false, "the branch does not count as red");
  // A gate that really failed stays red.
  a1Now = commit(a1, 30, ["COMPLETED", "FAILURE"]);
  await db.run(db.k.updateTable("main.main_ci").set({ state: "running" }).where("head_sha", "=", a1));
  const later = await (async () => { await pollMainCi(db, client); return (await loadMainCiAt(db, [{ repo: "app", sha: a1 }])).get(`app@${a1}`)!; })();
  assert.equal(later.state, "red");
});

test("a head read again whose gate passed and only a non-gate check was cancelled is stored optional", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: ago(180), pipeline: 1 }));
  await putRepos(db, { name: "app", visibility: "public", synced_at: ago(180) });
  const a1 = "a".repeat(40), b2 = "b".repeat(40);
  const run = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: null });
  const commit = (oid: string, committed: number, done: boolean) => ({
    oid, committedDate: ago(committed), messageHeadline: `Change ${oid.slice(0, 1)}`,
    statusCheckRollup: { contexts: { nodes: done
      ? [run("ci / gate (ubuntu-24.04)", "COMPLETED", "SUCCESS"), run("ci / docs", "COMPLETED", "CANCELLED")]
      : [run("ci / gate (ubuntu-24.04)", "IN_PROGRESS", null), run("ci / docs", "IN_PROGRESS", null)] } },
  });
  let tip = commit(a1, 30, false), a1Now = tip;
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (q, v) => {
      const vars = v as Record<string, string>;
      if (q.includes("defaultBranchRef")) return Object.fromEntries(Object.keys(vars).map((k) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: tip } }])) as never;
      if (q.includes("object(oid:")) return Object.fromEntries(Object.keys(vars).filter((k) => k.startsWith("s")).map((k) => [`a${k.slice(1)}`, { object: vars[k] === a1 ? a1Now : null }])) as never;
      return {} as never;
    },
  };
  await pollMainCi(db, client);
  tip = commit(b2, 10, false);
  a1Now = commit(a1, 30, true);
  await pollMainCi(db, client);
  const row = (await loadMainCiAt(db, [{ repo: "app", sha: a1 }])).get(`app@${a1}`)!;
  assert.deepEqual([row.state, row.settled_state], ["optional", "optional"], "the gate passed, so the head keeps its result");
});

test("a re-read query that fails backs off none of its heads: the next poll asks for them again", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "main-ci-")), "t.db"));
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: ago(180), pipeline: 1 }));
  await putRepos(db, { name: "app", visibility: "public", synced_at: ago(180) });
  const a1 = "a".repeat(40), b2 = "b".repeat(40);
  await saveMainHeads(db, [{ repo: "app", sha: a1, branch: "main", state: "running", failing: "[]", checks: "[]", committed_at: ago(30), headline: "Change a" }], ago(20));
  const tip = { oid: b2, committedDate: ago(10), messageHeadline: "Change b", statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "gate", status: "IN_PROGRESS", conclusion: null, detailsUrl: null }] } } };
  let asked = 0;
  let fail = true;
  const client: Querier = {
    spent: 0, remaining: null,
    query: async (q, v) => {
      const vars = v as Record<string, string>;
      if (q.includes("defaultBranchRef")) return Object.fromEntries(Object.keys(vars).map((k) => [k.replace("o", "r"), { defaultBranchRef: { name: "main", target: tip } }])) as never;
      if (q.includes("object(oid:")) {
        asked++;
        // A transient failure fails the whole query (src/github/aliased.ts perAlias); a plain one is an answer per head.
        if (fail) throw new Transient("GitHub is down");
        return Object.fromEntries(Object.keys(vars).filter((k) => k.startsWith("s")).map((k) => [`a${k.slice(1)}`, { object: null }])) as never;
      }
      return {} as never;
    },
  };
  await pollMainCi(db, client);
  assert.equal(asked, 1);
  fail = false;
  await pollMainCi(db, client);
  assert.equal(asked, 2, "the head of the failed query is asked again at once");
});
