// reads: access.mcp_tokens, access.access, item.item_state
// Runner snapshot and takers (package runners-b).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { loadPermissionDenials } from "../access/index.ts";
import { loadTrackedRepos } from "../control/index.ts";
import { REVIEW_WINDOW_MS, unfinishedReview } from "../discord/reviews.ts";
import { loadStartedWork } from "../control/started.ts";
import { loadQueue } from "./calls-read.ts";
import { ASK_PROMPT, FIX_RED_MAIN_KEY, FIX_RED_MAIN_REPOS_KEY, TASK_PROMPT_LIKE, onInteractiveSlots } from "./calls-shared.ts";
import { withdrawCalls } from "./calls-queue.ts";
import { DROP_REASON } from "./cooloffs.ts";
import { runnerCredentials, runnerRowOf, STATUS_FRESH_MS } from "./helpers.ts";
import { cachedSnapshot, dropSnapshotCache, keepSnapshot } from "./snapshot-cache.ts";
import { settingsByLogin, USER_SETTING_KEYS } from "./user-settings.ts";
import type { LoginLeases, LowerLogin, RunnerSnapshot, StartedWork, SweepState, TakerSweepPlan } from "./types.ts";

/** The reads of other modules the snapshot embeds; tests may pass fixed answers in their place. */
export type SnapshotDeps = {
  started: (db: Db, now: number) => Promise<{ live: { repo: string; number: number; goal: string; startedBy: string; approvedBy: string | null; state: string }[]; prs: { repo: string; pr: number; startedBy: string; approvedBy: string | null }[] }>;
  /** Non-write permission checks of every login with a live runner credential, by "login\nrepo", with when each was checked. */
  denials: (db: Db, logins: { runners: true }, now: number) => Promise<Map<string, { checkedAt: string }>>;
};
const REAL: SnapshotDeps = { started: loadStartedWork, denials: loadPermissionDenials };

/** The item core's started-work rows in the shape the pure builder reads. */
const startedOf = (w: Awaited<ReturnType<SnapshotDeps["started"]>>): StartedWork => ({
  live: w.live.map((r) => ({ repo: r.repo, number: r.number, goal: r.goal, state: r.state, started_by: r.startedBy, approved_by: r.approvedBy })),
  prs: w.prs.map((r) => ({ repo: r.repo, prNumber: r.pr, started_by: r.startedBy, approved_by: r.approvedBy })),
});

/**
 * Every live Task Runner credential with its status, the settings of their users, live cool-offs, lease counts, permission denials and
 * started work, in one wave whatever the number of runners, repos and calls (`access` reads the denials of live runner logins itself).
 * Cached 2 s per `Db` (`snapshot-cache.ts`), dropped by the writers of runner state.
 */
export function loadRunnerSnapshot(db: Db, now: number, deps?: SnapshotDeps): Promise<RunnerSnapshot> {
  if (deps) return readSnapshot(db, now, deps);
  return cachedSnapshot(db, now) ?? keepSnapshot(db, now, readSnapshot(db, now, REAL));
}

async function readSnapshot(db: Db, now: number, deps: SnapshotDeps): Promise<RunnerSnapshot> {
  const q = queryDb(db);
  const cols = snapshotColumns(db, now);
  const [creds, settingRows, cooled, leases, marks, started, denials] = await db.together(() => Promise.all([
    q.all(cols.creds), q.all(cols.userSettings), q.all(cols.cooled), q.all(cols.leases), q.all(cols.marks),
    deps.started(db, now),
    deps.denials(db, { runners: true }, now),
  ]));
  return snapshotFrom({ creds, userSettings: settingRows, cooled, leases, marks }, now, startedOf(started), denials);
}

/** The queries of the snapshot's own rows, for a statement that reads them beside its own (`kx.readColumns`); snapshotFrom maps them. */
export function snapshotColumns(db: Db, now: number) {
  const k = queryDb(db).k;
  const iso = new Date(now).toISOString();
  const windowStart = new Date(now - REVIEW_WINDOW_MS).toISOString();
  return {
    creds: runnerCredentials(db, now).orderBy("t.id"),
    userSettings: k.selectFrom("main.user_settings").select(["login", "key", "value"]).where(kx.inList(db, "key", USER_SETTING_KEYS))
      .where("login", "in", (eb) => eb.selectFrom("main.mcp_tokens").select("login").where("kind", "=", "runner").where("expires_at", ">", iso)),
    cooled: k.selectFrom("main.remote_runner_cooloffs").select(["token_id", "until", "reason"]).where("until", ">", now),
    // The review-channel marks (src/remote/restricted.ts) of the items whose review is queued or running, the only ones the routing
    // and the restricted claim read, each with whether its start counts toward the daily limit and how many of its poster's starts in
    // the window count (ReviewChannelMark). Marks of finished reviews older than the window are pruned (pruneReviewStarts).
    marks: k.selectFrom("main.review_channel_items as m").select((eb) => {
      const start = () => eb.selectFrom("main.discord_review_starts as s").where("s.repo", "=", eb.ref("m.repo")).where("s.number", "=", eb.ref("m.number")).where("s.at", "=", eb.ref("m.at"));
      return ["m.repo", "m.number", "m.login", "m.at", start().select((e) => e.fn.min<number>("s.shared").as("x")).as("counted"),
        eb.selectFrom("main.discord_review_starts as u").select((e) => e.fn.countAll<number>().as("n")).where("u.shared", "=", 1).where("u.at", ">", windowStart)
          .where("u.author", "in", start().select("s.author")).as("used")];
    }).where((eb) => unfinishedReview(eb, "m")),
    leases: k.selectFrom(kx.indexedBy(db, "main.remote_calls", "remote_calls_leased", "c"))
      .select((eb) => ["c.token_id", "c.user_login", "c.own_lane", eb.fn.countAll<number>().as("n"), eb.fn.max<number | null>("c.heartbeat_at").as("beat"),
        eb.fn.coalesce(eb.fn.sum<number>(eb.case().when(onInteractiveSlots(db, eb, "c")).then(1).else(0).end()), eb.lit(0)).as("interactive"),
        eb.fn.coalesce(eb.fn.sum<number>(eb.case().when("c.for_login", "is not", null).then(1).else(0).end()), eb.lit(0)).as("bound"),
        eb.fn.coalesce(eb.fn.sum<number>(eb.case().when(eb.or([eb("c.prompt_id", "like", TASK_PROMPT_LIKE), eb("c.prompt_id", "=", ASK_PROMPT)])).then(1).else(0).end()), eb.lit(0)).as("asks"),
        eb.fn.coalesce(eb.fn.sum<number>(eb.case().when(eb.and([eb("c.for_login", "is", null), eb("c.fallback_login", "is", null), eb.not(onInteractiveSlots(db, eb, "c"))])).then(1).else(0).end()), eb.lit(0)).as("yielding")])
      .where("c.state", "=", kx.literal("leased")).groupBy(["c.token_id", "c.user_login", "c.own_lane"]),
  };
}

type SnapshotRows = { [K in Exclude<keyof ReturnType<typeof snapshotColumns>, "marks">]: readonly Record<string, unknown>[] } & { marks?: readonly Record<string, unknown>[] | null };

/** The snapshot of snapshotColumns' rows, the started work and the denials (`deps.denials`' map) read with them. Pure. */
export function snapshotFrom(rows: SnapshotRows, now: number, started: StartedWork, denials: ReadonlyMap<string, unknown>): RunnerSnapshot {
  type Cred = Parameters<typeof runnerRowOf>[0];
  type Lease = { token_id: number | null; user_login: string | null; own_lane: number; n: number; beat: number | null; interactive: number; bound: number; asks: number; yielding: number };
  const creds = rows.creds as unknown as Cred[], leases = rows.leases as unknown as Lease[];
  const cooled = rows.cooled as unknown as { token_id: number; until: number; reason: string | null }[];
  const logins = [...new Set(creds.map((r) => r.login))];

  const perToken = new Map<number, { leased: number; own: number; yielding: number; beat: number | null }>();
  const leasedByLogin = new Map<LowerLogin, LoginLeases>();
  for (const l of leases) {
    const n = Number(l.n), own = Number(l.own_lane) === 1;
    if (l.token_id !== null) {
      const t = perToken.get(Number(l.token_id)) ?? { leased: 0, own: 0, yielding: 0, beat: null };
      if (own) t.own += n; else { t.leased += n; t.yielding += Number(l.yielding); }
      if (l.beat !== null && (t.beat === null || Number(l.beat) > t.beat)) t.beat = Number(l.beat);
      perToken.set(Number(l.token_id), t);
    }
    if (l.user_login !== null) {
      const key = l.user_login.toLowerCase();
      const u = leasedByLogin.get(key) ?? { leased: 0, interactive: 0, bound: 0, asks: 0 };
      if (!own) {
        u.leased += n;
        u.bound += Number(l.bound);
      } else {
        u.interactive += Number(l.interactive);
        u.asks += Number(l.asks);
      }
      leasedByLogin.set(key, u);
    }
  }
  const all = creds.map((c) => {
    const row = runnerRowOf(c);
    const t = perToken.get(row.tokenId);
    return { ...row, leased: t?.leased ?? 0, yielding: t?.yielding ?? 0, ownLaneLeased: t?.own ?? 0, beatAt: t?.beat ?? null };
  });
  // Restricted Task Runners stay out of `runners`: only their own route (src/runner/core-route.ts restrictedRoute) and claim read them.
  const runners = all.filter((r) => !r.restricted), restricted = all.filter((r) => r.restricted);
  const marks = (rows.marks ?? []) as unknown as { repo: string; number: number | string; login: string; at: string; counted: number | string | null; used: number | string | null }[];
  return {
    at: now, runners, ...(restricted.length && { restricted }),
    ...(marks.length && { reviewMarks: new Map(marks.map((m) => [`${m.repo}#${Number(m.number)}`, { login: m.login, at: m.at, counted: m.counted === null || Number(m.counted) === 1, used: Number(m.used ?? 0) }] as const)) }),
    settings: settingsByLogin(rows.userSettings as never, logins),
    cooled: new Map(cooled.map((c) => [Number(c.token_id), { until: new Date(Number(c.until)).toISOString(), reason: c.reason ?? DROP_REASON }] as const)),
    denied: new Set(denials.keys()), leasedByLogin, started,
  };
}

/** Runner credentials that may take calls now: live, fresh, ready, and not cooling off. On `t` joined to its status `h`. */
const takerExpr = (eb: kx.Eb, now: number) => eb.and([
  eb("t.kind", "=", "runner"), eb("t.expires_at", ">", new Date(now).toISOString()), eb("h.readiness", "=", "ready"), eb("h.reported_at", ">=", now - STATUS_FRESH_MS),
  eb.not(eb.exists(kx.schemaEb(eb).selectFrom("main.remote_runner_cooloffs as co").select(eb.lit(1).as("one")).where("co.token_id", "=", eb.ref("t.id")).where("co.until", ">", now))),
]);

const lastSignature = new WeakMap<Db, string>();

/**
 * The runners the taker rule reads, in a form that changes only when they or what decides their repos change: each one's login, role,
 * My repos, skipped tasks, Manual only switch and Fix red main opt-in. The planner adds it to its input, so work left for want of a taker is planned again when one
 * connects or comes back, without every status report waking the planner. Then, per user with an item choice, the repos of the items they
 * take (started work, or the work they started or approved), and the oldest cached non-write permission check of the takers' logins, so
 * the signature changes when that one expires. One wave: the grouped string, the takers with their item choice, the started work and the
 * permission checks. A signature that differs from the handle's last one drops the cached snapshot: work planned on it must not be
 * judged on an older reading, which would leave it waiting for a signature that does not change again.
 */
export async function loadTakerSignature(db: Db, now: number, deps: SnapshotDeps = REAL): Promise<string> {
  const sig = await readTakerSignature(db, now, deps);
  if (lastSignature.get(db) !== sig) {
    lastSignature.set(db, sig);
    dropSnapshotCache(db);
  }
  return sig;
}

async function readTakerSignature(db: Db, now: number, deps: SnapshotDeps): Promise<string> {
  const q = queryDb(db);
  const [sig, takers, started, denials] = await db.together(() => Promise.all([
    q.get(q.k.selectFrom((eb) => eb.selectFrom("main.mcp_tokens as t").innerJoin("main.remote_helpers as h", "h.token_id", "t.id").leftJoin("main.access as a", "a.login", "t.login")
      .leftJoin("main.user_settings as us", (j) => j.onRef("us.login", "=", "t.login").on("us.key", "=", "repos"))
      .leftJoin("main.user_settings as sk", (j) => j.onRef("sk.login", "=", "t.login").on("sk.key", "=", "skip_tasks"))
      .leftJoin("main.user_settings as mo", (j) => j.onRef("mo.login", "=", "t.login").on("mo.key", "=", "manual_only"))
      .leftJoin("main.user_settings as fm", (j) => j.onRef("fm.login", "=", "t.login").on("fm.key", "=", FIX_RED_MAIN_KEY))
      .leftJoin("main.user_settings as fr", (j) => j.onRef("fr.login", "=", "t.login").on("fr.key", "=", FIX_RED_MAIN_REPOS_KEY))
      .select((e) => [[e.fn<string>("lower", ["t.login"]), e.fn.coalesce("a.role", e.val("")), e.fn.coalesce("us.value", e.val("")), e.fn.coalesce("sk.value", e.val("")), e.fn.coalesce("mo.value", e.val("")),
        e.fn.coalesce("fm.value", e.val("")), e.fn.coalesce("fr.value", e.val(""))]
        .reduce((acc, part) => e(e(acc, "||", e.val(":")), "||", part)).as("k")])
      .distinct().where((e) => takerExpr(e, now)).as("ks"))
      .select(kx.groupConcat(db, "k", ";", kx.bytewise(db, "k")).as("s"))),
    q.all(q.k.selectFrom("main.mcp_tokens as t").innerJoin("main.remote_helpers as h", "h.token_id", "t.id")
      .leftJoin("main.user_settings as ti", (j) => j.onRef("ti.login", "=", "t.login").on("ti.key", "=", "task_items"))
      .select(["t.login", "ti.value as items"]).where((eb) => takerExpr(eb, now)).groupBy(["t.login", "ti.value"]).orderBy((eb) => eb.fn("lower", ["t.login"])).orderBy("t.login")),
    deps.started(db, now),
    deps.denials(db, { runners: true }, now),
  ]));
  if (!sig?.s) return "";
  const work = startedOf(started);
  const filtered = takers.filter((t) => t.items !== null).map((t) => {
    const me = t.login.toLowerCase();
    const mine = (by: string, approved: string | null): boolean => by.toLowerCase() === me || approved?.toLowerCase() === me;
    const repos = new Set<string>();
    if (t.items === "started" || t.items === "fast") {
      for (const r of work.live) repos.add(r.repo);
      for (const r of work.prs) repos.add(r.repo);
    } else if (t.items === "mine") {
      for (const r of work.live) if (mine(r.started_by, r.approved_by)) repos.add(r.repo);
      for (const r of work.prs) if (mine(r.started_by, r.approved_by)) repos.add(r.repo);
    }
    return `${me}=${[...repos].sort().join(",")}`;
  });
  // The takers' oldest cached denial: the signature changes when it expires, and not for a login that takes nothing now.
  const taking = new Set(takers.map((t) => t.login.toLowerCase()));
  const oldest = [...denials].filter(([key]) => taking.has(key.slice(0, key.indexOf("\n")))).map(([, d]) => d.checkedAt).sort()[0];
  const s = filtered.length ? `${sig.s}|items:${filtered.join(";")}` : sig.s;
  return oldest ? `${s}|${oldest}` : s;
}

/**
 * What `sweepTakers` needs: the snapshot, the queue, the pipeline-on repos, the `remote_no_taker` rows and the queued calls with
 * `no_taker_since`. One wave of five reads (the snapshot's own join it).
 */
export async function loadSweepState(db: Db, now: number): Promise<SweepState> {
  const q = queryDb(db);
  const [snapshot, queue, tracked, noTaker, marked] = await db.together(() => Promise.all([
    loadRunnerSnapshot(db, now),
    loadQueue(db, now),
    loadTrackedRepos(db),
    q.all(q.k.selectFrom("main.remote_no_taker").select(["repo", "since"])),
    q.all(q.k.selectFrom("main.remote_calls").select(["id", "no_taker_since"]).where("state", "=", "queued").where("no_taker_since", "is not", null)),
  ]));
  return {
    snapshot, queue, pipelineRepos: [...tracked.values()].filter((r) => r.on).map((r) => r.name).sort(),
    noTakerRepos: new Map(noTaker.map((r) => [r.repo, Number(r.since)] as const)),
    marked: new Map(marked.map((r) => [Number(r.id), Number(r.no_taker_since)] as const)),
  };
}

/**
 * Applies a sweep plan: `remote_no_taker` rows inserted (an existing mark keeps its time) and deleted, `no_taker_since` set on and
 * cleared from queued calls, then the withdrawals. The marks are a row write: values the plan computed, set by compare-and-set on
 * a call's queued state, which no other write needs to stand still. The withdrawals take their calls' domains (withdrawCalls).
 * Returns the number withdrawn.
 */
export async function saveTakerSweep(db: Db, plan: TakerSweepPlan, now: number): Promise<number> {
  const q = queryDb(db);
  const statements = [plan.deleteRepos, plan.insertRepos, plan.mark, plan.clear].filter((l) => l.length).length;
  if (statements) {
    await retryRows(db, () => atomically(db, statements, async () => {
      if (plan.deleteRepos.length) await q.run(q.k.deleteFrom("main.remote_no_taker").where(kx.inList(db, "repo", plan.deleteRepos)));
      if (plan.insertRepos.length) await q.run(q.k.insertInto("main.remote_no_taker").values(plan.insertRepos.map((repo) => ({ repo, since: now }))).onConflict((oc) => oc.doNothing()));
      if (plan.mark.length) await q.run(q.k.updateTable("main.remote_calls").set({ no_taker_since: now }).where(kx.inList(db, "id", plan.mark, "bigint")).where("state", "=", "queued"));
      if (plan.clear.length) await q.run(q.k.updateTable("main.remote_calls").set({ no_taker_since: null }).where(kx.inList(db, "id", plan.clear, "bigint")).where("state", "=", "queued"));
    }));
  }
  const withdrawn = plan.withdraw.length ? (await withdrawCalls(db, plan.withdraw, { states: ["queued"], now })).length : 0;
  dropSnapshotCache(db);
  return withdrawn;
}
