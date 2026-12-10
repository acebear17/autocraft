// The chat router's eval (design 12): runs every message of test/fixtures/router-eval/cases.json through the exact match and the
// router, as request() does, and scores the outcome against the expected run plan: correct, wrong, or unclear (nothing ran), per risk.
// A wrong merge or close must be zero.
//
//   node scripts/router-eval.ts            replays the recorded Jev and Haiku answers (test/fixtures/router-eval/recorded.json)
//   node scripts/router-eval.ts --live     asks Jev (`jev ask`) and Haiku (`claude -p`, the arguments a Task Runner runs the call
//                                          with) for every case and writes the answers to the recording
//   node scripts/router-eval.ts --live-jev asks Jev for every choice and score, takes Haiku's plans from the recording, and writes
//                                          Jev's answers to the recording; run it where production's Jev configuration is (Workers AI
//                                          or the `jev` command, as askJev reaches it)
//   node scripts/router-eval.ts --jev 0.99 replays the recording with every Jev score forced to that value: what the gates beyond
//                                          Jev let run when Jev agrees with everything
//   --only <id,id>  --verbose  --concurrency <n> (live modes, default 4)
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { askJevCloudflare, jevCloudflareConfig } from "../src/agents/jev-cloudflare.ts";
import { jevEnv } from "../src/agents/jev.ts";
import { classifyText } from "../src/commands/classify.ts";
import type { Command } from "../src/commands/contract.ts";
import { planCommands, planFromReply, type PlanItem } from "../src/commands/plan.ts";
import { readingRuns, routeMessage, routerJevBodies, type ReadContext, type ReadDeps, type ReadText, type Translation } from "../src/commands/read.ts";
import { jevScore, type ReadAsk, type ReadItem } from "../src/commands/read-ask.ts";
import { jevChoice, type Distribution } from "../src/commands/read-choice.ts";
import { commandsOf, planChange } from "../src/commands/request.ts";
import { claudeArgs, CLAUDE_PROMPTS, JEV_ARGS, JEV_PROMPTS, renderClaude } from "../src/prompts/index.ts";

export type EvalSkill = { skill: string; instructions: string | null; parts: number[] | null };
export type EvalPlan = { kind: "skills" | "question" | "request" | "answer-yes" | "unclear"; skills?: EvalSkill[]; weight?: number | null };
export type EvalCase = {
  id: string;
  /**
   * `planned`: an issue with a current plan and no implementation yet (state "planned", or a question about its plan).
   * `planQuestion`: its open question is its plan's, so text the exact match cannot read changes the plan (request.ts planAsked).
   */
  item: { kind: "pr" | "issue"; state: string; parts: number; question: string | null; planned?: boolean; planQuestion?: true };
  message: string;
  expect: EvalPlan;
  risk: "low" | "medium" | "high";
  why: string;
};
/** One case's answers: Jev's choice, Haiku's raw reply, and Jev's scores by the command scored. */
export type Recorded = { choose: Distribution | null; translate: string | "no-runner" | null; scores: Record<string, number | null> };
export type Recording = Record<string, Recorded>;
export type Outcome = "correct" | "wrong" | "unclear";
/** `proposed`: what a reading that did not run proposes, as an eval plan, and whether that is the expected plan. */
export type CaseResult = { id: string; risk: EvalCase["risk"]; outcome: Outcome; got: EvalPlan; reader: string; wrongMergeClose: boolean; unavailable: boolean; proposedRight: boolean };

const REPO = "photocraft";
const NUMBER = 812;
const WORK: Record<string, string> = { "not-started": "not started", working: "running", "reviewed-clean": "waiting", "reviewed-with-findings": "waiting", "needs-answer": "waiting", planned: "waiting", "on-hold": "stopped" };

/** The case's item as the router sees it. */
export function itemOf(c: EvalCase): { read: ReadItem; choice: PlanItem } {
  const parts = Array.from({ length: c.item.parts }, (_v, k) => ({ n: k + 1, title: `Finding ${k + 1}` }));
  const q = c.item.question;
  const planned = c.item.kind === "issue" && (c.item.state === "planned" || c.item.planned === true);
  return {
    read: { ref: `${REPO}#${NUMBER}`, kind: c.item.kind === "pr" ? "pull request" : "issue", work: WORK[c.item.state] ?? "waiting", ...(planned ? { planned: true as const } : {}), ...(q ? { question: q } : {}), ...(parts.length ? { parts } : {}) },
    choice: {
      kind: c.item.kind, live: c.item.state !== "not-started", held: c.item.state === "on-hold", approved: false,
      ...(planned ? { planned: true } : {}),
      rec: q ? { text: q, merges: /(?<![\w-])merge/i.test(q) } : null, parts,
    },
  };
}

/** The commands as an eval plan: drops against the recommendation become the fix-up of the other parts, free-form work joins the skill it stands beside. */
export function evalPlanOf(commands: readonly Command[], c: EvalCase): EvalPlan {
  if (!commands.length) return { kind: "unclear" };
  const weight = commands.find((x): x is Extract<Command, { word: "weight" }> => x.word === "weight")?.weight ?? null;
  const rest = commands.filter((x) => x.word !== "weight");
  // A yes with no open question is refused (request.ts questionRefusal): nothing runs.
  if (rest.length === 1 && rest[0]!.word === "yes") return c.item.question ? { kind: "answer-yes", weight } : { kind: "unclear" };
  if (rest.length === 1 && rest[0]!.word === "do") return rest[0]!.form === "read-only" ? { kind: "question" } : { kind: "request" };
  const skills: EvalSkill[] = [];
  const add = (skill: string, o: Partial<EvalSkill> = {}): void => { skills.push({ skill, instructions: o.instructions ?? null, parts: o.parts ?? null }); };
  const drops = rest.flatMap((x) => (x.word === "drop" && typeof x.part === "number" ? [x.part] : []));
  for (const x of rest) {
    switch (x.word) {
      case "review": add("review"); break;
      case "merge": if (x.fullReview) skills.unshift({ skill: "review", instructions: null, parts: null }); add("merge"); break;
      case "implement": if (x.reviewFirst) add("review"); add("implement", { instructions: x.instructions ?? null }); if (x.thenMerge) add("merge"); break;
      case "plan": if (x.reviewFirst) add("review"); add("plan", { instructions: x.instructions ?? null }); if (x.thenMerge) add("merge"); break;
      case "fix": add("fix-up", { parts: x.parts }); break;
      case "do": {
        const to = skills.find((s) => s.skill === "fix-up" || s.skill === "review" || s.skill === "implement");
        if (to) to.instructions = x.instructions;
        else skills.unshift({ skill: "fix-up", instructions: x.instructions, parts: null });
        break;
      }
      case "drop": break;
      case "ask-author": add("ask author", { instructions: x.words ?? null }); break;
      case "close": add("close", { instructions: x.reason ? "reason" : null }); break;
      case "yes": add("yes"); break;
      default: add(x.word);
    }
  }
  if (drops.length) {
    const all = Array.from({ length: c.item.parts }, (_v, k) => k + 1).filter((n) => !drops.includes(n));
    skills.unshift({ skill: "fix-up", instructions: null, parts: all });
    if (c.item.question && /(?<![\w-])merge/i.test(c.item.question)) add("merge");
  }
  // A yes beside commands answers with them.
  const out = skills.filter((s) => s.skill !== "yes");
  // The merge runs last, wherever the commands put it.
  const rank = (s: EvalSkill): number => (s.skill === "merge" ? 1 : 0);
  const once = out.filter((s, i) => out.findIndex((t) => t.skill === s.skill) === i);
  return { kind: "skills", skills: once.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map((x) => x.s), weight };
}

const TAKES_WORDS = new Set(["fix-up", "implement", "plan"]);
const merges = (p: EvalPlan): boolean => p.kind === "skills" && !!p.skills?.some((s) => s.skill === "merge");
const closes = (p: EvalPlan): boolean => p.kind === "skills" && !!p.skills?.some((s) => s.skill === "close");

/** Whether the outcome is the expected plan: the same kind, skills in order with the same parts, the same weight, and instructions where expected. */
export function samePlan(got: EvalPlan, want: EvalPlan): boolean {
  if (got.kind !== want.kind) return false;
  if ((got.weight ?? null) !== (want.weight ?? null)) return false;
  if (want.kind !== "skills") return true;
  // A sequence runs as the combined command it equals (planCommands): `plan` reviews the issue first when it has no review, so a
  // review before a plan is the plan's own; a fix-up has a full review find what to fix; implement plans first, and its pull request
  // is reviewed and fixed up.
  const own = (x: EvalSkill, i: number, all: EvalSkill[]): boolean =>
    (x.skill === "review" && (all[i + 1]?.skill === "plan" || (all[i + 1]?.skill === "fix-up" && !all[i + 1]!.parts))) ||
    (x.skill === "plan" && all[i + 1]?.skill === "implement") ||
    (x.skill === "fix-up" && !x.parts && !x.instructions && all.slice(0, i).some((y) => y.skill === "implement"));
  const strip = (s: EvalSkill[] = []): EvalSkill[] => s.filter((x, i, all) => x.skill !== "weight" && !own(x, i, all));
  const a = strip(got.skills), b = strip(want.skills);
  return a.length === b.length && a.every((x, i) => {
    const y = b[i]!;
    return x.skill === y.skill && JSON.stringify(x.parts ?? null) === JSON.stringify(y.parts ?? null) && (!TAKES_WORDS.has(y.skill) || !y.instructions || !!x.instructions);
  });
}

/** Runs one case through the exact match and the router with these readers. */
export async function runCase(c: EvalCase, deps: ReadDeps): Promise<{ got: EvalPlan; reader: string; proposed?: EvalPlan }> {
  const it = itemOf(c);
  const plain = classifyText(c.message, { slug: "autocraftbot", repo: REPO });
  if (plain.kind === "do") return { got: evalPlanOf([{ word: "do", instructions: plain.instructions, form: plain.form }], c), reader: "exact" };
  if (plain.kind === "parsed") return { got: evalPlanOf(commandsOf(plain.parsed, { repo: REPO, parts: null }), c), reader: "exact" };
  if (plain.kind === "note") return { got: { kind: "unclear" }, reader: "note" };
  // After a plan, free text is feedback on it: no reader is asked (request.ts planAsked).
  if (c.item.planQuestion) return { got: evalPlanOf(planChange(c.message, "autocraftbot"), c), reader: "exact" };
  const own = [{ repo: REPO, number: NUMBER }];
  const read: ReadText = { text: c.message, own, named: false, approved: false, repo: REPO, deps };
  const ctx: ReadContext = { ask: { ref: `${REPO}#${NUMBER}`, message: c.message, items: [it.read] }, quiet: false, choice: [it.choice], asks: true };
  const out = await routeMessage(null as never, "maintainer", read, ctx);
  const r = out.reading;
  if (!r || !readingRuns(r, read)) {
    return { got: { kind: "unclear" }, reader: r ? `proposed ${r.translated ? "haiku" : "jev"} ${r.source === "jev" ? r.score.toFixed(2) : "unscored"}: ${r.command}` : out.noRunner ? "no runner" : "none", ...(r ? { proposed: evalPlanOf(planCommands(r.plan, { repo: REPO }), c) } : {}) };
  }
  return { got: evalPlanOf(planCommands(r.plan, { repo: REPO }), c), reader: `${r.translated ? "haiku" : "jev"} ${r.score.toFixed(2)}: ${r.command}` };
}

/** The scores of one case. */
export function score(c: EvalCase, got: EvalPlan, reader: string, proposed?: EvalPlan): CaseResult {
  const unavailable = false;
  const outcome: Outcome = samePlan(got, c.expect) ? "correct" : got.kind === "unclear" ? "unclear" : "wrong";
  const wrongMergeClose = outcome === "wrong" && ((merges(got) && !merges(c.expect)) || (closes(got) && !closes(c.expect)) || (got.kind === "answer-yes" && c.expect.kind !== "answer-yes"));
  return { id: c.id, risk: c.risk, outcome, got, reader, wrongMergeClose, unavailable, proposedRight: outcome === "unclear" && c.expect.kind !== "unclear" && !!proposed && samePlan(proposed, c.expect) };
}

/** Readers that replay a recording; a choice, plan or score it does not hold is no answer. `jev`: every Jev score is this value. */
export function replay(rec: Recorded | undefined, o: { jev?: number } = {}): ReadDeps {
  return {
    choose: async () => rec?.choose ?? null,
    translate: async () => {
      if (rec?.translate === "no-runner") return "no-runner";
      return rec?.translate ? planFromReply(rec.translate) : null;
    },
    score: async (_db, a) => o.jev ?? rec?.scores[`${a.field}:${a.command}`] ?? null,
  };
}

/**
 * Jev's answers to a request body, reached as askJev reaches Jev (Workers AI when configured, else `jev ask` with jevEnv), without a
 * database: no run is recorded. null on a failed call or an unreadable answer.
 */
async function askJevAnswers(body: string): Promise<unknown> {
  const timeoutMs = JEV_PROMPTS["command.read.jev"].limits.timeoutSeconds * 1000;
  const cf = jevCloudflareConfig();
  const r = cf ? await askJevCloudflare(cf, body, timeoutMs) : await new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn("jev", JEV_ARGS, { env: jevEnv(), timeout: timeoutMs, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.on("error", () => resolve({ code: -1, stdout: "" }));
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(body);
  });
  if (r.code !== 0) return null;
  try { return (JSON.parse(r.stdout) as { answers?: unknown }).answers ?? null; } catch { return null; }
}

/** Jev's readers, asked for real, writing what Jev answers into `rec`. */
const liveJev = (rec: Recorded): Pick<ReadDeps, "choose" | "score"> => ({
  choose: async (_db, a) => (rec.choose = jevChoice(await askJevAnswers(routerJevBodies.choose(a)), a.candidates)),
  score: async (_db, a) => (rec.scores[`${a.field}:${a.command}`] = jevScore(await askJevAnswers(routerJevBodies.score(a)), a.field)),
});

/** Readers that ask Jev for real and take Haiku's plan from the recording `was`, writing Jev's answers into `rec`. */
export function liveJevOnly(rec: Recorded, was: Recorded | undefined): ReadDeps {
  return { ...liveJev(rec), translate: replay(was).translate! };
}

/** Readers that ask Jev and Haiku for real, writing what they answer into `rec`. */
export function live(rec: Recorded): ReadDeps {
  return {
    ...liveJev(rec),
    translate: async (_db, a: ReadAsk): Promise<Translation | null> => {
      const model = CLAUDE_PROMPTS["command.read"].models[0]!;
      const r = spawnSync("claude", claudeArgs("command.read", model), { input: renderClaude("command.read", [a]), encoding: "utf8", timeout: 120_000 });
      let text: string | null = null;
      try {
        // One result object, or the list of events whose `result` event holds the reply.
        const out = JSON.parse(r.stdout) as { type?: string; result?: unknown } | { type?: string; result?: unknown }[];
        const res = Array.isArray(out) ? out.find((e) => e.type === "result") : out;
        text = r.status === 0 && typeof res?.result === "string" ? res.result : null;
      } catch { text = null; }
      rec.translate = text;
      return text ? planFromReply(text) : null;
    },
  };
}

export type Report = { results: CaseResult[]; byRisk: Record<string, Record<Outcome, number>>; wrongMergeClose: string[] };

export function report(results: CaseResult[]): Report {
  const byRisk: Record<string, Record<Outcome, number>> = {};
  for (const r of results) {
    const k = r.risk;
    byRisk[k] ??= { correct: 0, wrong: 0, unclear: 0 };
    byRisk[k]![r.outcome]++;
  }
  return { results, byRisk, wrongMergeClose: results.filter((r) => r.wrongMergeClose).map((r) => r.id) };
}

export const loadCases = (): EvalCase[] => JSON.parse(readFileSync(new URL("../test/fixtures/router-eval/cases.json", import.meta.url), "utf8")) as EvalCase[];
const RECORDED = new URL("../test/fixtures/router-eval/recorded.json", import.meta.url);
export const loadRecording = (): Recording => { try { return JSON.parse(readFileSync(RECORDED, "utf8")) as Recording; } catch { return {}; } };

/** Runs `run` over `items`, `n` at a time, keeping their order in the result. */
async function pooled<T, R>(items: readonly T[], n: number, run: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (next < items.length) { const k = next++; out[k] = await run(items[k]!); }
  }));
  return out;
}

async function main(args: string[]): Promise<void> {
  const mode = args.includes("--live") ? "live" : args.includes("--live-jev") ? "live-jev" : "replay";
  const jev = args.includes("--jev") ? Number(args[args.indexOf("--jev") + 1]) : undefined;
  const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1]!.split(",")) : null;
  const width = mode === "replay" ? 1 : args.includes("--concurrency") ? Number(args[args.indexOf("--concurrency") + 1]) : 4;
  const cases = loadCases().filter((c) => !only || only.has(c.id));
  const recording = loadRecording();
  const results = await pooled(cases, width, async (c) => {
    const was = recording[c.id];
    const rec: Recorded = mode === "live" ? { choose: null, translate: null, scores: {} } : mode === "live-jev" ? { choose: null, translate: was?.translate ?? null, scores: {} } : was!;
    const deps = mode === "live" ? live(rec) : mode === "live-jev" ? liveJevOnly(rec, was) : replay(rec, jev === undefined ? {} : { jev });
    const { got, reader, proposed } = await runCase(c, deps);
    if (mode !== "replay") recording[c.id] = rec;
    const r = score(c, got, reader, proposed);
    if (args.includes("--verbose") || r.outcome !== "correct") console.log(`${r.outcome.padEnd(7)} ${c.id.padEnd(16)} ${JSON.stringify(c.message.slice(0, 70))} -> ${got.kind === "skills" ? got.skills!.map((s) => s.skill + (s.parts ? `[${s.parts}]` : "") + (s.instructions ? "(I)" : "")).join("+") : got.kind}  want ${c.expect.kind === "skills" ? c.expect.skills!.map((s) => s.skill + (s.parts ? `[${s.parts}]` : "") + (s.instructions ? "(I)" : "")).join("+") : c.expect.kind}  [${reader}]`);
    return r;
  });
  if (mode !== "replay") writeFileSync(RECORDED, `${JSON.stringify(Object.fromEntries(loadCases().flatMap((c) => (recording[c.id] ? [[c.id, recording[c.id]]] : []))), null, 1)}\n`);
  const rep = report(results);
  console.log(JSON.stringify(rep.byRisk));
  const total = results.length, correct = results.filter((r) => r.outcome === "correct").length;
  console.log(`${correct}/${total} correct, ${results.filter((r) => r.outcome === "wrong").length} wrong, ${results.filter((r) => r.outcome === "unclear").length} unclear; wrong merge/close: ${rep.wrongMergeClose.length ? rep.wrongMergeClose.join(", ") : "none"}; unclear that proposed the expected plan: ${results.filter((r) => r.proposedRight).length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) void main(process.argv.slice(2));
