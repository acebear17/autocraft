// The grooming of AutoCraft's own open issues (step `groom`, one job per repo): close an issue AutoCraft filed once the work it
// asks for landed on the default branch through someone's pull request or commit that did not close it.
//   1. Candidates (src/groom/candidates.ts, no model): open issues authored by one of AutoCraft's own logins, which the item core
//      is not working on, with a pull request merged into the default branch since they were opened that names them; on the
//      daily sweep also commits their timelines show that the default branch contains. Each reference is stored once.
//   2. Confirm (groom.confirm, Sonnet with a read-only checkout of the default branch): an issue with a reference not checked yet
//      is judged done, partly or not done with every reference it has, each place of its evidence checked to exist.
//   3. Act (src/groom/act.ts): done closes the issue as completed with a comment naming the references; partly comments what is
//      missing, once per new reference; not done writes nothing.
// Writes go through src/github/write.ts under a repo grant for comments: the repo's switch and the global switch hold for the
// pipeline's own runs. Issues people opened are never candidates, nor are those the GitHub App filed for a Discord reporter.
// The command line is src/groom/cli.ts.
import { createHash } from "node:crypto";
import { isHalt, NoTakerError, poolRoom } from "../agents/call.ts";
import { runModelStep } from "../agents/step.ts";
import { GROOM_CONFIRM } from "../agents/steps.ts";
import { pool } from "../classify/run.ts";
import {
  addGroomFailure, addGroomRefs, loadDefaultBranch, loadGroomIssues, loadGroomRefs, loadMergedPrs, loadMergeState,
  saveGroomCheck, saveGroomMark, settleGoneRefs, type GroomIssue, type GroomRef,
} from "../data/groom/index.ts";
import { BOT_FILED_MARK } from "../discord/limits.ts";
import type { Db } from "../db/index.ts";
import type { Exec } from "../github/git.ts";
import { guardRepo, type By, type GuardedRepo } from "../github/guard.ts";
import { ownLoginTest } from "../github/identity.ts";
import type { Querier } from "../mirror.ts";
import { CLAUDE_PROMPTS } from "../prompts/index.ts";
import { jobItem } from "../runner/job-items.ts";
import { REPO_PATH } from "../sandbox/command.ts";
import { actOnVerdict, GROOM_ACTOR, refName, type ActCtx } from "./act.ts";
import { commitKey, fileKey, isFollowUp, locationChange, mergedReferences, onDefaultBranch, pullsOfCommit, readTimelines, type GhRead, type Reference } from "./candidates.ts";
import { locationOf } from "../effects/followup-template.ts";
import { confirmInput, evidenceHolds, type DiffOf, type ShownRef } from "./confirm.ts";
import type { GroomInput, GroomReply } from "./prompt.ts";
import { GROOM_MAX_CHECKS, GROOM_MAX_FAILURES } from "./schedule.ts";

const PROMPT = CLAUDE_PROMPTS["groom.confirm"];


export type GroomParams = { repo: string; sweep?: boolean; by: By; dryRun?: boolean; stopping?: () => Promise<boolean>; onHandled?: (n: number) => void };

export type GroomDeps = {
  now: () => Date;
  /** Live reads before a write, the timelines, and the GraphQL writes. */
  querier: Querier;
  /** gh writes (comments). */
  exec: Exec;
  /** gh reads (the compare of a commit with the default branch). */
  gh: GhRead;
  diffOf: DiffOf;
  /** A read-only checkout of the repo's default branch head, or null. */
  checkout: (db: Db, repo: string) => Promise<string | null>;
  /** The confirm call, in place of the real model call (tests); its reply's evidence is checked like the real one's. */
  confirm?: (input: GroomInput) => Promise<{ value: GroomReply; model: string } | null>;
};

export type GroomSummary = {
  runId: string; dryRun: boolean; swept: boolean;
  /** Own open issues looked at, and those with at least one reference. */
  issues: number; candidates: number;
  newRefs: number; checked: number; done: number; partly: number; notDone: number; noAnswer: number; waiting: number;
  closed: number; commented: number; failed: number;
  note: string | null;
  /** Dry run: one line per candidate issue with its references and stored verdict. */
  lines: string[];
};

export async function defaultGroomDeps(db: Db): Promise<GroomDeps> {
  const [{ Client }, { exec }, { gh, ghDiff }, { baseCheckout }] = await Promise.all([
    import("../mirror.ts"), import("../github/git.ts"), import("../task/review/diff.ts"), import("../dupes/compare.ts"),
  ]);
  const { ghDiffOf } = await import("./confirm.ts");
  const ghRead: GhRead = (args) => gh(args);
  return {
    now: () => new Date(), querier: new Client(500), exec, gh: ghRead,
    diffOf: ghDiffOf(ghRead, async (repo, n) => { const d = await ghDiff(repo, n); return d.ok ? d : { ok: false, error: d.error }; }),
    checkout: (_db, repo) => baseCheckout(db, repo),
  };
}

const oneLine = (e: unknown): string => String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300);
const due = (r: GroomRef): boolean => r.checkedAt === null && r.failures < GROOM_MAX_FAILURES;

/** The issue's rows of its latest check: those with the newest checked_at and a verdict. */
function latestCheck(rows: readonly GroomRef[]): GroomRef[] {
  const at = rows.reduce<string | null>((m, r) => (r.verdict && r.checkedAt && (!m || r.checkedAt > m) ? r.checkedAt : m), null);
  return at ? rows.filter((r) => r.checkedAt === at && r.verdict) : [];
}

/** One run over a repo: candidates, the checks due, and the writes their verdicts ask for. */
export async function runGroom(db: Db, p: GroomParams, log: (l: string) => void = console.log, deps?: GroomDeps): Promise<GroomSummary> {
  const d = deps ?? await defaultGroomDeps(db);
  const now = d.now(), nowIso = now.toISOString();
  const runId = `groom-${p.repo}-${nowIso.replace(/[-:]/g, "").slice(0, 15)}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 48);
  const s: GroomSummary = { runId, dryRun: !!p.dryRun, swept: false, issues: 0, candidates: 0, newRefs: 0, checked: 0, done: 0, partly: 0, notDone: 0, noAnswer: 0, waiting: 0, closed: 0, commented: 0, failed: 0, note: null, lines: [] };
  const repo = p.repo;
  const branch = await loadDefaultBranch(db, repo) ?? "main";

  // The grant first: a repo whose writes are refused gets no model call either (a dry run only reads).
  let g: GuardedRepo | null = null;
  if (!p.dryRun) {
    const got = await guardRepo(db, repo, "comment", p.by);
    if ("refused" in got) { s.note = got.refused; log(`groom ${repo}: ${s.note}; nothing done`); return s; }
    g = got;
  }

  // 1. Candidates.
  const isOwn = await ownLoginTest(db, repo);
  const [{ issues, held }, merges] = await Promise.all([loadGroomIssues(db, repo), loadMergeState(db, repo, branch)]);
  // An issue the GitHub App filed for a Discord reporter ("Submit for me") is the reporter's, though its author is an own login.
  const own = issues.filter((i) => isOwn(i.author) && !held.has(i.number) && !i.body.includes(BOT_FILED_MARK));
  const ownBy = new Map(own.map((i) => [i.number, i]));
  s.issues = own.length;
  const since = own.reduce((m, i) => (i.createdAt && i.createdAt < m ? i.createdAt : m), nowIso);
  const prs = own.length ? await loadMergedPrs(db, repo, branch, since) : [];
  const titles = new Map<string, string>(prs.map((pr) => [`pr:${pr.number}`, pr.title ?? ""]));
  const found = mergedReferences(own, prs);
  const stored = await loadGroomRefs(db, repo);
  const storedKeys = new Set(stored.map((r) => `${r.number}\n${r.key}`));
  // A sweep with no own issue has no timeline to read and is done; one whose timelines could not be read runs again next time.
  if (p.sweep && !own.length) s.swept = true;
  else if (p.sweep) {
    try {
      const timelines = await readTimelines(d.querier, repo, own.map((i) => i.number));
      for (const [n, commits] of timelines) {
        const prRefs = new Set((found.get(n) ?? []).map((r) => r.pr));
        for (const c of commits) {
          // A commit of a pull request that is already a reference of the issue is the same work.
          // So is one stored as a change of the Location file.
          if (c.prs.some((x) => prRefs.has(x)) || storedKeys.has(`${n}\n${commitKey(c.sha)}`) || storedKeys.has(`${n}\n${fileKey(c.sha)}`)) continue;
          try {
            if (!await onDefaultBranch(d.gh, repo, branch, c.sha)) continue;
          } catch (e) { log(`  #${n}: ${oneLine(e)}; looked at again on the next sweep`); continue; }
          (found.get(n) ?? found.set(n, []).get(n)!).push({ key: commitKey(c.sha), at: c.at || null, sha: c.sha });
          titles.set(commitKey(c.sha), c.title);
        }
      }
      s.swept = true;
    } catch (e) {
      log(`groom ${repo}: timelines not read: ${oneLine(e)}; the sweep runs again next time`);
    }
  }
  // On the sweep, a follow-up whose Location file changed on the default branch since it was filed: the newest such commit is a
  // reference, so the check judges whether the defect is gone, unless it belongs to a pull request that is a reference already.
  // A file or commit that could not be read is looked at on the next sweep.
  if (p.sweep) {
    for (const i of own) {
      const at = locationOf(i.body);
      if (!at || !i.createdAt || !isFollowUp(i)) continue;
      const known = (k: string): boolean => storedKeys.has(`${i.number}\n${k}`) || (found.get(i.number) ?? []).some((r) => r.key === k);
      const prRefs = new Set((found.get(i.number) ?? []).flatMap((r) => (r.pr === undefined ? [] : [r.pr])));
      let c: Awaited<ReturnType<typeof locationChange>>;
      try {
        c = await locationChange(d.gh, repo, branch, at.file, i.createdAt);
        if (!c || known(fileKey(c.sha)) || known(commitKey(c.sha))) continue;
        // A commit of a pull request that is already a reference of the issue is the same work.
        if (prRefs.size && (await pullsOfCommit(d.gh, repo, c.sha)).some((x) => prRefs.has(x))) continue;
      } catch (e) { log(`  #${i.number}: ${oneLine(e)}; looked at again on the next sweep`); continue; }
      (found.get(i.number) ?? found.set(i.number, []).get(i.number)!).push({ key: fileKey(c.sha), at: c.at, sha: c.sha, location: at.file });
      titles.set(fileKey(c.sha), c.title);
    }
  }
  const fresh = [...found].flatMap(([number, refs]) => refs.filter((r) => !storedKeys.has(`${number}\n${r.key}`)).map((r) => ({ repo, number, key: r.key, refAt: r.at, title: titles.get(r.key) ?? "", foundAt: nowIso })));
  s.newRefs = fresh.length;
  if (p.dryRun) return dryRunLines(s, own, found, stored, fresh, log);

  await addGroomRefs(db, fresh);
  await saveGroomMark(db, repo, { mergedSeen: merges.latest ?? "", mergedCount: merges.count, ...(s.swept && { sweptAt: nowIso }) });
  // Due references of issues that are no longer open are settled, so a reopened issue is not judged again on them.
  const openNumbers = new Set(issues.map((i) => i.number));
  await settleGoneRefs(db, repo, [...new Set(stored.filter((r) => r.checkedAt === null && !openNumbers.has(r.number)).map((r) => r.number))], nowIso);

  const rows = (await loadGroomRefs(db, repo, own.map((i) => i.number)));
  const byIssue = new Map<number, GroomRef[]>();
  for (const r of rows) (byIssue.get(r.number) ?? byIssue.set(r.number, []).get(r.number)!).push(r);
  s.candidates = byIssue.size;
  const x: ActCtx = { db, w: { db, login: GROOM_ACTOR }, g: g!, q: d.querier, exec: d.exec, repo, branch, log };
  const refOf = (r: GroomRef): ShownRef => {
    const base = { key: r.key, at: r.refAt, title: titles.get(r.key) || r.title };
    if (r.key.startsWith("pr:")) return { ...base, pr: Number(r.key.slice(3)) };
    if (r.key.startsWith("file:")) return { ...base, sha: r.key.slice("file:".length), location: locationOf(ownBy.get(r.number)?.body ?? "")?.file ?? "" };
    return { ...base, sha: r.key.slice("commit:".length) };
  };

  // A verdict an earlier run could not write in full (a failed write, a stop between comment and close) is written first. Its
  // comment names what the confirm path's did (every reference for done, those of its own check for partly), so the write layer
  // knows a comment that was posted though its record was lost.
  for (const [n, list] of byIssue) {
    if (list.some(due)) continue;
    const last = latestCheck(list);
    if (last.length && (last[0]!.verdict === "done" || last[0]!.verdict === "partly")) count(s, await actOnVerdict(x, n, last, (last[0]!.verdict === "done" ? list : last).map((r) => r.key)));
  }

  // 2. Confirm, then 3. act, one issue at a time per Task Runner slot.
  const dueAll = [...byIssue].filter(([, list]) => list.some(due)).map(([n, list]) => ({ issue: ownBy.get(n)!, list }));
  // At most GROOM_MAX_CHECKS checks per run, which is what the job's deadline allows for (src/runner/deadlines.ts); the rest stay due.
  const todo = dueAll.slice(0, GROOM_MAX_CHECKS);
  s.waiting += dueAll.length - todo.length;
  if (todo.length) {
    const dir = await d.checkout(db, repo).catch((e: unknown) => { log(`groom ${repo}: checkout failed: ${oneLine(e)}`); return null; });
    if (!dir) {
      s.waiting = todo.length;
      log(`groom ${repo}: no checkout of ${branch}; ${todo.length} checks wait for the next run`);
    } else {
      let handled = 0;
      await pool(todo.map(({ issue, list }) => async () => {
        if (await p.stopping?.()) { s.waiting++; return; }
        const keys = list.filter(due).map((r) => r.key);
        const got = await confirmOne(db, d, dir, runId, repo, issue, list.map(refOf), log);
        if (got === "halt" || got === "lost") { s.waiting++; return; }
        if (got === "unread") {
          // A diff that could not be read is no ground for a verdict that is kept; the check is made again (a count, so a diff that never reads stops).
          s.waiting++;
          await addGroomFailure(db, repo, issue.number, keys);
          await jobItem(db, repo, issue.number, "groom: a diff could not be read; checked again on the next run", log);
          return;
        }
        p.onHandled?.(++handled);
        s.checked++;
        if (!got) {
          s.noAnswer++;
          await addGroomFailure(db, repo, issue.number, keys);
          await jobItem(db, repo, issue.number, "groom: no valid answer; checked again on the next run", log);
          return;
        }
        const v = got.value;
        await saveGroomCheck(db, repo, issue.number, keys, { verdict: v.verdict, evidence: v.evidence, missing: v.missing, model: got.model, at: d.now().toISOString() });
        s[v.verdict === "done" ? "done" : v.verdict === "partly" ? "partly" : "notDone"]++;
        await jobItem(db, repo, issue.number, `groom: ${v.verdict} (${keys.map(refName).join(", ")})`, log);
        if (v.verdict === "not-done") return;
        const after = await loadGroomRefs(db, repo, [issue.number]);
        count(s, await actOnVerdict(x, issue.number, after.filter((r) => keys.includes(r.key)), (v.verdict === "done" ? after : after.filter((r) => keys.includes(r.key))).map((r) => r.key)));
      }), d.confirm ? todo.length : poolRoom(db, () => [repo], (i) => [{ repo, number: todo[i]!.issue.number }], { promptId: PROMPT.id }), {
        // A unit left unstarted, or whose call no Task Runner took, waits without a count.
        skipped: () => { s.waiting++; },
      });
    }
  }

  log(`groom ${repo}: ${s.issues} own open issues, ${s.candidates} with references (${s.newRefs} new${s.swept ? ", timelines swept" : ""}); ${s.checked} checked: ${s.done} done, ${s.partly} partly, ${s.notDone} not done, ${s.noAnswer} without an answer, ${s.waiting} waiting; ${s.closed} closed, ${s.commented} commented, ${s.failed} writes failed`);
  return s;
}

function count(s: GroomSummary, r: Awaited<ReturnType<typeof actOnVerdict>>): void {
  if (r === "closed") s.closed++;
  else if (r === "commented") s.commented++;
  else if (r === "failed") s.failed++;
}

/**
 * One confirm call: the reply when it is valid and its evidence holds; null when not, or when the call failed (the issue counts the
 * failure, the others go on); "halt" when the job was cancelled or stops; "lost" when the call was lost in transit (the model never
 * judged, so it is not counted); "unread" when a diff the call needs could not be read (no call is made). A call no Task Runner
 * takes (NoTakerError) is thrown to the pool, which counts the unit as skipped for want of a taker rather than as ran, so the
 * planner parks the job until the Task Runners change instead of queuing it again on every unrelated change.
 */
async function confirmOne(db: Db, d: GroomDeps, dir: string, runId: string, repo: string, issue: GroomIssue, refs: ShownRef[], log: (l: string) => void): Promise<{ value: GroomReply; model: string } | null | "halt" | "lost" | "unread"> {
  const shown = await confirmInput(repo, issue, refs, d.diffOf);
  if (shown.unavailable.length) {
    log(`  #${issue.number}: no diff of ${shown.unavailable.join(", ")}; it waits for the next run`);
    return "unread";
  }
  const input = { ...shown.input, repo_dir: REPO_PATH };
  try {
    if (d.confirm) {
      const r = await d.confirm(input);
      return r && await evidenceHolds(dir, r.value) ? r : null;
    }
    const r = await runModelStep(db, GROOM_CONFIRM, input, {
      model: PROMPT.models[0]!, checkout: dir, ctx: { holds: (reply) => evidenceHolds(dir, reply) },
      usage: { run: runId, agent: `groom-${createHash("sha1").update(`${repo}#${issue.number}`).digest("hex").slice(0, 10)}`, stage: "groom", items: (ok) => (ok ? 1 : 0) },
    });
    if (!r.ok && r.lost) {
      log(`  #${issue.number}: the check call was lost; it waits for the next run`);
      return "lost";
    }
    return r.ok ? { value: r.value, model: r.model || PROMPT.models[0]! } : null;
  } catch (e) {
    if (e instanceof NoTakerError) {
      log(`  #${issue.number}: no Task Runner took the check; it waits for the next run`);
      throw e;
    }
    if (isHalt(e)) {
      log(`  #${issue.number}: the job stopped; the check waits for the next run`);
      return "halt";
    }
    log(`  #${issue.number}: the check failed: ${oneLine(e)}`);
    return null;
  }
}

function dryRunLines(s: GroomSummary, own: GroomIssue[], found: Map<number, Reference[]>, stored: GroomRef[], fresh: { number: number; key: string }[], log: (l: string) => void): GroomSummary {
  const freshKeys = new Set(fresh.map((f) => `${f.number}\n${f.key}`));
  const byIssue = new Map<number, GroomRef[]>();
  for (const r of stored) (byIssue.get(r.number) ?? byIssue.set(r.number, []).get(r.number)!).push(r);
  for (const i of own) {
    const refs = [...new Set([...(found.get(i.number) ?? []).map((r) => r.key), ...(byIssue.get(i.number) ?? []).map((r) => r.key)])];
    if (!refs.length) continue;
    s.candidates++;
    const last = latestCheck(byIssue.get(i.number) ?? []);
    const verdict = last.length ? `${last[0]!.verdict}${last[0]!.acted !== "none" ? `, ${last[0]!.acted}` : ""}` : "not checked";
    const line = `#${i.number} ${i.title.slice(0, 80)}: ${refs.map((k) => `${refName(k)}${freshKeys.has(`${i.number}\n${k}`) ? " (new)" : ""}`).join(", ")}; ${verdict}`;
    s.lines.push(line);
    log(`  ${line}`);
  }
  log(`groom: ${s.issues} own open issues, ${s.candidates} with references, ${s.newRefs} new; dry run, nothing written`);
  return s;
}
