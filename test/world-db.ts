// The shared database builder for journeys: a temp database filled through the same writes sync and the stages make, a fake
// GitHub that answers live reads and records writes.
//
//   const w = world().repo().pr(1);
//   w.gh.writes            // what reached GitHub: { kind, number, head?, ... }
//   w.gh.live(1, { head }) // GitHub's own state of the PR, apart from the database
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { acting } from "./acting.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";
import type { Querier } from "../src/mirror.ts";
import { validating } from "./gql.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

export const T0 = "2026-01-01T00:00:00Z";
export const T1 = "2026-01-02T00:00:00Z";
/** Before T0: a workflow started then has seen nothing the stages wrote. */
export const OPERATOR = "op";
/** The one CI check of every PR. */
export const CHECK = "gate / test";

/** What reached GitHub. `head` is the head the write was for, where the write names one. */
export type Write = { kind: "merge" | "assign" | "comment" | "close" | "pr" | "push"; number: number; head?: string; detail?: string };
type Live = { head: string; state: string; draft?: boolean; mergeable: string; /** GitHub's merge state status, when the test sets one. */ mergeState?: string; /** "none": no check reports at the head. */ ci: string; authors: string[]; assignees: string[] };

/**
 * Runs `passes` in turn, up to `most` rounds, until each has run and written nothing since the last write: a pass reads the
 * database and the clock, so it would decide the same again. It does not wait for the permission reads advancePreapprovals starts and
 * leaves running (refreshSettlers): without an injected `permission` there is no app token and they write nothing; a test that injects
 * one waits for its answer itself.
 */
export async function untilQuiet(db: Db, passes: (() => Promise<unknown>)[], most: number): Promise<void> {
  let wrote = false;
  const stop = db.observe((e) => { wrote ||= e.kind === "write-lock" || /\binsert\b|\breplace\s+into\b|\bupdate\b|\bdelete\s+from\b/i.test(e.sql); });
  try {
    for (let i = 0, quiet = 0; i < most * passes.length && quiet < passes.length; i++) {
      wrote = false;
      await passes[i % passes.length]!();
      quiet = wrote ? 0 : quiet + 1;
    }
  } finally {
    stop();
  }
}

mkdirSync(SCRATCH, { recursive: true });
export const tmpdir = (name: string): string => mkdtempSync(join(SCRATCH, `${name}-`));

/** `authorId`: the author's GitHub account id (default: the allowed "regular" account for "regular", none for others). */
export type PrOpts = { author?: string; authorId?: number | null; lines?: number; label?: string; head?: string; mergeable?: string; ci?: "success" | "failure" | "pending"; canModify?: boolean; flags?: string[] };
/** The GitHub account of the allowed author "regular". */
export const REGULAR_ID = 7;
export type IssueOpts = { label?: string; flags?: string[]; title?: string; body?: string; impact?: string };

export async function world() {
  const file = join(tmpdir("world"), "t.db");
  const db: Db = await connectDb(file);
  // The world's repo "app" is known under its owner from the start; repo() tracks it.
  await putRepos(db, { name: "app", visibility: "public", default_branch: "main" });
  process.env.AUTOCRAFT_ARTIFACT_DIR = tmpdir("artifacts");
  const live = new Map<number, Live>();
  const writes: Write[] = [];
  const headOf = async (n: number): Promise<string> => (await db.prepare("SELECT head_oid FROM items WHERE repo = 'app' AND number = ?").get(n))?.head_oid as string;

  // ---- fake GitHub ----
  const querier: Querier = validating({
    spent: 0, remaining: 5000,
    async query(query: string, vars: object) {
      const v = vars as { n?: number; id?: string; body?: string };
      if (query.includes("reviewThreads")) return { repository: { pullRequest: { author: null, comments: { nodes: [] }, reviews: { nodes: [] }, formal: { nodes: [] }, reviewThreads: { nodes: [] } } } };
      if (query.includes("latestOpinionatedReviews")) return { repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: { nodes: [] } } } };
      if (query.includes("viewer")) return { viewer: { login: "pipeline-bot", id: "U1" } };
      if (query.startsWith("mutation")) {
        const n = Number(String(v.id ?? "").replace(/\D/g, ""));
        if (query.includes("addComment")) { writes.push({ kind: "comment", number: n, detail: v.body }); return { addComment: { commentEdge: { node: { url: `https://x/${v.id}#c` } } } }; }
        if (query.includes("addAssignees")) { writes.push({ kind: "assign", number: n }); live.get(n)?.assignees.push("pipeline-bot"); return { addAssigneesToAssignable: { clientMutationId: null } }; }
        writes.push({ kind: "close", number: n, ...(live.get(n) ? { head: live.get(n)!.head } : {}) });
        return {};
      }
      if (query.includes("issueOrPullRequest")) {
        const n = v.n!, l = live.get(n);
        const state = (l?.state ?? "OPEN").toUpperCase();
        return { repository: { issueOrPullRequest: l ? { __typename: "PullRequest", id: `P${n}`, state, headRefOid: l.head } : { __typename: "Issue", id: `I${n}`, state } } };
      }
      if (v.n !== undefined) {
        const l = live.get(v.n)!;
        return { repository: { pullRequest: {
          id: `P${v.n}`, headRefOid: l.head, baseRefName: "main", state: l.state, assignees: { nodes: l.assignees.map((login) => ({ login })) },
          commits: { totalCount: l.authors.length, nodes: l.authors.map((login) => ({ commit: { authors: { nodes: [{ email: `${login}@x`, name: login, user: { login } }] } } })) },
        } } };
      }
      const nums = [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map((m) => Number(m[1]));
      return { repository: Object.fromEntries(nums.map((x) => {
        const l = live.get(x)!;
        const done = l.ci !== "pending";
        return [`pr${x}`, {
          number: x, state: l.state, isDraft: l.draft ?? false, headRefOid: l.head, mergeable: l.mergeable, mergeStateStatus: l.mergeState ?? null, maintainerCanModify: true,
          commits: { nodes: [{ commit: { oid: l.head, statusCheckRollup: { contexts: { nodes: l.ci === "none" ? [] : [{ __typename: "CheckRun", name: CHECK, status: done ? "COMPLETED" : "IN_PROGRESS", conclusion: done ? l.ci.toUpperCase() : null }] } } } }] },
        }];
      })) };
    },
  });
  const w = {
    db,
    /** The SQLite path the database was opened on (on Postgres, the suite maps it to the same database). */
    file,
    gh: {
      writes,
      writesOf: (kind: Write["kind"]) => writes.filter((x) => x.kind === kind),
      querier,
      /** GitHub's own state of a PR (its head, mergeable state, CI), which the database learns only from a fetch. */
      live: (n: number, patch: Partial<Live> = {}) => { Object.assign(live.get(n)!, patch); return w; },
    },

    // ---- tracked repo, operators, switch ----
    /** The tracked repo "app" with its switch `on` (on unless false), an operator, and the global pipeline switch on. */
    async repo(on = true) {
      await db.prepare("INSERT OR IGNORE INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('app', ?, ?, 0)").run(OPERATOR, T0);
      await db.prepare("INSERT OR IGNORE INTO access (login, role) VALUES (?, 'operator')").run(OPERATOR);
      await db.prepare("INSERT OR IGNORE INTO whitelist_overrides (login, status, by, at, github_id) VALUES ('regular', 'allow', ?, ?, ?)").run(OPERATOR, T0, REGULAR_ID);
      await setRepoSwitches(db, [{ repo: "app", on }], OPERATOR);
      return await w.pipeline(true);
    },
    /** The app identity, and the people who may act on the repo: write permission on it, read just now. */
    async acting(...logins: string[]) {
      await acting(db, logins.length ? logins : [OPERATOR]);
      return w;
    },
    /** The global pipeline switch. */
    async pipeline(on: boolean) {
      await db.prepare("INSERT INTO settings (key, value) VALUES ('pipeline_enabled', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(on ? "1" : "0");
      return w;
    },

    // ---- what sync writes ----
    /** An open PR with its classification and its checks at its head. */
    async pr(n: number, o: PrOpts = {}) {
      const head = o.head ?? `sha${n}`;
      const author = o.author ?? "regular";
      await db.prepare(`INSERT INTO items (repo, number, kind, state, title, author, author_id, additions, deletions, head_oid, head_ref, created_at, updated_at)
        VALUES ('app', ?, 'pr', 'OPEN', ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(n, `PR ${n}`, author, o.authorId !== undefined ? o.authorId : author === "regular" ? REGULAR_ID : null, o.lines ?? 20, head, `fix-${n}`, T0, T0);
      await db.prepare(`INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('app', ?, 'jev', 'r1', ?, ?, ?, '{"top":0.95}')`)
        .run(n, T0, o.label ?? "bugfix", JSON.stringify(o.flags ?? []));
      await db.prepare(`INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at)
        VALUES ('app', ?, ?, 'OPEN', 0, ?, ?, ?, ?, ?)`).run(n, head, o.ci ?? "success", o.ci === "failure" ? JSON.stringify([{ name: CHECK, state: "failure" }]) : "[]", o.mergeable ?? "MERGEABLE", o.canModify === false ? 0 : 1, T1);
      live.set(n, { head, state: "OPEN", mergeable: o.mergeable ?? "MERGEABLE", ci: o.ci ?? "success", authors: [o.author ?? "regular"], assignees: [] });
      return w;
    },
    /** An open issue with its classification. */
    async issue(n: number, o: IssueOpts = {}) {
      await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', ?, 'issue', 'OPEN', ?, ?, 'someone', ?, ?)")
        .run(n, o.title ?? "Panic when the slice is empty", o.body ?? "first() indexes element 0.", T0, T0);
      await db.prepare(`INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('app', ?, 'jev', 'r1', ?, ?, ?, ?)`)
        .run(n, T0, o.label ?? "bugfix", JSON.stringify(o.flags ?? []), JSON.stringify({ top: 0.97, ...(o.flags?.includes("needs decision") ? { needs_decision: 0.9 } : {}) }));
      if (o.impact) await db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', ?, 0, 'jev', ?)").run(n, o.impact, T0);
      live.set(n, { head: "", state: "OPEN", mergeable: "UNKNOWN", ci: "success", authors: [], assignees: [] });
      return w;
    },

    // ---- reading back ----
    rows: async (sql: string, ...args: (string | number)[]) => (await db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r })),
    close() {},
  };
  return w;
}
export type World = Awaited<ReturnType<typeof world>>;
