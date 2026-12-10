// Mock of the new core's dashboard API: a few items in different states, and a request call that answers with a confirmation line.
import type { Api } from "../client";
import { nowMs } from "../../lib/format";
import { mockRole } from "./mockApi";
import { parseItemQuery, PRESETS, updatedRange } from "../../../../src/core/item-query.ts";
import type { CostResponse, HeadlineResponse, HomeResponse, OverviewResponse, RatesResponse, SpendTotals, ItemEntry, ItemEventsResponse, ItemResponse, ItemsResponse, ItemsRow, CarFeedEntry, CarLanding, QueueCarShape, QueueCheckShape, QueueEntryShape, QueueResponse, QuestionShape, RequestResult, RowFacts, ViewLabel } from "../v2";

const wait = <T,>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const LABELS: ViewLabel[] = ["Not started", "Working", "Waiting for author", "Waiting", "Needs answer", "On hold", "Backlog", "Merged", "Closed"];

const question: QuestionShape = {
  id: 7, askedAt: "2026-11-29T01:00:00Z", kind: "decision", text: "The review found one blocking problem in src/parse.ts: the new branch never reads the trailing byte.",
  yesRuns: [{ word: "fix", parts: null }, { word: "merge", fullReview: false }], yesLine: "Fix the parser, then merge it when CI is green.", options: [],
};
/** The question of a planned issue's plan: words that are no command change the plan at once. */
const planQuestion: QuestionShape = {
  id: 9, askedAt: "2026-11-29T03:00:00Z", kind: "recommendation", text: "Plan revision 2 is ready (size S). Implement it as planned? Or reply with changes to the plan.",
  yesRuns: [{ word: "implement", thenMerge: false }], yesLine: "Implement plan revision 2.",
  options: [{ label: "Implement", commands: [{ word: "implement", thenMerge: false }] }, { label: "Implement and merge", commands: [{ word: "implement", thenMerge: true }] }, { label: "Backlog", commands: [{ word: "backlog" }] }, { label: "Close", commands: [{ word: "close" }] }],
  planFeedback: true,
};
const base = { head: null, goal: null, fullReview: false, weight: 5, people: { startedBy: null, approvedBy: null, heldBy: null, answeredBy: null }, queue: null, task: null, delayed: false };
const rowFacts = { priority: null, size: null, ci: null, comments: 0, reactions: 0, discord: 0, linked: null, labels: [] as string[], team: false, asksYou: false, waitsForRunner: false, duplicate: false };
const facts = (title: string, author: string) => ({ ...rowFacts, title, author, url: null, githubState: "open", draft: false, createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-29T01:00:00Z" });
type Facts = Partial<RowFacts> & { updatedAt?: string; githubState?: string; draft?: boolean };
const row = (repo: string, number: number, kind: "pr" | "issue", title: string, author: string, rest: Omit<Partial<ItemsRow>, keyof typeof rowFacts> & Pick<ItemsRow, "label" | "line">, more: Facts = {}): ItemsRow =>
  ({ item: { repo, number }, kind, ...facts(title, author), ...base, question: null, state: "idle" as never, ...rest, ...more } as ItemsRow);
const task = (id: number, kind: "review" | "implement" | "ci-fix" | "fix", runner: string) => ({ id, kind, scope: kind === "review" ? "full" as const : null, runner, since: "2026-11-29T02:00:00Z" });
const rows: ItemsRow[] = [
  row("photocraft", 12031, "pr", "Fix trailing byte in the PNG chunk reader", "mira", { state: "asking" as never, label: "Needs answer", line: "Needs an answer: fix the parser, then merge it when CI is green.", question, people: { ...base.people, startedBy: "mira" } },
    { asksYou: true, priority: "P1", size: "S", ci: "green", comments: 6, reactions: 2, discord: 3, linked: 12029, labels: ["bug", "png"], updatedAt: "2026-11-29T10:31:00Z" }),
  row("designcraft", 1497, "issue", "CSV export has no header row", "ana", { state: "asking" as never, label: "Needs answer", goal: "review", line: "Needs an answer: implement plan revision 2.", question: planQuestion, people: { ...base.people, startedBy: "mira" } },
    { asksYou: true, priority: "P2", comments: 2, labels: ["export"], updatedAt: "2026-11-29T10:25:00Z" }),
  row("photocraft", 12040, "pr", "Add a crop tool shortcut", "lee", { state: "working" as never, label: "Working", line: "mira's Task Runner is reviewing 3f2a1c0", task: task(3, "review", "mira") },
    { priority: "P3", size: "S", ci: "pending", comments: 1, labels: ["enhancement"], team: true, updatedAt: "2026-11-29T10:20:00Z" }),
  row("designcraft", 1484, "issue", "Palette export loses alpha", "sam", { label: "Not started", line: "Not started. Say review, implement or merge to start it." },
    { priority: "P2", comments: 4, reactions: 7, discord: 1, labels: ["bug", "export", "color", "needs-repro"], updatedAt: "2026-11-29T09:58:00Z" }),
  row("photocraft", 12025, "pr", "Rework layer blending", "jo", { state: "parked" as never, label: "Waiting", delayed: true, line: "Waiting for mira's Task Runner (offline since 11-23 14:02)", task: task(4, "review", "mira") },
    { waitsForRunner: true, priority: "P2", size: "L", ci: "green", comments: 12, reactions: 1, labels: ["rendering"], team: true, updatedAt: "2026-11-29T09:40:00Z" }),
  row("craft-libs", 902, "pr", "Bump the image decoder to 0.25 and drop the vendored copy", "david", { state: "merging" as never, label: "Working", line: "Waiting for CI on car 2 (#131) (3 of 5 checks running); ends when the checks settle.", queue: { place: 2, of: 5, batch: 41, car: { index: 2, of: 3, minutesLeft: 10, pr: { number: 131, url: "https://github.com/storytold/craft-libs/pull/131" } } } },
    { priority: "P1", size: "M", ci: "pending", comments: 2, linked: 897, labels: ["dependencies"], team: true, updatedAt: "2026-11-29T09:31:00Z" }),
  row("texturecraft", 861, "pr", "Normal map baking leaves seams on mirrored UVs", "rin", { state: "author" as never, label: "Waiting for author", line: "Waiting for rin: the review asks for a test scene that shows the seam." },
    { priority: "P2", size: "M", ci: "red", comments: 5, labels: ["bug", "baking"], updatedAt: "2026-11-29T09:12:00Z" }),
  row("photocraft", 11931, "issue", "Healing brush smears across layer boundaries when the source is on a hidden layer", "kai", { state: "working" as never, label: "Working", line: "david's Task Runner is implementing it (try 2 of 3)", task: task(5, "implement", "david") },
    { priority: "P0", comments: 9, reactions: 4, discord: 6, linked: 12044, labels: ["bug", "brush", "regression"], updatedAt: "2026-11-29T08:55:00Z" }),
  row("wordcraft", 312, "pr", "Spell checker: load dictionaries lazily", "noor", { state: "held" as never, label: "On hold", line: "On hold by mira: waits for the dictionary format decision." },
    { priority: "P3", size: "XL", ci: "green", comments: 3, labels: ["performance"], team: true, updatedAt: "2026-11-28T22:40:00Z" }),
  row("designcraft", 1490, "pr", "Snap guides to artboard centre", "sam", { state: "done" as never, label: "Merged", line: "Merged by AutoCraft as mira at 22:10." },
    { size: "S", ci: "green", comments: 2, linked: 1471, team: true, githubState: "merged", updatedAt: "2026-11-28T22:10:00Z" }),
  row("craft-libs", 897, "issue", "Font fallback picks a bitmap face on Windows", "ana", { state: "backlog" as never, label: "Backlog", line: "Backlog: david moved it there." },
    { priority: "P4", duplicate: true, comments: 1, labels: ["windows", "fonts"], updatedAt: "2026-11-28T18:03:00Z" }),
  row("photocraft", 12012, "pr", "Export: keep ICC profile when saving WebP", "jo", { state: "working" as never, label: "Working", line: "Fixing CI: a clippy warning in export/webp.rs", task: task(6, "ci-fix", "mira") },
    { priority: "P2", size: "S", ci: "red", comments: 3, linked: 11990, labels: ["export"], updatedAt: "2026-11-28T17:30:00Z" }),
  row("texturecraft", 858, "pr", "Draft: procedural noise node graph", "rin", { label: "Not started", line: "Not started. Say review, implement or merge to start it." },
    { size: "XL", draft: true, updatedAt: "2026-11-28T15:12:00Z" }),
];
const GH_BODY = `The chunk reader stops one byte short when a chunk ends exactly on a buffer boundary, so the CRC check reads the next chunk's length byte.

### Change

- \`src/png/chunk.rs\`: read the trailing byte before the CRC.
- \`src/png/stream.rs\`: keep the 4 KiB window; no change to buffering.

### Testing

1. Open \`fixtures/boundary-4096.png\`.
2. Export as PNG and compare the CRC of every chunk.

Before the fix the third chunk failed its CRC on every run. After the fix all chunks pass.`;
const GH_COMMENTS = [
  "Thanks. Could you add the fixture to the repo so CI runs it?",
  "Added \`fixtures/boundary-4096.png\` and a test that reads every chunk of it.",
  "The streaming reader must not buffer the whole chunk. Can the trailing byte be read from the window instead?",
  "Done: it reads from the window now. The test still passes.",
];
const counts = Object.fromEntries(LABELS.map((l) => [l, rows.filter((r) => r.label === l).length])) as Record<ViewLabel, number>;

/** An issue's plan as the item page shows it. */
const PLAN: NonNullable<ItemResponse["plan"]> = {
  rev: 2, head: "9c0d1e2f", current: true,
  plan: {
    approach: "Write the header row from the column names before the first data row, in the exporter that every CSV path goes through, so the dialog and the command line both get it.",
    files: [{ path: "src/export/csv.rs", change: "Write the header from the table's column names before the rows." }, { path: "src/export/mod.rs", change: "Pass the column names to the CSV writer." }],
    tests: [{ path: "tests/it/export.rs", change: "Export a two-column table and check that the first line is the header." }],
    risks: ["Column names with commas or quotes need the same escaping as cells."],
    size: "S",
  },
};

const MOCK_RUNNERS: NonNullable<ItemResponse["runners"]> = [
  { task: 7, kind: "review", since: "2026-11-29T09:10:00Z", login: "dylan", place: "shared", takes: false, why: "reserved", text: "dylan (shared Task Runner): its free slots are held for tasks starting on it; 40 slots, 14 free, 26 leased (0 background), 14 runs bound without a call; Max calls at once 20, 10 leased" },
  { task: 7, kind: "review", since: "2026-11-29T09:10:00Z", login: "aiden", place: "shared", takes: false, why: "manual-only", text: "aiden (shared Task Runner): set to Manual only" },
  { task: 7, kind: "review", since: "2026-11-29T09:10:00Z", login: "ben", place: "shared", takes: false, why: "version", text: "ben (shared Task Runner): its Task Runner is too old for workspace sessions: update it; laptop: helper too old for workspace sessions (1.3.2)" },
  { task: 7, kind: "review", since: "2026-11-29T09:10:00Z", login: "mira", place: "approver", takes: false, why: "offline", text: "mira (approver's Task Runner): offline" },
];

/** An issue's investigation of its bug as the item page shows it. */
const INVESTIGATION: NonNullable<ItemResponse["investigation"]> = {
  taskId: 4101, head: "9c0d1e2f",
  investigation: {
    verdict: "confirmed",
    reproduction: [{ command: "cargo test -p export csv_header", output: "thread 'csv_header' panicked: assertion failed: first line is the header\n  left: \"1,2\"\n right: \"a,b\"" }],
    rootCause: { text: "The CSV writer starts at the first row and never writes the column names.", locations: [{ file: "src/export/csv.rs", line: 42, evidence: "write_rows iterates rows only; nothing writes table.columns." }] },
    test: { path: "tests/it/export.rs", content: "#[test]\nfn csv_header() {\n    let out = export_csv(&table(&[\"a\", \"b\"], &[[1, 2]]));\n    assert_eq!(out.lines().next(), Some(\"a,b\"));\n}", command: "cargo test -p export csv_header", output: "test csv_header ... FAILED" },
    fix: "Write the header from the column names before the first row in the CSV writer.",
  },
};

const detail = (r: ItemsRow): ItemResponse => ({
  ...r, head: r.kind === "pr" ? "3f2a1c0" : null, parts: [{ n: 1, title: "Read the trailing byte", state: "planned" }, { n: 2, title: "Add a regression test", state: "planned" }] as never, link: null, canAct: mockRole() !== "viewer", heldOutside: r.item.number === 12040,
  plan: r.kind === "issue" ? PLAN : null, planned: r.kind === "issue", investigation: r.kind === "issue" ? INVESTIGATION : null,
  breaks: r.kind === "pr" ? [{ consumer: "photocraft", uses: 12 }] : [],
  wait: r.label === "Waiting" ? { text: "Waiting for a build pod: #7 of 31, all 80 busy.", order: mockRole() === "viewer" ? null : "Order: priority -5, waited 40 min." } : null,
  // One item of each composer state: a runner of the sender's own, other users' Interactive slots all in use, and none. Viewers get none.
  talk: mockRole() === "viewer" ? null : r.item.number === 12025 ? { state: "none", changes: false } : r.item.number === 12040 ? { state: "busy", ahead: 3, changes: false } : { state: "own", changes: true },
  // Staff see why each Task Runner does or does not take a queued task: one item whose review waits for a runner.
  ...(mockRole() !== "viewer" && r.item.number === 12025 && { runners: MOCK_RUNNERS }),
  duplicates: r.item.number === 12031 ? [
    { item: { repo: "photocraft", number: 11987 }, kind: "pr", title: "PNG reader drops the last byte of a chunk", state: "open", draft: false, main: true },
    { item: { repo: "photocraft", number: 12044 }, kind: "pr", title: "Fix off-by-one in chunk length", state: "closed", draft: false, main: false },
  ] : [],
});

const at = (hhmm: string, day = 29) => `2026-11-${day}T${hhmm}:00Z`;
const run = (o: { id: number; runner: string; model: string; turns: number; minutes: number; cost: number; outcome: "replied" | "needs-decision" | "pushed"; from: string; try?: number; error?: string; agentRun?: number }) => ({
  id: o.id, try: o.try ?? 1, runner: o.runner, claimedAt: at(o.from), endedAt: new Date(Date.parse(at(o.from)) + o.minutes * 60_000).toISOString(), end: o.error ? "infra" as const : "outcome" as const,
  outcome: o.error ? null : o.outcome, layer: null, turns: o.turns, cost: o.cost, model: o.model, durationMs: o.minutes * 60_000, error: o.error ?? null, agentRun: o.agentRun ?? null, progress: null as string | null, preparing: null as "packages" | "workspace" | null,
});
const evTask = (id: number, kind: "review" | "fix" | "do", scope: string | null, by: string, outcome: "replied" | "needs-decision", summary: string) => ({
  id, kind, scope, state: "done" as const, outcome, requestedBy: by, requestedVia: "github" as const, endedAt: null, summary, reply: null,
});
/** The log of photocraft#12031 (the item the design walks through); other items get its first lines. */
const LOG: ItemEntry[] = [
  { id: "e1", at: at("21:02", 28), group: "github", actor: "lee", line: "Pull request opened", cost: null, kind: "event", event: "opened", via: null },
  { id: "e2", at: at("21:02", 28), group: "github", actor: "lee", line: "lee pushed 3f2a1c0", cost: null, kind: "event", event: "head-moved", via: null },
  { id: "e4", at: at("08:14"), group: "people", actor: "mira", line: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", cost: null, kind: "said", via: "github", text: "@autocraftbot review and merge", reply: "Started by mira: full review, then merge when it is clean. Approved for merge by mira.", answers: null, key: null, waiting: false, to: null },
  { id: "t6", at: at("08:15"), group: "autocraft", actor: "mira", line: "Review (full): replied", cost: 0.42, kind: "task", task: evTask(6, "review", "full", "mira", "replied", "One blocking problem: the reader drops the trailing byte."), runs: [run({ id: 61, runner: "mira", model: "opus", turns: 31, minutes: 18, cost: 0.42, outcome: "replied", from: "08:15" })] },
  { id: "w7", at: at("08:33"), group: "autocraft", actor: null, line: "Posted review as mira", cost: null, kind: "write", action: "review-post", identity: "person", as: "mira", state: "done", url: null, error: null },
  { id: "w8", at: at("08:33"), group: "bookkeeping", actor: null, line: "Edited comment as the app", cost: null, kind: "write", action: "pr-status-comment-edit", identity: "app", as: null, state: "done", url: null, error: null },
  { id: "w8b", at: at("08:33"), group: "github", actor: null, line: "CI passed on 3f2a1c0", cost: null, kind: "event", event: "checks-changed", via: null },
  { id: "e8c", at: at("08:34"), group: "bookkeeping", actor: null, line: "Labels synced: bug, png", cost: null, kind: "event", event: "labels-synced" as never, via: null },
  { id: "t9", at: at("08:34"), group: "autocraft", actor: null, line: "Fix: needs a decision", cost: 0.14, kind: "task", task: evTask(9, "fix", null, "mira", "needs-decision", "The fix goes against a maintainer statement."), runs: [
    run({ id: 90, runner: "mira", model: "sonnet", turns: 2, minutes: 1, cost: 0.03, outcome: "needs-decision", from: "08:34", error: "The workspace pod was evicted before the first build.", agentRun: 4410 }),
    run({ id: 91, runner: "mira", model: "sonnet", turns: 12, minutes: 7, cost: 0.11, outcome: "needs-decision", from: "08:35", try: 2, agentRun: 4411 })] },
  { id: "q7", at: at("08:41"), group: "autocraft", actor: null, line: `Asked: ${question.text}`, cost: null, kind: "question", question: { ...question, state: "open", askedAt: at("08:41"), answeredBy: null, answerText: null, withdrawnWhy: null } },
  { id: "e12", at: at("09:05"), group: "people", actor: "david", line: "Asked AutoCraft. david's Task Runner reads it.", cost: null, kind: "said", via: "discord", text: "is the streaming rule still right for chunks under 64 KiB? those are tiny", reply: "Asked AutoCraft. david's Task Runner reads it.", answers: null, key: null, waiting: false, to: null },
  { id: "t13", at: at("09:05"), group: "autocraft", actor: "david", line: "The requested change (read-only): replied", cost: 0.04, kind: "task", task: { ...evTask(13, "do", "read-only", "david", "replied", "Answered david."), requestedVia: "discord", endedAt: at("09:06"), reply: "Yes. The rule is about the reader's memory, not the chunk size: a 64 KiB chunk read whole is small, but the reader must also handle **4 GiB** chunks the same way. Reading the trailing byte from the window keeps both cases streaming." }, runs: [run({ id: 131, runner: "david", model: "sonnet", turns: 4, minutes: 1, cost: 0.04, outcome: "replied", from: "09:05" })] },
  { id: "cH5", at: at("09:20"), group: "github", actor: "lee", line: "lee commented", cost: null, kind: "github", what: "comment", review: null, url: null },
  { id: "e14", at: at("09:31"), group: "people", actor: "lee", line: "lee: @david the window is 4 KiB, so the trailing byte is always in it", cost: null, kind: "said", via: "dashboard", text: "@david the window is 4 KiB, so the trailing byte is always in it", reply: "", answers: null, key: null, waiting: false, to: ["david"] },
  { id: "t15", at: at("09:40"), group: "autocraft", actor: "mira", line: "Review (delta): running", cost: null, kind: "task", task: { ...evTask(15, "review", "delta", "mira", "replied", ""), state: "running" as never, outcome: null as never, summary: null }, runs: [{ ...run({ id: 151, runner: "mira", model: "opus", turns: 3, minutes: 0, cost: 0, outcome: "replied", from: "09:40", agentRun: 5100 }), endedAt: null, end: null, outcome: null, durationMs: null, progress: "Running cargo test -p png", toolCalls: 28, preparing: "packages" }] },
  { id: "e16", at: at("09:41"), group: "people", actor: "mira", line: "mira: does the delta review cover the new fixture too?", cost: null, kind: "said", via: "dashboard", text: "does the delta review cover the new fixture too?", reply: "", answers: null, key: null, waiting: true, to: null },
  { id: "e17", at: at("09:43"), group: "people", actor: "mira", line: "Asked: rename the reader test to chunk_reader_trailing_byte", cost: null, kind: "said", via: "dashboard", text: "do rename the reader test to chunk_reader_trailing_byte", reply: "Queued: rename the reader test to chunk_reader_trailing_byte.", answers: null, key: "request:dashboard:mock-17", waiting: false, to: null, withdrawnBy: "mira" },
  { id: "t18", at: at("09:43"), group: "autocraft", actor: "mira", line: "The requested change (push): cancelled", cost: null, kind: "task", task: { ...evTask(18, "do", "push", "mira", "replied", ""), state: "cancelled" as never, outcome: null as never, summary: null, requestedVia: "dashboard" }, runs: [] },
  { id: "e19", at: at("09:46"), group: "people", actor: "mira", line: "Asked: does the 4 GiB case have a fixture?", cost: null, kind: "said", via: "dashboard", text: "ask does the 4 GiB case have a fixture?", reply: "Asked: does the 4 GiB case have a fixture?", answers: null, key: "request:dashboard:mock-19", waiting: false, to: null, withdrawable: true },
  { id: "t20", at: at("09:46"), group: "autocraft", actor: "mira", line: "The requested change (read-only): queued", cost: null, kind: "task", task: { ...evTask(20, "do", "read-only", "mira", "replied", ""), state: "queued" as never, outcome: null as never, summary: null, requestedVia: "dashboard" }, runs: [] },
];

export function createV2Mock(me: { login: string }): Pick<Api, "v2"> {
  return {
    v2: {
      enabled: () => wait({ on: true }, 10),
      items: (q) => {
        // The mock applies the label, the search's words, `updated:` and `sort:activity`; the other qualifiers are the server's (src/data/views/core-query.ts).
        const query = q.q ? parseItemQuery(q.q) : null;
        const words = query ? query.text.toLowerCase() : "";
        const inRange = (at: string | null, v: string) => {
          const { gte, lt } = updatedRange(v);
          return at !== null && (!gte || at >= gte) && (!lt || at < lt);
        };
        const updated = (r: ItemsRow) => (query?.terms ?? []).every((t) => t.key !== "updated" || t.values.some((v) => inRange(r.updatedAt, v)) !== t.not);
        const shown = rows.filter((r) => (!q.label || r.label === q.label) && (!words || `${r.item.repo}#${r.item.number} ${r.title}`.toLowerCase().includes(words)) && updated(r));
        if (query?.sort.by === "activity") {
          const dir = query.sort.asc ? 1 : -1;
          shown.sort((a, b) => dir * (a.updatedAt ?? "").localeCompare(b.updatedAt ?? "") || a.item.repo.localeCompare(b.item.repo) || b.item.number - a.item.number);
        }
        const presets = Object.fromEntries(PRESETS.map((p) => [p.id, p.id === "needs" ? rows.filter((r) => r.question).length : rows.length]));
        return wait<ItemsResponse>({ rows: shown, counts, presets, unknown: [], repos: [...new Set(rows.map((r) => r.item.repo))], next: null });
      },
      item: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return r ? wait(detail(r)) : Promise.reject(new Error(`no item ${repo}#${number}`));
      },
      home: () => wait<HomeResponse>({ counts, inbox: rows.filter((r) => r.question).map((r) => ({ ...r, question: r.question! })),
        notes: [{ ...rows[1]!, note: { from: "lee", text: `@${me.login} can you check the shortcut clash with the crop tool?`, at: "2026-11-29T02:10:00Z" } }], delayed: rows.filter((r) => r.delayed), repos: [], running: [], runners: [{ login: me.login, runs: 1 }], runnerCount: { connected: 1, runs: 1 } }),
      queue: () => wait(queueMock()),
      agents: () => wait({ queued: [], running: [], recent: [], byRunner: [] }),
      github: (repo, number) => {
        const r = rows.find((x) => x.item.repo === repo && x.item.number === number);
        return wait({ item: { repo, number }, url: r?.url ?? null, author: r?.author ?? null, body: GH_BODY, ci: r?.ci === "green" ? "3 checks passed" : null,
          ciLog: r?.ci === "green" ? "/ci/41/log" : null, comments: Array.from({ length: Math.min(r?.comments ?? 0, 6) }, (_, i) => ({ id: `c${i}`, kind: "comment", author: i % 2 ? "mira" : r?.author ?? "lee", at: `2026-11-29T0${i}:10:00Z`, reviewState: null, body: GH_COMMENTS[i % GH_COMMENTS.length]! })) });
      },
      events: (repo, number, before) => {
        // One page of the newest entries, then the rest, so the earlier-entries button shows.
        const all = repo === "photocraft" && number === 12031 ? LOG : LOG.slice(0, 2);
        const cut = Math.max(0, all.length - 9);
        const entries = before ? all.slice(0, cut) : all.slice(cut);
        return wait<ItemEventsResponse>({ item: { repo, number }, entries, older: !before && cut > 0 ? "older" : null, cost: all.reduce((s, e) => s + (e.cost ?? 0), 0) });
      },
      notesRead: () => wait({ read: 0 }),
      withdraw: (_repo, _number, key) => {
        const i = LOG.findIndex((e) => e.kind === "said" && e.key === key);
        const e = LOG[i];
        if (!e || e.kind !== "said" || !e.withdrawable) return Promise.reject(new Error("Nothing of this message waits for a Task Runner."));
        const { withdrawable: _w, ...rest } = e;
        LOG[i] = { ...rest, withdrawnBy: me.login };
        const task = LOG[i + 1];
        if (task?.kind === "task") LOG[i + 1] = { ...task, line: task.line.replace(/queued$/, "cancelled"), task: { ...task.task, state: "cancelled" } };
        return wait({ line: `${me.login} withdrew their message: task 20 (do) cancelled`, item: null });
      },
      stats: () => wait({ now: new Date().toISOString(), days: 7, kinds: [{ kind: "review", done: 12, pushed: 0, replied: 11, nothing: 1, needsDecision: 0, failed: 0, cancelled: 0, infraFailures: 1 }], queued: 1, running: 1, cost: 4.2 }),
      statsHeadline: (days) => wait(mockHeadline(days)),
      statsCost: (days) => (mockRole() === "viewer" ? Promise.reject(new Error("operators and maintainers only")) : wait(mockCost(days))),
      statsRates: (window) => wait(mockRates(window)),
      overview: () => wait(mockOverview(mockRole() !== "viewer")),
      request: (b) => {
        const text = b.text.trim();
        // Mock: a message containing "fail" shows the failed send.
        if (/fail/i.test(text)) return new Promise((_, no) => setTimeout(() => no(new Error("the server did not answer in time")), 900));
        const to = /^@([\w-]+)/.exec(text)?.[1];
        const result: RequestResult = to ? { kind: "noted", said: `note:mock-${Date.now()}`, to: [to], line: `Note to ${to}.` }
          : /^(yes|approve|lgtm|go|merge|hold|review)\b/i.test(text) ? { kind: "refused", code: "not-applicable", line: "Mock: a plain command would run here." }
          : { kind: "waiting", said: `message:mock-${Date.now()}`, talk: { state: "own", changes: true }, line: "Waiting for a Task Runner to read this." };
        return wait({ result, item: null }, 900);
      },
    },
  };
}

// The merge queue: craft-libs with four stacked cars (the bottom one green and landing, one running, one red, one built on the red one),
// PRs waiting for company, one ejected PR and two landed cars; photocraft with two running cars and a PR waiting for the next one;
// designcraft has nothing queued.
const QUEUE_PRS: [number, string, string][] = [
  [902, "Bump the image decoder to 0.25 and drop the vendored copy", "david"], [911, "Share one glyph cache between text layers", "mira"],
  [915, "Fix the colour profile lookup on big-endian hosts", "lee"], [918, "Add a fast path for opaque blits", "jo"],
  [920, "Read EXIF orientation before decoding", "sam"], [923, "Make the font fallback list configurable", "mira"],
  [925, "Stop logging the full path on cache misses", "lee"], [927, "Retry the atlas upload once on a lost device", "david"],
  [929, "Handle zero-width joiners in the shaper", "jo"], [931, "Move the noise generator into its own crate", "sam"],
];
function queueMock(): QueueResponse {
  const now = nowMs();
  const iso = (min: number) => new Date(now + min * 60_000).toISOString();
  const entry = (i: number): QueueEntryShape => {
    const [number, title, author] = QUEUE_PRS[i]!;
    return { title, author, url: null, githubState: "open", draft: false, createdAt: iso(-600), updatedAt: iso(-20), item: { repo: "craft-libs", number }, place: i + 1,
      approver: (["ochre-fox", "mira", null, "kiri-n"] as const)[i % 4] ?? null, weight: 5, head: "4c1d2e0", batch: null, redMain: false,
      alone: number === 927 ? ["its head 4c1d2e0 failed in car 38"] : [], line: "In the merge queue", label: "Working", delayed: false, refused: null };
  };
  const chkIn = (repo: string) => (name: string, state: QueueCheckShape["state"], startMin: number | null, endMin: number | null, role: QueueCheckShape["role"] = "required", url: string | null = `https://github.com/example/${repo}/actions/runs/${name.length}`): QueueCheckShape =>
    ({ name, role, state, startedAt: startMin === null ? null : iso(startMin), completedAt: endMin === null ? null : iso(endMin), url });
  const chk = chkIn("craft-libs"), photoChk = chkIn("photocraft");
  const ev = (min: number, kind: CarFeedEntry["kind"], x: Partial<CarFeedEntry> = {}): CarFeedEntry => ({ at: iso(min), kind, number: null, text: null, from: null, ...x });
  const lands = (fromMin: number, atMin: number, lateMin: number, via: [string, number, string] | null = null): CarLanding =>
    ({ from: iso(fromMin), at: iso(atMin), late: iso(lateMin), last: via?.[2] ?? null, via: via && { name: via[0], at: iso(via[1]) }, cars: 20 });
  const base = (id: number, index: number, phase: QueueCarShape["phase"], members: number[], openedMin: number, ciMin: number | null, repo = "craft-libs") => ({
    id, index, of: 4, state: phase === "building" ? "checking" : "open", phase, pr: phase === "building" ? null : 4400 + id, prUrl: phase === "building" ? null : `https://github.com/example/${repo}/pull/${4400 + id}`,
    members, minutesLeft: null, ciEndsAt: ciMin === null ? null : iso(ciMin + 24), failedJob: null as string | null, openedAt: iso(openedMin), ciStartedAt: ciMin === null ? null : iso(ciMin),
    alone: null as string | null,
  });
  const cars: QueueCarShape[] = [
    { ...base(41, 1, "green", [902, 911, 915], -28, -25), checks: [chk("AutoCraft CI", "passed", -25, -3, "required", "/ci/47/log"), chk("CodeQL", "passed", -25, -9), chk("Lockfile", "passed", -25, -20, "optional")],
      wait: { kind: "green" }, waitText: "green; it lands next", feed: [ev(-28, "opened"), ev(-25, "ci-started")], lands: lands(-25, 1, 2) },
    { ...base(42, 2, "running", [918, 920], -12, -9), checks: [chk("AutoCraft CI", "running", -9, null, "required", "/ci/48/log"), chk("CodeQL", "passed", -9, -2), chk("Analyze", "passed", -9, -3), chk("Docs", "skipped", -9, -8), chk("Lockfile", "pending", null, null, "optional")],
      wait: { kind: "checks", pending: ["AutoCraft CI"] }, waitText: "waiting for AutoCraft CI; checks: 2 of 5 passed, 2 running", feed: [ev(-12, "opened"), ev(-9, "ci-started"), ev(-6, "left", { number: 919, text: "it was closed" })], lands: lands(-9, 14, 21, ["AutoCraft CI", 9, "gate"]) },
    { ...base(43, 3, "fixing", [923, 925], -50, -46), failedJob: "docs (scorecard)", checks: [chk("AutoCraft CI", "failed", -46, -30, "required", "/ci/46/log"), chk("CodeQL", "passed", -46, -38)],
      wait: { kind: "fixing", job: "docs (scorecard)", task: 51234 }, waitText: "docs (scorecard) failed with no PR named in the log; a model triages it in task #51234", feed: [ev(-50, "opened"), ev(-46, "ci-started"), ev(-30, "failed", { text: "docs (scorecard)" })], lands: null },
    { ...base(44, 4, "building", [927], -3, null), alone: "its head 4c1d2e0 failed in car 38", checks: [], wait: { kind: "building", note: null }, waitText: "building the car", feed: [ev(-3, "opened")], lands: null },
  ];
  const photo = (number: number, title: string, place: number): QueueEntryShape => ({ ...entry(place), title, item: { repo: "photocraft", number }, place });
  const photoCars: QueueCarShape[] = [
    { ...base(61, 1, "running", [20076, 19963], -6, -4, "photocraft"), of: 2, checks: [photoChk("Workspace / build", "running", -4, null), photoChk("Workspace / test", "pending", null, null)],
      wait: { kind: "checks", pending: ["Workspace / build", "Workspace / test"] }, waitText: "waiting for Workspace / build, Workspace / test", feed: [ev(-6, "opened"), ev(-4, "ci-started")],
      lands: lands(-4, 21, 27, ["Workspace / build", 12, "Workspace / test"]) },
    { ...base(62, 2, "running", [18849, 20074], -5, -3, "photocraft"), of: 2, checks: [], wait: { kind: "no-report", until: iso(12) }, waitText: "no check has reported yet", feed: [ev(-5, "opened"), ev(-3, "ci-started")],
      lands: lands(-3, 24, 31) },
  ];
  return { repos: [
    { repo: "craft-libs", entries: QUEUE_PRS.map((_, i) => entry(i)),
      cars,
      wait: { kind: "quiet", until: iso(2) },
      next: { leaves: iso(2), at: null, late: null, waits: "quiet", cars: 20 },
      ejected: [{ item: { repo: "craft-libs", number: 897 }, title: "Inline the row filter in the PNG encoder", at: iso(-95), reason: "Its car failed in test (ubuntu): png::filters::paeth_roundtrip, and the same car without it passed" }],
      landed: [
        { id: 40, pr: 4440, prUrl: "https://github.com/example/craft-libs/pull/4440", at: iso(-70), members: [{ item: { repo: "craft-libs", number: 889 }, title: "Cache the parsed font tables" }, { item: { repo: "craft-libs", number: 893 }, title: "Clamp the blur radius to the image size" }],
          feed: [ev(-100, "opened"), ev(-96, "ci-started"), ev(-72, "failed", { text: "test (ubuntu)" }), ev(-71, "rerun"), ev(-70, "landed")] },
        { id: 39, pr: 4439, prUrl: "https://github.com/example/craft-libs/pull/4439", at: iso(-140), members: [{ item: { repo: "craft-libs", number: 885 }, title: "Drop the unused SIMD feature flag" }], feed: [ev(-165, "opened"), ev(-160, "ci-started"), ev(-140, "landed")] },
      ] },
    { repo: "photocraft",
      entries: [photo(20076, "Show embedded History in File Info", 1), photo(19963, "Marquee: Ctrl+Shift inside a selection", 2), photo(18849, "View, Show, Slices starts off with fresh settings", 3),
        photo(20074, "Limit matched locations to the destination canvas", 4), photo(20147, "Show names beside icons in collapsed panel columns", 5)],
      cars: photoCars,
      wait: { kind: "slots", until: null },
      next: { leaves: iso(21), at: iso(48), late: iso(57), waits: "slots", cars: 20 },
      ejected: [], landed: [] },
    { repo: "designcraft", entries: [], cars: [], wait: null, next: null, ejected: [], landed: [] },
  ] };
}

// ---- Stats: spend and model-call rates ----------------------------------------------------------------------------------------------

const MOCK_MODELS = [{ model: "claude-opus-4-5", usd: 0.92, tok: 61_000 }, { model: "claude-sonnet-4-5", usd: 0.18, tok: 38_000 }, { model: "claude-haiku-4-5", usd: 0.012, tok: 9_000 }, { model: "jev-1", usd: 0.0004, tok: 1_200 }];
/** A repeatable wobble in 0.4..1.6 for day `i` and series `k`. */
const wobble = (i: number, k: number) => 0.4 + ((Math.sin(i * 1.7 + k * 2.3) + 1) / 2) * 1.2;
const spend = (calls: number, usdPer: number, tok: number, unpriced = 0): SpendTotals =>
  ({ calls, input: Math.round(calls * tok * 0.12), output: Math.round(calls * tok * 0.05), cacheRead: Math.round(calls * tok * 0.78), cacheWrite: Math.round(calls * tok * 0.05), usd: Math.round(calls * usdPer * 100) / 100, unpriced });

function mockHeadline(days: number): HeadlineResponse {
  const DAY = 86_400_000;
  const start = Math.floor(Date.now() / DAY) * DAY - (days - 1) * DAY;
  const perDay = Array.from({ length: days }, (_, i) => ({ day: new Date(start + i * DAY).toISOString().slice(0, 10), ours: Math.round(18 * wobble(i, 0) + i), others: Math.round(9 * wobble(i, 3)) }));
  const ours = perDay.reduce((a, d) => a + d.ours, 0);
  return { now: new Date().toISOString(), days, from: new Date(start).toISOString(), perDay, merged: ours + perDay.reduce((a, d) => a + d.others, 0), mergedOurs: ours, reviewed: 14 * days, implemented: 3 * days, backlog: 25_308, backlogChange: days === 7 ? -38 : 21 };
}

const MOCK_STEPS = [["review", "Review", 0.41], ["fixup", "Fix-up", 0.27], ["implement", "Implement", 0.18], ["premerge", "Pre-merge check", 0.08], ["read", "Read a message", 0.04], ["triage", "Triage", 0.02]] as const;

function mockCost(days: number): CostResponse {
  const DAY = 86_400_000;
  const start = Math.floor(Date.now() / DAY) * DAY - (days - 1) * DAY;
  const perModel = MOCK_MODELS.map((m) => ({ ...m, calls: 0 }));
  const perDay = Array.from({ length: days }, (_, i) => {
    const models = perModel.map((m, k) => {
      const calls = Math.round([14, 40, 120, 300][k]! * wobble(i, k));
      m.calls += calls;
      return { model: m.model, usd: Math.round(calls * m.usd * 100) / 100, calls };
    });
    const usd = models.reduce((a, m) => a + m.usd, 0);
    // That day's spend spread over the steps, with some wobble so the stack changes from day to day.
    const weights = MOCK_STEPS.map(([, , f], k) => f * wobble(i, k + 4));
    const w = weights.reduce((a, x) => a + x, 0);
    const steps = MOCK_STEPS.map(([step], k) => ({ step: step as string, usd: Math.round((usd * weights[k]!) / w * 100) / 100 })).filter((x) => x.usd > 0).sort((a, b) => b.usd - a.usd);
    return { day: new Date(start + i * DAY).toISOString().slice(0, 10), usd, calls: models.reduce((a, m) => a + m.calls, 0), models: models.filter((m) => m.usd > 0).map(({ model, usd }) => ({ model, usd })).sort((a, b) => b.usd - a.usd), steps };
  });
  const models = perModel.map((m) => ({ model: m.model, ...spend(m.calls, m.usd, m.tok, m.model === "jev-1" ? 12 : 0) }));
  const sum = (rows: SpendTotals[]): SpendTotals => rows.reduce((a, r) => ({ calls: a.calls + r.calls, input: a.input + r.input, output: a.output + r.output, cacheRead: a.cacheRead + r.cacheRead, cacheWrite: a.cacheWrite + r.cacheWrite, usd: a.usd + r.usd, unpriced: a.unpriced + r.unpriced }), { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0 });
  const total = sum(models);
  const share = (f: number): SpendTotals => ({ calls: Math.round(total.calls * f), input: Math.round(total.input * f), output: Math.round(total.output * f), cacheRead: Math.round(total.cacheRead * f), cacheWrite: Math.round(total.cacheWrite * f), usd: Math.round(total.usd * f * 100) / 100, unpriced: 0 });
  const repos = [["photocraft", 0.46], ["designcraft", 0.22], ["craft-libs", 0.17], ["wordcraft", 0.1], [null, 0.05]] as const;
  return {
    now: new Date().toISOString(), days, from: new Date(start).toISOString(), total, perDay,
    models: models.sort((a, b) => b.usd - a.usd),
    steps: MOCK_STEPS.map(([step, title, f]) => ({ step, title, ...share(f) })),
    repos: repos.map(([repo, f]) => ({ repo, ...share(f) })),
  };
}

function mockRates(window: "24h" | "7d"): RatesResponse {
  const hourly = window === "24h";
  const step = hourly ? 3_600_000 : 86_400_000;
  const n = hourly ? 24 : 7;
  const start = Math.floor(Date.now() / step) * step + step - n * step;
  const stages = [["triage", "Triage", 30], ["review", "Review", 6], ["fixup", "Fix-up", 4], ["implement", "Implement", 1.5], ["premerge", "Pre-merge check", 3]] as const;
  return {
    window, bucket: hourly ? "hour" : "day",
    stages: stages.map(([s, title, per], k) => ({ step: s, title, buckets: Array.from({ length: n }, (_, i) => {
      const runs = Math.round(per * (hourly ? 1 : 24) * wobble(i, k));
      return { t: new Date(start + i * step).toISOString(), runs, items: Math.round(runs * (s === "triage" ? 4 : 1)), failed: (i + k) % 7 === 3 ? 1 : 0 };
    }) })),
  };
}

/** The Overview page's read (src/dash/api/v2/overview.ts): a day with some merges, a queue on photocraft and one car job stuck queued. */
function mockOverview(staff: boolean): OverviewResponse {
  const now = nowMs();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const q = (s: string) => `/items?q=${encodeURIComponent(s)}`;
  const c = (n: number, link: string | null) => ({ n, link });
  const slots = (total: number, busy: number, avg1h: number, avg24h: number) => ({ total, busy, avg1h, avg24h });
  const hours = Array.from({ length: 24 }, (_, i) => ({ hour: new Date(now - (24 - i) * 3_600_000).toISOString(), ours: (i * 7) % 4, others: i % 5 === 0 ? 1 : 0 }));
  const ours = hours.reduce((n, h) => n + h.ours, 0), others = hours.reduce((n, h) => n + h.others, 0);
  return {
    now: new Date(now).toISOString(),
    capacity: {
      runners: staff ? c(5, "/runner") : null,
      slots: staff ? slots(40, 17, 14.2, 9.8) : null,
      families: staff ? [{ harness: "claude", runners: 4, ...slots(32, 15, 12.6, 8.9) }, { harness: "codex", runners: 1, ...slots(8, 2, 1.6, 0.9) }] : null,
      waiting: { ...c(3, "/agents"), oldest: ago(7) },
    },
    flow: {
      stuckHours: 2,
      states: [
        { state: "working", count: c(17, q("autocraft:running")), oldest: { item: { repo: "photocraft", number: 12031 }, since: ago(95) }, stuck: c(0, q("autocraft:running unmoved:2h")) },
        { state: "waiting", count: c(42, q("wait:ci,runner,pod,github,author,item,access,paused,backoff,infra")), oldest: { item: { repo: "designcraft", number: 1557 }, since: ago(3100) }, stuck: c(29, q("wait:ci,runner,pod,github,author,item,access,paused,backoff,infra unmoved:2h")) },
        { state: "asking", count: c(6, q("autocraft:stopped")), oldest: { item: { repo: "photocraft", number: 11980 }, since: ago(1440) }, stuck: c(5, q("autocraft:stopped unmoved:2h")) },
        { state: "held", count: c(2, q("autocraft:held")), oldest: { item: { repo: "craft-libs", number: 3217 }, since: ago(9000) }, stuck: c(2, q("autocraft:held unmoved:2h")) },
      ],
      waits: [
        { kind: "author", count: c(25, q("wait:author")), oldest: { item: { repo: "designcraft", number: 1557 }, since: ago(3100) }, stuck: c(22, q("wait:author unmoved:2h")) },
        { kind: "ci", count: c(11, q("wait:ci")), oldest: { item: { repo: "photocraft", number: 12010 }, since: ago(70) }, stuck: c(1, q("wait:ci unmoved:2h")) },
        { kind: "runner", count: c(6, q("wait:runner")), oldest: { item: { repo: "photocraft", number: 12044 }, since: ago(150) }, stuck: c(6, q("wait:runner unmoved:2h")) },
      ],
      stuck: c(34, q("-autocraft:held,backlog unmoved:2h")),
    },
    throughput: {
      hours, merged: { ours: c(ours, "/stats"), others: c(others, "/stats") },
      repos: [{ repo: "photocraft", ours: ours - 4, others, link: "/items?repo=photocraft&q=is%3Apr%20is%3Amerged%20sort%3Aupdated" }, { repo: "designcraft", ours: 4, others: 0, link: "/items?repo=designcraft&q=is%3Apr%20is%3Amerged%20sort%3Aupdated" }],
      approvalToMerge: { n: ours, p50: 48.5, p90: 182 },
      finished: { reviews: 31, fixups: 12, implementations: 4, link: "/agents" },
    },
    train: [{
      repo: "photocraft", link: "/landing-queue?repo=photocraft", queued: 6, inCi: 2, minutesLeft: 25,
      rebuilt: [{ reason: "outside", n: 2 }, { reason: "left", n: 1 }],
      waitingJobs: [{ car: 812, pr: 12090, name: "build (macos-14)", since: ago(34), url: null }],
    }],
    jobWaitMinutes: 10,
    queues: {
      tasks: { queued: c(9, "/agents"), running: c(17, "/agents") },
      jobs: { queued: 4, running: 38, ceiling: staff ? 60 : null },
      effects: { n: 2, oldest: ago(1) },
      writeBudget: staff ? [{ identity: "app", owner: "storytold", used: 212, limit: 500 }, { identity: "user:mira", owner: "storytold", used: 18, limit: 500 }] : null,
      failedJobs: [{ step: "review", n: 2, link: "/pipeline?state=failed" }],
      breakers: [],
    },
    service: staff ? {
      runnerPods: { leader: true, standbys: 1 }, database: { connections: 61, max: 200 }, writerWaitP50Ms: 3, scaleAt: ago(0.2),
      buildPods: { inUse: 5, slots: 12, link: "/envs" }, workspacePods: { inUse: 3, slots: 8, link: "/workspaces" }, runnerStarted: ago(320),
    } : null,
  };
}
