// The hourly self-evaluation (step `eval`): the detectors over the records, the causes they update, one Opus investigation
// per new or grown cause on a Task Runner with a read-only checkout of the eval repo, then the filing on that repo.
// Nothing here implements a fix: the issues wait for a maintainer's command like any other issue.
import { createHash } from "node:crypto";
import { isHalt, poolRoom } from "../agents/call.ts";
import { runModelStep } from "../agents/step.ts";
import { EVAL_INVESTIGATE } from "../agents/steps.ts";
import { pool } from "../classify/run.ts";
import { CLAUDE_PROMPTS } from "../prompts/index.ts";
import { REPO_PATH } from "../sandbox/command.ts";
import { checkoutForCommit, commitsSince } from "../sandbox/index.ts";
import type { By } from "../github/guard.ts";
import type { Db } from "../db/index.ts";
import { loadEvalCauses, saveEvalCauses, type EvalCause } from "../data/eval/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { investigationsDue, mergeGroup, wantsInvestigation } from "./causes.ts";
import { DETECTOR_RULES, type Detector } from "./detect.ts";
import { defaultSources, detectNow, type MonitorSources } from "./monitor.ts";
import { evalRepo } from "./schedule.ts";
import { loadReleases } from "../runner/core-health.ts";
import { commentDraft, defaultFileDeps, draftCtx, FILE_MAX_ATTEMPTS, filedIssues, filingPlan, issueDraft, runEvalFiling, type FileDeps, type FileSummary } from "./file.ts";
import { actionLine, groomPlan, groomTexts, lastEvidenceOf, runEvalGrooming, type GroomAsk, type GroomSummary } from "./groom.ts";
import { loadScrubber, masker, type Masker, type Scrub } from "./public.ts";
import { EVAL_INPUT_COMMIT_FILES, EVAL_INPUT_COMMITS, EVAL_INPUT_EVIDENCE, type EvalCommit, type EvalFinding, type EvalInput } from "./prompt.ts";

const PROMPT = CLAUDE_PROMPTS["eval.investigate"];

export type EvalParams = { repo: string; by: By; onHandled?: (n: number) => void; stopping?: () => Promise<boolean> };
/** The detectors' sources (health checks, runner waits; src/eval/monitor.ts) and the eval's own. */
export type EvalDeps = MonitorSources & {
  now: () => number;
  /** A read-only checkout of the repo's default branch head (`dir`) and that head's commit, or null. */
  checkout: (db: Db, repo: string) => Promise<{ dir: string; head: string } | null>;
  /** The default branch's commits up to `head` since `sinceIso`, newest first (from the clone the checkout is built from); throws when they cannot be read; absent: not read. */
  commits?: (repo: string, head: string, sinceIso: string) => Promise<EvalCommit[]>;
  /** The investigation call; absent: the real model call. */
  ask?: (input: EvalInput) => Promise<{ value: EvalFinding; model: string } | null>;
  /** The grooming call; absent: the real model call. */
  groom?: GroomAsk;
  file?: FileDeps;
};
export type EvalSummary = { runId: string; groups: number; added: number; investigated: number; defects: number; waiting: number; grooming: GroomSummary | null; filing: FileSummary | null; note: string | null };

/** The deps with the checkout fetched at most once per run (the investigations and the grooming share it). */
function sharedCheckout(d: EvalDeps): EvalDeps {
  let got: Promise<{ dir: string; head: string } | null> | undefined;
  return { ...d, checkout: (db, repo) => (got ??= d.checkout(db, repo)) };
}

/** Commits read for one investigation at most, far above what the prompt shows, so the choice of those is made over the whole range. */
const COMMITS_READ = 5000;

export async function defaultEvalDeps(): Promise<EvalDeps> {
  return {
    now: Date.now, ...await defaultSources(),
    checkout: async (db, repo) => {
      const branch = (await loadRepos(db, { names: [repo], all: true })).get(repo)?.default_branch ?? "main";
      const { mainHeadOf } = await import("../github/fork.ts");
      const sha = await mainHeadOf(repo, branch);
      const dir = sha ? await checkoutForCommit(repo, branch, sha, console.log) : null;
      return sha && dir ? { dir, head: sha } : null;
    },
    commits: (repo, head, sinceIso) => commitsSince(repo, head, sinceIso, COMMITS_READ),
  };
}

/** Where the commits an investigation reads start: the cause's first sighting, or its oldest evidence shown when that is older. */
const commitsSinceOf = (c: EvalCause): string => c.evidence.slice(0, EVAL_INPUT_EVIDENCE).reduce((m, e) => (e.at < m ? e.at : m), c.firstSeen);

/**
 * The commits of `all` (newest first) the prompt shows, at most EVAL_INPUT_COMMITS: those after the last evidence come first,
 * the nearest to it (where a fix would be) before the later ones, then the newest before it.
 */
function shownCommits(all: readonly EvalCommit[], lastEvidence: string): readonly EvalCommit[] {
  const from = Math.max(0, all.filter((x) => x.at > lastEvidence).length - EVAL_INPUT_COMMITS);
  return all.slice(from, from + EVAL_INPUT_COMMITS);
}

function commitInput(x: EvalCommit, mask: Masker, scrub: Scrub): EvalCommit {
  const over = x.files.length - EVAL_INPUT_COMMIT_FILES;
  return { sha: x.sha, at: x.at, subject: scrub(mask.text(x.subject)), files: x.files.slice(0, EVAL_INPUT_COMMIT_FILES), ...(over > 0 && { files_omitted: over }) };
}

function inputOf(c: EvalCause, mask: Masker, scrub: Scrub, repoDir: string | undefined, head: string | null, commits: readonly EvalCommit[] | null): EvalInput {
  const shown = commits && shownCommits(commits, lastEvidenceOf(c) ?? "");
  const earlier = c.verdict === "defect" || c.verdict === "not-defect" || c.verdict === "detector-wrong" ? { verdict: c.verdict, cause: String((c.finding as { cause?: unknown } | null)?.cause ?? "") } : null;
  return {
    key: mask.text(c.key), detector: c.detector, rule: DETECTOR_RULES[c.detector as Detector] ?? "", summary: c.summary, first_seen: c.firstSeen, last_seen: c.lastSeen, seen: c.seen,
    evidence: c.evidence.slice(0, EVAL_INPUT_EVIDENCE).map((e) => ({ id: mask.text(e.id), at: e.at, note: scrub(mask.text(e.note)), ...(e.ref && { ref: `${mask.repo(e.ref.repo)}#${e.ref.number}` }) })),
    earlier: earlier && { ...earlier, cause: scrub(earlier.cause) },
    head, commits: shown && shown.map((x) => commitInput(x, mask, scrub)), commits_omitted: commits && shown ? commits.length - shown.length : 0,
    ...(repoDir && { repo_dir: repoDir }),
  };
}

/** The commits of `repo` since `sinceIso` up to `head`; null (not known, which is not "none") without a head or a reader, or when the read fails, which is logged. */
async function commitsOf(d: EvalDeps, repo: string, head: string | null, sinceIso: string, log: (l: string) => void): Promise<EvalCommit[] | null> {
  if (!head || !d.commits) return null;
  try {
    return await d.commits(repo, head, sinceIso);
  } catch (e) {
    log(`eval: the commits of ${repo} since ${sinceIso} could not be read: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300)}; the investigation runs without them`);
    return null;
  }
}

/** The candidate groups every detector (detectAll, the same the monitor reads) shows at `nowMs`, merged into the stored causes (not saved). */
async function detectCauses(db: Db, d: EvalDeps, nowMs: number, log: (l: string) => void): Promise<{ groups: number; added: number; merged: EvalCause[] }> {
  const nowIso = new Date(nowMs).toISOString();
  const { groups } = await detectNow(db, d, nowMs, log);
  const stored = await loadEvalCauses(db, groups.map((g) => g.key));
  let added = 0;
  const merged = groups.map((g) => { const m = mergeGroup(stored.get(g.key), g, nowIso); added += m.added; return m.cause; });
  return { groups: groups.length, added, merged };
}

type Investigated = { cause: EvalCause; got: { value: EvalFinding; model: string } | null };

/**
 * One investigation call per cause in `due` on `repo`'s Task Runners, with a read-only checkout of the repo; `record` gets
 * each answer (null: no valid reply). Returns how many waited (no checkout, no Task Runner, or stopping).
 */
async function investigate(db: Db, due: EvalCause[], o: { repo: string; runId: string; stopping?: () => Promise<boolean>; onHandled?: (n: number) => void }, d: EvalDeps, log: (l: string) => void, record: (r: Investigated) => Promise<void>): Promise<number> {
  if (!due.length) return 0;
  const co = await d.checkout(db, o.repo);
  if (!d.ask && !co) { log(`eval: no checkout of ${o.repo}; ${due.length} investigations wait for the next run`); return due.length; }
  const dir = d.ask ? undefined : co?.dir;
  const [mask, scrub] = [masker(await loadRepos(db, { all: true })), await loadScrubber(db)];
  let handled = 0, waiting = 0;
  await pool(due.map((c) => async () => {
    if (await o.stopping?.()) { waiting++; return; }
    const input = inputOf(c, mask, scrub, dir ? REPO_PATH : undefined, co?.head ?? null, await commitsOf(d, o.repo, co?.head ?? null, commitsSinceOf(c), log));
    let got: Investigated["got"];
    try {
      if (d.ask) got = await d.ask(input);
      else {
        const r = await runModelStep(db, EVAL_INVESTIGATE, input, {
          model: PROMPT.models[0]!, checkout: dir!,
          usage: { run: o.runId, agent: `eval-${createHash("sha1").update(c.key).digest("hex").slice(0, 10)}`, stage: "eval", items: (ok) => (ok ? 1 : 0) },
          onReply: (reply) => { if (reply.fixTurn) log(`  ${c.key}: reply lint: ${reply.problems?.length ? `${reply.problems.length} problems left after the fix turn` : "fixed by one fix turn"}`); },
        });
        got = r.ok ? { value: r.value, model: r.model || PROMPT.models[0]! } : null;
      }
    } catch (e) {
      if (!isHalt(e)) throw e;
      waiting++;
      log(`  ${c.key}: no Task Runner took the investigation; it waits for the next run`);
      return;
    }
    o.onHandled?.(++handled);
    await record({ cause: c, got });
    log(`  ${c.key}: ${got ? (got.value.real_defect ? `real defect (${got.value.severity})` : got.value.detector_wrong ? `the detector misreads its records (${got.value.severity})` : "not a defect") : "no valid investigation"}`);
  }), d.ask ? due.length : poolRoom(db, () => [o.repo], () => []), { skipped: () => { waiting++; } });
  return waiting;
}

/** The cause after an investigation answered at `nowIso`. */
const afterInvestigation = (was: EvalCause, r: Investigated, runId: string, nowIso: string): EvalCause => r.got
  ? { ...was, investigatedAt: nowIso, investigatedSeen: r.cause.seen, verdict: r.got.value.real_defect ? "defect" : r.got.value.detector_wrong ? "detector-wrong" : "not-defect", failures: 0, finding: r.got.value, model: r.got.model, runId, state: was.state === "new" ? "investigated" : was.state }
  : { ...was, investigatedAt: nowIso, investigatedSeen: r.cause.seen, verdict: "failed", failures: was.failures + 1, runId, state: was.state === "new" ? "investigated" : was.state };

/** One evaluation: detect, store, investigate what is new or grew, groom the open issues, file. */
export async function runEval(db: Db, p: EvalParams, log: (l: string) => void = console.log, deps?: EvalDeps): Promise<EvalSummary> {
  const d = sharedCheckout(deps ?? await defaultEvalDeps());
  const nowMs = d.now(), nowIso = new Date(nowMs).toISOString();
  const runId = `eval-${nowIso.replace(/[-:]/g, "").slice(0, 15)}`;
  const s: EvalSummary = { runId, groups: 0, added: 0, investigated: 0, defects: 0, waiting: 0, grooming: null, filing: null, note: null };
  if (await evalRepo(db) !== p.repo) { s.note = `${p.repo} is not the eval repo`; log(`eval: ${s.note}; nothing done`); return s; }

  const { groups, added, merged } = await detectCauses(db, d, nowMs, log);
  s.groups = groups; s.added = added;
  await saveEvalCauses(db, merged);
  for (const c of merged) log(`  ${c.key}: ${c.evidence.length} kept, ${c.seen} seen, ${c.state}${c.issueNumber ? ` (issue ${c.issueNumber})` : ""}`);

  const due = investigationsDue(merged, nowMs);
  const over = merged.filter((c) => wantsInvestigation(c, nowMs)).length - due.length;
  if (over > 0) log(`eval: ${over} more causes want an investigation; they wait for the next run`);
  s.waiting = over + await investigate(db, due, { repo: p.repo, runId, stopping: p.stopping, onHandled: p.onHandled }, d, log, async (r) => {
    s.investigated++;
    if (r.got?.value.real_defect) s.defects++;
    await saveEvalCauses(db, [afterInvestigation((await loadEvalCauses(db, [r.cause.key])).get(r.cause.key) ?? r.cause, r, runId, nowIso)]);
  });

  // Grooming before the filing: a cause it links to an open issue is filed already when the filing runs.
  const file = d.file ?? defaultFileDeps();
  if (!await p.stopping?.()) {
    try {
      s.grooming = await runEvalGrooming(db, { repo: p.repo, by: p.by, runId }, log, { ...file, groom: d.groom, checkout: async () => (await d.checkout(db, p.repo))?.dir ?? null });
    } catch (e) {
      if (isHalt(e)) throw e;
      log(`eval grooming failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300)}; the filing runs without it`);
    }
  }
  s.filing = await runEvalFiling(db, { repo: p.repo, by: p.by }, log, file);
  const gr = s.grooming;
  log(`eval ${p.repo}: ${s.groups} candidate groups, ${s.added} new pieces of evidence, ${s.investigated} investigated (${s.defects} defects), ${s.waiting} waiting${gr ? `; grooming ${gr.linked} linked, ${gr.consolidated} duplicates closed, ${gr.closed} closed as fixed, ${gr.updated} updated, ${gr.refused} refused, ${gr.waiting} waiting` : "; no grooming"}`);
  return s;
}

/**
 * What an evaluation would do now, written to `log`: the candidate groups with their newest evidence, which causes would be
 * investigated, what the grooming would do (with `investigate`), and what would be filed or commented on `repo` (with
 * `text`, the posted text itself). Posts nothing and leaves `eval_causes` as it is. Without `investigate` it writes nothing
 * at all; with it (and a repo) it fetches the repo's checkout and makes the investigation and grooming calls, which leave
 * their usual rows (the queued call, the agent run and its token usage).
 */
export async function dryRunEval(db: Db, o: { repo: string | null; investigate: boolean; text: boolean }, log: (l: string) => void = console.log, deps?: EvalDeps): Promise<void> {
  const d = sharedCheckout(deps ?? await defaultEvalDeps());
  const nowMs = d.now(), nowIso = new Date(nowMs).toISOString();
  const runId = `eval-dry-${nowIso.replace(/[-:]/g, "").slice(0, 15)}`;
  const { groups, added, merged } = await detectCauses(db, d, nowMs, log);
  const due = new Set(investigationsDue(merged, nowMs).map((c) => c.key));
  const over = merged.filter((c) => wantsInvestigation(c, nowMs)).length - due.size;
  log(`${groups} candidate groups, ${added} new pieces of evidence${o.repo ? `; eval repo ${o.repo}` : "; no eval repo set"}${over > 0 ? `; ${over} more causes want an investigation than one run makes` : ""}`);
  for (const c of merged) {
    log(`\n${c.key}  ${c.state}${c.verdict ? ` ${c.verdict}` : ""}${c.issueNumber ? ` issue ${c.issueNumber}` : ""}  seen ${c.seen}${due.has(c.key) ? "  (would be investigated)" : ""}`);
    log(`  ${c.summary}`);
    for (const e of c.evidence.slice(0, 5)) log(`  - ${e.id} ${e.at.slice(0, 16)} ${e.note}${e.ref ? ` (${e.ref.repo}#${e.ref.number})` : ""}`);
    if (c.evidence.length > 5) log(`  - and ${c.evidence.length - 5} more kept`);
  }

  const now = new Map((await loadEvalCauses(db)).entries());
  for (const c of merged) now.set(c.key, c);
  if (o.investigate && due.size) {
    if (!o.repo) log("\nno eval repo is set: nothing is investigated");
    else {
      log(`\ninvestigating ${due.size} causes on ${o.repo}`);
      await investigate(db, merged.filter((c) => due.has(c.key)), { repo: o.repo, runId }, d, log, async (r) => {
        now.set(r.cause.key, afterInvestigation(now.get(r.cause.key) ?? r.cause, r, runId, nowIso));
      });
    }
  }
  if (!o.repo) return;
  const ctx = await draftCtx(db);
  if (o.investigate) {
    const repo = o.repo;
    const g = await groomPlan(db, { repo, runId, nowMs }, [...now.values()], log, { groom: d.groom, checkout: async () => (await d.checkout(db, repo))?.dir ?? null });
    if ("skipped" in g) log(`\nno grooming: ${g.skipped}`);
    else {
      log(g.check.kept.length ? `\non ${repo} the grooming would:` : `\nthe grooming would change nothing on ${repo}`);
      for (const a of g.check.kept) {
        log(`- ${actionLine(a)}: ${a.reason}`);
        const t = o.text ? groomTexts(a, g.facts, ctx) : null;
        if (t && Array.isArray(t)) for (const x of t) log(`  on issue ${x.issue}:\n${indent(x.text)}`);
        else if (t) log(`  title "${t.title}":\n${indent(t.body)}`);
        // A linked cause is filed already when the filing runs.
        if (a.action === "comment") { const c = now.get(a.cause); if (c) now.set(c.key, { ...c, state: "filed", issueNumber: a.issue, filedAt: nowIso, commentedAt: nowIso, reportedSeen: c.seen }); }
      }
      for (const r of g.check.refused) log(`- refused: ${actionLine(r.action)}: ${r.why}`);
      for (const a of g.check.waiting) log(`- waits for the next run (eval_groom_closes): ${actionLine(a)}`);
    }
  }
  const causes = [...now.values()];
  const plan = filingPlan(causes, await filedIssues(db, o.repo, causes), nowMs, (await loadReleases(db)).map((r) => r.at));
  log(plan.length ? `\non ${o.repo} the filing would:` : `\nnothing to file or comment on ${o.repo}`);
  for (const step of plan) {
    const c = step.cause;
    if (step.kind === "decline") log(`- ${c.key}: stop (issue ${c.issueNumber} was closed as not planned or a duplicate)`);
    else if (step.kind === "reopen") log(`- ${c.key}: report again (its issue was closed before the cause came back)`);
    else if (step.kind === "detector") log(`- ${c.key}: gather the causes whose records detector ${c.detector} misreads into one issue: ${step.members.join(", ")}`);
    else if (step.kind === "muted") log(`- ${c.key}: held back by detector ${c.detector}'s issue${step.failed ? `, which was not filed in ${FILE_MAX_ATTEMPTS} attempts` : step.issue === null ? " being filed now" : ` ${step.issue}`} (until ${step.failed ? "an operator looks" : "it is closed and a deploy follows"})`);
    else if (step.kind === "comment") {
      log(`- ${c.key}: comment on issue ${c.issueNumber}`);
      if (o.text) log(indent(commentDraft(c, ctx)));
    } else {
      const draft = issueDraft(c, step.finding, ctx, step.previous, step.members);
      log(`- ${c.key}: file "${draft.title}" (${step.finding.severity})`);
      if (o.text) log(indent(draft.body));
    }
  }
}

const indent = (t: string): string => t.trimEnd().split("\n").map((l) => `    ${l}`).join("\n");
