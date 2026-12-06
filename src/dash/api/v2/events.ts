// The item page's Events and chat log: the core's history lines, tasks with their runs, questions, AutoCraft's GitHub writes with
// the identity each was made as, and the mirror's comments, reviews and timeline events, merged oldest first. A page holds at
// most `limit` entries; `before` (the response's `older`) reads the ones before it. GET /api/v2/items/:repo/:n/events?before=&limit=
import { loadCards } from "../../../data/views/core-items.ts";
import { loadItemRow } from "../../../data/item/index.ts";
import { loadItemLog, type ItemLog, type LogEvent, type LogWrite } from "../../../data/views/item-log.ts";
import { GITHUB_ACTIONS } from "../../../github/actions.ts";
import { t } from "../../../i18n/index.ts";
import { ownLoginTest } from "../../../github/identity.ts";
import type { EventKind, ItemKey } from "../../../item/contract.ts";
import { KIND_WORDS } from "../../../item/next.ts";
import { askedBy, type Outcome, type Task } from "../../../task/contract.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { historyFor, reader, refOf, veiled } from "./common.ts";
import { endText, questionOf } from "./item.ts";
import type { EventGroup, EventRunShape, ItemEntry, ItemEventsResponse } from "./shapes.ts";

export const EVENTS_LIMIT = 100;
export const EVENTS_LIMIT_MAX = 200;

const GITHUB_KINDS: ReadonlySet<EventKind> = new Set(["opened", "checks-changed", "draft-changed", "base-changed", "description-changed", "mergeable-changed", "merged", "closed", "reopened"]);
const AUTOCRAFT_KINDS: ReadonlySet<EventKind> = new Set(["auto-eligible", "permissions-granted", "carried", "carry-ended", "carry-back", "run-lost", "task-stranded", "merge-event", "effect-failed"]);

/**
 * The group of a history line. A comment or review line, AutoCraft's own push, a run's claim and end and every re-check are
 * bookkeeping: the comment, the push write and the task have entries of their own.
 */
function groupOf(e: LogEvent): EventGroup {
  if (e.kind === "command" || e.kind === "answer" || e.kind === "message" || e.kind === "note" || e.kind === "proposal" || e.kind === "withdraw") return "people";
  if (e.kind === "reply") return "autocraft";
  if (e.kind === "head-moved") return (e.data as { own?: unknown }).own === true ? "bookkeeping" : "github";
  if (GITHUB_KINDS.has(e.kind)) return "github";
  if (AUTOCRAFT_KINDS.has(e.kind)) return "autocraft";
  return "bookkeeping";
}

/** Writes that keep GitHub in step with the item (status comment, labels, assignment) rather than act on it. */
const BOOKKEEPING_WRITES = new Set(["pr-status-comment", "pr-status-comment-edit", "pr-status-ping", "labels-apply", "act-unlabel", "label-create", "assign", "unassign", "fixissue-claim", "fixissue-unclaim"]);

/** The words of a GitHub write, from its action's label; an action without one reads as its name. */
const writeWords = (action: string): string => {
  const label = GITHUB_ACTIONS[action];
  if (label) return t(label);
  const w = action.replace(/-/g, " ");
  return w.charAt(0).toUpperCase() + w.slice(1);
};

const OUTCOME_WORDS: Record<Outcome, string> = { pushed: "pushed", replied: "replied", "nothing-to-do": "nothing to do", "needs-decision": "needs a decision", failed: "failed" };

/** A full review's plan in a few words (src/task/review/plan.ts): its tier, and how many areas and specialist passes ran. */
function planWords(task: Task): string | null {
  const p = task.result?.passes;
  if (!p?.plan) return null;
  const passes = p.calls.filter((c) => c.step === "specialist").length;
  if (p.plan.tier === "small") return t("small change, one review");
  if (p.plan.tier === "normal") return t("{passes} passes", { passes });
  if (p.plan.capped === "areas") return t("large: {areas} areas past the area size for the pass cap, {passes} passes", { areas: p.plan.areas.length, passes });
  return t("large: {areas} areas, {passes} passes", { areas: p.plan.areas.length, passes });
}

function taskLine(task: Task): string {
  const plan = planWords(task);
  const scope = task.scope && plan ? t("{scope}, {plan}", { scope: task.scope, plan }) : task.scope;
  const what = scope ? t("{kind} ({scope})", { kind: t(KIND_WORDS[task.kind]), scope }) : t(KIND_WORDS[task.kind]);
  const how = task.state === "done" ? t(task.outcome ? OUTCOME_WORDS[task.outcome] : "done") : t(task.state);
  return t("{what}: {how}", { what, how });
}

const short = (sha: string | null): string => (sha ?? "").slice(0, 7);
/** The trailing number of a comment's URL (`…#issuecomment-123`): its database id, which a GitHub request's event key names. */
const commentNumber = (url: string | null): string | null => /(\d+)$/.exec(url ?? "")?.[1] ?? null;

type Cursor = { at: string; id: string };
const cursorOf = (e: Pick<ItemEntry, "at" | "id">): string => `${e.at}|${e.id}`;
function readCursor(text: string | null): Cursor | null {
  if (!text) return null;
  const i = text.indexOf("|");
  if (i <= 0 || text.length > 300) throw new HttpError(400, "before is not a cursor of this list");
  return { at: text.slice(0, i), id: text.slice(i + 1) };
}
/** Entries at the same time: by source (the id's first letter), then by the source's id, as a number when it is one. */
function idBefore(a: string, b: string): boolean {
  if (a[0] !== b[0]) return a < b;
  const x = a.slice(1), y = b.slice(1);
  const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
  if (nx && ny) return x.length !== y.length ? x.length < y.length : x < y;
  return x < y;
}
const earlier = (a: Cursor, b: Cursor): boolean => a.at < b.at || (a.at === b.at && idBefore(a.id, b.id));

export async function get(db: Db, req: Req): Promise<ItemEventsResponse> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number)) throw new HttpError(400, "not an item number");
  const raw = req.query.get("limit");
  const limit = raw === null ? EVENTS_LIMIT : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_LIMIT_MAX) throw new HttpError(400, `limit is 1 to ${EVENTS_LIMIT_MAX}`);
  return itemEvents(db, req, { repo: req.params.repo!, number }, { before: readCursor(req.query.get("before")), limit });
}

/** The item's log for the reader of `req`; 404 when the repo is not visible to them or the item is unknown. */
export async function itemEvents(db: Db, req: Req, item: ItemKey, o: { before: Cursor | null; limit: number }): Promise<ItemEventsResponse> {
  await needVisible(db, req, item.repo);
  const [r, cards] = await Promise.all([reader(db, req), loadCards(db, [item])]);
  if (!cards.has(refOf(item))) throw new HttpError(404, `no item ${refOf(item)}`);
  if (veiled(r, item)) return { item, entries: [], older: null, cost: 0 };
  // One more row than a page from each source tells whether anything is left before the page.
  const log = await loadItemLog(db, item, { atMost: o.before?.at ?? null, limit: o.limit + 1 });
  const [own, row] = await Promise.all([ownLoginTest(db, item.repo), loadItemRow(db, item)]);
  const withdrawer = { login: req.user.login, operator: req.user.role === "operator", waiting: new Set((row?.requests ?? []).flatMap((x) => (x.trigger.said ? [x.trigger.said] : []))) };
  const all = entriesOf(log, r.staff, own, withdrawer).filter((e) => !o.before || earlier(e, o.before));
  const shown = all.filter((e) => r.sees(e.line) && (e.kind !== "said" || r.sees(e.text)));
  shown.sort((a, b) => (earlier(a, b) ? 1 : earlier(b, a) ? -1 : 0));
  const page = shown.slice(0, o.limit);
  const more = shown.length > o.limit || [log.events, log.tasks, log.writes, log.comments, log.activity].some((rows) => rows.length > o.limit);
  return { item, entries: page.reverse(), older: more && page.length ? cursorOf(page[0]!) : null, cost: log.cost, ...(log.costUnreported > 0 && { costUnreported: log.costUnreported }) };
}

/**
 * Every entry the log's rows make for a reader (`staff`: operators and maintainers), unordered. `withdrawer`: the reader, and the
 * keys of the requests waiting on the item's row; a person's entry whose work waits for a Task Runner is withdrawable by its sender or an operator.
 */
export function entriesOf(log: ItemLog, staff: boolean, own: (login: string | null) => boolean, withdrawer?: { login: string; operator: boolean; waiting: ReadonlySet<string> }): ItemEntry[] {
  const out: ItemEntry[] = [];
  const queued = [...log.tasks.filter((x) => x.state === "queued").map((x) => x.trigger), ...[...(withdrawer?.waiting ?? [])].map((said) => ({ said }))];
  const withdrawn = new Map<string, string>();
  for (const e of log.events) {
    const said = (e.data as { said?: unknown } | null)?.said;
    if (e.kind === "withdraw" && typeof said === "string" && e.actor) withdrawn.set(said, e.actor);
  }
  const marks = (key: string | null, actor: string | null): { withdrawable?: true; withdrawnBy?: string } => {
    if (!key) return {};
    const by = withdrawn.get(key);
    if (by) return { withdrawnBy: by };
    const may = !!withdrawer && (withdrawer.operator || (actor !== null && actor.toLowerCase() === withdrawer.login.toLowerCase()));
    return may && queued.some((x) => askedBy(x, key)) ? { withdrawable: true } : {};
  };
  const asked = new Set<string>();
  const events = historyFor(log.events, staff);
  // A message's reply is shown under the message; one whose message is not in this page stands alone.
  const replies = new Map<string, string>();
  const messages = new Set(events.filter((e) => e.kind === "message" && e.key).map((e) => e.key!));
  for (const e of events) {
    const to = (e.data as { to?: unknown } | null)?.to;
    if (e.kind === "reply" && typeof to === "string" && messages.has(to)) replies.set(to, e.line);
  }
  for (const e of events) {
    const base = { id: `e${e.id}`, at: e.at, group: groupOf(e), actor: e.actor, line: e.line, cost: null };
    const d = (e.data ?? {}) as { text?: unknown; questionId?: unknown; to?: unknown };
    const text = typeof d.text === "string" ? d.text : "";
    if (e.kind === "command" || e.kind === "answer" || e.kind === "proposal") {
      const gh = /^request:github:comment:(\d+)$/.exec(e.key ?? "");
      if (gh) asked.add(gh[1]!);
      out.push({ ...base, kind: "said", via: e.via, text, reply: e.line, answers: typeof d.questionId === "number" ? d.questionId : null, key: e.key ?? null, waiting: false, to: null, ...marks(e.key, e.actor) });
    } else if (e.kind === "message") {
      const reply = e.key ? replies.get(e.key) : undefined;
      out.push({ ...base, kind: "said", via: e.via, text, reply: reply ?? "", answers: null, key: e.key ?? null, waiting: reply === undefined, to: null, ...marks(e.key, e.actor) });
    } else if (e.kind === "note") {
      out.push({ ...base, kind: "said", via: e.via, text, reply: "", answers: null, key: e.key ?? null, waiting: false, to: Array.isArray(d.to) ? d.to.filter((x): x is string => typeof x === "string") : [] });
    } else if (e.kind === "reply" && typeof d.to === "string" && messages.has(d.to)) continue;
    else out.push({ ...base, kind: "event", event: e.kind, via: e.via });
  }
  for (const task of log.tasks) {
    const runs = (log.runs.get(task.id) ?? []).map((run): EventRunShape => {
      const call = run.callId === null ? undefined : log.calls.get(run.callId);
      return {
        id: run.id, try: run.try, runner: run.runner?.login ?? null, claimedAt: run.claimedAt, endedAt: run.endedAt, end: run.end?.end ?? null,
        outcome: run.end?.end === "outcome" ? run.end.outcome : null, layer: run.end?.end === "infra" ? run.end.layer : null, turns: run.turns, cost: run.cost, ...(run.costUnreported && { costUnreported: run.costUnreported }),
        model: call?.model ?? null, durationMs: run.endedAt ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.claimedAt)) : null,
        error: staff ? endText(run.end) : null, agentRun: staff ? call?.agentRun ?? null : null, progress: staff && !run.endedAt ? call?.progress ?? null : null,
        preparing: run.endedAt ? null : log.preparing.get(run.id) ?? null,
        ...(!run.endedAt && log.toolCalls.has(run.id) && { toolCalls: log.toolCalls.get(run.id)! }),
      };
    });
    const cost = runs.reduce((s, x) => s + x.cost, 0), unreported = runs.reduce((s, x) => s + (x.costUnreported ?? 0), 0);
    out.push({
      id: `t${task.id}`, at: task.createdAt, group: "autocraft", actor: task.requestedBy?.login ?? null, line: taskLine(task), cost: cost > 0 ? cost : null, ...(unreported > 0 && { costUnreported: unreported }), kind: "task", runs,
      task: {
        id: task.id, kind: task.kind, scope: task.scope, state: task.state, outcome: task.outcome, requestedBy: task.requestedBy?.login ?? null, requestedVia: task.requestedBy?.via ?? null,
        endedAt: task.endedAt, summary: staff ? task.result?.summary ?? null : null, reply: staff ? task.result?.reply ?? null : null,
      },
    });
  }
  for (const q of log.questions) {
    out.push({ id: `q${q.id}`, at: q.askedAt, group: "autocraft", actor: null, line: t("Asked: {text}", { text: q.text }), cost: null, kind: "question", question: questionOf(q) });
  }
  // A retried write is one entry: its newest row (the rows come newest first).
  const writes = new Map<string, LogWrite>();
  for (const w of log.writes) {
    const key = w.writeKey === null ? `row:${w.rowid}` : `${w.action}:${w.writeKey}`;
    if (!writes.has(key)) writes.set(key, w);
  }
  const written = new Set<string>();
  for (const w of writes.values()) {
    if (w.url) written.add(w.url);
    const person = w.identity.startsWith("user:") ? w.identity.slice("user:".length) : null;
    const identity = person !== null ? "person" : w.identity === "legacy" ? "box" : "app";
    const state = w.state === "done" || w.state === "failed" ? w.state : "started";
    const what = writeWords(w.action);
    const done = person !== null ? t("{what} as {login}", { what, login: person }) : identity === "box" ? t("{what} as the instance's account", { what }) : t("{what} as the app", { what });
    const line = w.commit ? t("{done} ({commit})", { done, commit: short(w.commit) }) : done;
    out.push({
      id: `w${w.rowid}`, at: w.at, group: BOOKKEEPING_WRITES.has(w.action) ? "bookkeeping" : "autocraft", actor: null, cost: null,
      line: state === "failed" ? t("{line}: failed", { line }) : line,
      kind: "write", action: w.action, identity, as: person, state, url: w.url, error: staff ? w.error : null,
    });
  }
  // A comment AutoCraft wrote, or one that is a person's command (its `said` entry), is not listed again as GitHub activity.
  for (const c of log.comments) {
    if (own(c.author) || (c.url && written.has(c.url)) || asked.has(commentNumber(c.url) ?? "")) continue;
    const who = c.author ?? t("Someone");
    const review = c.kind === "review" ? (c.reviewState ?? "commented").toLowerCase().replace(/_/g, " ") : null;
    const line = review ? t("{who} reviewed ({review})", { who, review: t(review) }) : t("{who} commented", { who });
    out.push({ id: `c${c.id}`, at: c.at, group: "github", actor: c.author, line, cost: null, kind: "github", what: c.kind, review, url: c.url });
  }
  for (const a of log.activity) {
    const who = a.actor ?? t("Someone");
    const line = a.kind === "labeled" ? t("{who} added the label {label}", { who, label: a.label ?? "" }) : a.kind === "unlabeled" ? t("{who} removed the label {label}", { who, label: a.label ?? "" })
      : a.kind === "force-push" ? t("{who} force-pushed {commit}", { who, commit: short(a.afterOid) }) : t("{who}: {what}", { who, what: a.kind });
    out.push({ id: `a${a.id}`, at: a.at, group: own(a.actor) ? "bookkeeping" : "github", actor: a.actor, line: line.trim(), cost: null, kind: "github", what: a.kind, review: null, url: null });
  }
  return out;
}
