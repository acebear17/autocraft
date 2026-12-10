// The item core's effect writers (design 3.6): each effect kind through src/github/write.ts, under the core's grant for the
// item (src/github/guard.ts guardCoreEffect) and as the person `as` names, else the app. Installed once by the effects step
// (src/runner/core-steps.ts) with installEffectWriters. A write GitHub refuses for good (4xx other than a rate limit) is an
// Error; anything else an InfraError on the github layer; the outbox retries both on its series and lists the last failure.
// A writer that creates a comment or an issue first looks on GitHub for the row's marker when an earlier send may have made
// it (mayHaveSent), and returns what it finds instead of writing again.
import type { Db } from "../db/index.ts";
import type { Effect, EffectRow, RestartResult } from "./contract.ts";
import { effectMarker, FOLLOW_UP_CAPPED, mayHaveSent, type EffectWriters, type OutboxBatch } from "./outbox.ts";
import { clearEffectError } from "../data/effects/index.ts";
import { comparedIssuesOf, FollowUpCapError, followUpCapHold } from "./followups.ts";
import { t } from "../i18n/index.ts";
import { InfraError } from "./infra.ts";
import { itemId, type ItemKey } from "../item/contract.ts";
import { redMainWriters } from "../item/red-main-pr.ts";
import { carryWriters } from "../item/carry.ts";
import type { NoticeSender } from "./notice.ts";
import { guardCoreDismiss, guardCoreEffect, guardCoreFiling, guardCoreRuns, guardReads, liveOf, type GuardReads, type Live } from "../github/guard.ts";
import { closeItem, createIssue, duplicateClose, ensureLabel, ghApproveRun, ghComment, ghDeleteOwnBranch, ghDismissReview, ghEditComment, ghEditOwnPr, ghOwnReview, ghRerunFailed, ghRestartRuns, httpStatus, NOT_WAITING, type CloseHow } from "../github/write.ts";
import { authFailure, defaultLaneDeps, laneOf } from "../github/user-lane.ts";
import { readGate } from "../merge/changes-requested.ts";
import { queueBuildCheck } from "../task/build-check.ts";
import type { Note } from "../github/note.ts";
import { writeStatusComment } from "../prstatus/write.ts";
import { writeMergeCheck } from "../merge/check.ts";
import { CI_RERUN_ID, ciRepos, rerunCi } from "../autoci/index.ts";
import { readLive } from "../github/live.ts";
import { loadItemRow } from "../data/item/index.ts";
import { loadRestrictedOf } from "../data/access/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadRunApprovals, notWaitingKey, RUNS_DENIED, saveRunResults } from "../data/merge/index.ts";
import { NO_PERMISSION } from "../merge/ci-approval.ts";
import type { WaitingRun } from "../data/merge/types.ts";
import { exec as realExec, type Exec, type ExecResult } from "../github/git.ts";
import { Client, type Querier } from "../mirror.ts";
import { slugOf } from "../owners.ts";
import { envVar } from "../env.ts";
import { readKeyFile, readTokenFile, type DiscordKeys } from "../discord/keys.ts";
import type { ThreadRest } from "../discord/threads.ts";
import { noticeSenderOf } from "../discord/alerts.ts";
import { RestClient } from "../discord/rest.ts";
import { discordReplyWriter } from "../discord/reply-v2.ts";
import { claimForWork, issueInfo, pullRequestInfo, releaseItem } from "../github/claim.ts";
import { pipelineMe } from "../github/pipeline-account.ts";
import { ownerOf } from "../owners.ts";
import { forPerson, worked } from "./assignment.ts";
import { COMPARE_MAX_MS, modelFollowUpDupeJudge, sameDefect, sameFileIssues, type FollowUpDupeJudge } from "./followup-dupes.ts";
import { FOLLOWUP_LABEL } from "./followup-template.ts";
import { scoped } from "../runner/job-scope.ts";

/** The audit login of the core's writes. */
export const ACTOR = "core";

export type WriterDeps = {
  exec: Exec; querier: () => Querier; discord: () => ThreadRest | null;
  /** The live read of a PR's state and head (src/github/guard.ts liveOf), for a write that holds only at one head. */
  live?: (db: Db) => Live;
  /** The Discord keys a reply's thread follow is sealed with; null when this process has no key file. */
  discordKeys: () => DiscordKeys | null;
  /** The channel of `notify` effects; null when this instance has no Discord bot. */
  notice: () => NoticeSender | null;
  /** Whether a follow-up is the same defect as an open issue of the same file (src/effects/followup-dupes.ts). */
  followUpJudge: FollowUpDupeJudge;
  /** The repos whose follow-up label the job made sure exists. */
  labelled: () => Set<string>;
  /** The repos whose follow-up label the job could not make: it is not tried again. */
  unlabelled: () => Set<string>;
  /**
   * The transport of a login's own GitHub App user token (src/github/user-lane.ts), for a review posted as its author (ownReview):
   * null without a usable authorization, "transient" when the vault could not refresh it now. Tests replace it.
   */
  userLane?: (db: Db, login: string) => Promise<{ exec: Exec } | null | "transient">;
};

/** The author's user transport from the vault (WriterDeps.userLane). */
async function vaultLane(db: Db, login: string): Promise<{ exec: Exec } | null | "transient"> {
  const deps = await defaultLaneDeps(db);
  if (!deps.vault) return null;
  const t = await deps.vault.userToken(login);
  if (!t.ok) return t.needsSignIn ? null : "transient";
  return laneOf(deps, login, t.access);
}

/** The line a poster gets when their review was not posted for want of their posting authorization. */
const authorizeLine = (ref: string): string => {
  const base = envVar("BASE_URL")?.replace(/\/+$/, "");
  const url = base ? `${base}/verify/runner` : t("AutoCraft's /verify/runner page");
  return t("The review of {ref} on your own Task Runner was not posted: AutoCraft has no authorization to post it as you. Authorize it at {url}; your next reviews are then posted as you.", { ref, url });
};

/**
 * A review that ran on its author's own restricted Task Runner (Effect `comment` with `own`, src/remote/restricted.ts), posted as that
 * author (`as`) with their GitHub App user token only (src/github/write.ts ghOwnReview), never as AutoCraft, and only while that
 * runner is still connected (data/access loadRestrictedOf); otherwise nothing is posted. With no usable token,
 * or one GitHub refuses, nothing is posted anywhere, the poster is told how to authorize where they asked (`own.replyRef`), and the
 * effect ends: the next review after an authorization is posted. Only a review that was posted is also sent to the Discord request
 * (the bot's reply carries the text only after it went out as its author).
 */
async function ownReview(db: Db, d: WriterDeps, e: Of<"comment">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const reads = readsOf(db, batch);
  const g = await grants(db, e, reads);
  if (!e.as) throw new Error(`${itemId(e.item)}: a review run on its author's Task Runner names no author`);
  const tell = async (body: string, what: string): Promise<void> => {
    if (!e.own?.replyRef) return;
    await reply(db, d, { item: e.item, as: null, key: null, kind: "reply", via: "discord", ref: e.own.replyRef, body }, row, batch)
      .catch((x: unknown) => console.error(`effects: the ${what} for ${itemId(e.item)} was not sent: ${x instanceof Error ? x.message : String(x)}`));
  };
  // The last piece is posted last: when it is on GitHub, every piece is.
  if (mayHaveSent(row)) {
    const found = await postedComment(d, e.item, e.more?.length ? pieceRow(row, e.more.length + 1) : row);
    if (found) return found;
  }
  const unauthorized = async (): Promise<unknown> => {
    await tell(authorizeLine(itemId(e.item)), "authorize line");
    return { posted: false, as: e.as, why: "no posting authorization" };
  };
  // Posted only while the author's restricted Task Runner is live and its Discord account still linked to them: a runner that was
  // removed, unlinked or no longer allowed posts nothing, whatever authorization the author has (a dashboard user's sign-in too).
  if (!await loadRestrictedOf(db, e.as)) {
    await tell(t("The review of {ref} on your own Task Runner was not posted: that Task Runner is no longer connected.", { ref: itemId(e.item) }), "not-connected line");
    return { posted: false, as: e.as, why: "no restricted Task Runner" };
  }
  const lane = await (d.userLane ?? vaultLane)(db, e.as);
  if (lane === "transient") throw new InfraError("github", `${itemId(e.item)}: ${e.as}'s posting authorization could not be refreshed now`);
  if (!lane) return await unauthorized();
  // The pieces of a review over the comment limit (`more`) go out one after the other; a resend finds the ones posted by their markers.
  let url: string | null | undefined;
  for (const [i, text] of [e.body, ...(e.more ?? []).map((m, j) => `${m}\n\n${effectMarker(pieceRow(row, j + 2))}`)].entries()) {
    const found = mayHaveSent(row) ? await postedComment(d, e.item, i ? pieceRow(row, i + 1) : row) : null;
    if (found) { url ??= found.url; continue; }
    const r = await ghOwnReview({ db, login: ACTOR }, g.item, lane.exec, "core-own-review", { repo: e.item.repo, number: e.item.number, pr: await isPr(db, e.item, reads) }, noteOf(e), text, { effect: row.id });
    if (r.code !== 0) {
      // A token GitHub refuses (expired, revoked, or without access to the item) is no authorization: the poster is told, not retried.
      const refused = authFailure(new Error(`${r.stderr} ${r.stdout}`));
      if (refused === "waiting-token" || refused === "waiting-permission") return i ? { posted: false, as: e.as, why: "no posting authorization" } : await unauthorized();
      throw failed(`${itemId(e.item)}: the review was not posted as ${e.as}`, r);
    }
    url ??= r.stdout.trim().split("\n").pop() ?? null;
  }
  if (url === undefined) return { url: null, as: e.as };
  await tell([e.body, ...(e.more ?? [])].join("\n"), "review text");
  return { url, as: e.as };
}

type Of<K extends Effect["kind"]> = Extract<Effect, { kind: K }>;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

function failed(what: string, r: ExecResult): Error {
  const why = `${what}: ${oneLine(r.stderr || r.stdout) || `exit code ${r.code}`}`;
  const status = httpStatus(r);
  return status !== null && status >= 400 && status < 500 && status !== 429 ? new Error(why) : new InfraError("github", why);
}

/**
 * What a writer's grant and its own look at the item read: the outbox round's reads (OutboxBatch.reads), else this write's,
 * each once (guardReads).
 */
const readsOf = (db: Db, batch?: OutboxBatch): GuardReads => batch?.reads ?? guardReads(db);

async function grants(db: Db, e: Effect, reads: GuardReads) {
  const g = await guardCoreEffect(db, e.item, e.as, reads);
  if ("refused" in g) throw new Error(g.refused);
  return g;
}

/** Whether the item is a pull request, from the core's row as the grant read it (the mirror's when the row is gone). */
async function isPr(db: Db, item: ItemKey, reads: GuardReads): Promise<boolean> {
  const row = await reads.itemRow(item);
  if (row) return row.kind === "pr";
  return (await loadItems(db, [item], "ref")).get(itemId(item))?.kind === "pr";
}

/** Looking on GitHub starts a little before the row was added, for the clocks of GitHub and this host. */
const LOOKUP_SKEW_MS = 10 * 60_000;
const lookupSince = (row: EffectRow): string => new Date(Date.parse(row.createdAt) - LOOKUP_SKEW_MS).toISOString();

/** The lines `gh api --paginate --jq` printed for the items (comments or issues) whose body holds the row's marker. */
async function marked(d: WriterDeps, item: ItemKey, path: string, select: string, row: EffectRow): Promise<string[]> {
  const jq = `.[] | select(${select}((.body // "") | contains(${JSON.stringify(effectMarker(row))}))) | "\\(.number // "") \\(.html_url)"`;
  const r = await d.exec("gh", ["api", "--paginate", `repos/${slugOf(item.repo)}/${path}${path.includes("?") ? "&" : "?"}since=${lookupSince(row)}&per_page=100`, "--jq", jq]);
  if (r.code !== 0) throw failed(`${itemId(item)}: GitHub could not be read for an earlier send of effect ${row.id}`, r);
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The comment an earlier send of the row posted on the item, found by its marker. */
async function postedComment(d: WriterDeps, item: ItemKey, row: EffectRow): Promise<{ url: string | null } | null> {
  const line = (await marked(d, item, `issues/${item.number}/comments`, "", row))[0];
  return line === undefined ? null : { url: line.split(" ").pop() ?? null };
}

/** The row as the one that sent piece `n` (2 or more) of a split comment: its marker names the piece. */
const pieceRow = (row: EffectRow, n: number): EffectRow => ({ ...row, effect: { ...row.effect, key: `${row.effect.key ?? `id-${row.id}`}:${n}` } });

/**
 * Posts `body` on the item, then each of `more` (a text too long for one comment, split by commentPieces) as a comment of its own,
 * in that order, so the pieces never come out of order and a failed one stops the rest. `body` carries the row's marker
 * (effectMarker); each later piece carries the marker of its own number. A resend finds the pieces it posted by their markers
 * and posts only the others. Returns the first comment's URL.
 */
async function comment(db: Db, d: WriterDeps, e: Effect, body: string, note: Note, action: string, row: EffectRow, reads: GuardReads, more: readonly string[] = []): Promise<{ url: string | null }> {
  const g = await grants(db, e, reads);
  let first: { url: string | null } | null = null;
  for (const [i, text] of [body, ...more.map((m, j) => `${m}\n\n${effectMarker(pieceRow(row, j + 2))}`)].entries()) {
    const sent = i ? pieceRow(row, i + 1) : row;
    const found = mayHaveSent(row) ? await postedComment(d, e.item, sent) : null;
    if (found) { first ??= found; continue; }
    const r = await ghComment({ db, login: ACTOR }, g.item, d.exec, action, { repo: e.item.repo, number: e.item.number, pr: await isPr(db, e.item, reads) }, note, text, { effect: row.id });
    if (r.code !== 0) throw failed(`${itemId(e.item)}: the comment was not posted`, r);
    first ??= { url: r.stdout.trim().split("\n").pop() ?? null };
  }
  return first ?? { url: null };
}

const noteOf = (e: Of<"comment">): Note => (e.note ? { by: "model", kind: e.note.kind, model: e.note.model } : { by: "fixed" });

/** The waiting runs of a fork's PR at `head`: the checks sync's record, else read from GitHub. */
async function waitingRuns(db: Db, d: WriterDeps, item: ItemKey, head: string): Promise<{ runs: WaitingRun[]; failed: Record<string, number> }> {
  const stored = (await loadRunApprovals(db, [item])).get(`${item.repo}#${item.number}@${head}`);
  if (stored && !stored.reread) return { runs: stored.runs, failed: stored.failed };
  const r = await d.exec("gh", ["api", `repos/${slugOf(item.repo)}/actions/runs?head_sha=${head}&status=action_required&per_page=100`]);
  if (r.code !== 0) throw failed(`${itemId(item)}: the runs waiting for approval could not be read`, r);
  type Reply = { workflow_runs?: { id: number; name?: string | null; event?: string; head_sha?: string; head_repository?: { full_name?: string } | null; repository?: { full_name?: string } | null }[] };
  const runs = ((JSON.parse(r.stdout) as Reply).workflow_runs ?? []).filter((w) => w.head_sha === head && w.head_repository?.full_name !== w.repository?.full_name)
    .map((w) => ({ id: w.id, name: w.name ?? "", event: w.event ?? "" }));
  return { runs, failed: stored?.failed ?? {} };
}

/**
 * Approves the fork's runs waiting at the head. A refusal of the identity is stored (RUNS_DENIED), which the facts read as
 * `forkApprovalRefused`. A run GitHub answered 'not waiting for approval' for gets its notWaitingKey mark, which keeps it from being
 * approved again or counted as waiting at this head once a checks sync lists it again.
 */
async function approveRuns(db: Db, d: WriterDeps, e: Of<"approve-runs">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const g = await guardCoreRuns(db, e.item, "approve-ci", e.head, e.as, batch?.reads);
  if ("refused" in g) throw new Error(g.refused);
  const { runs, failed: before } = await waitingRuns(db, d, e.item, e.head);
  const done: number[] = [], left: WaitingRun[] = [];
  const fails: Record<string, number> = { ...before };
  let denied = false, other: string | null = null;
  for (const run of runs) {
    if (run.event !== "pull_request" || notWaitingKey(run.id) in fails) { left.push(run); continue; }
    const r = await ghApproveRun({ db, login: ACTOR }, d.exec, g, run.id, { head: e.head, workflow: run.name, effect: row.id });
    const text = `${r.stderr} ${r.stdout}`;
    if (r.code === 0) done.push(run.id);
    else if (NOT_WAITING.test(text)) { done.push(run.id); fails[notWaitingKey(run.id)] = 1; }
    else if (NO_PERMISSION.test(text)) { denied = true; left.push(run); }
    else { other = oneLine(text) || `exit code ${r.code}`; fails[String(run.id)] = (fails[String(run.id)] ?? 0) + 1; left.push(run); }
  }
  if (denied) fails[RUNS_DENIED] = 1;
  await saveRunResults(db, [{ key: `${e.item.repo}#${e.item.number}@${e.head}`, runs: left, approved: done, failed: fails, approvedNow: done.length > 0 }]);
  if (other) throw new InfraError("github", `${itemId(e.item)}: a run was not approved: ${other}`);
  return { approved: done, ...(denied && { denied: true }) };
}

async function rerunFailed(db: Db, d: WriterDeps, e: Of<"rerun-failed">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const g = await guardCoreRuns(db, e.item, "cifix", e.head, e.as, batch?.reads);
  if ("refused" in g) throw new Error(g.refused);
  const rerun: string[] = [];
  for (const id of e.runIds) {
    // A failed AutoCraft CI check runs again in AutoCraft's build pods; nothing is written to GitHub until its check is.
    if (id === CI_RERUN_ID) {
      const r = await rerunCi(db, { repo: e.item.repo, number: e.item.number, head: e.head }, ACTOR);
      if ("refused" in r) throw new Error(`${itemId(e.item)}: ${r.refused}`);
      rerun.push(id);
      continue;
    }
    const r = await ghRerunFailed({ db, login: ACTOR }, d.exec, g, Number(id), { head: e.head, effect: row.id });
    if (r.code !== 0) throw failed(`${itemId(e.item)}: run ${id} was not rerun`, r);
    rerun.push(id);
  }
  return { rerun };
}

/**
 * Restarts the head's workflow runs that never reported, and in a repo whose CI AutoCraft runs, its AutoCraft CI run there (last,
 * so a send the retry series repeats does not restart it twice); a run still being cancelled is a failure the retry series
 * sends again. In such a repo a workflow read GitHub refuses does not fail the send once the AutoCraft CI run restarted.
 */
async function restartCi(db: Db, d: WriterDeps, e: Of<"restart-ci">, row: EffectRow, batch?: OutboxBatch): Promise<RestartResult> {
  const g = await guardCoreRuns(db, e.item, "cifix", e.head, e.as, batch?.reads);
  if ("refused" in g) throw new Error(g.refused);
  const ours = (await ciRepos(db)).has(e.item.repo);
  const r = await ghRestartRuns({ db, login: ACTOR }, d.exec, g, { effect: row.id });
  if ("off" in r && !ours) throw failed(`${itemId(e.item)}: the CI runs at ${e.head.slice(0, 8)} were not restarted`, r.off);
  if (!("off" in r) && r.waiting.length) throw new InfraError("github", `${itemId(e.item)}: run ${r.waiting.join(", ")} is still being cancelled; it is rerun on the next send`);
  const workflows = "off" in r ? { runs: 0, cancelled: [], rerun: [] } : { runs: r.runs, cancelled: r.cancelled, rerun: r.rerun };
  if (!ours) return workflows;
  const ci = await rerunCi(db, { repo: e.item.repo, number: e.item.number, head: e.head }, ACTOR);
  if ("refused" in ci) {
    if ("off" in r) throw failed(`${itemId(e.item)}: the CI runs at ${e.head.slice(0, 8)} were not restarted`, r.off);
    return { ...workflows, ours: true };
  }
  return { ...workflows, runs: workflows.runs + 1, ciRun: ci.id, ours: true };
}

async function close(db: Db, d: WriterDeps, e: Of<"close">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const reads = readsOf(db, batch);
  const g = await grants(db, e, reads);
  const q = d.querier();
  const live = await readLive(q, e.item.repo, e.item.number);
  if (!live) throw new InfraError("github", `${itemId(e.item)}: GitHub returned no such item`);
  if (live.state !== "OPEN") return { skipped: `already ${live.state.toLowerCase()}` };
  if (e.comment) await comment(db, d, e, `${e.comment}\n\n${effectMarker(row)}`, { by: "fixed-operator" }, "core-close-comment", row, reads);
  let how: CloseHow = e.reason === "completed" ? "COMPLETED" : "NOT_PLANNED";
  if (e.reason === "duplicate" && e.duplicateOf) {
    const kept = await readLive(q, e.duplicateOf.repo, e.duplicateOf.number);
    if (kept) how = duplicateClose({ id: kept.id, pr: kept.type === "PullRequest" }, itemId(e.duplicateOf));
  }
  await closeItem({ db, login: ACTOR }, g.item, q, { repo: e.item.repo, number: e.item.number, id: live.id, pr: live.type === "PullRequest" }, { effect: row.id, head: live.head }, how);
  return { closed: true };
}

async function deleteBranch(db: Db, d: WriterDeps, e: Of<"delete-branch">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const g = await grants(db, e, readsOf(db, batch));
  const pr = (await loadItems(db, [e.item], "pr")).get(itemId(e.item));
  const remote = e.remote ?? (pr?.head_repo && /^[^/]+\/[^/]+$/.test(pr.head_repo) ? pr.head_repo : slugOf(e.item.repo));
  const r = await ghDeleteOwnBranch({ db, login: ACTOR }, g.repo, d.exec, { repo: e.item.repo, remote, branch: e.branch }, { effect: row.id });
  if (r.code !== 0) throw failed(`${e.item.repo}: the branch ${e.branch} was not deleted`, r);
  return { deleted: r.stdout === "gone" ? "gone already" : e.branch };
}

/** What filing a follow-up did: a new issue, or (`commented`) a comment on an open issue of the same defect. */
export type FiledFollowUp = { number: number; url: string; repo: string; commented?: true };

/**
 * Files a follow-up issue; `body` carries the row's marker, by which a resend finds the issue instead. What the filed issue
 * starts (the part's `filedAs`, a regression's fix) is the outbox's, after the write (src/effects/outbox.ts afterIssueFiled).
 * A follow-up that names a file, other than a classed blocking post-merge finding (fixed at once), is first compared with the
 * open follow-up and self-evaluation issues of its repo that name the same file (skipping any already compared on an earlier
 * capped pass): the first that is the same defect gets the follow-up as a comment instead of a new issue (for COMPARE_MAX_MS
 * at most; then the daily cap is checked before filing, throwing FollowUpCapError with the compared issues if held). A new
 * issue gets the follow-up label, made once per repo and job; when the label cannot be made the repo's issues of the job are
 * filed without it.
 */
async function openIssue(db: Db, d: WriterDeps, e: Of<"open-issue">, row: EffectRow, batch?: OutboxBatch): Promise<FiledFollowUp> {
  const g = await guardCoreFiling(db, e.item, e.as, e.repo ?? e.item.repo, batch?.reads);
  if ("refused" in g) throw new Error(g.refused);
  const repo = g.repo;
  if (mayHaveSent(row)) {
    // An earlier send may have filed it, here or in the item's repo, or commented it on an open issue there. The comment is
    // looked for on every issue, before any comparison: asked again, the comparison may answer otherwise.
    for (const r of new Set([repo, e.item.repo])) {
      const at = { repo: r, number: e.item.number };
      const line = (await marked(d, at, "issues?state=all", ".pull_request == null and ", row))[0];
      const [n, url] = line?.split(" ") ?? [];
      if (n && url && Number.isInteger(Number(n))) return { number: Number(n), url, repo: r };
      if (!e.file || e.regression) continue;
      const said = (await marked(d, at, "issues/comments", "", row))[0]?.split(" ").pop();
      const on = said?.match(/\/issues\/(\d+)#issuecomment-/)?.[1];
      if (said && on) return { number: Number(on), url: said, repo: r, commented: true };
    }
  }
  const w = { db, login: ACTOR };
  const note: Note = { by: "model", kind: "follow-up", model: null };
  const compared = new Set(comparedIssuesOf(row.result));
  if (e.file && !e.regression) {
    const until = Date.now() + COMPARE_MAX_MS;
    for (const open of await sameFileIssues(db, repo, e.file)) {
      if (compared.has(open.number)) continue;
      if (Date.now() >= until) break;
      const same = await sameDefect(db, { repo, followup: { title: e.title, body: e.body, file: e.file, line: e.line ?? null }, issue: open }, d.followUpJudge, until);
      if (!same) {
        if (Date.now() < until) compared.add(open.number);
        continue;
      }
      // From here the comment may reach GitHub, so a claim lost during it is looked up.
      if (row.error === FOLLOW_UP_CAPPED) await clearEffectError(db, row.id);
      const r = await ghComment(w, g, d.exec, "core-comment", { repo, number: open.number, pr: false }, note, `The same defect was found again:\n\n${e.body}`, { effect: row.id, ...(e.part !== undefined && { part: e.part }) });
      if (r.code !== 0) throw failed(`${repo}#${open.number}: the follow-up was not commented`, r);
      return { number: open.number, url: r.stdout.trim().split("\n").pop() ?? "", repo, commented: true };
    }
    const capUntil = await followUpCapHold(db, row, batch?.now ?? new Date().toISOString());
    if (capUntil !== null) throw new FollowUpCapError(capUntil, [...compared]);
    // The cap lets a held row go: from here its send may reach GitHub, so a claim lost during it is looked up.
    if (row.error === FOLLOW_UP_CAPPED) await clearEffectError(db, row.id);
  }
  let labels: string[] = [];
  const labelled = d.labelled(), unlabelled = d.unlabelled();
  if (labelled.has(repo)) labels = [FOLLOWUP_LABEL.name];
  else if (!unlabelled.has(repo)) {
    try {
      await ensureLabel(w, g, d.exec, { repo, ...FOLLOWUP_LABEL });
      labelled.add(repo);
      labels = [FOLLOWUP_LABEL.name];
    } catch (err) {
      unlabelled.add(repo);
      console.error(`core: the label ${FOLLOWUP_LABEL.name} could not be made in ${repo}: ${oneLine(err instanceof Error ? err.message : String(err))}; the follow-up is filed without it`);
    }
  }
  const made = await createIssue(w, g, d.exec, { repo, target: itemId(e.item), title: e.title, body: e.body, action: "core-followup", labels },
    note, { effect: row.id, ...(e.part !== undefined && { part: e.part }) });
  return { ...made, repo };
}

/**
 * A reply on the surface that asked, beside the item's conversation (the reducer posts the reply there as a comment too).
 * GitHub: a comment. The dashboard and an agent read the item's conversation, which holds it. Discord: the answer is posted
 * in the channel the request named (src/discord/reply-v2.ts) through the bot's REST client; without a bot configured the
 * write fails with its reason.
 */
async function reply(db: Db, d: WriterDeps, e: Of<"reply">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  if (e.via === "github") return await comment(db, d, e, e.body, { by: "fixed" }, "core-reply", row, readsOf(db, batch));
  if (e.via === "dashboard" || e.via === "agent") return { shown: "in the item's conversation" };
  const rest = d.discord();
  if (!rest) throw new Error("a reply on Discord is not sent: no Discord bot is configured in this process");
  return await discordReplyWriter(rest, d.discordKeys())(db, e);
}

async function askAuthor(db: Db, d: WriterDeps, e: Of<"ask-author">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  return await comment(db, d, e, `@${e.author} ${e.body}`, { by: "fixed" }, "core-ask-author", row, readsOf(db, batch), e.more);
}

async function editComment(db: Db, d: WriterDeps, e: Of<"comment-edit">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const g = await grants(db, e, readsOf(db, batch));
  const r = await ghEditComment({ db, login: ACTOR }, g.item, d.exec, "core-comment-edit", { repo: e.item.repo, number: e.item.number, commentId: e.commentId }, { by: "fixed" }, e.body, { effect: row.id });
  if (r.code !== 0) throw failed(`${itemId(e.item)}: comment ${e.commentId} was not edited`, r);
  return { edited: e.commentId };
}

/**
 * A notice to a person by Discord direct message (src/effects/notice.ts). A person the channel cannot reach, and an instance
 * with no Discord bot, are recorded in the result, since no retry reaches them.
 */
async function notify(db: Db, d: WriterDeps, e: Of<"notify">): Promise<unknown> {
  const send = d.notice();
  if (!send) return { notified: null, why: "no Discord bot is configured" };
  const r = await send(db, e.login, e.text);
  return r.sent ? { notified: e.login } : { notified: null, why: r.why };
}

/**
 * Assigns the pipeline's account while AutoCraft works the item, or takes its own assignment back once the item waits on a
 * person, read from the item's row when sent: an item that moved back since is left as it is. An instance whose GitHub
 * writes have no user account (the app alone) assigns nobody.
 */
async function assignment(db: Db, d: WriterDeps, e: Of<"assignment">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const it = await loadItemRow(db, e.item);
  if (!it) return { skipped: "the item core holds no row" };
  if (e.assign ? !worked(it) : !forPerson(it)) return { skipped: `the item is ${it.state} now` };
  const me = await pipelineMe((line) => console.log(line), d.exec);
  if (!me) return { skipped: "no user account to assign" };
  const g = await grants(db, e, readsOf(db, batch));
  const q = d.querier();
  const w = { db, login: ACTOR };
  const { repo, number } = e.item;
  if (e.assign) return { assigned: await claimForWork(w, g.item, q, repo, number, it.kind, me, { effect: row.id }, (line) => console.log(line), true) };
  const info = await (it.kind === "pr" ? pullRequestInfo(q, ownerOf(repo), repo, number) : issueInfo(q, ownerOf(repo), repo, number));
  return { unassigned: await releaseItem(w, g.item, q, repo, number, info, me, { effect: row.id }) };
}

/**
 * Dismisses a writer's changes-requested review a review takeover proved made (src/item/reduce.ts takeoverEnds). The reviews are read
 * live first (the reading is stored for the planner): a review that no longer requests changes, or a PR that moved off the proven
 * head or closed, is skipped, since the dismissal holds only for the code the proof read. Then under the core's grant at that head,
 * as the app; the message mentions the reviewer.
 */
async function dismissReview(db: Db, d: WriterDeps, e: Of<"dismiss-review">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const { repo, number } = e.item;
  const q = d.querier();
  const read = await readGate(db, q, repo, number, (line) => console.log(line), new Date().toISOString());
  if ("failures" in read) throw new InfraError("github", `${itemId(e.item)}: its reviews could not be read before the dismissal`);
  const r = read.reviews.find((x) => x.id === e.reviewId);
  if (!r || r.state !== "CHANGES_REQUESTED") return { skipped: `the review of ${e.reviewer} no longer requests changes` };
  const live = (d.live ?? ((x: Db) => liveOf(x, q)))(db);
  const now = await live(repo, number);
  if (!now || now.state !== "OPEN" || now.head !== e.head) return { skipped: now ? `the pull request is ${now.state === "OPEN" ? `at ${now.head.slice(0, 7)}, not ${e.head.slice(0, 7)}` : now.state.toLowerCase()}` : "GitHub returned no such pull request" };
  const g = await guardCoreDismiss(db, e.item, e.head, live, e.as, batch?.reads);
  if ("refused" in g) throw new Error(g.refused);
  const out = await ghDismissReview({ db, login: ACTOR }, g, q, live, { repo, number, reviewId: e.reviewId, head: e.head, message: e.body }, { by: "model", kind: "review dismissal", model: null }, { effect: row.id });
  if ("refused" in out) return { skipped: out.refused };
  return { dismissed: e.reviewId, reviewer: e.reviewer, state: out.state };
}

/**
 * Edits the title and description of one of AutoCraft's own PRs as a fix's description-only parts asked (src/item/reduce.ts
 * describeEnds), under the core's grant for the item. The write reads the PR live: a PR whose author is not AutoCraft's, or one
 * where no edit's text is in the body, is skipped; an edit whose text is gone is left out (named in the result) and the rest is made;
 * an edit made already sends nothing.
 */
async function prDescription(db: Db, d: WriterDeps, e: Of<"pr-description">, row: EffectRow, batch?: OutboxBatch): Promise<unknown> {
  const g = await grants(db, e, readsOf(db, batch));
  const out = await ghEditOwnPr({ db, login: ACTOR }, g.item, d.exec, { repo: e.item.repo, number: e.item.number, ...(e.title && { title: e.title }), edits: e.edits }, { effect: row.id, parts: e.parts });
  if ("refused" in out) return { skipped: out.refused };
  if ("unchanged" in out) return { unchanged: out.unchanged };
  if (out.code !== 0) throw failed(`${itemId(e.item)}: the pull request's description was not edited`, out);
  return { edited: e.parts, ...(out.left && { skipped: out.left }) };
}

/** The repos whose follow-up label the running job made (ensureLabel), and could not make, shared by every set of writers it uses. */
const labelledRepos = scoped(() => new Set<string>());
const unlabelledRepos = scoped(() => new Set<string>());

/**
 * Every writer the core sends through. `request-merge` and `leave-merge` never reach a writer (the merge step claims them and runs the
 * merge pass instead).
 */
export function coreWriters(deps?: Partial<WriterDeps>): EffectWriters {
  let client: Querier | undefined;
  let rest: RestClient | undefined;
  let notice: NoticeSender | undefined;
  let keys: DiscordKeys | null | undefined;
  // The bot from the configured files, read in the process that sends (the effects step runs in a runner job's child).
  const bot = (): RestClient | null => {
    const file = envVar("DISCORD_TOKEN_FILE");
    return file ? (rest ??= new RestClient({ token: readTokenFile(file) })) : null;
  };
  const d: WriterDeps = {
    ...(deps?.live && { live: deps.live }),
    exec: deps?.exec ?? realExec,
    querier: deps?.querier ?? (() => (client ??= new Client(1000, undefined, { waits: false }))),
    discord: deps?.discord ?? bot,
    discordKeys: deps?.discordKeys ?? (() => {
      if (keys === undefined) {
        const keyFile = envVar("DISCORD_KEY_FILE");
        keys = keyFile ? readKeyFile(keyFile) : null;
      }
      return keys;
    }),
    followUpJudge: deps?.followUpJudge ?? modelFollowUpDupeJudge,
    labelled: deps?.labelled ?? labelledRepos,
    unlabelled: deps?.unlabelled ?? unlabelledRepos,
    ...(deps?.userLane && { userLane: deps.userLane }),
    notice: deps?.notice ?? (() => {
      if (notice) return notice;
      const k = d.discordKeys();
      const b = k ? bot() : null;
      return b && k ? (notice = noticeSenderOf(k, b)) : null;
    }),
  };
  return {
    comment: (db, e, row, batch) => (e.own ? ownReview(db, d, e, row, batch) : comment(db, d, e, e.body, noteOf(e), "core-comment", row, readsOf(db, batch), e.more)),
    "comment-edit": (db, e, row, batch) => editComment(db, d, e, row, batch),
    "status-comment": (db, e, row) => writeStatusComment(db, e, row, { exec: d.exec }),
    "merge-check": (db, e, row, batch) => writeMergeCheck(db, e, row, { exec: d.exec, ...(batch && { batch }) }),
    reply: (db, e, row, batch) => reply(db, d, e, row, batch),
    "approve-runs": (db, e, row, batch) => approveRuns(db, d, e, row, batch),
    "rerun-failed": (db, e, row, batch) => rerunFailed(db, d, e, row, batch),
    "restart-ci": (db, e, row, batch) => restartCi(db, d, e, row, batch),
    "build-check": async (db, e) => ({ task: await queueBuildCheck(db, e.item, e.head) }),
    close: (db, e, row, batch) => close(db, d, e, row, batch),
    "delete-branch": (db, e, row, batch) => deleteBranch(db, d, e, row, batch),
    "open-issue": (db, e, row, batch) => openIssue(db, d, e, row, batch),
    "ask-author": (db, e, row, batch) => askAuthor(db, d, e, row, batch),
    notify: (db, e) => notify(db, d, e),
    assignment: (db, e, row, batch) => assignment(db, d, e, row, batch),
    "dismiss-review": (db, e, row, batch) => dismissReview(db, d, e, row, batch),
    "pr-description": (db, e, row, batch) => prDescription(db, d, e, row, batch),
    ...redMainWriters(),
    ...carryWriters(),
  };
}
