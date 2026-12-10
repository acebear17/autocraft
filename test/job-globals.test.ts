// Jobs share worker processes (src/runner/pool.ts) and job worker processes (src/jobworker/main.ts), so module state a job's code
// changes is shared by every job of its process. This scan lists the module-level mutable state reachable from their entries: `let`/`var` bindings, `const` object and
// array literals and class instances (`new X(...)`); constants in UPPER_CASE or typed Readonly* are left out. Each must be in ALLOWED with why sharing it is safe, or
// move into the job's scope (src/runner/job-scope.ts `scoped`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const ENTRIES = ["src/runner/worker-main.ts", "src/jobworker/main.ts"];

/** Read-through memos and TTL caches keyed by their input: any job may use another's answer, as a later read would. */
const CACHE = "cache keyed by its input";
/** Entries keyed by a job, run, call, task, request, handle or path: jobs do not share an entry. */
const KEYED = "entries keyed per job, run, call, request, handle or resource";
/** Set once when the process starts (the database handle, its role, keys, hooks): the same for every job. */
const SETUP = "process setup, the same for every job";
/**
 * The process's own coordination of a resource every job of it shares (a serialising chain, a count of holds, an emit or log
 * de-duplicated per process): sharing it among the jobs of a worker is what it is for. Holds taken around a job's work are given
 * back in `finally`, which runs also when a job ends early (JobEndedError unwinds it).
 */
const PROCESS = "process-wide coordination or de-duplication";
/** Swapped and restored within one synchronous call: no other job runs in between. */
const SYNC = "changed and restored within one synchronous call";
/** Changed only by tests. */
const TEST = "a test hook";
/** The job scope's own state outside any job. */
const SCOPE = "the job scope's process-wide fallback";
/** Functions and values fixed when the module loads: no job changes them (tests may swap entries). */
const TABLE = "a table fixed when the module loads";
/** Each async context, so each job, reads its own store. */
const ALS = "an AsyncLocalStorage, read per async context";
/** Matched inside the text of a script that runs elsewhere. */
const SCRIPT = "text of a script run elsewhere, not module state";

const ALLOWED: Record<string, string> = {
  "agents/runs.ts:endWakers": KEYED,
  "agents/runs.ts:rounds": ALS,
  "autoci/index.ts:failures": KEYED,
  "build/clone-repair.ts:running": PROCESS,
  "build/launcher.ts:pendingPods": KEYED,
  "build/workspace-build.ts:helperBuilds": CACHE,
  "build/workspace-build.ts:lanes": KEYED,
  "build/workspace-build.ts:quotaHeld": KEYED,
  "build/workspace-build.ts:runningPods": KEYED,
  "build/workspace-cpu.ts:workspaceCpu": KEYED,
  "build/workspace-move.ts:moveTiming": TEST,
  "build/workspace-move.ts:moves": KEYED,
  "build/workspace-move.ts:started": KEYED,
  "build/workspace-move.ts:failedAt": KEYED,
  "build/workspace-move.ts:notes": KEYED,
  "build/workspace-move.ts:warmStatuses": CACHE,
  "build/workspace-fetch.ts:seedFetches": KEYED,
  "build/workspace-fetch.ts:ownRows": KEYED,
  "build/workspace-host.ts:modes": CACHE,
  "build/workspace-relay.ts:sessions": KEYED,
  "build/workspace-relay.ts:boundIds": KEYED,
  "classify/run.ts:runner": TEST,
  "classify/run.ts:workspaceOf": TEST,
  "core/sensitive-read.ts:listings": CACHE,
  "core/sensitive-read.ts:known": CACHE,
  "dash/api/visible.ts:memo": KEYED,
  "dash/api/visible.ts:inputsMemo": KEYED,
  "dash/api/visible.ts:namePatterns": CACHE,
  "dash/server/config.ts:devSessionKey": SETUP,
  "dash/server/images.ts:currentIndex": SETUP,
  "dash/server/util.ts:branding": SETUP,
  "data/access/identity.ts:held": CACHE,
  "data/access/identity.ts:generation": CACHE,
  "data/access/identity.ts:watched": SETUP,
  "data/access/identity.ts:inflight": CACHE,
  "data/access/identity.ts:invalidations": CACHE,
  "data/build/ended.ts:waiters": KEYED,
  "data/control/held.ts:watches": CACHE,
  "data/control/settings.ts:copies": KEYED,
  "data/jobs/items.ts:sinks": KEYED,
  "data/jobs/wake-listen.ts:hubs": KEYED,
  "data/build/sizes.ts:historyCache": CACHE,
  "data/control/hidden.ts:namePatterns": CACHE,
  "data/control/settings.ts:liveCache": CACHE,
  "data/external/reference-index.ts:defaultEmbedder": SETUP,
  "data/external/reference-index.ts:queryEmbedder": SETUP,
  "data/external/reference-index.ts:building": KEYED,
  "data/external/reference-index.ts:active": PROCESS,
  "data/external/reference-index.ts:scorer": SETUP,
  "data/external/reference-index.ts:seq": KEYED,
  "data/external/reference-index.ts:pending": KEYED,
  "data/jobs/items.ts:buffers": KEYED,
  "data/jobs/items.ts:writing": PROCESS,
  "data/keys.ts:registry": SETUP,
  "data/prompts/active.ts:cache": CACHE,
  "data/prompts/active.ts:served": CACHE,
  "data/runners/calls-shared.ts:queueCaches": CACHE,
  "data/sched/estimates.ts:cache": CACHE,
  "data/sched/estimates.ts:oddsCache": CACHE,
  "data/runners/calls-shared.ts:parsedCalls": CACHE,
  "data/runners/runner-snapshot.ts:lastSignature": CACHE,
  "data/runners/snapshot-cache.ts:caches": CACHE,
  "data/views/snapshot.ts:inProcess": PROCESS,
  "db/bytes-read.ts:cache": CACHE,
  "db/domains.ts:generation": CACHE,
  "db/effects.ts:inTxCount": PROCESS,
  "db/effects.ts:inTxSites": PROCESS,
  "db/fence.ts:fence": SETUP,
  "db/fence.ts:named": ALS,
  "db/handle.ts:joinedAt": CACHE,
  "db/handle.ts:slowHolds": PROCESS,
  "db/handle.ts:busy": KEYED,
  "db/handle.ts:holding": KEYED,
  "db/handle.ts:inFlight": PROCESS,
  "db/handle.ts:controlWriteHook": SETUP,
  "db/handle.ts:undeclaredAt": PROCESS,
  "db/handle.ts:textSites": CACHE,
  "db/ipc-listener.ts:channelHolds": PROCESS,
  "db/live.ts:registered": SETUP,
  "db/lock-stats.ts:retriesAt": PROCESS,
  "db/lock-stats.ts:window": PROCESS,
  "db/open.ts:kysely": SETUP,
  "db/open.ts:bySync": KEYED,
  "db/open.ts:proc": SETUP,
  // The per-path minutes the process writes (or hands to the runner) for all its jobs at once: added up across jobs by design.
  "db/path-meter.ts:entries": PROCESS,
  "db/path-meter.ts:rounds": ALS,
  "db/pg-triggers.ts:stamp": CACHE,
  "db/pg-triggers.ts:newerSaid": PROCESS,
  "db/plan-triggers.ts:inputs": CACHE,
  "db/portable.ts:rowids": CACHE,
  "db/postgres.ts:settingsLogged": PROCESS,
  "db/postgres.ts:brokenConnection": KEYED,
  "db/postgres.ts:shownBatches": KEYED,
  "db/postgres.ts:answerBounds": KEYED,
  "db/role.ts:role": SETUP,
  "db/role.ts:redirect": TEST,
  "db/role.ts:seed": TEST,
  "db/sql.ts:bound": SETUP,
  "discord/store.ts:loggedOver": PROCESS,
  "effects/infra.ts:probes": PROCESS,
  "effects/outbox.ts:writers": SETUP,
  "effects/outbox.ts:installed": SETUP,
  "github/app-keys.ts:processKeys": SETUP,
  "github/app-keys.ts:opening": SETUP,
  "github/app-keys.ts:bound": KEYED,
  "github/fetch-lock.ts:released": KEYED,
  "github/fetch-lock.ts:warned": PROCESS,
  "github/identity.ts:coverageMemo": CACHE,
  "github/identity.ts:botIds": CACHE,
  "github/identity.ts:slugMemo": CACHE,
  "github/install-token.ts:shared": SETUP,
  "github/pipeline-account.ts:cached": CACHE,
  "github/read.ts:shared": SETUP,
  "github/read.ts:watching": SETUP,
  "github/slugs.ts:remembered": CACHE,
  "github/unsent.ts:unsent": KEYED,
  // The vault per database connection and secrets file, reached by the writer of a review posted as its author (effects/writers.ts ownReview).
  "github/user-lane.ts:memo": CACHE,
  "github/write.ts:earlier": CACHE,
  "github/write.ts:sending": ALS,
  "github/write.ts:bookedAt": PROCESS,
  "health-checks.ts:cached": CACHE,
  "health-checks.ts:keptQueueWhy": CACHE,
  "i18n/index.ts:tables": CACHE,
  "i18n/index.ts:active": SYNC,
  "item/facts-context.ts:states": CACHE,
  "item/facts.ts:realSensitive": SETUP,
  "item/facts.ts:realTested": SETUP,
  "item/facts.ts:installed": TEST,
  "item/facts.ts:shadow": TEST,
  "item/facts.ts:workflowCache": CACHE,
  "item/facts.ts:sensitiveCache": CACHE,
  "item/facts.ts:diffUnread": KEYED,
  "item/facts.ts:knownBuildCache": CACHE,
  "item/facts.ts:testedCache": CACHE,
  "item/facts.ts:reviewIdReads": PROCESS,
  "item/facts.ts:loads": KEYED,
  "item/batch.ts:sizeForTests": TEST,
  "item/batch.ts:roundsOn": TEST,
  "item/reduce.ts:planShadow": TEST,
  "item/step-stats.ts:origins": KEYED,
  "item/step-stats.ts:counts": PROCESS,
  "loop-sections.ts:enterHook": PROCESS,
  "loop-sections.ts:lastTurn": PROCESS,
  "loop-sections.ts:on": PROCESS,
  "loop-sections.ts:scope": ALS,
  "loop-sections.ts:seen": PROCESS,
  "loop-sections.ts:turns": PROCESS,
  "loop-sections.ts:whole": PROCESS,
  "mainci/emit.ts:sent": PROCESS,
  "mainci/emit.ts:moved": PROCESS,
  "mainci/emit.ts:unreadSince": KEYED,
  "mainci/index.ts:fruitless": PROCESS,
  "mainci/index.ts:unreadRed": PROCESS,
  "mainci/no-new.ts:headReads": CACHE,
  "memory/statements.ts:collectedAt": KEYED,
  "merge/changes-requested.ts:reviewIdsClient": SETUP,
  "merge/adapter.ts:passing": PROCESS,
  "merge/day-limit.ts:held": PROCESS,
  "merge/day-limit.ts:turn": PROCESS,
  "merge/required-checks.ts:memo": CACHE,
  "merge/train/pass.ts:placeTold": PROCESS,
  "merge/train/pass.ts:placeFrom": PROCESS,
  "merge/train/pass.ts:dryTold": PROCESS,
  "merge/train/resolve.ts:owns": CACHE,
  "merge/train/resolve.ts:pairs": CACHE,
  "merge/train/resolve.ts:behindOf": KEYED,
  "merge/train/repin.ts:repinEnvs": KEYED,
  "merge/train/risk.ts:staleMemo": CACHE,
  "mirror.ts:applying": PROCESS,
  "mirror.ts:pollSeen": PROCESS,
  "mirror.ts:syncFailures": PROCESS,
  "owners.ts:cache": CACHE,
  "owners.ts:storedHome": SETUP,
  "owners.ts:source": SETUP,
  "owners.ts:asyncSource": SETUP,
  "owners.ts:reloading": CACHE,
  "owners.ts:missRead": CACHE,
  "owners.ts:loadedAt": CACHE,
  "owners.ts:missedAt": CACHE,
  "owners.ts:loads": CACHE,
  "priority/index.ts:waitMemo": CACHE,
  "prompts/index.ts:source": SETUP,
  "prompts/index.ts:hashes": CACHE,
  "reference-lint.ts:loaded": CACHE,
  "reference-lint.ts:rebuilds": PROCESS,
  "reference-lint.ts:shingleThread": SETUP,
  "remote/calls.ts:claimReplies": KEYED,
  "remote/calls.ts:pollers": KEYED,
  "remote/cands.ts:orders": CACHE,
  "remote/claim-wait.ts:held": KEYED,
  "remote/mode.ts:familyPatterns": CACHE,
  "remote/permission.ts:cache": CACHE,
  "remote/permission.ts:inflight": CACHE,
  "remote/started.ts:startedCache": CACHE,
  "remote/view.ts:takerCache": CACHE,
  "sched/score-read.ts:envUnits": CACHE,
  "sched/score-read.ts:runnerUnits": CACHE,
  "runner/autopilot.ts:warned": PROCESS,
  "runner/core-health.ts:version": CACHE,
  "runner/core-pass-faults.ts:kindOf": CACHE,
  "runner/core-route.ts:talkKept": CACHE,
  "runner/core-route.ts:aheadKept": CACHE,
  "runner/core-steps.ts:executing": PROCESS,
  "runner/core-steps.ts:runnableKept": CACHE,
  "runner/job-log.ts:queue": PROCESS,
  "runner/job-scope.ts:root": SCOPE,
  "runner/nice.ts:failureLogged": PROCESS,
  "runner/scale.ts:loopDelay": PROCESS,
  "runner/steps.ts:loaded": SETUP,
  "runner/steps.ts:loadedMap": SETUP,
  "sandbox/checkout.ts:inflight": KEYED,
  "sandbox/checkout.ts:held": PROCESS,
  "sandbox/checkout.ts:sizes": CACHE,
  "sandbox/checkout.ts:pruning": PROCESS,
  "sandbox/checkout.ts:prunedAt": PROCESS,
  "sandbox/repo-docs.ts:heads": CACHE,
  "sandbox/session-store.ts:pruning": PROCESS,
  "task/journal.ts:current": ALS,
  "task/run-rows.ts:keptRuns": KEYED,
  "transcripts/index.ts:sealer": SETUP,
  "transcripts/index.ts:busy": PROCESS,
  "transcripts/index.ts:storing": PROCESS,
  "worker/environment.ts:building": KEYED,
  "worker/warm.ts:locks": KEYED,
  "../web/src/lib/links.ts:owners": SETUP,
  "access.ts:commands": TABLE,
  "agents/call.ts:units": ALS,
  "agents/call.ts:allocation": TEST,
  "agents/runs.ts:starts": PROCESS,
  "agents/runs.ts:ends": PROCESS,
  "autoci/index.ts:commands": TABLE,
  "build/worker-update.ts:sshAdmin": TABLE,
  "build/workspace-pods.ts:buildReseeds": KEYED,
  "build/workspace-pods.ts:podSecurity": TABLE,
  "build/workspace-tool-specs.ts:id": TABLE,
  "commands/read.ts:routerJevBodies": TABLE,
  "data/control/settings.ts:pass": ALS,
  "data/jobs/park.ts:wakeKey": TABLE,
  "data/views/snapshot.ts:keep": PROCESS,
  "db/postgres.ts:lockTurns": PROCESS,
  "db/sql.ts:sql": TABLE,
  "deps/cargo.ts:cargoReader": TABLE,
  "discord/store.ts:mentionLimits": PROCESS,
  "dupes/compare.ts:commands": TABLE,
  "dupes/index.ts:commands": TABLE,
  "embed/index.ts:commands": TABLE,
  "item/contract.ts:refs": TABLE,
  "item/facts.ts:shared": TABLE,
  "item/pass-reads.ts:scope": ALS,
  "item/step-stats.ts:current": ALS,
  "itemtools/index.ts:commands": TABLE,
  "mainci/index.ts:commands": TABLE,
  "merge/adapter.ts:mergeAdapter": TABLE,
  "merge/check.ts:commands": TABLE,
  "merge/train/culprit.ts:modelCulpritCalls": TABLE,
  "mirror.ts:commands": TABLE,
  "optional-checks.ts:commands": TABLE,
  "priority/index.ts:commands": TABLE,
  "rank/index.ts:commands": TABLE,
  "reference.ts:commands": TABLE,
  "repos.ts:commands": TABLE,
  "runner/autopilot.ts:passScope": ALS,
  "runner/job-scope.ts:als": ALS,
  "runner/park.ts:scopes": ALS,
  "sandbox/workspace.ts:cache": CACHE,
  "sandbox/workspace.ts:commands": TABLE,
  "task/gate.ts:gateDeps": TABLE,
  "task/kinds/autorepin.ts:repinDeps": TABLE,
  "task/takeover.ts:takeoverDeps": TABLE,
  "task/kinds/ci-fix.ts:ciFixKind": TABLE,
  "task/kinds/conflict.ts:conflictKind": TABLE,
  "task/kinds/do.ts:doKind": TABLE,
  "task/kinds/fix.ts:fixKind": TABLE,
  "task/kinds/implement.ts:implementKind": TABLE,
  "task/kinds/plan.ts:planKind": TABLE,
  "task/kinds/review.ts:reviewKind": TABLE,
  "task/kinds/update.ts:updateKind": TABLE,
  "task/review/classify.ts:modelBlockingJudge": TABLE,
  "task/review/context.ts:reviewContextDeps": TABLE,
  "task/review/lint.ts:reviewLintDeps": TABLE,
  "task/review/steer.ts:steerReviewDeps": TABLE,
  "task/session.ts:inputDeps": TABLE,
  "task/session.ts:sessionDeps": TABLE,
  "task/workspace.ts:workspaceDeps": TABLE,
  "whitelist.ts:commands": TABLE,
  "worker/node.ts:refused": SCRIPT,
  "worker/node.ts:out": SCRIPT,
};

/** The src files reachable from `entries` by static and literal dynamic imports (type-only imports left out). */
function reachable(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.map((e) => resolve(ROOT, e));
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f) || !existsSync(f)) continue;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    const specs = [
      ...[...text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)"/gm)].map((m) => m[1]!),
      ...[...text.matchAll(/^\s*import\s+"([^"]+)"/gm)].map((m) => m[1]!),
      ...[...text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]!),
    ];
    for (const s of specs) if (s.startsWith(".") && s.endsWith(".ts")) queue.push(resolve(dirname(f), s));
  }
  return seen;
}

/** The names a top-level `let`/`var` declares: identifiers at bracket depth 0 that start the statement or follow a comma. */
function declared(rest: string): string[] {
  const names: string[] = [];
  let depth = 0, expect = true;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if ("([{<".includes(ch)) depth++;
    else if (")]}".includes(ch) || (ch === ">" && rest[i - 1] !== "=")) depth--;
    else if (ch === "," && depth === 0) expect = true;
    else if (ch === ";" && depth === 0) break;
    else if (expect && /[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(rest.slice(i))!;
      names.push(m[0]);
      i += m[0].length - 1;
      expect = false;
    } else if (!/\s/.test(ch)) expect = false;
  }
  return names;
}

/** `file:name` of each module-level mutable binding of the reachable files. */
function mutableGlobals(): string[] {
  const out: string[] = [];
  for (const f of [...reachable(ENTRIES)].sort()) {
    const rel = relative(resolve(ROOT, "src"), f);
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const v = /^(?:export )?(?:let|var) (.*)$/.exec(line);
      if (v) for (const n of declared(v[1]!)) out.push(`${rel}:${n}`);
      const c = /^(?:export )?const ([A-Za-z_$][\w$]*)\s*(:[^=]+)?=\s*(?:\{|\[|new [A-Za-z_$][\w$.]*\b)/.exec(line);
      if (c && !/^[A-Z][A-Z0-9_]*$/.test(c[1]!) && !/Readonly/.test(c[2] ?? "")) out.push(`${rel}:${c[1]}`);
    }
  }
  return out;
}

test("every module-level mutable binding a pooled job reaches is per job or listed with why sharing it is safe", () => {
  const found = mutableGlobals();
  assert.ok(found.length > 50, "the scan finds the bindings it is meant to");
  assert.deepEqual(found.filter((g) => !(g in ALLOWED)), [], "unlisted: move it into the job's scope (src/runner/job-scope.ts scoped) or list it with its reason");
  assert.deepEqual(Object.keys(ALLOWED).filter((g) => !found.includes(g)), [], "listed but no longer found: remove it");
});

test("the scan reads each name a declaration list declares", () => {
  assert.deepEqual(declared("a: Map<string, number> = new Map(), b = 0;"), ["a", "b"]);
  assert.deepEqual(declared("held: { at: number; v: string } | null = null;"), ["held"]);
  assert.deepEqual(declared("f: (() => number) | null = null, g = 1;"), ["f", "g"]);
});
