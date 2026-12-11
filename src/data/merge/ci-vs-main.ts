// The failing tests and locations of the default branch's red heads (`main_ci_failures`) and of PR heads (`pr_head_failures`).
// The rule is src/mainci/no-new.ts.
import type { Selectable } from "kysely";
import type { Db } from "../../db/index.ts";
import type { DB } from "../../db/types.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

/** One failed check of a head as a comparison reads it (src/mainci/no-new.ts). */
export type CheckFailures = {
  steps: { step: string; keys: string[]; targets: string[]; crash: boolean }[]; tests: string[]; summary: string[] | null; bad: string | null; runId: number | null;
  /**
   * What the log text says beside its failures (src/task/ci-triage.ts): `infra`, a network or runner error and no error in the code;
   * `build`, a compile, build or lint error; `places`, the source paths of panics and backtraces. Absent in reads made before they existed.
   */
  signals?: { infra: boolean; build: boolean; places: string[] };
  /** The workflow run of the check (a PR head's read only): null when it is no `pull_request` run or GitHub did not say when it was made. */
  run?: CheckRun | null;
  /** The run of its name a comparison reads (the `pull_request` one, else the newest) passed, though another run of the name failed. */
  passed?: true;
  /**
   * The step a check whose build stops after a failure (AutoCraft CI) stopped at, its first failed one in plan order: no step after
   * it, or after its parallel run, ran. When that step is in a parallel run, the run's last step instead, the same whichever step
   * of the run failed. Its failures compare only with a default-branch head where the same check stopped at the same step, or in
   * the same parallel run. Absent for other checks.
   */
  stoppedAt?: string;
  /**
   * The step names of the parallel run `stoppedAt` is in; absent outside one, and in reads stored before stops were named by their
   * run, whose `stoppedAt` is a failed step of it.
   */
  stoppedRun?: string[];
};
/**
 * A check's workflow run: its attempt and when GitHub made it, which bound the default-branch head its merge commit holds; `base`,
 * the base commit GitHub names for the PR on the run (its `pull_requests[].base.sha`), which is that head. Reads stored before
 * it was recorded have none.
 */
export type CheckRun = { attempt: number; createdAt: string; base?: string };
/** The failures of a red default-branch head, per failed check (`keys`); unread while a log could not be read, gone when GitHub no longer serves one. */
export type MainFailures = { repo: string; headSha: string; state: "read" | "unread" | "gone"; keys: Record<string, CheckFailures>; reason: string | null; readAt: string };

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try { return text ? (JSON.parse(text) as T) : fallback; } catch { return fallback; }
};

/** The stored failures of a default-branch head, or null when none were read. */
export async function loadMainFailures(db: Db, repo: string, headSha: string): Promise<MainFailures | null> {
  const q = queryDb(db);
  const r = (await q.all(q.k.selectFrom("main_ci_failures as f").select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"])
    .where("f.repo", "=", repo).where("f.head_sha", "=", headSha)))[0];
  return r ? { repo: r.repo, headSha: r.head_sha, state: r.state as MainFailures["state"], keys: parse<Record<string, CheckFailures>>(r.keys, {}), reason: r.reason, readAt: r.read_at } : null;
}

type FailuresRow = { repo: string; head_sha: string; state: string; keys: string | null; reason: string | null; read_at: string };
const failuresOf = <F extends MainFailures | PrHeadFailures>(r: FailuresRow): F => ({ repo: r.repo, headSha: r.head_sha, state: r.state as F["state"], keys: parse<Record<string, CheckFailures>>(r.keys, {}), reason: r.reason, readAt: r.read_at }) as F;
/** `<repo>@<head sha>`, the key of failuresFrom. */
export const failuresKey = (repo: string, sha: string): string => `${repo}@${sha}`;

/** The stored failures of default-branch heads `pairs` (repo, sha): loadMainFailures' statement over a set. */
export const mainFailuresQuery = (db: Db, pairs: readonly (readonly [string, string])[]) => queryDb(db).k.selectFrom("main_ci_failures as f")
  .select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"]).where(kx.tupleIn(db, ["f.repo", "f.head_sha"], pairs, ["text", "text"]));
/** The stored failures of default-branch heads `pairs` (repo, sha), by failuresKey. */
export async function loadMainFailuresOf(db: Db, pairs: readonly (readonly [string, string])[]): Promise<Map<string, MainFailures>> {
  return failuresFrom<MainFailures>(await queryDb(db).all(mainFailuresQuery(db, pairs), { label: "merge.loadMainFailuresOf" }));
}
/** The stored failures of PR heads `pairs` (repo, sha): loadPrHeadFailures' statement over a set. */
export const prHeadFailuresQuery = (db: Db, pairs: readonly (readonly [string, string])[]) => queryDb(db).k.selectFrom("pr_head_failures as f")
  .select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"]).where(kx.tupleIn(db, ["f.repo", "f.head_sha"], pairs, ["text", "text"]));
/** The rows of mainFailuresQuery or prHeadFailuresQuery by failuresKey, as their one-head loaders give them. */
export function failuresFrom<F extends MainFailures | PrHeadFailures>(rows: readonly unknown[]): Map<string, F> {
  return new Map((rows as FailuresRow[]).map((r) => [failuresKey(r.repo, r.head_sha), failuresOf<F>(r)]));
}

/** A default-branch head as main_ci keeps it, without its check list. */
export type MainHead = Omit<Selectable<DB["main_ci"]>, "checks">;

/**
 * Every default-branch head main_ci keeps for `repo` (at most its newest 50; without their check lists) and the stored failures of
 * each, read together: the inputs of a comparison with the default branch (src/mainci/no-new.ts). One round trip on Postgres.
 */
export async function loadMainCiView(db: Db, repo: string): Promise<MainCiView> {
  return (await loadMainCiViews(db, [repo])).get(repo)!;
}

/** A repo's default-branch heads and their stored failures by head (loadMainCiView). */
export type MainCiView = { heads: MainHead[]; failures: Map<string, MainFailures> };

/** loadMainCiView of each of `repos`, in the same one round trip: a repo with no kept head has an empty view. */
export async function loadMainCiViews(db: Db, repos: readonly string[]): Promise<Map<string, MainCiView>> {
  const out = new Map<string, MainCiView>(repos.map((r) => [r, { heads: [], failures: new Map() }]));
  if (!repos.length) return out;
  const q = queryDb(db);
  const [heads, failures] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.main_ci as m").select(kx.cols("main_ci", "m").filter((c) => c !== "m.checks")).where(kx.inList(db, "m.repo", [...out.keys()]))) as Promise<MainHead[]>,
    q.all(q.k.selectFrom("main_ci_failures as f").select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"]).where(kx.inList(db, "f.repo", [...out.keys()]))),
  ]));
  for (const h of heads) out.get(h.repo)?.heads.push(h);
  for (const r of failures) out.get(r.repo)?.failures.set(r.head_sha, failuresOf<MainFailures>(r));
  return out;
}

/** Stores the failures of a default-branch head; rows of the repo's heads main_ci no longer keeps go. */
export async function saveMainFailures(db: Db, f: MainFailures): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto("main_ci_failures").values({ repo: f.repo, head_sha: f.headSha, state: f.state, keys: JSON.stringify(f.keys), reason: f.reason, read_at: f.readAt })
      .onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet((eb) => ({ state: eb.ref("excluded.state"), keys: eb.ref("excluded.keys"), reason: eb.ref("excluded.reason"), read_at: eb.ref("excluded.read_at") }))));
    await q.run(q.k.deleteFrom("main_ci_failures").where("repo", "=", f.repo)
      .where((eb) => eb.not(eb.exists(eb.selectFrom("main_ci as m").select(eb.lit(1).as("one")).where("m.repo", "=", f.repo).whereRef("m.head_sha", "=", "main_ci_failures.head_sha")))));
  });
}

/** A PR head's failures from its logs (`pr_head_failures`), in the shape of a default-branch head's; an unread row keeps its first read time. */
export type PrHeadFailures = Omit<MainFailures, "state"> & { state: "read" | "unread" };

/** The stored failures of a PR head, or null when none were stored. */
export async function loadPrHeadFailures(db: Db, repo: string, headSha: string): Promise<PrHeadFailures | null> {
  const q = queryDb(db);
  const r = (await q.all(q.k.selectFrom("pr_head_failures as f").select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"])
    .where("f.repo", "=", repo).where("f.head_sha", "=", headSha)))[0];
  return r ? { repo: r.repo, headSha: r.head_sha, state: r.state as PrHeadFailures["state"], keys: parse<Record<string, CheckFailures>>(r.keys, {}), reason: r.reason, readAt: r.read_at } : null;
}

/** The stored failures of many PR heads of one repo, by head; a head with none stored has no entry. One statement per chunk of heads. */
export async function loadPrHeadFailuresMany(db: Db, repo: string, heads: readonly string[]): Promise<Map<string, PrHeadFailures>> {
  const out = new Map<string, PrHeadFailures>();
  const shas = [...new Set(heads)];
  if (!shas.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(shas)) {
    const rows = await q.all(q.k.selectFrom("pr_head_failures as f").select(["f.repo", "f.head_sha", "f.state", "f.keys", "f.reason", "f.read_at"])
      .where("f.repo", "=", repo).where(kx.inList(db, "f.head_sha", part)));
    for (const r of rows) out.set(r.head_sha, { repo: r.repo, headSha: r.head_sha, state: r.state as PrHeadFailures["state"], keys: parse<Record<string, CheckFailures>>(r.keys, {}), reason: r.reason, readAt: r.read_at });
  }
  return out;
}

/** Stores the failures of a PR head, replacing the row there. */
export async function savePrHeadFailures(db: Db, f: PrHeadFailures): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.insertInto("pr_head_failures").values({ repo: f.repo, head_sha: f.headSha, state: f.state, keys: JSON.stringify(f.keys), reason: f.reason, read_at: f.readAt })
      .onConflict((oc) => oc.columns(["repo", "head_sha"]).doUpdateSet((eb) => ({ state: eb.ref("excluded.state"), keys: eb.ref("excluded.keys"), reason: eb.ref("excluded.reason"), read_at: eb.ref("excluded.read_at") }))));
  });
}

/** A failing test's id, or a failure's `file:line`: the same text whatever check reported it (design 4.3). */
export const failureKey = (t: { id: string; location?: string }): string[] => (t.location ? [t.id, t.location] : [t.id]);

/** The tests and locations a stored default-branch head fails at, flat: check and step names are dropped. */
export function failureIds(keys: Record<string, CheckFailures>): Set<string> {
  const out = new Set<string>();
  for (const c of Object.values(keys)) {
    for (const t of c.tests) out.add(t);
    for (const s of c.steps) for (const k of s.keys) out.add(k.startsWith("test ") ? k.slice(5) : k);
  }
  return out;
}

/**
 * Reads made under the rule before a check's several runs at a head were compared from one of them: a check of several runs
 * was marked bad with this reason, which made every comparison of its head fail. The cut-over (`core migrate`) drops these
 * reads so the next comparison reads those heads again.
 */
const OLD_DUPLICATE_BAD = "more than one check run carries its name";

/** The stored head reads (default branch and PR) with a check marked bad for several runs of its name: deleted unless `dryRun`; returns their count. */
export async function dropDuplicateRunReads(db: Db, dryRun: boolean): Promise<number> {
  const q = queryDb(db);
  const pattern = `%${OLD_DUPLICATE_BAD}%`;
  let n = 0;
  for (const table of ["main_ci_failures", "pr_head_failures"] as const) {
    if (dryRun) {
      const r = (await q.all(q.k.selectFrom(table).select((eb) => eb.fn.countAll<number>().as("n")).where("keys", "like", pattern)))[0];
      n += Number(r?.n ?? 0);
    } else {
      const rows = await db.write(() => q.all(q.k.deleteFrom(table).where("keys", "like", pattern).returning("repo")));
      n += rows.length;
    }
  }
  return n;
}
