// Filing the self-evaluation's causes on the eval repo: one issue per cause the investigation found a real defect, a comment
// with the new evidence at most once a day while it is open, a new issue when a cause comes back after its issue was closed
// as completed, and nothing more once it was closed as not planned or a duplicate. Causes whose detector misreads its records
// (verdict detector-wrong) are filed together, once per detector, under the cause key `detector:<name>`; while that issue is
// open, after it closed until a deploy follows, and when its create failed FILE_MAX_ATTEMPTS times, the detector's other causes
// are held back. Writes only through src/github/write.ts.
// Every title, body and comment is built by issueDraft or commentDraft, which end with the public-text pass of src/eval/public.ts.
//
// A cause is `filing` before the create (or the grooming's comment that links it to an open issue, src/eval/groom.ts) and
// `filed` after it. A create that sent nothing puts it back; one whose outcome is
// unknown stays `filing` until its audit row settles it (settleStuck).
/** How long a held filing may sit before it counts as stuck. */
const HELD_STUCK_MS = 10 * 60_000;
import type { By } from "../github/guard.ts";
import { guardRepo, type GuardedRepo } from "../github/guard.ts";
import { exec as realExec, type Exec } from "../github/git.ts";
import { createIssue, ensureLabel, ghComment, IssueError, unclearWrite, type Writer } from "../github/write.ts";
import type { Db } from "../db/index.ts";
import { listAudit } from "../data/control/index.ts";
import { claimEvalFiling, loadEvalCauses, saveEvalCauses, type EvalCause } from "../data/eval/index.ts";
import { loadItems, loadRepos } from "../data/mirror/index.ts";
import { Client, type Querier } from "../mirror.ts";
import { loadReleases } from "../runner/core-health.ts";
import { EVIDENCE_KEPT, REINVESTIGATE_MS } from "./causes.ts";
import { findingOf, type EvalFinding } from "./prompt.ts";
import { loadScrubber, scrubFinding, type Scrub } from "./public.ts";
import { ISSUE_TITLE_MAX } from "../effects/followup-template.ts";
import { EVAL_LABEL, evalComment, evalIssueBody, evalIssueTitle } from "./template.ts";

export const ACTOR = "eval";
/** Failed creates of one cause before it is left for an operator. */
export const FILE_MAX_ATTEMPTS = 3;

/** `querier`: GitHub's GraphQL client for the grooming's live reads and closes (default: a Client, made when first used). */
export type FileDeps = { exec: Exec; now: () => Date; querier?: () => Querier };
export type FileSummary = { filed: number[]; commented: number[]; declined: number; failed: string[]; unknown: string[]; note: string | null; later?: string };

export const defaultFileDeps = (): FileDeps => { let client: Client | undefined; return { exec: realExec, now: () => new Date(), querier: () => (client ??= new Client(1000)) }; };
/** The audit target of the eval repo's creates. */
export const evalTarget = (repo: string): string => `${repo}:eval`;
const target = evalTarget;
const oneLine = (e: unknown): string => String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300);
export const previousOf = (note: string | null): number | null => { const m = /^previous:(\d+)$/.exec(note ?? ""); return m ? Number(m[1]) : null; };

/** The cause key of the issue that gathers the causes of detector `d` whose records it misreads. */
export const detectorKey = (d: string): string => `detector:${d}`;
export const isDetectorKey = (key: string): boolean => key.startsWith("detector:");

/** Settles causes a stopped process left in `filing` from their audit rows: filed, back to be filed, or left with a note while unknown. */
async function settleStuck(db: Db, repo: string, causes: EvalCause[], now: Date, log: (l: string) => void): Promise<EvalCause[]> {
  const stuck = causes.filter((c) => c.state === "filing");
  if (!stuck.length) return [];
  const since = new Date(now.getTime() - 7 * 24 * 3_600_000).toISOString();
  const rows = await listAudit(db, { actions: ["eval-issue"], targets: [target(repo)], since, order: "desc" });
  // The grooming's links: a comment on an open issue that took the cause in (src/eval/groom.ts), recorded on that issue.
  const links = (await listAudit(db, { actions: ["eval-comment"], since, order: "desc" })).filter((a) => a.target?.startsWith(`${repo}#`) && Number.isInteger(a.details?.link));
  const out: EvalCause[] = [];
  for (const c of stuck) {
    const mine = rows.filter((a) => a.details?.cause === c.key);
    const done = mine.find((a) => a.details?.state === "done" && /\/issues\/\d+$/.test(String(a.details.url ?? "")));
    const tried = links.filter((a) => a.details?.cause === c.key && (!c.filedAt || a.at >= c.filedAt));
    const link = tried.find((a) => a.details?.state === "done");
    if (link && !done) {
      out.push({ ...c, state: "filed", issueNumber: Number(link.details!.link), filedAt: link.at, commentedAt: link.at, reportedSeen: c.seen, note: null });
      log(`  ${c.key}: was linked to issue ${out[out.length - 1]!.issueNumber}`);
    } else if (done) {
      out.push({ ...c, state: "filed", issueNumber: Number(/\/issues\/(\d+)$/.exec(String(done.details!.url))![1]), filedAt: done.at, reportedSeen: c.seen, note: null });
      log(`  ${c.key}: was filed as issue ${out[out.length - 1]!.issueNumber}`);
    } else if (![...mine, ...tried].some((a) => unclearWrite(a.details)) && (mine.length || tried.length || now.getTime() - Date.parse(c.filedAt ?? c.lastSeen) >= HELD_STUCK_MS)) {
      out.push({ ...c, state: "investigated", filedAt: null });
      log(`  ${c.key}: a stopped filing sent nothing`);
    } else if (c.note !== "outcome unknown; check GitHub") out.push({ ...c, note: "outcome unknown; check GitHub" });
  }
  return out;
}

/** What an issue's mirror row tells the filing. */
export type IssueState = { state: string; state_reason: string | null; closed_at: string | null };
/**
 * Where one detector's misreadings stand. `muted` while its `detector:<name>` issue is being filed (issue null), is open or not in
 * the mirror yet, or closed with no deploy recorded after the close, and also when its create failed FILE_MAX_ATTEMPTS times
 * (`failed`: it is left for an operator); `liftedAt`: the first deploy after that issue closed, after which the detector's causes
 * file only with evidence newer than it; `file`: the `detector:<name>` row to save and file now, with the keys of the causes it
 * gathers.
 */
export type DetectorHold = { detector: string; muted: { issue: number | null; failed?: boolean } | null; liftedAt: string | null; file: { row: EvalCause; members: string[]; previous: number | null } | null };

/** A cause whose investigation found that its detector misreads the records, kept for its detector's issue. */
const misreads = (c: EvalCause): boolean => !isDetectorKey(c.key) && c.verdict === "detector-wrong" && c.state === "investigated" && c.issueNumber === null && findingOf(c.finding)?.detector_wrong === true;

/** `members` with only their evidence newer than `since` (all of it when null), counted from that; those with none are left out. */
function newerThan(members: readonly EvalCause[], since: string | null): readonly EvalCause[] {
  if (since === null) return members;
  return members.flatMap((c) => {
    const evidence = c.evidence.filter((e) => e.at > since);
    return evidence.length ? [{ ...c, evidence, seen: evidence.length, firstSeen: evidence.reduce((m, e) => (e.at < m ? e.at : m), evidence[0]!.at) }] : [];
  });
}

/**
 * The `detector:<name>` row over `members`: their evidence and counts merged, the newest investigation's finding; `was` keeps its
 * attempts and note unless `previous` starts it again after a closed issue. `since`: the deploy that lifted that issue's hold; the
 * unfiled row keeps it in `commentedAt` (it has no comment), so a create tried again gathers nothing the closed issue reported.
 */
function gathered(d: string, was: EvalCause | null, members: readonly EvalCause[], previous: number | null, since: string | null): EvalCause {
  const newest = members.reduce((a, b) => ((b.investigatedAt ?? "") > (a.investigatedAt ?? "") ? b : a));
  const ids = new Set<string>();
  const evidence = members.flatMap((c) => c.evidence).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
    .filter((e) => !ids.has(e.id) && !!ids.add(e.id)).slice(0, EVIDENCE_KEPT);
  const seen = members.reduce((n, c) => n + c.seen, 0);
  const kept = previous === null ? was : null;
  return {
    key: detectorKey(d), detector: d, summary: `${members.length} cause${members.length === 1 ? "" : "s"} whose records the detector misreads: ${members.map((c) => c.key).join(", ")}`,
    state: "investigated", firstSeen: members.reduce((m, c) => (c.firstSeen < m ? c.firstSeen : m), members[0]!.firstSeen), lastSeen: members.reduce((m, c) => (c.lastSeen > m ? c.lastSeen : m), members[0]!.lastSeen),
    evidence, seen, investigatedAt: newest.investigatedAt, investigatedSeen: seen, verdict: "detector-wrong", failures: 0, finding: newest.finding, model: newest.model, runId: newest.runId,
    issueNumber: null, filedAt: null, reportedSeen: 0, commentedAt: since, attempts: kept?.attempts ?? 0, note: previous !== null ? `previous:${previous}` : kept?.note ?? null,
  };
}

/**
 * Each detector with a `detector:<name>` row or causes it misreads, and where it stands (DetectorHold), given the mirror rows of
 * the filed issues and the recorded deploys (ISO times, oldest first). A detector's misreadings are filed once: when no issue
 * gathers them yet, or after that issue closed as completed and a deploy followed, when one of them has evidence newer than
 * that deploy; the new issue then gathers only those, with only that evidence. Pure.
 */
export function detectorHolds(causes: readonly EvalCause[], issues: ReadonlyMap<number, IssueState>, deploys: readonly string[]): Map<string, DetectorHold> {
  const rows = new Map(causes.filter((c) => isDetectorKey(c.key)).map((c) => [c.detector, c]));
  const members = new Map<string, EvalCause[]>();
  for (const c of causes) if (misreads(c)) members.set(c.detector, [...members.get(c.detector) ?? [], c]);
  const out = new Map<string, DetectorHold>();
  for (const d of new Set([...rows.keys(), ...members.keys()])) {
    const row = rows.get(d) ?? null, m = members.get(d) ?? [];
    const h: DetectorHold = { detector: d, muted: null, liftedAt: null, file: null };
    if (row?.state === "filing") h.muted = { issue: null };
    else if (row && row.issueNumber !== null) {
      const it = issues.get(row.issueNumber);
      const lift = it && it.state !== "OPEN" && it.closed_at ? deploys.find((x) => x > it.closed_at!) : undefined;
      if (!lift) h.muted = { issue: row.issueNumber };
      else {
        h.liftedAt = lift;
        const declined = it!.state_reason === "NOT_PLANNED" || it!.state_reason === "DUPLICATE";
        const fresh = newerThan(m, lift);
        if (!declined && fresh.length) h.file = { row: gathered(d, row, fresh, row.issueNumber, lift), members: fresh.map((c) => c.key), previous: row.issueNumber };
      }
    } else {
      const since = row?.commentedAt ?? null, left = newerThan(m, since);
      if (left.length && (row?.attempts ?? 0) >= FILE_MAX_ATTEMPTS) h.muted = { issue: null, failed: true };
      else if (left.length) h.file = { row: gathered(d, row, left, null, since), members: left.map((c) => c.key), previous: previousOf(row?.note ?? null) };
    }
    if (h.file) h.muted = { issue: null };
    out.set(d, h);
  }
  return out;
}

/** Whether its detector's hold keeps cause `c` from being filed or linked: `muted`, `stale` (no evidence since the deploy that lifted it), or null. */
export function holdOf(c: EvalCause, holds: ReadonlyMap<string, DetectorHold>): "muted" | "stale" | null {
  const h = isDetectorKey(c.key) ? undefined : holds.get(c.detector);
  if (!h) return null;
  if (h.muted) return "muted";
  return h.liftedAt !== null && !c.evidence.some((e) => e.at > h.liftedAt!) ? "stale" : null;
}

/**
 * One thing the filing does: end a cause whose issue was declined, open a cause again whose issue was closed before it came
 * back, save a detector's `detector:<name>` row before it is filed (`members`: the causes it gathers), hold a cause back while
 * its detector's issue mutes it (`issue`: that issue, null while it is being filed or, with `failed`, after its create failed
 * FILE_MAX_ATTEMPTS times), comment, or file.
 */
export type FilingStep =
  | { kind: "decline"; cause: EvalCause }
  | { kind: "reopen"; cause: EvalCause }
  | { kind: "detector"; cause: EvalCause; members: string[] }
  | { kind: "muted"; cause: EvalCause; issue: number | null; failed?: boolean }
  | { kind: "comment"; cause: EvalCause }
  | { kind: "file"; cause: EvalCause; finding: EvalFinding; previous: number | null; members?: string[] };

/** What the filing would do now with the stored causes, given the mirror rows of their issues (by number) and the recorded deploys (oldest first). Pure. */
export function filingPlan(causes: readonly EvalCause[], issues: ReadonlyMap<number, IssueState>, nowMs: number, deploys: readonly string[]): FilingStep[] {
  const out: FilingStep[] = [];
  const rows: FilingStep[] = [];
  const files: FilingStep[] = [];
  const muted: FilingStep[] = [];
  const holds = detectorHolds(causes, issues, deploys);
  for (const h of holds.values()) {
    const f = h.file && findingOf(h.file.row.finding);
    if (!h.file || !f) continue;
    out.push({ kind: "detector", cause: h.file.row, members: h.file.members });
    rows.push({ kind: "file", cause: h.file.row, finding: f, previous: h.file.previous, members: h.file.members });
  }
  const fileIfDue = (c: EvalCause, previous: number | null) => {
    if (c.verdict !== "defect" || c.attempts >= FILE_MAX_ATTEMPTS) return;
    const f = findingOf(c.finding);
    if (!f) return;
    const hold = holdOf(c, holds);
    if (hold === "muted") muted.push({ kind: "muted", cause: c, ...holds.get(c.detector)!.muted! });
    else if (hold === null) files.push({ kind: "file", cause: c, finding: f, previous });
  };
  for (const c of causes) {
    // A detector's row is filed above, and gets no comment or decline: new misreadings wait for its issue to close.
    if (isDetectorKey(c.key)) continue;
    if (c.state === "investigated" && c.issueNumber === null) { fileIfDue(c, previousOf(c.note)); continue; }
    if (c.state !== "filed" || c.issueNumber === null) continue;
    const it = issues.get(c.issueNumber);
    if (it && it.state !== "OPEN") {
      if (it.state_reason === "NOT_PLANNED" || it.state_reason === "DUPLICATE") out.push({ kind: "decline", cause: c });
      else if (it.closed_at && c.evidence.some((e) => e.at > it.closed_at!)) {
        const again: EvalCause = { ...c, state: "investigated", issueNumber: null, filedAt: null, commentedAt: null, reportedSeen: 0, attempts: 0, note: `previous:${c.issueNumber}` };
        out.push({ kind: "reopen", cause: again });
        fileIfDue(again, c.issueNumber);
      }
      continue;
    }
    const last = c.commentedAt ?? c.filedAt;
    if (c.seen > c.reportedSeen && !(last && nowMs - Date.parse(last) < REINVESTIGATE_MS)) out.push({ kind: "comment", cause: c });
  }
  return [...out, ...rows, ...files, ...muted];
}

/** How posted text is made public: which repos may be named, and the last pass (src/eval/public.ts). */
export type DraftCtx = { isPublic: (repo: string) => boolean; scrub: Scrub };

/** The issue exactly as it is posted: the template over the scrubbed finding, and the whole title and body scrubbed again. */
export function issueDraft(c: EvalCause, f: EvalFinding, ctx: DraftCtx, previous: number | null, members: readonly string[] = []): { title: string; body: string } {
  const g = scrubFinding(f, ctx.scrub);
  return { title: ctx.scrub(evalIssueTitle(g)).slice(0, ISSUE_TITLE_MAX), body: ctx.scrub(evalIssueBody(c, g, ctx.isPublic, previous, [], members)) };
}

/** The new-evidence comment exactly as it is posted. */
export function commentDraft(c: EvalCause, ctx: DraftCtx): string {
  return ctx.scrub(evalComment(c, ctx.isPublic));
}

/** The draft context of now: the repos' visibility and the names the scrub takes out. */
export async function draftCtx(db: Db): Promise<DraftCtx> {
  const [repos, scrub] = await Promise.all([loadRepos(db, { all: true }), loadScrubber(db)]);
  return { isPublic: (r) => repos.get(r)?.visibility === "public", scrub };
}

/** The mirror rows of the issues filed for `causes` on `repo`, by number. */
export async function filedIssues(db: Db, repo: string, causes: readonly EvalCause[]): Promise<Map<number, IssueState>> {
  const filed = causes.filter((c) => c.state === "filed" && c.issueNumber !== null);
  const rows = await loadItems(db, filed.map((c) => ({ repo, number: c.issueNumber! })), "full");
  return new Map(filed.flatMap((c) => { const it = rows.get(`${repo}#${c.issueNumber}`); return it ? [[c.issueNumber!, { state: it.state, state_reason: it.state_reason, closed_at: it.closed_at }] as const] : []; }));
}

/** Files, comments and declines on the eval repo `repo` for every stored cause that is due. */
export async function runEvalFiling(db: Db, o: { repo: string; by: By }, log: (l: string) => void = console.log, deps: FileDeps = defaultFileDeps()): Promise<FileSummary> {
  const s: FileSummary = { filed: [], commented: [], declined: 0, failed: [], unknown: [], note: null };
  const g = await guardRepo(db, o.repo, null, o.by);
  if ("refused" in g) { s.note = g.refused; log(`eval filing: ${s.note}; nothing posted`); return s; }
  const now = deps.now(), nowIso = now.toISOString();
  let causes = [...(await loadEvalCauses(db)).values()];
  const settled = await settleStuck(db, o.repo, causes, now, log);
  if (settled.length) { await saveEvalCauses(db, settled); causes = [...(await loadEvalCauses(db)).values()]; }
  const ctx = await draftCtx(db);
  const w: Writer = { db, login: ACTOR };

  const plan = filingPlan(causes, await filedIssues(db, o.repo, causes), now.getTime(), (await loadReleases(db)).map((r) => r.at));
  for (const step of plan) {
    const c = step.cause;
    if (step.kind === "decline") { await saveEvalCauses(db, [{ ...c, state: "declined" }]); s.declined++; continue; }
    if (step.kind === "reopen" || step.kind === "detector") { await saveEvalCauses(db, [c]); continue; }
    if (step.kind !== "comment") continue;
    try {
      const r = await ghComment(w, g, deps.exec, "eval-comment", { repo: o.repo, number: c.issueNumber!, pr: false }, { by: "fixed" }, commentDraft(c, ctx), { cause: c.key });
      if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
      await saveEvalCauses(db, [{ ...c, commentedAt: nowIso, reportedSeen: c.seen }]);
      s.commented.push(c.issueNumber!);
      log(`  ${c.key}: new evidence added to issue ${c.issueNumber}`);
    } catch (e) {
      s.failed.push(c.key);
      log(`  ${c.key}: comment on issue ${c.issueNumber} failed: ${oneLine(e)}`);
    }
  }

  // New issues, each from the cause as stored now (another process may have moved it).
  let labelled = false;
  for (const step of plan) {
    if (step.kind !== "file") continue;
    const c = (await loadEvalCauses(db, [step.cause.key])).get(step.cause.key);
    if (!c || c.state !== "investigated" || c.issueNumber !== null) continue;
    const r = await fileOne(db, w, g, deps, o.repo, c, issueDraft(c, step.finding, ctx, step.previous, step.members), step.finding.severity, nowIso, labelled, log);
    labelled ||= r.labelled;
    if (r.kind === "filed") s.filed.push(r.issue);
    else if (r.kind === "failed") s.failed.push(c.key);
    else if (r.kind === "unknown") { s.unknown.push(c.key); break; }
    else if (r.kind === "later") { s.later = r.reason; break; }
  }
  for (const d of new Set(plan.flatMap((x) => (x.kind === "muted" && x.failed ? [x.cause.detector] : [])))) {
    log(`  ${detectorKey(d)}: not filed in ${FILE_MAX_ATTEMPTS} attempts; the detector's other causes stay held back until an operator looks`);
  }
  const muted = plan.filter((x) => x.kind === "muted").length;
  log(`eval filing on ${o.repo}: ${s.filed.length} filed, ${s.commented.length} comments, ${s.declined} declined, ${s.failed.length} failed, ${s.unknown.length} unknown${muted ? `, ${muted} held back by their detector's issue` : ""}`);
  return s;
}

type One = { labelled: boolean } & ({ kind: "filed"; issue: number } | { kind: "skipped" } | { kind: "failed" | "unknown" | "later"; reason: string });

async function fileOne(db: Db, w: Writer, g: GuardedRepo, deps: FileDeps, repo: string, c: EvalCause, draft: { title: string; body: string }, severity: string, nowIso: string, labelled: boolean, log: (l: string) => void): Promise<One> {
  if (!labelled) {
    try { await ensureLabel(w, g, deps.exec, { repo, ...EVAL_LABEL }); } catch (e) { log(`  label ${EVAL_LABEL.name}: ${oneLine(e)}`); return { labelled: false, kind: "later", reason: `label ${EVAL_LABEL.name} could not be made: ${oneLine(e)}` }; }
  }
  const attempts = c.attempts + 1;
  if (!await claimEvalFiling(db, c.key, "investigated", attempts, nowIso)) return { labelled: true, kind: "skipped" };
  let made: { number: number; url: string };
  try {
    made = await createIssue(w, g, deps.exec, { repo, target: target(repo), title: draft.title, body: draft.body, action: "eval-issue", labels: [EVAL_LABEL.name] },
      { by: "model", kind: "issue", model: c.model }, { cause: c.key, severity });
  } catch (e) {
    const reason = oneLine(e);
    if (e instanceof IssueError && (e.later || e.unsettled)) {
      await saveEvalCauses(db, [{ ...c, state: "investigated", filedAt: null }]);
      return { labelled: true, kind: "later", reason };
    }
    if (!(e instanceof IssueError) || !e.clear) { log(`  ${c.key}: outcome unknown, check GitHub: ${reason}`); return { labelled: true, kind: "unknown", reason }; }
    await saveEvalCauses(db, [{ ...c, state: "investigated", filedAt: null, attempts, note: reason }]);
    log(`  ${c.key}: not filed: ${reason}`);
    return { labelled: true, kind: "failed", reason };
  }
  await saveEvalCauses(db, [{ ...c, state: "filed", attempts, issueNumber: made.number, filedAt: nowIso, reportedSeen: c.seen, commentedAt: null, note: null }]);
  log(`  ${c.key}: filed ${made.url}`);
  return { labelled: true, kind: "filed", issue: made.number };
}
