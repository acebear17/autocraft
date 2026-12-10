// A PR whose mergeable state GitHub keeps reporting as unknown. The core's CI read (src/item/ci-poll.ts) reads such a PR each
// minute; once READS_BEFORE_REQUEST reads in a row at one head still showed it unknown, the PR is requested from GitHub's REST
// endpoint, which starts GitHub's mergeability job, once per head. An answer is stored by reading the PR's checks again; no
// answer marks the head stuck, and next() updates the branch once, which gives GitHub a new head to compute (src/item/next.ts).
// The counts are runner marks in lane_state (`mark`, step `mergeable-unknown:<number>`, the repo), dropped once the state is known.
import { spawn } from "node:child_process";
import type { Db } from "../db/index.ts";
import { loadLaneState, removeLaneState, saveLaneState } from "../data/jobs/index.ts";
import { slugOf } from "../owners.ts";
import { readEnvFor } from "../github/read.ts";
import type { PrChecks } from "../github/pr-checks.ts";

/** Reads in a row at one head that still showed an unknown state before GitHub's REST endpoint is asked (a count, not a clock). */
export const READS_BEFORE_REQUEST = 5;

/** One PR's unknown state at `head`: since when, the reads that showed it, whether the REST request was made and answered nothing. */
export type UnknownMark = { head: string; since: string; reads: number; requested: boolean; stuck: boolean };

const STEP = "mergeable-unknown:";
const MARK_DAYS = 7;
const known = (m: string | null): boolean => m === "MERGEABLE" || m === "CONFLICTING";
const idOf = (repo: string, number: number) => `${repo}#${number}`;

/** Every PR's unknown mark, keyed `repo#number`. */
export async function loadUnknownMarks(db: Db): Promise<Map<string, UnknownMark>> {
  const out = new Map<string, UnknownMark>();
  for (const r of (await loadLaneState(db, ["mark"])).values()) {
    if (!r.step.startsWith(STEP)) continue;
    try { out.set(idOf(r.repo, Number(r.step.slice(STEP.length))), JSON.parse(r.value) as UnknownMark); } catch { /* a mark that does not parse counts as none */ }
  }
  return out;
}

/** The mergeable state of a PR as GitHub's REST endpoint reports it (reading it starts GitHub's mergeability job); null while GitHub has not computed it. */
export type RestRead = (repo: string, number: number) => Promise<string | null>;

export const restMergeable: RestRead = async (repo, number) => {
  const args = ["api", `repos/${slugOf(repo)}/pulls/${number}`, "--jq", ".mergeable"];
  const env = await readEnvFor("gh", args);
  return await new Promise((resolve, reject) => {
    const p = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, ...(env ? { env } : {}) });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out.trim() === "true" ? "MERGEABLE" : out.trim() === "false" ? "CONFLICTING" : null) : reject(new Error(err.trim().slice(0, 200) || `gh exited ${code}`))));
  });
};

/**
 * Counts the reads of one repo's PRs that showed an unknown state, and drops the marks of those now known, closed or at a new head.
 * Returns the open PRs due for the REST request: READS_BEFORE_REQUEST reads at the head and not requested yet. `loaded`: the
 * marks as loadUnknownMarks read them, for a caller that notes several repos after one read (each touches only its own marks).
 */
export async function noteUnknown(db: Db, repo: string, read: readonly PrChecks[], at: string, loaded?: ReadonlyMap<string, UnknownMark>): Promise<number[]> {
  if (!read.length) return [];
  const marks = loaded ?? await loadUnknownMarks(db);
  const put: UnknownMark[] = [], putFor: number[] = [], drop: number[] = [];
  // A mark left by a PR the read no longer follows (its goal ended) goes after a week; one still unknown then is counted afresh.
  const old = new Date(Date.parse(at) - MARK_DAYS * 86_400_000).toISOString();
  for (const [id, m] of marks) {
    const n = Number(id.slice(id.lastIndexOf("#") + 1));
    if (id.startsWith(`${repo}#`) && m.since < old && !read.some((r) => r.number === n)) drop.push(n);
  }
  for (const r of read) {
    const m = marks.get(idOf(repo, r.number));
    if (r.state !== "OPEN" || known(r.mergeable)) { if (m) drop.push(r.number); continue; }
    const same = m && m.head === r.head_oid;
    put.push(same ? { ...m, reads: m.reads + 1 } : { head: r.head_oid, since: at, reads: 1, requested: false, stuck: false });
    putFor.push(r.number);
  }
  if (drop.length || put.length) await db.write(async () => {
    await removeLaneState(db, drop.map((n) => ({ kind: "mark", step: `${STEP}${n}`, repo })));
    await saveLaneState(db, put.map((m, i) => ({ kind: "mark", step: `${STEP}${putFor[i]}`, repo, value: JSON.stringify(m) })));
  });
  return put.flatMap((m, i) => (m.reads >= READS_BEFORE_REQUEST && !m.requested && !m.stuck ? [putFor[i]!] : []));
}

/**
 * Requests each PR of `numbers` from GitHub's REST endpoint, once per head. Returns those GitHub answered for (their checks are to be
 * read again) and those it did not, now marked stuck. A failed request leaves the PR for the next read.
 */
export async function requestUnknown(db: Db, repo: string, numbers: readonly number[], read: RestRead, log: (line: string) => void = () => {}): Promise<{ answered: number[]; stuck: { number: number; head: string }[] }> {
  const answered: number[] = [], stuck: { number: number; head: string }[] = [];
  if (!numbers.length) return { answered, stuck };
  const marks = await loadUnknownMarks(db);
  const put: { n: number; m: UnknownMark }[] = [];
  for (const n of numbers) {
    const m = marks.get(idOf(repo, n));
    if (!m) continue;
    let state: string | null;
    try { state = await read(repo, n); } catch (e) { log(`CI read: ${repo}#${n}: the REST read of its mergeable state failed: ${e instanceof Error ? e.message : String(e)}`); continue; }
    const now = { ...m, requested: true, stuck: state === null };
    put.push({ n, m: now });
    if (state === null) stuck.push({ number: n, head: m.head });
    else answered.push(n);
  }
  await saveLaneState(db, put.map(({ n, m }) => ({ kind: "mark", step: `${STEP}${n}`, repo, value: JSON.stringify(m) })));
  if (put.length) log(`CI read: ${repo}: asked GitHub to compute the mergeable state of ${put.map((p) => `#${p.n}`).join(", ")}${stuck.length ? `; still unknown: ${stuck.map((s) => `#${s.number}`).join(", ")}` : ""}`);
  return { answered, stuck };
}
