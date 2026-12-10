// The self-evaluation's grooming of its own issues, at the end of a run after the investigations and before the filing. One
// Opus call (`eval.groom`) reads the open `autocraft-eval` issues AutoCraft filed, the causes with new evidence and the deploys,
// and answers one action per issue or new cause: file it as a new issue, link it to an open issue with a comment, consolidate
// issues with one root cause, close an issue as fixed, or update its title and text. checkGroom keeps or refuses each action
// against the records before anything is posted; the writes go through src/github/write.ts like the filing's. When the call
// fails or no Task Runner takes it, the filing runs as it would without grooming.
import { createHash } from "node:crypto";
import { isHalt } from "../agents/call.ts";
import { runModelStep } from "../agents/step.ts";
import { EVAL_GROOM } from "../agents/steps.ts";
import { CLAUDE_PROMPTS } from "../prompts/index.ts";
import { REPO_PATH } from "../sandbox/command.ts";
import type { Db } from "../db/index.ts";
import { guardRepo, type By, type GuardedRepo } from "../github/guard.ts";
import { ownLoginTest } from "../github/identity.ts";
import { readLive, readLiveIssue } from "../github/live.ts";
import { closeItem, duplicateClose, ghComment, ghEditIssue, type Writer } from "../github/write.ts";
import type { Exec } from "../github/git.ts";
import type { Querier } from "../mirror.ts";
import { prIssueRefs } from "../core/open-prs.ts";
import { listAudit, readConfig, SETTINGS } from "../data/control/index.ts";
import { claimEvalFiling, loadEvalCauses, loadEvalIssues, saveEvalCauses, type EvalCause } from "../data/eval/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { loadReleases } from "../runner/core-health.ts";
import { ISSUE_TITLE_MAX, issueTitle } from "../effects/followup-template.ts";
import { EVIDENCE_KEPT } from "./causes.ts";
import { DETECTOR_RULES, HOUR, type Detector } from "./detect.ts";
import { ACTOR, detectorHolds, draftCtx, evalTarget, FILE_MAX_ATTEMPTS, filedIssues, holdOf, isDetectorKey, previousOf, type DraftCtx, type FileDeps } from "./file.ts";
import { GROOM_FIXED_WAIT_HOURS, GROOM_QUIET_DAYS, type GroomAction, type GroomInput } from "./groom-prompt.ts";
import { findingOf, type EvalFinding } from "./prompt.ts";
import { loadScrubber, masker, scrubFinding } from "./public.ts";
import { EVAL_LABEL, evalDuplicateComment, evalFixedComment, evalIssueBody, evalLinkedComment, evalMovedComment, type FixedBy } from "./template.ts";

const PROMPT = CLAUDE_PROMPTS["eval.groom"];
const DAY = 24 * HOUR;
const oneLine = (e: unknown): string => String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300);

/** One open eval issue AutoCraft filed, as the checks see it. */
export type GroomIssueFacts = {
  number: number;
  title: string;
  filedFor: string | null;
  /** The causes linked to it (state filed, its number). */
  causes: EvalCause[];
  lastEvidence: string | null;
  personCommented: boolean;
  prs: { number: number; mergedAt: string; closes: boolean }[];
};
/** What the grooming decides over: the open issues by number, the new causes by key, the grown ones, the deploys (oldest first). */
export type GroomFacts = { issues: Map<number, GroomIssueFacts>; newCauses: Map<string, EvalCause>; grown: EvalCause[]; deploys: string[] };

/** An action the checks kept, with what they found (a close's deploy or quiet window). */
export type KeptAction = Exclude<GroomAction, { action: "close-fixed" }> | { action: "close-fixed"; issue: number; pr: number | null; reason: string; by: FixedBy };
export type GroomCheck = { kept: KeptAction[]; refused: { action: GroomAction; why: string }[]; waiting: GroomAction[] };
export type GroomSummary = { linked: number; consolidated: number; closed: number; updated: number; refused: number; waiting: number; failed: number; note: string | null };

/** The call's answer: the actions and the model that gave them, or null (no valid reply). */
export type GroomAsk = (input: GroomInput) => Promise<{ value: GroomAction[]; model: string } | null>;
export type GroomDeps = FileDeps & {
  /** The grooming call; absent: the real model call on a checkout from `checkout`. */
  groom?: GroomAsk;
  checkout?: () => Promise<string | null>;
};

/** The newest evidence of a cause. */
export const lastEvidenceOf = (c: EvalCause): string | null => c.evidence.reduce<string | null>((m, e) => (m === null || e.at > m ? e.at : m), null);
const newest = (xs: readonly (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x !== null && (m === null || x > m) ? x : m), null);

/**
 * A cause the filing would file as a new issue now: a real defect with no issue that did not come back after an issue closed.
 * A detector's `detector:<name>` row is never one, and whether its detector's issue holds the cause back is checked apart (holdOf).
 */
export function isNewCause(c: EvalCause): boolean {
  return !isDetectorKey(c.key) && c.state === "investigated" && c.issueNumber === null && c.verdict === "defect" && c.attempts < FILE_MAX_ATTEMPTS && previousOf(c.note) === null && findingOf(c.finding) !== null;
}

/**
 * A filed `detector:<name>` row with the misreadings seen since: its own evidence is set when it is filed and the causes it
 * gathers keep no issue, so their newer evidence (and that of causes found misread since) is added here, or the issue would
 * look quiet while the detector still misreads. A cause whose last call failed keeps the finding that blamed the detector.
 */
function withMisreadings(row: EvalCause, causes: readonly EvalCause[]): EvalCause {
  const last = lastEvidenceOf(row) ?? "", ids = new Set<string>();
  const fresh = causes.filter((c) => !isDetectorKey(c.key) && c.detector === row.detector && c.issueNumber === null && findingOf(c.finding)?.detector_wrong === true)
    .flatMap((c) => c.evidence.filter((e) => e.at > last))
    .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
    .filter((e) => !ids.has(e.id) && !!ids.add(e.id));
  return fresh.length ? { ...row, evidence: [...fresh, ...row.evidence].slice(0, EVIDENCE_KEPT), seen: row.seen + fresh.length, lastSeen: fresh[0]!.at } : row;
}

/**
 * The facts of `repo`'s open eval issues: those labelled `autocraft-eval` that AutoCraft filed (a create's audit row, or one of
 * its own logins as author) with their linked causes from `causes`, whether a person commented, and the merged PRs that close or
 * mention them; the new and grown causes (leaving out those their detector's misreadings issue holds back, src/eval/file.ts); and
 * the recorded deploys.
 */
export async function loadGroomFacts(db: Db, repo: string, causes: readonly EvalCause[]): Promise<GroomFacts> {
  const [rows, audit, own, releases, filed] = await Promise.all([
    loadEvalIssues(db, repo, EVAL_LABEL.name),
    listAudit(db, { actions: ["eval-issue"], targets: [evalTarget(repo)] }),
    ownLoginTest(db, repo),
    loadReleases(db),
    filedIssues(db, repo, causes),
  ]);
  const holds = detectorHolds(causes, filed, releases.map((r) => r.at));
  const filedFor = new Map<number, string>();
  for (const a of audit) {
    const m = a.details?.state === "done" ? /\/issues\/(\d+)$/.exec(String(a.details.url ?? "")) : null;
    if (m && typeof a.details!.cause === "string") filedFor.set(Number(m[1]), a.details!.cause);
  }
  const refs = rows.merged.map((p) => ({ p, r: prIssueRefs(p) }));
  const issues = new Map<number, GroomIssueFacts>();
  for (const it of rows.issues) {
    if (!filedFor.has(it.number) && !own(it.author)) continue;
    const linked = causes.filter((c) => c.state === "filed" && c.issueNumber === it.number).map((c) => (isDetectorKey(c.key) ? withMisreadings(c, causes) : c));
    issues.set(it.number, {
      number: it.number, title: it.title, filedFor: filedFor.get(it.number) ?? null, causes: linked, lastEvidence: newest(linked.map(lastEvidenceOf)),
      // A comment whose author is gone (null) was a person's.
      personCommented: rows.comments.some((c) => c.number === it.number && !own(c.author)),
      prs: refs.flatMap(({ p, r }): GroomIssueFacts["prs"] => (r.closes.has(it.number) ? [{ number: p.number, mergedAt: p.mergedAt, closes: true }] : r.mentions.includes(it.number) ? [{ number: p.number, mergedAt: p.mergedAt, closes: false }] : [])),
    });
  }
  return {
    issues,
    newCauses: new Map(causes.filter((c) => isNewCause(c) && holdOf(c, holds) === null).map((c) => [c.key, c])),
    grown: causes.filter((c) => c.state === "filed" && c.issueNumber !== null && issues.has(c.issueNumber) && c.seen > c.reportedSeen),
    deploys: releases.map((r) => r.at),
  };
}

/** Why the issue may close as fixed, or why not. Pure. */
function fixedBy(it: GroomIssueFacts, pr: number | null, deploys: readonly string[], nowMs: number): FixedBy | { refused: string } {
  if (!it.causes.length) return { refused: `issue ${it.number} has no cause linked to it` };
  const after = (at: string) => it.causes.flatMap((c) => c.evidence.filter((e) => e.at > at).map((e) => `${c.key} at ${e.at}`));
  if (pr !== null) {
    const p = it.prs.find((x) => x.number === pr);
    if (!p) return { refused: `pull request ${pr} is not a merged pull request of issue ${it.number}` };
    const deployAt = deploys.find((d) => d > p.mergedAt);
    if (!deployAt) return { refused: `no deploy is recorded after pull request ${pr} was merged` };
    if (nowMs - Date.parse(deployAt) < GROOM_FIXED_WAIT_HOURS * HOUR) return { refused: `the deploy after pull request ${pr} (${deployAt}) is less than ${GROOM_FIXED_WAIT_HOURS} hours old` };
    const fresh = after(deployAt);
    if (fresh.length) return { refused: `evidence after the deploy of ${deployAt}: ${fresh[0]}` };
    return { pr, mergedAt: p.mergedAt, deployAt };
  }
  const last = it.lastEvidence;
  if (last === null) return { refused: `issue ${it.number}'s causes hold no evidence` };
  if (nowMs - Date.parse(last) < GROOM_QUIET_DAYS * DAY) return { refused: `evidence at ${last}, less than ${GROOM_QUIET_DAYS} days ago` };
  const deployAt = deploys.find((d) => d > last);
  if (!deployAt) return { refused: `no deploy is recorded after the last evidence (${last})` };
  return { pr: null, lastEvidence: last, quietDays: GROOM_QUIET_DAYS, deployAt };
}

/**
 * Keeps or refuses each action of the reply against the facts, in the reply's order: closes and consolidations first (each issue
 * in at most one, none of an issue a person commented on, at most `cap` issues closed; the rest wait), then comments, updates and
 * new issues (none on an issue that closes in this run). Every issue must be an open eval issue AutoCraft filed. Pure.
 */
export function checkGroom(facts: GroomFacts, actions: readonly GroomAction[], nowMs: number, cap: number): GroomCheck {
  const out: GroomCheck = { kept: [], refused: [], waiting: [] };
  const refuse = (action: GroomAction, why: string) => { out.refused.push({ action, why }); };
  const unknown = (n: number) => (facts.issues.has(n) ? null : `issue ${n} is not an open eval issue AutoCraft filed`);
  const used = new Set<number>(), closing = new Set<number>(), causeDone = new Set<string>();
  let closes = 0;
  for (const a of actions) {
    if (a.action === "close-fixed") {
      const why = unknown(a.issue) ?? (used.has(a.issue) ? `issue ${a.issue} already takes part in a close or consolidation` : null)
        ?? (facts.issues.get(a.issue)!.personCommented ? `a person commented on issue ${a.issue}` : null);
      if (why) { refuse(a, why); continue; }
      const by = fixedBy(facts.issues.get(a.issue)!, a.pr, facts.deploys, nowMs);
      if ("refused" in by) { refuse(a, by.refused); continue; }
      if (closes + 1 > cap) { out.waiting.push(a); continue; }
      closes++; used.add(a.issue); closing.add(a.issue);
      out.kept.push({ ...a, by });
    } else if (a.action === "consolidate") {
      const why = unknown(a.canonical) ?? (used.has(a.canonical) ? `issue ${a.canonical} already takes part in a close or consolidation` : null)
        ?? (a.duplicates.includes(a.canonical) ? `issue ${a.canonical} cannot be a duplicate of itself` : null);
      if (why) { refuse(a, why); continue; }
      const dups: number[] = [];
      for (const d of a.duplicates) {
        const no = unknown(d) ?? (used.has(d) ? `issue ${d} already takes part in a close or consolidation` : null) ?? (facts.issues.get(d)!.personCommented ? `a person commented on issue ${d}` : null);
        if (no) refuse({ ...a, duplicates: [d] }, no);
        else dups.push(d);
      }
      if (!dups.length) continue;
      const kept = { ...a, duplicates: dups };
      if (closes + dups.length > cap) { out.waiting.push(kept); continue; }
      closes += dups.length;
      for (const n of [a.canonical, ...dups]) used.add(n);
      for (const d of dups) closing.add(d);
      out.kept.push(kept);
    }
  }
  const updated = new Set<number>();
  for (const a of actions) {
    if (a.action === "comment" || a.action === "new-issue") {
      const why = !facts.newCauses.has(a.cause) ? `cause ${a.cause} is not a new cause of this run` : causeDone.has(a.cause) ? `cause ${a.cause} already has an action` : null;
      if (why) { refuse(a, why); continue; }
      if (a.action === "comment") {
        const no = unknown(a.issue) ?? (closing.has(a.issue) ? `issue ${a.issue} closes in this run` : null);
        if (no) { refuse(a, no); continue; }
      }
      causeDone.add(a.cause);
      out.kept.push(a);
    } else if (a.action === "update") {
      const why = unknown(a.issue) ?? (closing.has(a.issue) ? `issue ${a.issue} closes in this run` : null) ?? (updated.has(a.issue) ? `issue ${a.issue} is already updated in this run` : null)
        ?? (baseOf(facts.issues.get(a.issue)!) ? null : `no cause of issue ${a.issue} holds an investigation`);
      if (why) { refuse(a, why); continue; }
      updated.add(a.issue);
      out.kept.push(a);
    }
  }
  return out;
}

/** The cause an issue's text is built from: the one it was filed for when still linked, else the first linked one with a finding. */
function baseOf(it: GroomIssueFacts): { cause: EvalCause; finding: EvalFinding } | null {
  const order = [...it.causes.filter((c) => c.key === it.filedFor), ...it.causes.filter((c) => c.key !== it.filedFor)];
  for (const c of order) { const f = findingOf(c.finding); if (f) return { cause: c, finding: f }; }
  return null;
}

/** The call's input: the facts with private repository names masked and the text scrubbed, as the investigation's. */
export async function groomInput(db: Db, facts: GroomFacts, nowMs: number, cap: number, repoDir: string | undefined): Promise<GroomInput> {
  const [mask, scrub] = [masker(await loadRepos(db, { all: true })), await loadScrubber(db)];
  const text = (t: string) => scrub(mask.text(t));
  const causeOf = (c: EvalCause, kind: "new" | "grown") => {
    const f = findingOf(c.finding);
    return {
      key: mask.text(c.key), kind, detector: c.detector, rule: DETECTOR_RULES[c.detector as Detector] ?? "", summary: text(c.summary), seen: c.seen, last_evidence: lastEvidenceOf(c), issue: c.issueNumber,
      finding: f && { title: text(f.title), cause: text(f.cause), fix: text(f.fix), evidence: f.evidence.map((e) => ({ where: e.where, what: text(e.what) })) },
    };
  };
  return {
    now: new Date(nowMs).toISOString(),
    issues: [...facts.issues.values()].sort((a, b) => a.number - b.number).map((it) => ({
      number: it.number, title: text(it.title), filed_for: it.filedFor && mask.text(it.filedFor),
      causes: it.causes.map((c) => ({ key: mask.text(c.key), detector: c.detector, summary: text(c.summary), seen: c.seen, last_evidence: lastEvidenceOf(c) })),
      last_evidence: it.lastEvidence, person_commented: it.personCommented, merged_prs: it.prs.map((p) => ({ number: p.number, merged_at: p.mergedAt, closes: p.closes })),
    })),
    causes: [...[...facts.newCauses.values()].map((c) => causeOf(c, "new")), ...facts.grown.map((c) => causeOf(c, "grown"))],
    deploys: [...facts.deploys], quiet_days: GROOM_QUIET_DAYS, fixed_wait_hours: GROOM_FIXED_WAIT_HOURS, max_closes: cap,
    ...(repoDir && { repo_dir: repoDir }),
  };
}

/** What the grooming would do now over `causes`, or null with the reason it does not run (nothing to groom, no call answer). Writes nothing but the call's own rows. */
export async function groomPlan(db: Db, o: { repo: string; runId: string; nowMs: number }, causes: readonly EvalCause[], log: (l: string) => void, deps: Pick<GroomDeps, "groom" | "checkout">): Promise<{ facts: GroomFacts; check: GroomCheck; model: string } | { skipped: string }> {
  const facts = await loadGroomFacts(db, o.repo, causes);
  if (!facts.issues.size) return { skipped: "no open eval issue" };
  const cap = (await readConfig(db, [SETTINGS.evalGroomCloses.name])).evalGroomCloses;
  // A cause key masked in the input comes back masked: map it to the stored key.
  const mask = masker(await loadRepos(db, { all: true }));
  const keyOf = new Map([...causes].map((c) => [mask.text(c.key), c.key]));
  let got: Awaited<ReturnType<GroomAsk>>;
  try {
    if (deps.groom) got = await deps.groom(await groomInput(db, facts, o.nowMs, cap, undefined));
    else {
      const dir = await deps.checkout?.() ?? null;
      if (!dir) return { skipped: "no checkout of the eval repo" };
      const r = await runModelStep(db, EVAL_GROOM, await groomInput(db, facts, o.nowMs, cap, REPO_PATH), {
        model: PROMPT.models[0]!, checkout: dir,
        usage: { run: o.runId, agent: `eval-groom-${createHash("sha1").update(o.runId).digest("hex").slice(0, 8)}`, stage: "eval", items: (ok) => (ok ? 1 : 0) },
        onReply: (reply) => { if (reply.fixTurn) log(`  grooming: reply lint: ${reply.problems?.length ? `${reply.problems.length} problems left after the fix turn` : "fixed by one fix turn"}`); },
      });
      got = r.ok ? { value: r.value, model: r.model || PROMPT.models[0]! } : null;
    }
  } catch (e) {
    if (!isHalt(e)) throw e;
    return { skipped: "no Task Runner took the grooming call" };
  }
  if (!got) return { skipped: "the grooming call gave no valid reply" };
  const unmask = (a: GroomAction): GroomAction => ("cause" in a && a.action !== "update" ? { ...a, cause: keyOf.get(a.cause) ?? a.cause } : a);
  return { facts, check: checkGroom(facts, got.value.map(unmask), o.nowMs, cap), model: got.model };
}

/** One line per action, for the run's log and the dry run. */
export function actionLine(a: GroomAction | KeptAction): string {
  switch (a.action) {
    case "new-issue": return `file ${a.cause} as a new issue`;
    case "comment": return `link ${a.cause} to issue ${a.issue} with a comment`;
    case "consolidate": return `close issue${a.duplicates.length === 1 ? "" : "s"} ${a.duplicates.join(", ")} as duplicate of issue ${a.canonical}`;
    case "close-fixed": return `close issue ${a.issue} as fixed${a.pr === null ? " (quiet)" : ` by pull request ${a.pr}`}`;
    case "update": return `update issue ${a.issue}: "${a.title}"`;
  }
}

/** The texts a kept action posts, exactly as posted (the scrub last). */
export function groomTexts(a: KeptAction, facts: GroomFacts, ctx: DraftCtx): { issue: number; text: string }[] | { title: string; body: string } | null {
  switch (a.action) {
    case "new-issue": return null;
    case "comment": {
      const c = facts.newCauses.get(a.cause)!;
      return [{ issue: a.issue, text: ctx.scrub(evalLinkedComment(c, scrubFinding(findingOf(c.finding)!, ctx.scrub), ctx.scrub(a.reason), ctx.isPublic)) }];
    }
    case "consolidate": {
      const moved = a.duplicates.flatMap((d) => facts.issues.get(d)!.causes);
      return [
        { issue: a.canonical, text: ctx.scrub(evalMovedComment(a.duplicates, moved, ctx.scrub(a.reason), ctx.isPublic)) },
        ...a.duplicates.map((d) => ({ issue: d, text: ctx.scrub(evalDuplicateComment(a.canonical, ctx.scrub(a.reason), facts.issues.get(d)!.causes.map((c) => c.key))) })),
      ];
    }
    case "close-fixed": return [{ issue: a.issue, text: ctx.scrub(evalFixedComment(a.by, ctx.scrub(a.reason), facts.issues.get(a.issue)!.causes.map((c) => c.key))) }];
    case "update": {
      const it = facts.issues.get(a.issue)!, base = baseOf(it)!;
      const f = scrubFinding({ ...base.finding, title: a.title, cause: a.cause, fix: a.fix || base.finding.fix }, ctx.scrub);
      return { title: ctx.scrub(issueTitle(f.title)).slice(0, ISSUE_TITLE_MAX), body: ctx.scrub(evalIssueBody(base.cause, f, ctx.isPublic, null, it.causes.map((c) => c.key))) };
    }
  }
}

const ORDER: Record<KeptAction["action"], number> = { "comment": 0, "consolidate": 1, "close-fixed": 2, "update": 3, "new-issue": 4 };

/**
 * Grooms the open eval issues of `repo` before the filing: plans (groomPlan), then posts the kept actions in the order comment,
 * consolidate, close as fixed, update, under the eval repo's grant as the filing's actor. Returns null when it did not run.
 */
export async function runEvalGrooming(db: Db, o: { repo: string; by: By; runId: string }, log: (l: string) => void, deps: GroomDeps): Promise<GroomSummary | null> {
  const s: GroomSummary = { linked: 0, consolidated: 0, closed: 0, updated: 0, refused: 0, waiting: 0, failed: 0, note: null };
  const g = await guardRepo(db, o.repo, null, o.by);
  if ("refused" in g) { log(`eval grooming: ${g.refused}; nothing groomed`); return null; }
  const now = deps.now(), nowIso = now.toISOString();
  const plan = await groomPlan(db, { repo: o.repo, runId: o.runId, nowMs: now.getTime() }, [...(await loadEvalCauses(db)).values()], log, deps);
  if ("skipped" in plan) { log(`eval grooming: ${plan.skipped}; the filing runs without it`); return null; }
  const { facts, check, model } = plan;
  for (const r of check.refused) log(`  grooming refused: ${actionLine(r.action)}: ${r.why}`);
  for (const a of check.waiting) log(`  grooming waits for the next run (eval_groom_closes): ${actionLine(a)}`);
  s.refused = check.refused.length; s.waiting = check.waiting.length;
  const ctx = await draftCtx(db);
  const w: Writer = { db, login: ACTOR };
  const q = deps.querier?.();
  const own = await ownLoginTest(db, o.repo);
  const note = { by: "model" as const, kind: "comment", model };
  const comment = async (n: number, text: string, details: Record<string, unknown>): Promise<void> => {
    const r = await ghComment(w, g, deps.exec, "eval-comment", { repo: o.repo, number: n, pr: false }, note, text, { ...details, groom: o.runId });
    if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  };
  for (const a of [...check.kept].sort((x, y) => ORDER[x.action] - ORDER[y.action])) {
    try {
      const done = await perform(db, a, { g, w, exec: deps.exec, q, own, ctx, facts, nowIso, repo: o.repo, comment, model }, log);
      if (done) {
        if (a.action === "comment") s.linked++;
        else if (a.action === "consolidate") s.consolidated += done;
        else if (a.action === "close-fixed") s.closed++;
        else if (a.action === "update") s.updated++;
        log(`  grooming: ${actionLine(a)}: ${a.reason}`);
      }
    } catch (e) {
      s.failed++;
      log(`  grooming: ${actionLine(a)} failed: ${oneLine(e)}`);
    }
  }
  log(`eval grooming on ${o.repo}: ${s.linked} linked, ${s.consolidated} closed as duplicates, ${s.closed} closed as fixed, ${s.updated} updated, ${s.refused} refused, ${s.waiting} waiting, ${s.failed} failed`);
  return s;
}

type Ctx = { g: GuardedRepo; w: Writer; exec: Exec; q: Querier | undefined; own: (login: string | null) => boolean; ctx: DraftCtx; facts: GroomFacts; nowIso: string; repo: string; model: string; comment: (n: number, text: string, details: Record<string, unknown>) => Promise<void> };

/** An open issue's node id from a live read, or null when it is not open any more. */
async function liveOpen(x: Ctx, n: number): Promise<string | null> {
  if (!x.q) throw new Error("no GitHub client for the live read");
  const live = await readLive(x.q, x.repo, n);
  return live && live.type === "Issue" && live.state === "OPEN" ? live.id : null;
}

/**
 * Whether an issue may close now, from a live read with its latest comments: its node id, or why not (it is not open any more, or
 * a person commented on it). The mirror's personCommented misses a comment posted since the last sync; here a comment whose author
 * is not ours, has no login (a deleted account) or lies beyond the comments read counts as a person's.
 */
async function liveClosable(x: Ctx, n: number): Promise<{ id: string } | { skip: "closed" | "person" }> {
  if (!x.q) throw new Error("no GitHub client for the live read");
  const live = await readLiveIssue(x.q, x.repo, n);
  if (!live || live.state !== "OPEN") return { skip: "closed" };
  // More comments than were read (over the last 100, or an answer without them) may hold a person's.
  if (live.total > live.authors.length || live.authors.some((a) => !x.own(a))) return { skip: "person" };
  return { id: live.id };
}

/** Posts one kept action; returns how many it did (0: nothing to do any more), or throws. */
async function perform(db: Db, a: KeptAction, x: Ctx, log: (l: string) => void): Promise<number> {
  const texts = groomTexts(a, x.facts, x.ctx);
  if (a.action === "new-issue") return 0;
  if (a.action === "comment") {
    // A live read first: an issue a person closed since the last sync takes no cause, and the filing handles the cause as it
    // would without grooming.
    if (!await liveOpen(x, a.issue)) { log(`  grooming: issue ${a.issue} is not open any more; ${a.cause} is left to the filing`); return 0; }
    // The cause as stored now: the filing claims it the same way, so it is never both linked and filed.
    const c = (await loadEvalCauses(db, [a.cause])).get(a.cause);
    if (!c || !isNewCause(c) || !await claimEvalFiling(db, c.key, "investigated", c.attempts, x.nowIso)) return 0;
    // A comment that fails leaves the cause `filing`: the filing settles it from the comment's audit row (settleStuck), linked,
    // back to be filed, or held while the outcome is unknown.
    await x.comment(a.issue, (texts as { text: string }[])[0]!.text, { cause: c.key, link: a.issue });
    await saveEvalCauses(db, [{ ...c, state: "filed", issueNumber: a.issue, filedAt: x.nowIso, commentedAt: x.nowIso, reportedSeen: c.seen, note: null }]);
    return 1;
  }
  if (a.action === "consolidate") {
    const kept = await liveOpen(x, a.canonical);
    if (!kept) { log(`  grooming: issue ${a.canonical} is not open any more; no duplicate closes`); return 0; }
    // Each duplicate is read live first, with its comments: one a person closed, or commented on, since the last sync keeps its
    // causes and gets no comment, and is not listed.
    const open = new Map<number, string>();
    let commented = false;
    for (const d of a.duplicates) {
      const r = await liveClosable(x, d);
      if ("id" in r) open.set(d, r.id);
      else if (r.skip === "person") {
        commented = true;
        log(`  grooming: a person commented on issue ${d} since the last sync; it is not closed as a duplicate of issue ${a.canonical}`);
      }
    }
    if (!open.size) { log(`  grooming: no duplicate of issue ${a.canonical} is ${commented ? "left to close" : "open any more"}`); return 0; }
    const dups = a.duplicates.filter((d) => open.has(d));
    // The causes move first, so a stop before the closes can never end them as declined.
    const moved = dups.flatMap((d) => x.facts.issues.get(d)!.causes.map((c) => c.key));
    const now = await loadEvalCauses(db, moved);
    await saveEvalCauses(db, [...now.values()].filter((c) => c.state === "filed" && dups.includes(c.issueNumber ?? -1)).map((c) => ({ ...c, issueNumber: a.canonical })));
    const [onKept, ...onDups] = groomTexts({ ...a, duplicates: dups }, x.facts, x.ctx) as { issue: number; text: string }[];
    await x.comment(a.canonical, onKept!.text, { causes: moved, duplicates: dups });
    let closed = 0;
    for (const t of onDups) {
      const id = open.get(t.issue)!;
      const keys = x.facts.issues.get(t.issue)!.causes.map((c) => c.key);
      await x.comment(t.issue, t.text, { causes: keys, kept: a.canonical });
      await closeItem(x.w, x.g, x.q!, { repo: x.repo, number: t.issue, id, pr: false }, { causes: keys, rule: "eval-groom", why: a.reason }, duplicateClose({ id: kept, pr: false }, `${x.repo}#${a.canonical}`));
      closed++;
    }
    return closed;
  }
  if (a.action === "close-fixed") {
    // A live read with the comments first: an issue closed since the last sync is left as it is, and one a person commented on
    // since then is not closed.
    const r = await liveClosable(x, a.issue);
    if (!("id" in r)) {
      if (r.skip === "person") log(`  grooming: a person commented on issue ${a.issue} since the last sync; it is not closed`);
      return 0;
    }
    const id = r.id;
    const keys = x.facts.issues.get(a.issue)!.causes.map((c) => c.key);
    await x.comment(a.issue, (texts as { text: string }[])[0]!.text, { causes: keys, fixed: a.pr ?? "quiet" });
    await closeItem(x.w, x.g, x.q!, { repo: x.repo, number: a.issue, id, pr: false }, { causes: keys, rule: "eval-groom", why: a.reason, ...(a.pr !== null && { pr: a.pr }), deploy: a.by.deployAt }, "COMPLETED");
    return 1;
  }
  // A live read first: an issue closed since the last sync keeps its title and text.
  if (!await liveOpen(x, a.issue)) { log(`  grooming: issue ${a.issue} is not open any more; no update`); return 0; }
  const t = texts as { title: string; body: string };
  const r = await ghEditIssue(x.w, x.g, x.exec, "eval-edit", { repo: x.repo, number: a.issue, title: t.title, body: t.body }, { by: "model", kind: "issue", model: x.model }, { causes: x.facts.issues.get(a.issue)!.causes.map((c) => c.key), why: a.reason });
  if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  return 1;
}
