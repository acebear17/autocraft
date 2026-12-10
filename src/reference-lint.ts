// Checks of public-facing model text against the repo's private reference documentation: an overlap check
// (shingles of five words shared with the reference pages, see quotedTexts) and a semantic one (does the text refer to
// documentation or a vendor of another product: Jev first, Haiku for the unsure and while Jev is unavailable).
// Both only run for a repo that has a reference folder.
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isHalt, NoTakerError, WaitLimitError } from "./agents/call.ts";
import { jevAvailable } from "./agents/jev.ts";
import { runModelStep } from "./agents/step.ts";
import { tierOfModel } from "./remote/mode.ts";
import { takerTest } from "./remote/takers.ts";
import { scaled } from "./remote/time-scale.ts";
import { POOL_ROOM_WAIT_MS } from "./stages/registry.ts";
import { CLAUDE_PROMPTS } from "./prompts/index.ts";
import { REFERENCE_HAIKU, REFERENCE_JEV } from "./agents/steps.ts";
import { QUOTE_WORDS, REFERENCE_JEV_ACCEPT, REFERENCE_JEV_REJECT, type LintProblem } from "./replylint.ts";
import type { Db } from "./db/index.ts";
import type { ReferenceRebuildFailure } from "./data/jobs/index.ts";
import { shinglesPath } from "./data/external/index.ts";
import { has, readShingleFile, SHINGLE_WORDS, shingleSet, stampOfStat, windowHash, words } from "./reference-shingles.ts";
import type { ShingleBuild, ShingleBuilt } from "./reference-shingles-worker.ts";
import { outsideJob } from "./runner/job-scope.ts";
import { ThreadCall } from "./thread-call.ts";

export { SHINGLE_WORDS, shingleSet, words };

/** Text that names the reference folder or one of its pages. */
export const REFERENCE_LEAK = /\/reference\b|\/repo-docs\b|\bAGENTS\.txt\b|\bp\d{4}\.txt\b/i;
/**
 * The same for a command, an output or a test, which name repository paths (src/reference.ts, test/reference-search.test.ts):
 * only the sandbox's own locations, the reference folder's and the maintainer documents' mount points and the task's input
 * folder as whole absolute paths, not part of a longer path, and the documents' and the pages' file names.
 */
export const REFERENCE_LEAK_CODE = /(?<![\w.~/-])\/(?:reference|repo-docs|work\/inputs)(?![\w-]|\.\w)|\bAGENTS\.txt\b|\bp\d{4}\.txt\b/i;
/** What the fix turn asks of a refused command, output or test: these are not reworded, as a reworded output is no output. */
const CODE_FIX = "it is a command, an output or a test, so do not reword it: cut the lines that do so, or leave it out";

/** A text of at least this many shingles counts as a quote when this share of them is in the source. */
const QUOTE_MIN_SHINGLES = 4;
const QUOTE_SHARE = 0.5;
/** Shingles of a whole reply found in the source from which it counts as quoting, whatever their share. */
const QUOTE_TOTAL = 16;
/** Consecutive matching shingles that make a run of QUOTE_WORDS words. */
const QUOTE_RUN = QUOTE_WORDS - SHINGLE_WORDS + 1;

/**
 * The indexes of `texts` that quote the source: read as one stream in the given order (a post joins its fields, so a
 * quote split over several fields counts), a text quotes when half or more of its own shingles are in the source, or
 * when it takes part in a run of QUOTE_WORDS matching words or in a reply with QUOTE_TOTAL matching shingles or a
 * matching half of all.
 */
export function quotedTexts(texts: readonly string[], source: Float64Array): Set<number> {
  const out = new Set<number>();
  if (!source.length) return out;
  const w: string[] = [], owner: number[] = [];
  texts.forEach((t, k) => { for (const x of words(t)) { w.push(x); owner.push(k); } });
  const shingles = Math.max(0, w.length - SHINGLE_WORDS + 1);
  const hit: boolean[] = [];
  for (let i = 0; i < shingles; i++) hit.push(has(source, windowHash(w, i)));
  const own = texts.map(() => ({ all: 0, hit: 0 }));
  let total = 0, run = 0, longest = 0;
  for (let i = 0; i < shingles; i++) {
    if (hit[i]) { total++; run++; longest = Math.max(longest, run); } else run = 0;
    if (owner[i] === owner[i + SHINGLE_WORDS - 1]) { const o = own[owner[i]!]!; o.all++; if (hit[i]) o.hit++; }
  }
  own.forEach((o, k) => { if (o.all >= QUOTE_MIN_SHINGLES && o.hit >= o.all * QUOTE_SHARE) out.add(k); });
  const whole = longest >= QUOTE_RUN || total >= QUOTE_TOTAL || (shingles >= QUOTE_MIN_SHINGLES && total >= shingles * QUOTE_SHARE);
  if (whole) for (let i = 0; i < shingles; i++) if (hit[i]) for (let j = i; j < i + SHINGLE_WORDS; j++) out.add(owner[j]!);
  return out;
}

/**
 * What was read from a repo's shingle file, with the file's stat key: the folder stamp it was built for and its hashes,
 * or null for both when the file is not a whole shingle file of this format. A file that was rejected stays here, so a
 * rebuild that is held back does not make every lint call read it again.
 */
const loaded = new Map<string, { fileKey: string; file: { stamp: string; hashes: Float64Array } | null }>();
/**
 * A folder's failed rebuilds for one folder stamp: the stamp, the time of the last failure and of the first one for that stamp,
 * how many failed in a row, and the last error. A rebuild that succeeds drops it; a new stamp (an import) counts from 1 again.
 */
type RebuildFailed = { failedStamp: string; failedAt: number; firstFailedAt: number; failures: number; error: string };
/**
 * Shingle file rebuilds per reference folder: the running one (with the failure before it, if any), or the last that failed.
 * Failures that go on show in the `reference-hashes` health check, through the job worker's beat (referenceRebuildFailures).
 */
const rebuilds = new Map<string, { running: Promise<void>; failed?: RebuildFailed } | RebuildFailed>();
/**
 * A rebuild reads every page of a large manual from network storage: minutes at worst; a stuck one is stopped. Every
 * folder's rebuild runs on one shared worker, one at a time, and this time counts from when the folder's rebuild starts on
 * it, so waiting behind other folders' rebuilds (all of them at once after a deploy) does not use it up. A stuck rebuild
 * fails only its own folder, which then waits REBUILD_RETRY_MS; the queued rebuilds go on to a new worker.
 */
const REBUILD_TIMEOUT_MS = 15 * 60_000;
/** A failed rebuild is not tried again for the same folder within this time. */
const REBUILD_RETRY_MS = 10 * 60_000;
/**
 * A failed rebuild that no attempt has refreshed in this time is no longer published (referenceRebuildFailures): its folder is
 * no longer linted in this process, so another process's rebuild may well have fixed it.
 */
const FAILURE_STALE_MS = 60 * 60_000;
const shingleThread = new ThreadCall<ShingleBuild, ShingleBuilt>(new URL("./reference-shingles-worker.ts", import.meta.url), "reference shingles", undefined, { timeoutMs: REBUILD_TIMEOUT_MS, timeFrom: "start" });

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

/** Starts the folder's shingle file rebuild on the worker thread unless one runs or failed lately; returns why the hashes are not there. */
function rebuild(dir: string, file: string, stamp: string, why: string): string {
  const r = rebuilds.get(dir);
  if (r && "running" in r) return "being built";
  if (r && r.failedStamp === stamp && Date.now() - r.failedAt < REBUILD_RETRY_MS) return `${why}, and their rebuild failed; tried again from ${new Date(r.failedAt + REBUILD_RETRY_MS).toISOString()}`;
  const prev = r;
  // As no job's: the rebuild serves every job of the process, and its log lines go to the process log.
  const running = outsideJob(() => {
    const t0 = Date.now();
    console.log(`reference shingles of ${dir}: queued ${file} for the shared worker thread (${why})`);
    return shingleThread.call({ dir, file }).then(
      (b) => {
        console.log(`reference shingles of ${dir}: built ${b.shingles} shingles of ${b.pages} pages in ${Date.now() - t0} ms after queueing (the wait for the worker included)`);
        rebuilds.delete(dir);
        loaded.delete(dir);
      },
      (e: unknown) => {
        const error = (e as Error)?.message || String(e);
        console.log(`reference shingles of ${dir}: rebuild failed: ${error}`);
        const now = Date.now(), same = prev?.failedStamp === stamp;
        rebuilds.set(dir, { failedStamp: stamp, failedAt: now, firstFailedAt: same ? prev.firstFailedAt : now, failures: same ? prev.failures + 1 : 1, error });
      },
    );
  });
  // The failure before it counts on only for the same stamp: a new stamp's rebuild shows no earlier stamp's count or time.
  rebuilds.set(dir, prev?.failedStamp === stamp ? { running, failed: prev } : { running });
  return `${why}; being built`;
}

/**
 * The sorted shingle hashes of a reference folder's pages, from the repo's shingle file (src/reference-shingles.ts), which
 * `reference import` writes. Kept in memory and checked with one stat of the file and one of the folder; no page is
 * listed, stat'ed or read here. A missing, stale or unreadable file gives the reason instead and starts one rebuild on a
 * worker thread, so the calling event loop never does the build.
 */
export async function referenceHashes(dir: string): Promise<{ hashes: Float64Array } | { skipped: string }> {
  const file = shinglesPath(basename(dir));
  let stamp: string;
  try {
    stamp = stampOfStat(await stat(dir));
  } catch (e) {
    // A folder that is gone (or unreadable) has no rebuild to fail: its failure, if any, is dropped.
    dropFailure(dir);
    return { skipped: `the folder is unreadable (${(e as Error).message})` };
  }
  const r = rebuilds.get(dir);
  if (r && "running" in r) return { skipped: "being built" };
  let fileKey: string;
  try {
    const st = await stat(file);
    fileKey = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return { skipped: rebuild(dir, file, stamp, code(e) === "ENOENT" ? "missing" : `unreadable (${(e as Error).message})`) };
  }
  let hit = loaded.get(dir);
  if (hit?.fileKey !== fileKey) {
    let buf: Buffer;
    try {
      buf = await readFile(file);
    } catch (e) {
      return { skipped: rebuild(dir, file, stamp, code(e) === "ENOENT" ? "missing" : `unreadable (${(e as Error).message})`) };
    }
    hit = { fileKey, file: readShingleFile(buf) };
    loaded.set(dir, hit);
  }
  if (!hit.file) return { skipped: rebuild(dir, file, stamp, "corrupt or of another format") };
  if (hit.file.stamp !== stamp) return { skipped: rebuild(dir, file, stamp, "stale") };
  // A good file written by an import or another process clears this process's failure too.
  dropFailure(dir);
  return { hashes: hit.file.hashes };
}

/** Drops the folder's failed rebuild, unless one is running. */
function dropFailure(dir: string): void {
  const r = rebuilds.get(dir);
  if (r && !("running" in r)) rebuilds.delete(dir);
}

/**
 * The reference folders of this process whose shingle file rebuild has failed and not succeeded since (one running again
 * included, one whose last failure is older than FAILURE_STALE_MS not): the repo, the first failure for the folder's current
 * stamp, how many failed in a row and the last error. The job worker publishes it with its beat, for the `reference-hashes`
 * health check (src/health-checks.ts).
 */
export function referenceRebuildFailures(): ReferenceRebuildFailure[] {
  const out: ReferenceRebuildFailure[] = [];
  const now = Date.now();
  for (const [dir, r] of rebuilds) {
    const running = "running" in r, f = running ? r.failed : r;
    if (f && (running || now - f.failedAt < FAILURE_STALE_MS)) out.push({ repo: basename(dir), since: new Date(f.firstFailedAt).toISOString(), failures: f.failures, error: f.error });
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Settles when the folder's running shingle file rebuild (if any) has ended; for tests. */
export async function referenceHashesReady(dir: string): Promise<void> {
  const r = rebuilds.get(dir);
  if (r && "running" in r) await r.running;
}

/** True when `text` quotes the reference pages of `dir` (see quotedTexts); null while their stored hashes are not there. */
export async function quotesReference(text: string, dir: string): Promise<boolean | null> {
  const r = await referenceHashes(dir);
  return "hashes" in r ? quotedTexts([text], r.hashes).size > 0 : null;
}

export type SemanticDeps = {
  /** Jev's yes-probability that the text refers to outside documentation or a vendor; null when it gave no valid answer. */
  jev(text: string): Promise<number | null>;
  /** Haiku's verdict (true: it refers); null when it gave no valid answer. */
  haiku(text: string): Promise<boolean | null>;
  /** False while Jev is unavailable: Haiku then decides alone. Absent means available. */
  jevUsable?(): Promise<boolean>;
};

/**
 * The longest wait of the Haiku check for a Task Runner that may be busy with a long call: an unanswered check lets the text
 * out unchecked, which costs more than a fix turn on a cold cache.
 */
export const HAIKU_WAIT_REMOTE_MS = 10 * 60_000;
/**
 * The wait of a check whose fallback is a maintainer: a shared Task Runner with room, else their own runner's own lane, takes it at
 * once, and theirs takes a shared runner's unused room after POOL_ROOM_WAIT_MS; a longer wait means none will.
 */
export const HAIKU_WAIT_OWN_MS = scaled(POOL_ROOM_WAIT_MS + 60_000);

/**
 * `fallbackLogin`: the Haiku check of a maintainer's conversation turn goes to a shared Task Runner first and to that user's own when
 * none has room (src/remote/calls.ts NewCall.fallbackLogin).
 */
export function defaultSemanticDeps(db: Db, ref: string, o: { fallbackLogin?: string } = {}): SemanticDeps {
  return {
    async jev(text) {
      const r = await runModelStep(db, REFERENCE_JEV, { ref, text });
      return r.ok ? r.value : null;
    },
    async haiku(text) {
      if (o.fallbackLogin !== undefined) {
        // A maintainer's check: no taker (a shared runner, or theirs with a small-tier model), or none that takes it in time, counts as no answer.
        const id = "lint.reference.haiku", repo = ref.split("#")[0]!;
        if (!await takerTest(db, Date.now())({ prompt_id: id, repos: [repo], tier: tierOfModel(CLAUDE_PROMPTS[id].models[0]!), fallbackLogin: o.fallbackLogin })) return null;
        try {
          const r = await runModelStep(db, REFERENCE_HAIKU, [{ ref, text }], { maxWaitMs: HAIKU_WAIT_OWN_MS, fallbackLogin: o.fallbackLogin });
          return r.ok ? r.value : null;
        } catch (e) {
          if (e instanceof NoTakerError || e instanceof WaitLimitError) {
            console.log(`reference check of ${ref} had no answer: ${(e as Error).message}`);
            return null;
          }
          throw e;
        }
      }
      const r = await runModelStep(db, REFERENCE_HAIKU, [{ ref, text }], { maxWaitMs: HAIKU_WAIT_REMOTE_MS });
      return r.ok ? r.value : null;
    },
    jevUsable: async () => await jevAvailable(db),
  };
}

/** Whether the text refers to outside documentation or a vendor: Jev at 0.9 or more says yes and below 0.3 no; Haiku decides the rest and everything while Jev is unavailable. An unanswered check counts as no. */
export async function refersToDocumentation(text: string, deps: SemanticDeps): Promise<boolean> {
  // A failed call (no account, a wait that ran out) counts as no for this text; a cancel stops the whole lint.
  const guard = async <T>(f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) { if (isHalt(e)) throw e; console.log(`reference check failed: ${(e as Error).message}`); return null; }
  };
  const p = (await deps.jevUsable?.() ?? true) ? await guard(() => deps.jev(text)) : null;
  if (p !== null && p >= REFERENCE_JEV_ACCEPT) return true;
  if (p !== null && p < REFERENCE_JEV_REJECT) return false;
  return (await guard(() => deps.haiku(text))) === true;
}

/** A text that is posted, with its place in the reply; `code` marks a command, an output or a test, posted fenced. */
export type PublicText = { field: string; text: string; code?: boolean };

/**
 * Public texts that repeat the owner statements the prompt showed: those are operators' words for the model's judgement
 * (answer notes and dashboard messages among them) and never go out in a post.
 */
export function statementProblems(texts: PublicText[], statements: readonly { text: string }[] | undefined): LintProblem[] {
  if (!statements?.length) return [];
  const quoted = quotedTexts(texts.map((t) => t.text), shingleSet(statements.map((x) => x.text)));
  return texts.filter((_t, k) => quoted.has(k)).map((t) => ({ field: t.field, message: `repeats an owner statement; ${t.code ? CODE_FIX : "the public text is about the code only, in your own words"}`, text: t.text }));
}

/**
 * Problems of public-facing texts: a mention of the reference folder or a page file, a verbatim quote of the reference
 * pages, and (when `semantic` is given) a reference to outside documentation. Only for a repo with a reference folder `dir`.
 * A text marked `code` gets the first two checks only: code names libraries and tools, which the model checks would take for
 * outside documentation; its folder check is REFERENCE_LEAK_CODE, as it names repository paths. While the pages' stored shingle hashes are missing or stale (see referenceHashes), the quote check is skipped and said so
 * in the log; the other checks run. A rebuild that keeps failing shows in the `reference-hashes` health check, not here.
 */
export async function referenceProblems(texts: PublicText[], dir: string | undefined, semantic?: SemanticDeps, opts: { stage?: "first" | "fix"; otherProblems?: number } = {}): Promise<LintProblem[]> {
  const out: LintProblem[] = [];
  const clean: PublicText[] = [];
  let quoted = new Set<number>();
  if (dir) {
    const r = await referenceHashes(dir);
    if ("hashes" in r) quoted = quotedTexts(texts.map((t) => t.text), r.hashes);
    // A note in the job's log: the other checks still run, and a missing quote check is no problem for the model to fix.
    else console.log(`reference quote check of ${dir} skipped (stored shingle hashes: ${r.skipped}); the other reference checks are not affected`);
  }
  texts.forEach((t, k) => {
    const redo = t.code ? CODE_FIX : "state the behaviour in your own words";
    if ((t.code ? REFERENCE_LEAK_CODE : REFERENCE_LEAK).test(t.text)) out.push({ field: t.field, message: `mentions the reference folder or one of its pages; ${redo}`, text: t.text });
    else if (quoted.has(k)) out.push({ field: t.field, message: `quotes the reference documentation; ${redo}`, text: t.text });
    else if (!t.code) clean.push(t);
  });
  // The model checks are the slow part: when other problems already force a fix turn, they wait for the fix reply.
  if (!dir || !semantic || (opts.stage === "first" && out.length + (opts.otherProblems ?? 0) > 0)) return out;
  for (const t of clean) if (await refersToDocumentation(t.text, semantic)) out.push({ field: t.field, message: "refers to outside documentation; state the behaviour in your own words", text: t.text });
  return out;
}
