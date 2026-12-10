// Rollback (design 10.5): writes every command and answer people gave since the switch (item_events) back as workflow rows
// the old core understands: starts, approvals, holds, backlog, resumes, weights and drops. Only what the reducer applied is
// written: a refused answer is left out. A yes, and a bare merge on a recommendation, run what the answered question
// recommended, so they are written as those commands. What only the core can carry out (a `do` or `ask` task, an author ask,
// a close, an autorepin, a take) is reported as skipped: the old core asks its own questions, and a close already reached
// GitHub. Each written event leaves a workflow event that names it (exportedLine), so a second run skips what the first wrote.
import type { Db } from "../db/index.ts";
import { exportedLine, intentEventsSince, loadExportTargets, writeExport, OLD_LIVE, type CoreIntentEvent, type ExportEvent, type ExportRow, type OldEntry, type OldHeld, type OldWorkflow } from "../db/core-v2-cutover.ts";
import type { Command } from "../commands/contract.ts";
import { expandAnswer } from "../commands/apply.ts";
import { questionsOf } from "../data/item/index.ts";
import { itemId, type By, type ItemKey, type ItemKind, type Question } from "./contract.ts";

export type ExportReport = { items: number; written: { item: ItemKey; what: string }[]; skipped: { item: ItemKey; why: string }[]; failed: { item: ItemKey; error: string }[]; dryRun: boolean };

/** One person's commands on an item, at a time: a command event, or an answer that ran commands. */
export type GivenCommands = { eventId: number; by: By; commands: Command[] };

const SURFACES: readonly string[] = ["github", "discord", "agent", "dashboard", "cli"];
const oldVia = (v: string): string => (SURFACES.includes(v) ? v : "cli");

/** The question that was open on the item at `at`, among its questions. */
export function openAt(questions: readonly Question[], at: string): Question | null {
  const t = Date.parse(at);
  const after = (x: string | undefined) => x === undefined || Date.parse(x) >= t;
  return questions.find((q) => Date.parse(q.askedAt) <= t && after(q.answer?.by.at) && after(q.withdrawn?.at)) ?? null;
}

/**
 * The commands one stored event ran, as the reducer applied them (src/commands/apply.ts expandAnswer): an answer against the
 * question it answered, a command against the question open then (a yes with none open resumes a held item). Null when it
 * ran none (an ambiguous answer, a yes to nothing).
 */
export function givenOf(e: CoreIntentEvent, questions: readonly Question[] = []): GivenCommands | null {
  const d = e.data as { by?: By; commands?: Command[] | null; questionId?: number } | null;
  if (!d || !Array.isArray(d.commands) || d.commands.length === 0) return null;
  const by: By = d.by && typeof d.by.login === "string" ? d.by : { login: e.actor ?? "unknown", at: e.at, via: (e.via ?? "cli") as By["via"] };
  const q = e.kind === "answer" ? questions.find((x) => x.id === d.questionId) ?? null : openAt(questions, e.at);
  let commands = expandAnswer(d.commands, q);
  if (!q && d.commands.some((c) => c.word === "yes")) commands = [{ word: "resume" }, ...commands];
  return commands.length ? { eventId: e.id, by, commands } : null;
}

/** The old command part of a command (the old core's Parsed), for the workflow event that records it. */
function oldPart(c: Command): Record<string, unknown> | null {
  switch (c.word) {
    case "review": case "backlog": case "hold": case "resume": return { word: c.word };
    case "merge": return { word: "merge" };
    case "implement": return { word: c.reviewFirst ? "review" : "implement" };
    case "fix": return c.parts === null ? { word: "fix-up" } : { word: "fix", part: c.parts.join(", ") };
    case "drop": return { word: "drop", part: c.part };
    case "weight": return { word: "weight", weight: c.weight };
    case "release": return null;
    default: return null;
  }
}

const liveOf = (r: ExportRow | null): ExportRow | null => (r !== null && !r.deleted && (OLD_LIVE as readonly string[]).includes(r.state) ? r : null);
const parkedOf = (r: ExportRow | null): ExportRow | null => (r !== null && !r.deleted && (r.state === "stopped" || r.state === "backlog") ? r : null);

function rowOf(item: ItemKey, w: OldWorkflow): ExportRow {
  return {
    id: w.id, repo: item.repo, number: item.number, kind: w.kind, entry: w.entry, weight: w.weight, state: w.state,
    startedBy: w.startedBy, startedAt: w.startedAt, startedVia: w.startedVia, baseHead: w.baseHead,
    approvedBy: w.approvedBy, approvedAt: w.approvedAt, approvedVia: w.approvedVia, stoppedBy: w.stoppedBy, stoppedAt: w.stoppedAt,
    blocker: w.blocker, blockerParams: w.blockerParams, rec: w.rec, plan: w.plan,
  };
}

/** A new running row, as the old core starts one. */
function started(item: ItemKey, kind: ItemKind, entry: OldEntry, by: By, head: string | null): ExportRow {
  return {
    id: null, repo: item.repo, number: item.number, kind, entry, weight: 5, state: "running", startedBy: by.login, startedAt: by.at, startedVia: oldVia(by.via), baseHead: head,
    approvedBy: null, approvedAt: null, approvedVia: null, stoppedBy: null, stoppedAt: null, blocker: null, blockerParams: null, rec: null, plan: [],
  };
}

/** A held row going on, as the old core resumes one: back to its open question, or running. */
function resumed(r: ExportRow): ExportRow {
  const held = (r.blockerParams?.held ?? {}) as OldHeld;
  if (held.unstarted) return { ...r, deleted: true };
  return {
    ...r, state: held.rec ? (held.blocker ? "blocked" : "recommending") : "running", rec: held.rec ?? null, blocker: held.blocker ?? null,
    blockerParams: held.params ?? null, stoppedBy: null, stoppedAt: null,
  };
}

/** A row held as the old core holds one: what a resume goes back to is kept in blocker_params.held. */
function held(r: ExportRow | null, item: ItemKey, kind: ItemKind, by: By, head: string | null, state: "stopped" | "backlog"): ExportRow {
  const parked = parkedOf(r);
  if (parked) return { ...parked, state, stoppedBy: by.login, stoppedAt: by.at };
  if (r === null || !liveOf(r)) return { ...started(item, kind, "review", by, head), state, stoppedBy: by.login, stoppedAt: by.at, blockerParams: { held: { unstarted: true } } };
  const work: OldHeld = r.rec && (r.state === "recommending" || r.state === "blocked") ? { rec: r.rec, ...(r.blocker ? { blocker: r.blocker, ...(r.blockerParams ? { params: r.blockerParams } : {}) } : {}) } : {};
  return { ...r, state, stoppedBy: by.login, stoppedAt: by.at, rec: null, blocker: null, blockerParams: { held: work } };
}

/** A person's start or approval on a row that waits for an answer settles it, as an answer does in the old core. */
const answered = (r: ExportRow): ExportRow => (r.state === "recommending" || r.state === "blocked" ? { ...r, state: "running", rec: null, blocker: null, blockerParams: null } : r);

const EVENT_KIND: Partial<Record<Command["word"], string>> = { hold: "stopped", backlog: "backlog", resume: "resumed", weight: "weighted" };

/**
 * Folds one item's commands, oldest first, onto its newest old row. Returns the row to write (null: nothing to write), the
 * workflow events, what was written and what was skipped. Pure.
 */
export function foldExport(item: ItemKey, kind: ItemKind, w: OldWorkflow | null, head: string | null, given: readonly GivenCommands[]): { row: ExportRow | null; events: ExportEvent[]; written: string[]; skipped: string[] } {
  let row: ExportRow | null = w ? rowOf(item, w) : null;
  const initial = row;
  const events: ExportEvent[] = [];
  const written: string[] = [];
  const skipped: string[] = [];
  for (const g of given) {
    const { by } = g;
    const done: Record<string, unknown>[] = [];
    let kindOf: string | null = null;
    for (const c of g.commands) {
      /** The row a start or approval works on: the live one, a held one going on, or a new one. */
      const live = (entry: OldEntry): ExportRow => {
        const l = liveOf(row);
        if (l) return l;
        const p = parkedOf(row);
        if (p) return ((p.blockerParams?.held ?? {}) as OldHeld).unstarted ? { ...p, entry, state: "running", blockerParams: null, stoppedBy: null, stoppedAt: null } : resumed(p);
        return started(item, kind, entry, by, head);
      };
      switch (c.word) {
        case "review": {
          const r = live("review");
          row = { ...r, approvedBy: null, approvedAt: null, approvedVia: null };
          kindOf ??= r.id === null ? "started" : "set";
          break;
        }
        case "merge": {
          const r = answered(live(kind === "issue" ? "implement" : c.fullReview ? "review" : "merge"));
          row = { ...r, approvedBy: by.login, approvedAt: by.at, approvedVia: oldVia(by.via) };
          kindOf = "approved";
          break;
        }
        case "implement": {
          // The old core has no review that goes on to implement: `review and implement` goes back as a review, which comes back
          // to the person, so nothing is implemented without the review.
          if (c.reviewFirst) {
            const r = answered(live("review"));
            row = { ...r, approvedBy: null, approvedAt: null, approvedVia: null };
            kindOf ??= r.id === null ? "started" : "set";
            break;
          }
          const r = answered(live("implement"));
          row = c.thenMerge ? { ...r, approvedBy: by.login, approvedAt: by.at, approvedVia: oldVia(by.via) } : r;
          kindOf = c.thenMerge ? "approved" : kindOf ?? "started";
          break;
        }
        case "fix": {
          const r = answered(live("fixup"));
          const want = c.parts === null ? null : new Set(c.parts);
          row = { ...r, plan: r.plan.map((p) => (p.state !== "fixed" && (want === null ? p.state !== "dropped" : want.has(p.n)) ? { ...p, state: "planned" as const } : p)) };
          kindOf ??= r.id === null ? "started" : "set";
          break;
        }
        case "drop": {
          if (row === null || row.deleted || typeof c.part !== "number" || !row.plan.some((p) => p.n === c.part)) {
            skipped.push(`drop ${c.part}: no such part on the old row`);
            continue;
          }
          row = { ...row, plan: row.plan.map((p) => (p.n === c.part ? { ...p, state: "dropped" as const, droppedBy: by.login } : p)) };
          kindOf ??= "set";
          break;
        }
        case "hold": case "backlog":
          row = held(row, item, kind, by, head, c.word === "hold" ? "stopped" : "backlog");
          kindOf = EVENT_KIND[c.word]!;
          break;
        case "resume": {
          const p = parkedOf(row);
          if (!p) { skipped.push("resume: nothing held"); continue; }
          row = resumed(p);
          kindOf = "resumed";
          break;
        }
        case "weight":
          if (row === null || row.deleted) { skipped.push("weight: no workflow"); continue; }
          row = { ...row, weight: c.weight };
          kindOf ??= "weighted";
          break;
        case "release": {
          const l = liveOf(row);
          if (!l) { skipped.push("release: no live workflow"); continue; }
          row = { ...l, state: "done" };
          kindOf ??= "set";
          break;
        }
        default:
          skipped.push(`${c.word}: only the core carries it out`);
          continue;
      }
      const part = oldPart(c);
      if (part) done.push(part);
      written.push(c.word);
    }
    if (kindOf && row) events.push({ login: by.login, via: oldVia(by.via), kind: kindOf, parsed: { kind: "commands", items: [], parts: done }, line: exportedLine(g.eventId), at: by.at });
  }
  return { row: row && (row !== initial || events.length) ? row : null, events, written, skipped };
}

export async function exportIntent(db: Db, o: { since: string; dryRun: boolean }): Promise<ExportReport> {
  const events = await intentEventsSince(db, o.since);
  const byItem = new Map<string, { item: ItemKey; events: CoreIntentEvent[] }>();
  for (const e of events) {
    const k = itemId(e.item);
    const g = byItem.get(k) ?? { item: e.item, events: [] };
    g.events.push(e);
    byItem.set(k, g);
  }
  const targets = await loadExportTargets(db, [...byItem.values()].map((g) => g.item));
  const report: ExportReport = { items: 0, written: [], skipped: [], failed: [], dryRun: o.dryRun };
  const at = new Date().toISOString();
  for (const { item, events: list } of byItem.values()) {
    try {
      const t = targets.get(itemId(item));
      if (!t) { report.skipped.push({ item, why: "not in the mirror" }); continue; }
      const todo = list.filter((e) => !t.exported.has(e.id));
      if (todo.length === 0) continue;
      const questions = await questionsOf(db, item);
      const given = todo.flatMap((e) => givenOf(e, questions) ?? []);
      if (given.length === 0) continue;
      const f = foldExport(item, t.kind, t.workflow, t.acceptedHead, given);
      for (const why of f.skipped) report.skipped.push({ item, why });
      if (!f.row) continue;
      if (!o.dryRun) await db.write(() => writeExport(db, f.row!, f.events, at));
      report.items += 1;
      report.written.push({ item, what: `${f.written.join(", ")} → ${f.row.deleted ? "no workflow" : f.row.state}` });
    } catch (e) {
      report.failed.push({ item, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return report;
}
