// Classes the blocking findings a post-merge review reported without a class, so the merged PR's follow-ups get the right
// treatment (src/effects/followups.ts): a classed one's follow-up issue is implemented at once and names a security or
// data-loss class. Jev reads the finding's text first; where Jev is unsure or unavailable, Haiku does, on the Task Runner of
// the person who approved the merged PR, else any runner. Runs at the end of the review's run, before the reducer reads its
// result. A finding neither could class (both read it and gave no class, or one could not read it: an outage, a busy runner
// pool, a failed call) stays blocking with no class and is filed as a plain follow-up issue.
import { NoTakerError, WaitLimitError } from "../../agents/call.ts";
import { NO_VALID_ANSWER, runModelStep, type ClaudeStep, type JevStep } from "../../agents/step.ts";
import { loadItems, refKey } from "../../data/mirror/index.ts";
import { loadItemRow } from "../../data/item/index.ts";
import type { Db } from "../../db/index.ts";
import { AUTO_RULE } from "../../item/contract.ts";
import { POOL_ROOM_WAIT_MS } from "../../stages/registry.ts";
import { jevRequestOf } from "../../prompts/index.ts";
import type { Finding, FindingClass, RunEnd, Task } from "../contract.ts";
import { blockingState, jevBlocking, parseBlockingReply, type BlockingAsk, type BlockingRead } from "./blocking-ask.ts";

/** How long the Haiku call waits for a Task Runner to take it. */
const TAKE_WAIT_MS = 15_000;

/**
 * What one reader gave: a class (null: it does not block), `unsure` when it read the finding and gave no usable class, or
 * `unread` when it could not read it (unavailable, no Task Runner took the call, the call failed).
 */
export type Reading<T> = T | "unsure" | "unread";

/** The two readings; tests replace them. */
export type BlockingJudge = {
  jev: (db: Db, a: BlockingAsk) => Promise<Reading<FindingClass | null>>;
  haiku: (db: Db, a: BlockingAsk, forLogin: string | null) => Promise<Reading<BlockingRead>>;
};

const JEV_STEP: JevStep<BlockingAsk, FindingClass | null> = {
  provider: "jev", id: "postmerge.blocking.jev",
  request: (a) => ({ item: { ref: `${a.repo}#${a.number}` }, body: JSON.stringify({ ...jevRequestOf("postmerge.blocking.jev"), state: blockingState(a) }) }),
  parse: (answers, _a, ctx) => {
    const c = ctx.code === 0 ? jevBlocking(answers) : undefined;
    return c === undefined ? null : { value: c };
  },
};
const HAIKU_STEP: ClaudeStep<BlockingAsk, BlockingRead> = {
  provider: "claude", id: "postmerge.blocking.haiku",
  toPrompt: (a) => [a],
  parse: async (text) => {
    const b = parseBlockingReply(text);
    return b ? { value: b } : null;
  },
};

const missed = (error: string): "unsure" | "unread" => (error === NO_VALID_ANSWER ? "unsure" : "unread");

export const modelBlockingJudge: BlockingJudge = {
  jev: async (db, a) => {
    const r = await runModelStep(db, JEV_STEP, a);
    return r.ok ? r.value : missed(r.error);
  },
  haiku: async (db, a, forLogin) => {
    // One call: a shared Task Runner first, the approver's own when none has room (NewCall.fallbackLogin), which may take a shared
    // runner's unused room after POOL_ROOM_WAIT_MS, so the wait outlasts it.
    const o = forLogin ? { maxWaitMs: POOL_ROOM_WAIT_MS + TAKE_WAIT_MS, fallbackLogin: forLogin } : { maxWaitMs: TAKE_WAIT_MS };
    const r = await runModelStep(db, HAIKU_STEP, a, o).catch((e: unknown) => {
      if (e instanceof NoTakerError || e instanceof WaitLimitError) return null;
      throw e;
    });
    if (r?.ok) return r.value;
    return r && missed(r.error) === "unsure" ? "unsure" : "unread";
  },
};

const errorText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);

/**
 * The finding with the class read (null: it does not block after all). One neither reader could class stays as it was, so it
 * is filed as a plain follow-up.
 */
async function classed(db: Db, f: Finding, ask: BlockingAsk, forLogin: string | null, judge: BlockingJudge): Promise<Finding> {
  const apply = (read: BlockingRead): Finding => (read.class === null ? { ...f, blocking: false } : { ...f, class: read.class, ...(read.why && { why: read.why }) });
  try {
    const c = await judge.jev(db, ask);
    if (c !== "unsure" && c !== "unread") return apply({ class: c, why: "Classed by Jev from the review's text." });
    const h = await judge.haiku(db, ask, forLogin);
    if (h !== "unsure" && h !== "unread") return apply(h);
    if (c === "unsure" && h === "unsure") return f;
    console.error(`post-merge: a finding of ${ask.repo}#${ask.number} could not be read for its class (Jev ${c}, Haiku ${h}); filed as a plain follow-up`);
  } catch (e) {
    console.error(`post-merge: classing a finding of ${ask.repo}#${ask.number} failed: ${errorText(e)}; filed as a plain follow-up`);
  }
  return f;
}

/**
 * A post-merge review's end with every blocking finding that has no class classed where Jev or Haiku could. Any other end,
 * and one with nothing to class, is returned as it is.
 */
export async function classifyPostMerge(db: Db, task: Task, end: RunEnd, judge: BlockingJudge = modelBlockingJudge): Promise<RunEnd> {
  if (task.scope !== "post-merge" || end.end !== "outcome" || end.outcome !== "replied") return end;
  const findings = end.result.findings ?? [];
  if (!findings.some((f) => f.blocking && !f.class)) return end;
  const item = task.item;
  const [pr, row] = await Promise.all([loadItems(db, [item], "card").then((m) => m.get(refKey(item.repo, item.number))), loadItemRow(db, item)]);
  const approver = row?.approved && row.approved.login !== AUTO_RULE ? row.approved.login : null;
  const out = await Promise.all(findings.map((f) => (f.blocking && !f.class
    ? classed(db, f, { repo: item.repo, number: item.number, pr_title: pr?.title ?? "", title: f.title, body: f.detail, file: f.file ?? null }, approver, judge)
    : Promise.resolve(f))));
  return { ...end, result: { ...end.result, findings: out } };
}
