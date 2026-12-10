// Who broke a red car: the no-model blame trace first (merge/batch-blame.ts), then one queued model call (merge.culprit) over the red
// car and the cars stacked on it that failed too. The call is recorded on the red car (culprit_call) and looked at once per pass until
// it ends, so nothing else in the repo waits behind it, and it never holds the repo's merge lease. The model may also judge the failure
// a flake. Every attribution goes to merge_ejections with its outcome (failure.ts), so each source's accuracy is known.
//
// The logs, titles and diffs are the PRs' own text: the prompt frames them as data, and only the suspects' numbers and confidences
// leave the reply for the car's summary, the ejection rows and the item; the model's one-line reasons go to the job log only.
import { callQueue } from "../../agents/call.ts";
import { finishCallRun } from "../../agents/runs.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { ensurePrompts } from "../../data/prompts/index.ts";
import * as runners from "../../data/runners/index.ts";
import type { Db } from "../../db/index.ts";
import { failureLocations } from "../../core/failure-locations.ts";
import { claudeArgs, claudeParts, claudePromptOf, withoutTaskBudget } from "../../prompts/index.ts";
import { peekCall } from "../../remote/calls.ts";
import { callLevel } from "../../remote/level.ts";
import { tierOfModel } from "../../remote/mode.ts";
import type { CiFailure } from "../../task/ci-logs.ts";
import type { BatchGit } from "../batch-git.ts";
import { MAX_LOCATIONS, MAX_SUSPECTS, suspects } from "../batch-blame.ts";
import { parseCulpritReply, sureFlake, sureSuspects, type CulpritAnswer, type CulpritAsk, type CulpritCheck, type CulpritPr } from "./culprit-ask.ts";
import type { Car, Culprit } from "./types.ts";

export const CULPRIT_PROMPT = "merge.culprit";

/** Where a queued read stands: `waiting` while queued or running; `done` with its answer (null when the reply did not parse); `failed`. */
export type CulpritRead = { state: "waiting" } | { state: "done"; answer: CulpritAnswer | null } | { state: "failed"; error: string };

/**
 * Queues a read and looks at it; tests replace them. `asked` gives the PRs the call was asked about (the red car's and those of the
 * failed cars above it when it was asked), or null when that is not known (the call's row is gone).
 */
export type CulpritCalls = {
  ask: (db: Db, ask: CulpritAsk) => Promise<number>;
  read: (db: Db, callId: number, members: readonly number[]) => Promise<CulpritRead>;
  asked?: (db: Db, callId: number) => Promise<number[] | null>;
};

/** The call is queued for the item core's merge step, not for the job that queues it: the job ends with its pass and the call outlives it. */
async function queueCulprit(db: Db, ask: CulpritAsk): Promise<number> {
  await ensurePrompts(db);
  const p = claudePromptOf(CULPRIT_PROMPT);
  const model = p.models[0]!;
  const parts = claudeParts(CULPRIT_PROMPT, [ask], false, true);
  const items = ask.prs.map((x) => ({ repo: ask.repo, number: x.number }));
  const tier = tierOfModel(model);
  const args = claudeArgs(CULPRIT_PROMPT, model, false, undefined, parts.system);
  return await runners.enqueueCall(db, {
    promptId: CULPRIT_PROMPT, promptVersion: parts.version, tier, effort: p.effort, askedModel: model, items, level: await callLevel(db, items[0]!),
    maxAttempts: p.limits.attempts, job: { jobId: null, step: "merge", stage: 6, cls: callQueue(CULPRIT_PROMPT).cls, repo: ask.repo },
    bundle: {
      promptId: CULPRIT_PROMPT, promptVersion: parts.version, tier, effort: p.effort, timeoutSeconds: p.limits.timeoutSeconds, maxTurns: null,
      stdin: parts.stdin, system: parts.system, mounts: [], mcpServers: [], keepSession: false,
      hints: { claude: { args: withoutTaskBudget(args) } },
    },
  });
}

export const modelCulpritCalls: CulpritCalls = {
  ask: queueCulprit,
  read: async (db, id, members) => {
    const o = await peekCall(db, id);
    if (o.state === "waiting") return o;
    if (o.state === "unclaimed") return { state: "failed", error: "the call was not taken" };
    await finishCallRun(db, o);
    if (o.state === "failed") return { state: "failed", error: o.error };
    return { state: "done", answer: parseCulpritReply(o.text, members) ?? null };
  },
  // queueCulprit records the asked PRs as the call's items.
  asked: async (db, id) => {
    const items = (await runners.loadCalls(db, [id])).get(id)?.items;
    return items?.length ? items.map((i) => i.number) : null;
  },
};

/** The log tails of a failure as one text, for the trace. */
const tailsOf = (f: CiFailure): string => f.checks.flatMap((c) => c.steps.map((s) => s.tail)).join("\n");

/**
 * The PRs the failure's locations trace to in red car `car` (no model): a blamed line in exactly one member's commits, or a located
 * file only one member changed. None when the trace names none, all of the members of a car of several, or more than MAX_SUSPECTS:
 * a trace that broad is no trace. The one PR of a car of one is named when a location traces to it.
 */
export async function traceCulprits(git: BatchGit, car: Car, failure: CiFailure): Promise<Culprit[]> {
  const found = await suspects(git, { base_sha: car.base, commit_sha: car.tip }, car.members.map((m) => ({ number: m.number, head_oid: m.head })), failureLocations(tailsOf(failure), MAX_LOCATIONS));
  if (!found.size || (car.members.length > 1 && found.size >= car.members.length) || found.size > MAX_SUSPECTS) return [];
  return car.members.filter((m) => found.has(m.number)).map((m) => ({ number: m.number, head: m.head, car: car.id, source: "trace" as const, reason: found.get(m.number)! }));
}

const filesOf = (diff: string): string[] => [...new Set([...diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((m) => m[2]!))];

/**
 * The read's input for red car `car` and the cars stacked above it that failed too (`above`, bottom first), or null when the red car's
 * failure has no log to read (only check names): the read would have nothing to compare. `failures` holds each car's failure by id; a
 * car above with none adds its PRs and no checks. Each PR's diff is its change against its own car's base (`base...head`); one git
 * cannot give is sent empty.
 */
export async function culpritAsk(db: Db, git: BatchGit, car: Car, above: readonly Car[], failures: ReadonlyMap<number, CiFailure>): Promise<CulpritAsk | null> {
  const cars = [car, ...above];
  const checks: CulpritCheck[] = cars.flatMap((c, i) => (failures.get(c.id)?.checks ?? [])
    .filter((x) => x.steps.some((s) => s.tail.trim()))
    .map((x) => ({ car: i + 1, name: x.name, steps: x.steps.map((s) => ({ job: s.job, step: s.step, tail: s.tail })) })));
  if (!checks.some((c) => c.car === 1)) return null;
  const all = cars.flatMap((c) => c.members.map((m) => ({ repo: c.repo, number: m.number })));
  const items = await loadItems(db, all, "card");
  const prs: CulpritPr[] = [];
  for (const [i, c] of cars.entries()) {
    for (const m of c.members) {
      const r = await git.git(["diff", "--no-renames", `${c.base}...${m.head}`]);
      const diff = r.code === 0 ? r.stdout : "";
      prs.push({ number: m.number, car: i + 1, title: items.get(refKey(c.repo, m.number))?.title ?? "", files: filesOf(diff), diff });
    }
  }
  return { ref: `${car.repo}#${prs.map((p) => p.number).join("+")}`, repo: car.repo, checks, prs };
}

/**
 * What an ended read over `asked` (the PRs the call was asked about) says about red car `cars[0]` (the current cars of the read,
 * bottom first): the sure culprits found in those cars, when at least one is in the red car itself; else `flake` when it judges a
 * flake surely; else `none`. A sure suspect only in a car above explains nothing of the red car, so it waits for that car's own turn;
 * so does one now in none of the cars (a car the read was asked over that was packed below the red car when it moved to the top).
 */
export function culpritsOf(read: Exclude<CulpritRead, { state: "waiting" }>, asked: readonly number[], cars: readonly Car[], log: (line: string) => void = () => {}): Culprit[] | "flake" | "none" {
  const branch = cars[0]!.branch;
  if (read.state === "failed") { log(`  ${branch}: the model read of the failure ended without an answer (${read.error.slice(0, 160)})`); return "none"; }
  if (!read.answer) { log(`  ${branch}: the model read of the failure gave no readable answer`); return "none"; }
  const sure = sureSuspects(read.answer, asked);
  const named = read.answer.suspects.map((s) => `#${s.number} (${Math.round(s.confidence * 100)}%: ${s.why})`).join("; ");
  const flake = read.answer.flake ? `flake ${Math.round(read.answer.flake.confidence * 100)}%: ${read.answer.flake.why}` : "no flake verdict";
  log(`  ${branch}: the model read of the failure names ${named || "no PR"}; ${flake}`);
  const red = new Set(cars[0]!.members.map((m) => m.number));
  if (sure.some((s) => red.has(s.number))) {
    return sure.flatMap((s): Culprit[] => {
      const c = cars.find((x) => x.members.some((m) => m.number === s.number));
      if (!c) { log(`  ${branch}: #${s.number} is named surely, but it is in another car now; it is left to that car's own turn`); return []; }
      const m = c.members.find((x) => x.number === s.number)!;
      return [{ number: s.number, head: m.head, car: c.id, source: "model", reason: `a model read of the failure and the diffs names it, ${Math.round(s.confidence * 100)}% sure` }];
    });
  }
  return sureFlake(read.answer, asked) ? "flake" : "none";
}
