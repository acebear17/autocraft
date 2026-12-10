// The replay loader (design 10.2): the histories of the items people started, read from a copy of a production database,
// as a scenario for the simulator. Mirror events (opening, author pushes and their CI, merges and closes by hand),
// commands and answers come in their real order and spacing; task outcomes are scripted from what the old steps recorded
// (reviews, fix-ups, CI fixes, conflict merges, implementations). Where a record is missing the item keeps the default
// outcome and the gap is listed on the item, not dropped.
import type { Db } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import type { Command } from "../../src/commands/contract.ts";
import { itemId, type ItemKey, type Surface } from "../../src/item/contract.ts";
import type { InfraLayer, SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { Scenario, SimWorld } from "./contract.ts";
import { send, sim, SIM_CHECK, SIM_MENTION } from "./world.ts";

export type ReplayItem = {
  old: ItemKey;
  kind: "pr" | "issue";
  startedBy: string;
  startedAt: string;
  startedVia: string;
  /** How the item ended on GitHub, and whether AutoCraft's merge did it (a `merges` row). */
  ended: "merged" | "closed" | "open";
  /** The item is a fork PR. */
  fork: boolean;
  mergedByAutoCraft: boolean;
  commands: number;
  /** The old core's questions (blocked workflow events), for the comparison with v2's result. */
  questions: { at: string; line: string }[];
  /** Task outcomes scripted from old records, by kind. */
  scripted: Partial<Record<TaskKind, number>>;
  /** What the replay could not find in the old records. */
  missing: string[];
  /** The item's key in the simulated world, once its opening act has run. */
  key(): ItemKey | null;
};

export type Replay = { start: string; items: ReplayItem[]; scenario: Scenario; offline: string[]; runners: { login: string; repos: string[]; manualAtStart: boolean; flips: string[] }[]; limits: { step: string; perDay: number | null; set: boolean }[] };

type Act = { at: number; act: (w: SimWorld, key: ItemKey) => Promise<void> };

/** The words of one old parsed command (src/workflow/types.ts Parsed), as a person would write them. */
export function commandText(parsed: unknown, fallback: string | null): string | null {
  const p = parsed as { kind?: string; parts?: { word: string; args?: string; part?: number | string; text?: string; weight?: number; reason?: { as?: string } }[]; weight?: number } | null;
  if (!p || typeof p !== "object") return fallback;
  if (p.kind === "yes") return p.weight !== undefined ? `yes, weight ${p.weight}` : "yes";
  if (p.kind !== "commands" || !Array.isArray(p.parts)) return fallback;
  const words = p.parts.map((c) => {
    switch (c.word) {
      case "fix": case "drop": return `${c.word} ${c.text ?? c.part ?? ""}`.trim();
      case "weight": return `weight ${c.weight ?? ""}`.trim();
      case "close": return c.reason?.as ? `close as ${c.reason.as}` : "close";
      case "no-merge": return "don't merge";
      case "ask-author": return `ask author ${c.args ?? ""}`.trim();
      default: return `${c.word}${c.args ? ` ${c.args}` : ""}`;
    }
  });
  for (const entry of ["review", "implement"]) {
    const i = words.indexOf(entry), j = words.indexOf("merge");
    if (i >= 0 && j > i) words.splice(i, j - i + 1, `${entry} and merge`);
  }
  return words.length ? words.join(", ") : fallback;
}

const MERGE: Command[] = [{ word: "merge", fullReview: false }];

/**
 * The review report an old Opus review stands for. Old take-fix fixes were not blocking under the owner's rules of 11-26. A
 * hold stopped the item for a person, which v2's review reports as a decision; scripting it as a blocking finding instead
 * would have v2's fix task make a change no old record shows.
 */
export function reviewReport(r: { verdict: string | null; reason: string | null; fixes: string | null; mode?: string | null }): SessionReport {
  const fixes = (() => { try { return (JSON.parse(r.fixes ?? "[]") as { file?: string; change?: string }[]) ?? []; } catch { return []; } })();
  switch (r.verdict) {
    case "take": return { outcome: "replied", summary: r.reason ?? "Take.", findings: [], accepted: true, recommendation: { text: "Merge it.", commands: MERGE } };
    case "take-fix": return { outcome: "replied", summary: r.reason ?? "Take with fixes.", accepted: true, findings: fixes.map((f) => ({ title: f.change ?? "Fix", detail: f.change ?? "", blocking: false, ...(f.file ? { file: f.file } : {}) })), recommendation: { text: "Fix, then merge.", commands: [{ word: "fix", parts: null }, ...MERGE] } };
    // A held delta review did not accept the author's new commits.
    case "hold": return r.mode === "delta" ? { outcome: "replied", summary: r.reason ?? "Hold.", accepted: false, findings: [{ title: r.reason ?? "Blocking problem", detail: r.reason ?? "", blocking: true }] } : { outcome: "needs-decision", summary: r.reason ?? "Hold.", accepted: false, question: { kind: "decision", text: `The review holds it: ${r.reason ?? "a blocking problem"}`, recommendation: [{ word: "hold" }], options: [{ label: "Merge it", commands: MERGE }, { label: "Hold it", commands: [{ word: "hold" }] }] } };
    case "close": return { outcome: "replied", summary: r.reason ?? "Close.", accepted: false, findings: [], recommendation: { text: "Close it.", commands: [{ word: "close" }] } };
    default: return { outcome: "failed", summary: r.reason ?? "The review gave no verdict." };
  }
}

/** An old step's failure that its layer shows was infrastructure (the workspace's pod or exec, the stream, the cluster API). */
const INFRA_REASON = /HTTP 5\d\d|dialing backend|proxy error|connection closed|stream closed|workspace could not be started|ECONNRESET|ETIMEDOUT|socket hang up/i;
/**
 * Old step states that are no outcome of the step's work: the head moved under it (superseded), it was still linting when
 * the copy was taken, or the old harness could not read its own input (no failure log). v2 runs the step again on its own
 * terms, so these rows script nothing.
 */
const NO_OUTCOME = /^(superseded|linting)$/;
/**
 * Old conflict-merge states that are the old harness's own policy or limit, not a resolution's result: it asked the
 * contributor first (asked) or stopped at its patch size limit (skipped). v2's conflict task resolves in the workspace.
 */
const CONFLICT_NO_OUTCOME = /^(asked|skipped)$/;

/** The report of an old pushing step from its state; null when the row is no outcome of the work (NO_OUTCOME). */
export function pushReport(kind: TaskKind, row: { state: string; reason: string | null; to_head: string | null }): SessionReport | InfraLayer | null {
  if (row.to_head || /^(pushed|merged|done)$/.test(row.state)) return { outcome: "pushed", summary: row.reason ?? "Pushed." };
  if (NO_OUTCOME.test(row.state) || (row.state === "failed" && /no failure log/.test(row.reason ?? ""))) return null;
  if (kind === "conflict" && CONFLICT_NO_OUTCOME.test(row.state)) return null;
  // The old CI fix left it to the contributor: it found nothing of its own to fix.
  if (kind === "ci-fix" && row.state === "asked") return { outcome: "nothing-to-do", summary: row.reason ?? "Nothing to change.", notThePrs: true };
  if (/^(failed|stuck)$/.test(row.state) && INFRA_REASON.test(row.reason ?? "")) return "workspace";
  if (/nothing|none|not-pr|unrelated|skip/.test(row.state)) return { outcome: "nothing-to-do", summary: row.reason ?? "Nothing to change.", ...(kind === "ci-fix" ? { notThePrs: true } : {}) };
  return { outcome: "failed", summary: row.reason ?? `The ${kind} step ended ${row.state}.` };
}

/** The automatic merge rule's name as the old workflow tables record it; the pipeline's own lines are not a person's either. */
export const RULE_STARTER = "automatic merge rule";
const NOT_PEOPLE = new Set([RULE_STARTER, "pipeline", "cli"]);

/** Event kinds of the old workflow log that are a person's command or answer. */
const COMMAND_KINDS = new Set(["started", "approved", "answered", "stopped", "resumed", "weighted", "closed", "backlog", "taken", "released", "set"]);
const SURFACES = new Set<Surface>(["github", "discord", "agent", "dashboard", "cli"]);

/**
 * Loads the replay of every item a person started from `since` (and before `until`) in `source`, a copy of a production
 * database. Times keep their spacing from the first event; the scenario settles for `settleMs` after the last.
 */
export async function loadReplay(source: Db, o: { since: string; until?: string; limit?: number; settleMs?: number }): Promise<Replay> {
  const q = queryDb(source);
  let wq = q.k.selectFrom("item_workflows").select(["repo", "number", "kind", "started_by", "started_at", "started_via"]).where("started_at", ">=", o.since).orderBy("started_at");
  if (o.until) wq = wq.where("started_at", "<", o.until);
  const flows = await q.all(wq);
  const first = new Map<string, (typeof flows)[number]>();
  for (const f of flows) if (!first.has(itemId(f))) first.set(itemId(f), f);
  const picked = [...first.values()].slice(0, o.limit ?? Infinity);
  if (!picked.length) return { start: o.since, items: [], offline: [], runners: [], limits: [], scenario: { name: "replay", repos: [], maintainers: [], steps: [], settleMs: 0 } };

  const startMs = Date.parse(picked[0]!.started_at) - 10 * 60_000;
  const rel = (at: string | null | undefined): number => Math.max(0, (at ? Date.parse(at) : startMs) - startMs);
  const repos = new Set<string>();
  const people = new Set<string>();
  const items: ReplayItem[] = [];
  const steps: Scenario["steps"] = [];

  for (const f of picked) {
    const k = { repo: f.repo, number: f.number };
    const [owner, row, commits, own, events, reviews, fixups, cifixes, conflicts, impls, merges, checks] = await Promise.all([
      q.get(q.k.selectFrom("repos").select("owner").where("name", "=", k.repo)),
      q.get(q.k.selectFrom("items").select(["kind", "state", "author", "created_at", "merged_at", "merged_by", "closed_at", "head_repo", "is_draft"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("pr_commits").select(["oid", "author", "committed_at", "first_seen_at"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("own_pushes").select(["to_oid"]).where("repo", "=", k.repo).where("number", "=", k.number)),
      q.all(q.k.selectFrom("workflow_events").select(["login", "via", "kind", "parsed", "line", "at"]).where("repo", "=", k.repo).where("number", "=", k.number).where("at", ">=", o.since).orderBy("id")),
      q.all(q.k.selectFrom("opus_reviews").select(["at", "verdict", "reason", "fixes", "mode"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("at")),
      q.all(q.k.selectFrom("fixups").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("ci_fixes").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("conflict_merges").select(["state", "reason", "to_head", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("implementations").select(["state", "reason", "pr_number", "created_at"]).where("repo", "=", k.repo).where("number", "=", k.number).orderBy("created_at")),
      q.all(q.k.selectFrom("merges").select(["outcome", "at"]).where("repo", "=", k.repo).where("number", "=", k.number).where("outcome", "=", "merged")),
      q.get(q.k.selectFrom("pr_checks").select(["head_oid", "overall"]).where("repo", "=", k.repo).where("number", "=", k.number)),
    ]);
    const missing: string[] = [];
    if (!row) { missing.push("no mirror row"); continue; }
    repos.add(k.repo);
    if (!NOT_PEOPLE.has(f.started_by)) people.add(f.started_by);
    const kind = row.kind === "issue" ? "issue" : "pr";
    const author = row.author ?? "ghost";
    const ownHeads = new Set(own.map((p) => p.to_oid));
    const seen = (c: { first_seen_at: string | null; committed_at: string }) => c.first_seen_at ?? c.committed_at;
    const authorCommits = commits.filter((c) => !ownHeads.has(c.oid)).sort((a, b) => seen(a).localeCompare(seen(b)));
    const openAt = rel(row.created_at);
    const ciOf = (oid: string): "green" | "red" => {
      if (checks?.head_oid === oid) return checks.overall === "failure" ? "red" : "green";
      missing.push(`CI at ${oid.slice(0, 7)} assumed green`);
      return "green";
    };

    const acts: Act[] = [];
    const later = authorCommits.filter((c) => rel(seen(c)) > openAt);
    const initial = authorCommits.filter((c) => rel(seen(c)) <= openAt).at(-1);
    if (kind === "pr") {
      const ci = initial ? ciOf(initial.oid) : "green";
      if (ci === "red") acts.push({ at: openAt, act: (w, key) => w.github.checks(key, { state: "red", failing: [{ id: `replay ${itemId(k)}`, check: SIM_CHECK }] }) });
      for (const c of later) {
        const ciAt = ciOf(c.oid);
        acts.push({ at: rel(seen(c)), act: async (w, key) => {
          if (sim(w).github.item(key).state !== "open") return;
          await w.github.push(key, c.author ?? author);
          if (ciAt === "red") await w.github.checks(key, { state: "red", failing: [{ id: `replay ${itemId(k)}`, check: SIM_CHECK }] });
        } });
      }
    }

    let commands = 0;
    const questions: ReplayItem["questions"] = [];
    for (const e of events) {
      if (e.kind === "blocked") {
        questions.push({ at: e.at, line: e.line ?? "" });
        // GitHub refused the identity the approval of the fork's runs from here until a person approved them there.
        if (/could not approve its CI runs/.test(e.line ?? "")) acts.push({ at: rel(e.at) - 60_000, act: (w, key) => sim(w).github.refuseApprovals(key, true) });
        continue;
      }
      if (/CI runs wait for no approval any more/.test(e.line ?? "")) { acts.push({ at: rel(e.at), act: (w, key) => sim(w).github.refuseApprovals(key, false) }); continue; }
      if (NOT_PEOPLE.has(e.login)) continue;
      // A person's words the old reader could not read: v2 reads the same words.
      const words = e.kind === "ambiguous" ? ((e.parsed ? (JSON.parse(e.parsed) as { rest?: string }).rest : null) ?? null) : undefined;
      if (words === null) { missing.push(`no words for an ambiguous answer at ${e.at}`); continue; }
      if (words === undefined && !COMMAND_KINDS.has(e.kind)) continue;
      const text = words ?? commandText(e.parsed ? JSON.parse(e.parsed) : null, e.kind === "stopped" ? "hold" : e.kind === "resumed" ? "resume" : e.kind === "backlog" ? "backlog" : null);
      if (!text) { missing.push(`no command text for a ${e.kind} event at ${e.at}`); continue; }
      commands++;
      people.add(e.login);
      const via = SURFACES.has(e.via as Surface) ? (e.via as Surface) : "dashboard";
      acts.push({ at: rel(e.at), act: async (w, key) => {
        if (sim(w).github.item(key).state !== "open") return;
        if (via === "github") await w.github.comment(key, e.login, `${SIM_MENTION} ${text}`);
        else await sim(w).github.command(key, e.login, text, via);
      } });
    }

    // A conflict episode starts at the first old conflict merge and after each one that merged. v2's update (no model) merges
    // cleanly where the episode's first old try merged; otherwise it fails and the conflict task gets the episode's old tries.
    const updates: (SessionReport | InfraLayer)[] = [];
    const conflictEnds: (SessionReport | InfraLayer)[] = [];
    let episode = true;
    for (const x of conflicts) {
      const end = pushReport("conflict", x);
      if (episode) {
        if (kind === "pr") acts.push({ at: rel(x.created_at) - 60_000, act: async (w, key) => { if (sim(w).github.item(key).state === "open") await w.github.mergeable(key, "conflicting"); } });
        if (end && typeof end !== "string" && end.outcome === "pushed") { updates.push(end); continue; }
        updates.push({ outcome: "failed", summary: "The default branch does not merge cleanly." });
        episode = false;
      }
      if (end) conflictEnds.push(end);
      if (end && typeof end !== "string" && end.outcome === "pushed") episode = true;
    }
    // CI was red at the head when the old CI fix ran.
    for (const x of cifixes) if (kind === "pr") acts.push({ at: rel(x.created_at) - 60_000, act: async (w, key) => {
      const it = sim(w).github.item(key);
      if (it.state === "open" && it.head && it.ci.get(it.head)?.state !== "red") await w.github.checks(key, { state: "red", failing: [{ id: `replay ${itemId(k)}`, check: SIM_CHECK }] });
    } });
    const ends = (xs: (SessionReport | InfraLayer | null)[]) => xs.filter((x): x is SessionReport | InfraLayer => x !== null);
    const scripts: [TaskKind, (SessionReport | InfraLayer)[]][] = [
      // Reviews are scripted by time below.
      ["fix", ends(fixups.map((x) => pushReport("fix", x)))],
      ["ci-fix", ends(cifixes.map((x) => pushReport("ci-fix", x)))],
      ["update", updates],
      ["conflict", conflictEnds],
      ["implement", ends(impls.map((x) => pushReport("implement", { state: x.state, reason: x.reason, to_head: x.pr_number !== null ? String(x.pr_number) : null })))],
    ];
    const scripted: ReplayItem["scripted"] = {};
    let firstReview: SessionReport | null = null;
    for (const [kindOf, ends] of scripts) if (ends.length) scripted[kindOf] = ends.length;
    const mergedByAutoCraft = merges.length > 0;
    if (mergedByAutoCraft && !reviews.length && kind === "pr") missing.push("merged by AutoCraft with no review record");

    const ended = row.state === "MERGED" ? "merged" : row.state === "CLOSED" ? "closed" : "open";
    if (ended === "merged" && !mergedByAutoCraft) acts.push({ at: rel(row.merged_at), act: (w, key) => sim(w).github.mergeByHand(key, row.merged_by ?? "ghost") });
    if (ended === "closed") acts.push({ at: rel(row.closed_at), act: (w, key) => sim(w).github.close(key, "ghost") });

    let key: ItemKey | null = null;
    const fork = kind === "pr" && row.head_repo !== null && row.head_repo !== k.repo && row.head_repo !== `${owner?.owner ?? ""}/${k.repo}`;
    steps.push({ atMs: openAt, act: async (w) => {
      key = kind === "pr" ? await w.github.openPr({ repo: k.repo, author, draft: row.is_draft === 1, fork }) : await w.github.openIssue({ repo: k.repo, author });
      for (const [kindOf, ends] of scripts) if (ends.length) w.runners.script(key, kindOf, ends);
      if (firstReview) w.runners.script(key, "review", [firstReview, firstReview, firstReview]);
    } });
    // Each old review stands for the reviews v2 runs from shortly before it (20 minutes, not before the previous old review)
    // until the next: v2 runs its own number of reviews, so a queue in order would pair them with the wrong heads. A carried
    // review is the old record of an earlier review copied to a new head, not a model run.
    // A held review whose own recommendation (the old core's next question or line within an hour) was to merge found
    // nothing blocking under the owner's rules of 11-26: its findings are follow-ups. Other holds need a person.
    const recOf = (at: string): string => events.find((e) => (e.kind === "blocked" || e.kind === "set") && e.at >= at && Date.parse(e.at) - Date.parse(at) <= 3_600_000)?.line ?? "";
    const mergeRec = (line: string) => /\bmerge\b/i.test(line) && !/(don't|do not|not) merge/i.test(line);
    const ran = reviews.filter((r) => r.mode !== "carried").map((r) => (r.verdict === "hold" && r.mode !== "delta" && mergeRec(recOf(r.at)) ? { ...r, verdict: "take-fix", fixes: JSON.stringify([{ change: r.reason ?? "Follow-up" }]) } : r));
    if (ran.length) scripted.review = ran.length;
    let prevAt = openAt;
    for (const [n, r] of ran.entries()) {
      const at = n === 0 ? openAt : Math.max(prevAt + 1, rel(r.at) - 20 * 60_000);
      prevAt = rel(r.at);
      const report = reviewReport(r);
      if (n === 0) firstReview = report;
      else acts.push({ at, act: async (w, key) => { sim(w).runners.rescript(key, "review", [report, report, report]); } });
    }
    // The automatic rule took it up: v2's own intake, with an opted-in runner ready (design 2.4).
    if (f.started_by === RULE_STARTER && kind === "pr") acts.push({ at: rel(f.started_at), act: async (w, key) => {
      const it = sim(w).github.item(key);
      if (it.state === "open" && it.head) await send(sim(w).state, { item: key, at: w.clock.now(), key: `auto-eligible:${it.head}`, kind: "auto-eligible" });
    } });
    for (const a of acts) steps.push({ atMs: Math.max(a.at, openAt), act: async (w) => { if (key) await a.act(w, key); } });
    items.push({ old: k, kind, startedBy: f.started_by, startedAt: f.started_at, startedVia: f.started_via, ended, fork, mergedByAutoCraft, commands, questions, scripted, missing, key: () => key });
  }

  const people_ = [...people];
  // The Task Runners as they were: a runner whose last status report is before the replay's start was offline throughout
  // (its heartbeat stopped); the others keep the repos they opted in for, with Manual only switched when the audit says.
  const seenRows = await q.all(q.k.selectFrom("remote_helpers").select(["login", "reported_at"]));
  const lastSeen = new Map<string, number>();
  for (const h of seenRows) lastSeen.set(h.login, Math.max(lastSeen.get(h.login) ?? 0, Number(h.reported_at)));
  const online = [...lastSeen.keys()].filter((p) => lastSeen.get(p)! >= startMs).sort();
  const settingRows = await q.all(q.k.selectFrom("user_settings").select(["login", "key", "value"]).where("key", "in", ["repos", "manual_only"]));
  const optRepos = (login: string): string[] => { try { return JSON.parse(settingRows.find((r) => r.login === login && r.key === "repos")?.value ?? "[]") as string[]; } catch { return []; } };
  const flips = await q.all(q.k.selectFrom("audit").select(["target", "details", "at"]).where("action", "=", "manual-only").where("at", ">=", new Date(startMs).toISOString()).orderBy("at"));
  const manualAt = (login: string, at: string | null): boolean => {
    // Manual only at `at` (null: the start): the last flip before it, else the opposite of the first flip after, else the setting now.
    const own = flips.filter((f) => f.target === login).map((f) => ({ at: f.at, on: (JSON.parse(f.details ?? "{}") as { manualOnly?: boolean }).manualOnly === true }));
    const before = own.filter((f) => at !== null && f.at <= at).at(-1);
    if (before) return before.on;
    if (own.length) return !own[0]!.on;
    return settingRows.find((r) => r.login === login && r.key === "manual_only")?.value === "1";
  };
  const optInOf = (login: string, manual: boolean) => (manual || !optRepos(login).length ? null : { repos: optRepos(login) });
  for (const login of online) for (const f of flips.filter((x) => x.target === login))
    steps.push({ atMs: rel(f.at), act: async (w) => { await w.runners.connect(login, { optIn: optInOf(login, manualAt(login, f.at)) }); } });
  for (const login of online) if (optRepos(login).length) people.add(login);
  // The runners that were online come up at the start.
  const runnersUp: Scenario["steps"][number] = { atMs: 0, act: async (w) => {
    for (const p of online) await w.runners.connect(p, { slots: 4, optIn: optInOf(p, manualAt(p, null)) });
  } };
  return {
    start: new Date(startMs).toISOString(),
    items,
    offline: [...new Set([...people_, ...lastSeen.keys()])].filter((p) => !online.includes(p)),
    runners: online.map((login) => ({ login, repos: optRepos(login), manualAtStart: manualAt(login, null), flips: flips.filter((f) => f.target === login).map((f) => f.at) })),
    // The daily limits production ran with, not the schema's first defaults.
    limits: (await q.all(q.k.selectFrom("stage_limits").select(["step", "per_day", "limit_set"]))).map((l) => ({ step: l.step, perDay: l.per_day === null ? null : Number(l.per_day), set: Number(l.limit_set) === 1 })),
    scenario: { name: `replay from ${o.since}`, repos: [...repos], maintainers: people_, steps: [runnersUp, ...steps], settleMs: o.settleMs ?? 6 * 3_600_000 },
  };
}
