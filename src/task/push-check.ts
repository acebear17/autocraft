// The gate's push check (design 3.2 step 5): one read-only model call, prompt task.push-check, judges the change against the
// task's scope sentence and passes or names what is outside the scope or blocking. It runs on the Task Runner that runs the
// task's session (the run's runner, which the item core's routing chose), in a call of its own with no tools.
import type { Db } from "../db/index.ts";
import { GIVEN_BACK, NO_ROOM, type GateInput, type GateProblem, type Task } from "./contract.ts";
import type { PushCheckInput } from "../prompts/tasks.ts";
import { runsOf } from "../data/task/index.ts";
import { loadItems, refKey } from "../data/mirror/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { claudeArgs, claudeParts, claudePromptOf, withoutTaskBudget, type ClaudeInput, type ClaudePromptId } from "../prompts/index.ts";
import { awaitCall, enqueueCall } from "../remote/calls.ts";
import { callLevel } from "../remote/level.ts";
import { tierOfModel } from "../remote/mode.ts";
import { finishCallRun } from "../agents/runs.ts";
import { GivenBackError, NoTakerError, WaitLimitError } from "../agents/call.ts";
import { wholeReplyJson } from "../core/reply-json.ts";
import { InfraError } from "../effects/infra.ts";
import { withdrawIfStopped } from "./stop.ts";
import { giveBackCheck, runLane } from "../runner/core-route.ts";

export const PUSH_CHECK_ID = "task.push-check";
/**
 * The most a push check waits in the call queue for its Task Runner. One whose runner can no longer take it (offline, not ready)
 * goes back sooner, after GIVE_BACK_AFTER_MS (src/runner/core-route.ts giveBackCheck); one whose runner stayed full goes back at this limit.
 */
export const PUSH_CHECK_QUEUE_WAIT_MS = 30 * 60_000;
const DETAIL_CHARS = 1000;

/** The push check's input for a gate pass: the scope sentence, the changed files and their diff. */
export function pushCheckInput(g: GateInput, title: string): PushCheckInput {
  return {
    ref: `${g.task.item.repo}#${g.task.item.number}`, kind: g.task.kind, scope: g.scopeSentence, title,
    files: g.diff.map((f) => ({ path: f.path, status: f.status })),
    diff: g.diff.map((f) => f.patch).join(""),
  };
}

/**
 * The problems a push check's reply names: [] for a pass, null when the reply is no answer (not one object, a pass that is not
 * a boolean, or a refusal that names no problem with a known code and a detail).
 */
export function readPushCheck(text: string): GateProblem[] | null {
  const v = wholeReplyJson(text) as { pass?: unknown; problems?: unknown } | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.pass !== "boolean") return null;
  if (v.pass) return [];
  const problems = (Array.isArray(v.problems) ? v.problems : []).flatMap((x): GateProblem[] => {
    const o = x as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || (o.code !== "out-of-scope" && o.code !== "blocking")) return [];
    const detail = typeof o.detail === "string" ? o.detail.replace(/\s+/g, " ").trim().slice(0, DETAIL_CHARS) : "";
    if (!detail) return [];
    const path = typeof o.path === "string" && o.path.trim() ? o.path.trim() : undefined;
    const line = path && typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined;
    return [{ step: "push-check", code: o.code, detail, ...(path && { path }), ...(line && { line }) }];
  });
  return problems.length ? problems : null;
}

/**
 * Step 5. The call goes to the Task Runner of the task's open run, as the session's turns do (src/runner/core-route.ts runLane): in
 * one of that runner's slots, or in the maintainer's own lane for their own `do` task on their own runner. No runner, a call given
 * back by that runner, no taker in time or a failed call is infra (runner or call), as askTaskRunner says; a reply that is not the
 * verdict is the call's failure too.
 */
export async function pushCheck(input: GateInput, db: Db): Promise<GateProblem[]> {
  const { task } = input;
  const title = (await loadItems(db, [task.item], "text")).get(refKey(task.item.repo, task.item.number))?.title ?? "";
  const { id, text } = await askTaskRunner(db, task, PUSH_CHECK_ID, [pushCheckInput(input, title)], "push check");
  const problems = readPushCheck(text);
  if (problems === null) throw new InfraError("call", `push check call ${id} replied with no verdict`);
  return problems;
}

/**
 * One read-only call of a registered prompt with no tools (the push check's, a review takeover's readings) on the Task Runner of the
 * task's open run, in one of that runner's slots or in the maintainer's own lane for their own `do` task on their own runner: the
 * call's id and its reply text. The wait follows a session turn's give-back rule (src/task/session.ts): a call whose bound runner
 * can no longer take it (offline, not ready, holding or refreshing its login, whether its end is known or not: only an item session's turn is kept for a hold's end, as the no-taker sweep keeps it) is given back after GIVE_BACK_AFTER_MS, and one whose
 * runner stayed full until PUSH_CHECK_QUEUE_WAIT_MS is given back then; both are a runner infra error starting with GIVEN_BACK,
 * which src/task/retry.ts retries at once when it ends the try. No runner, a runner that had room but took nothing within
 * PUSH_CHECK_QUEUE_WAIT_MS, one that became offline or not ready less than GIVE_BACK_AFTER_MS before that limit (both NO_ROOM,
 * naming its state), no taker at all (NO_ROOM) or a failed call is infra (runner or call); `what` names the call in those errors.
 * With `giveBack: false` the call is never given back and waits up to PUSH_CHECK_QUEUE_WAIT_MS whatever its runner's state (NO_ROOM
 * after that): for a reading whose failure does not end the try, such as a review takeover's proof after the session's push.
 */
export async function askTaskRunner<K extends ClaudePromptId>(db: Db, task: Task, promptId: K, input: ClaudeInput[K], what: string, o: { giveBack?: boolean } = {}): Promise<{ id: number; text: string }> {
  const run = (await runsOf(db, task.id)).find((r) => r.endedAt === null && r.runner !== null);
  const login = run?.runner?.login;
  if (!login) throw new InfraError("runner", `task ${task.id} has no open run on a Task Runner for its ${what}`);
  await ensurePrompts(db);
  const p = claudePromptOf(promptId);
  const model = p.models[0]!;
  const items = [{ repo: task.item.repo, number: task.item.number }];
  const parts = claudeParts(promptId, input, false);
  const tier = tierOfModel(model);
  const lane = runLane(task, login);
  const own = lane === "own";
  const giveBack = o.giveBack === false ? undefined : giveBackCheck(db, login, task.item.repo, tier, lane);
  const args = claudeArgs(promptId, model, false, undefined, parts.system);
  let out: Awaited<ReturnType<typeof awaitCall>>, id: number;
  try {
    id = await enqueueCall(db, {
      promptId, promptVersion: parts.version, tier, effort: p.effort, askedModel: model, items, level: await callLevel(db, items[0]!),
      maxAttempts: p.limits.attempts, forLogin: login, boundSlot: !own,
      bundle: {
        promptId, promptVersion: parts.version, tier, effort: p.effort, timeoutSeconds: p.limits.timeoutSeconds, maxTurns: null,
        stdin: parts.stdin, system: parts.system, mounts: [], mcpServers: [], keepSession: false,
        hints: { claude: { args: withoutTaskBudget(args) } },
      },
    });
    // A cancel since the try's last check did not see this call: withdrawn here; the try reads its task and stops.
    if (await withdrawIfStopped(db, task.id, id)) throw new InfraError("call", `task ${task.id} ended; its ${what} call ${id} was withdrawn`);
    out = await awaitCall(db, id, { log: () => {}, maxWaitMs: PUSH_CHECK_QUEUE_WAIT_MS, giveBack });
  } catch (e) {
    if (e instanceof GivenBackError) throw new InfraError("runner", `${GIVEN_BACK} ${e.message}`, { cause: e });
    if (e instanceof NoTakerError || e instanceof WaitLimitError) throw new InfraError("runner", `${NO_ROOM} ${(e as Error).message}`, { cause: e });
    throw e;
  }
  await finishCallRun(db, out);
  if (out.state === "unclaimed") throw new InfraError("runner", `${NO_ROOM} ${what} call ${id} was not taken by the task's Task Runner`);
  if (out.state === "failed") throw new InfraError("call", `${what} call ${id} failed: ${out.error.slice(0, 300)}`);
  return { id, text: out.text };
}
