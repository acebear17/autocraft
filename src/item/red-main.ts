// The red-main PR (design 4.4): one ordinary PR per repo with the Fix red main approval, opened with an empty commit when
// the default branch settles red and closed when it is green by any route. Its intent is goal merge, approved by whoever
// gave the approval, at the top weight; the merge queue ranks it first from `ItemRow.redMain`. There is no table of its own:
// the repo's open effects (keyed to item number 0, the repo, since the PR has no number yet) record which PRs it opened.
// The GitHub writes of the two effects are in red-main-pr.ts. T2.6.
import type { Db } from "../db/index.ts";
import type { Command } from "../commands/contract.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import { itemId, redMainCloseKey, WEIGHT_MAX, type FailingTest, type ItemEvent, type ItemKey } from "./contract.ts";
import { effectsOf, eventApplied } from "../data/item/index.ts";
import { loadItems, loadMainCi, loadRepos, openPrsOnBranch, type MainHeadSummary } from "../data/mirror/index.ts";
import { loadMainFixApprovals } from "../data/control/index.ts";
import { derive, type MainCiState } from "../mainci/classify.ts";
import { enqueue } from "../effects/outbox.ts";
import { emit } from "./events.ts";

/** Branch prefix of red-main PRs; the rest of the name is the default-branch head the PR was cut from. */
export const RED_MAIN_BRANCH_PREFIX = "autocraft/red-main-";
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** The item the repo's open effects are keyed to: number 0, which no issue or PR has. */
export const redMainRepoItem = (repo: string): ItemKey => ({ repo, number: 0 });

/** What a red-main PR's intent applies: approved for merge with no full review, at the top weight. */
export const RED_MAIN_INTENT: Command[] = [{ word: "merge", fullReview: false }, { word: "weight", weight: WEIGHT_MAX }];
/** The intent's event key: it is applied once per PR. */
export const redMainIntentKey = (pr: ItemKey): string => `red-main:intent:${itemId(pr)}`;

/** The branch name a red-main PR uses; it names the default-branch head the PR was cut from. */
export function redMainBranch(_repo: string, head: string): string {
  if (!SHA.test(head)) throw new Error(`not a commit id: ${head}`);
  return `${RED_MAIN_BRANCH_PREFIX}${head}`;
}

/** The default-branch head a red-main PR's branch was cut from; null for any other branch. Its targets are that head's stored failures. */
export function redMainHead(branch: string): string | null {
  if (!branch.startsWith(RED_MAIN_BRANCH_PREFIX)) return null;
  const sha = branch.slice(RED_MAIN_BRANCH_PREFIX.length);
  return SHA.test(sha) ? sha : null;
}

type OpenEffect = Extract<Effect, { kind: "open-red-main-pr" }>;
/** What the open effect's writer returns once the PR exists. */
export type RedMainOpened = { number: number; url: string };

/**
 * The repo's red-main PR as its open effects record it: `pr` the newest one opened whose PR is open (or not yet in the
 * mirror), with its branch; `opening` while an open effect is still being sent. An effect still being sent names its PR
 * once the PR carries its intent: the writer opens the PR and applies the intent before the effect is done, and only
 * AutoCraft's own writer sends that intent, so an open PR on the effect's branch with it applied is the one it opened.
 */
export type RedMainState = { pr: ItemKey | null; branch: string | null; opening: boolean };

const openedOf = (r: EffectRow): RedMainOpened | null => {
  const x = r.result as Partial<RedMainOpened> | null;
  return r.state === "done" && x && typeof x.number === "number" && x.number > 0 ? { number: x.number, url: String(x.url ?? "") } : null;
};

export async function redMainState(db: Db, repo: string): Promise<RedMainState> {
  const opens = (await effectsOf(db, redMainRepoItem(repo))).filter((r) => r.effect.kind === "open-red-main-pr").reverse();
  const opened = opens.flatMap((r) => { const o = openedOf(r); return o ? [{ key: { repo, number: o.number }, branch: (r.effect as OpenEffect).branch }] : []; });
  if (opened.length) {
    const mirror = await loadItems(db, opened.map((o) => o.key), "ref");
    const open = opened.find((o) => { const it = mirror.get(itemId(o.key)); return !it || it.state === "OPEN"; });
    if (open) return { pr: open.key, branch: open.branch, opening: false };
  }
  const pending = opens.filter((r) => r.state === "pending");
  for (const r of pending) {
    const branch = (r.effect as OpenEffect).branch;
    for (const number of await openPrsOnBranch(db, repo, branch)) {
      const key = { repo, number };
      if (await eventApplied(db, key, redMainIntentKey(key))) return { pr: key, branch, opening: true };
    }
  }
  return { pr: null, branch: null, opening: pending.length > 0 };
}

/** The repo's open red-main PR, if any. */
export async function openRedMainPr(db: Db, repo: string): Promise<ItemKey | null> {
  return (await redMainState(db, repo)).pr;
}

/**
 * The repo's default branch now (src/mainci/classify.ts `derive` over its stored heads): its newest head `sha` and whether it
 * counts as red. While red, `at` is the settled red head the state comes from (the newest head's checks may still run) and
 * `failing` the checks that failed there by name, optional ones included. Null with no head stored.
 */
export type MainNow = { sha: string; red: boolean; at?: string; failing?: string[] };

export async function mainNow(db: Db, repo: string, nowMs: number = Date.now()): Promise<MainNow | null> {
  return mainNowOf((await loadMainCi(db, { repos: [repo] })).get(repo) ?? [], nowMs);
}

/** mainNow of the repo's stored default-branch heads (loadMainCi). */
export function mainNowOf(heads: readonly MainHeadSummary[], nowMs: number): MainNow | null {
  const d = derive(heads.map((h) => ({
    sha: h.head_sha, state: h.state as MainCiState, settledState: h.settled_state as MainCiState | null, committedAt: h.committed_at,
    headline: h.headline, firstSeenAt: h.first_seen_at, stateChangedAt: h.state_changed_at,
  })), nowMs);
  if (!d) return null;
  if (d.state !== "red") return { sha: d.current.sha, red: false };
  let failing: string[] = [];
  try { failing = (JSON.parse(heads.find((h) => h.head_sha === d.settled.sha)?.failing ?? "[]") as { name?: string }[]).map((f) => f.name ?? "").filter(Boolean); } catch { /* malformed: nothing fails by name */ }
  return { sha: d.current.sha, red: true, at: d.settled.sha, failing };
}

/** Whether the repo's default branch counts as red now. */
export async function mainIsRed(db: Db, repo: string, nowMs: number = Date.now()): Promise<boolean> {
  return (await mainNow(db, repo, nowMs))?.red === true;
}

/** The intent of the red-main PR `pr`, given in the name of the Fix red main approver. */
export function redMainIntent(pr: ItemKey, approver: string, at: string): ItemEvent {
  return { kind: "command", item: pr, at, key: redMainIntentKey(pr), by: { login: approver, at, via: "red-main" }, commands: RED_MAIN_INTENT, text: "Fix red main" };
}

/** Sends the PR's intent unless it was applied; inside a transaction it is sent once that commits. */
export async function sendRedMainIntent(db: Db, pr: ItemKey, approver: string, at: string): Promise<void> {
  if (!(await eventApplied(db, pr, redMainIntentKey(pr)))) await emit(db, redMainIntent(pr, approver, at));
}

const MAX_NAMED = 3;
const named = (t: FailingTest): string => (t.id.startsWith("check:") ? t.id.slice("check:".length) : t.id).replace(/[`\r\n]/g, "").slice(0, 80);

/** The PR's title and its empty commit's message: "Default branch is red: `<failing tests>`". */
export function redMainTitle(failing: readonly FailingTest[]): string {
  const names = [...new Set(failing.map(named).filter(Boolean))];
  if (!names.length) return "Default branch is red";
  const more = names.length > MAX_NAMED ? ` (+${names.length - MAX_NAMED} more)` : "";
  return `Default branch is red: ${names.slice(0, MAX_NAMED).map((n) => `\`${n}\``).join(", ")}${more}`;
}

export function redMainBody(o: { base: string; head: string; failing: readonly FailingTest[] }): string {
  const names = [...new Set(o.failing.map(named).filter(Boolean))];
  const shown = names.slice(0, 50).map((n) => `- \`${n}\``).join("\n");
  const list = names.length ? `\n\nFailing on \`${o.base}\`:\n${shown}${names.length > 50 ? `\n- and ${names.length - 50} more` : ""}` : "";
  return `The default branch \`${o.base}\` is red at ${o.head.slice(0, 12)}.\n\n`
    + "This pull request starts with one empty commit, so its CI shows the same failures. AutoCraft fixes them here and merges it "
    + "first in the repository's queue. It is closed when the default branch turns green another way." + list;
}

/**
 * Opens the repo's red-main PR (as an effect) when the default branch settled red, or closes it when it is green. Runs in
 * the reducer's transaction for each `main-ci` event. While a red-main PR is open, a red event also sends its intent again
 * if it was never applied (the mirror did not have the PR when its writer sent it). Returns the open red-main PR: its targets
 * follow the default branch's failures, so the event re-plans it whatever it waits on.
 */
export async function onMainCi(db: Db, repo: string, head: string, red: boolean, failing: FailingTest[], at: string): Promise<ItemKey | null> {
  const s = await redMainState(db, repo);
  if (!red) {
    // Keyed by the green head: a close skipped because main was red again by the time it was sent must not stop a later green head's close.
    if (s.pr && s.branch) await enqueue(db, [{ kind: "close-red-main-pr", item: s.pr, as: null, key: redMainCloseKey(s.pr, head), branch: s.branch }], at);
    return s.pr;
  }
  const approval = (await loadMainFixApprovals(db, [repo])).get(repo);
  if (s.pr) {
    if (approval) await sendRedMainIntent(db, s.pr, approval.by, at);
    return s.pr;
  }
  if (s.opening || !approval || !SHA.test(head)) return null;
  const base = (await loadRepos(db, { names: [repo] })).get(repo)?.default_branch;
  if (!base) return null;
  await enqueue(db, [{
    kind: "open-red-main-pr", item: redMainRepoItem(repo), as: null, key: `red-main:open:${repo}@${head}`,
    branch: redMainBranch(repo, head), base, title: redMainTitle(failing), body: redMainBody({ base, head, failing }),
  }], at);
  return null;
}
