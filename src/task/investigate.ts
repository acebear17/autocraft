// The investigation of a bug (review scope `investigate`, prompt task.investigate): its report read and kept to its shape and
// sizes, the recommendation the harness builds from its verdict (the model names no commands), the text the plan, the
// implementation and the review of the implementation PR are given, and the newest confirmed one among an item's tasks. Pure; the
// web bundle may import it.
import type { Command } from "../commands/contract.ts";
import { INVESTIGATION_VERDICTS, type Investigation, type InvestigationLocation, type InvestigationVerdict, type Task } from "./contract.ts";
import { cleanLine, stripLinks } from "./review/post-format.ts";

/** The most characters of a command's or a test's output kept. */
export const OUTPUT_CHARS = 4000;
/** The most characters of the test's content kept. */
export const CONTENT_CHARS = 8000;
/** Model prose kept (root cause, fix, steps tried, question, reason): well above what a model writes, so the post shows it whole. */
const TEXT_CHARS = 20_000;
const LINE_CHARS = 20_000;
const PATH_CHARS = 300;
const COMMAND_CHARS = 500;
export const STEPS_MAX = 10;
export const LOCATIONS_MAX = 10;
export const TRIED_MAX = 15;

const text = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
/** Text whose lines count (output, a test's content): trailing space and blank lines at the ends dropped, cut at `max`. */
const block = (v: unknown, max: number): string => {
  if (typeof v !== "string") return "";
  const s = v.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");
  return s.length > max ? `${s.slice(0, max)}\n[cut at ${max} characters]` : s;
};
const pathOf = (v: unknown): string => text(v, PATH_CHARS).replace(/^\/?work\/src\//, "").replace(/^\.?\//, "");
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);

/** A verdict as a report writes it, read loosely (case, spaces and underscores aside); null for anything else. */
export function verdictOf(v: unknown): InvestigationVerdict | null {
  if (typeof v !== "string") return null;
  const w = v.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return (INVESTIGATION_VERDICTS as readonly string[]).includes(w) ? w as InvestigationVerdict : null;
}

function locationsOf(v: unknown): InvestigationLocation[] {
  return list(v, LOCATIONS_MAX).flatMap((x) => {
    const o = obj(x);
    if (!o) return [];
    const file = pathOf(o.file);
    const line = typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : null;
    return file && line ? [{ file, line, evidence: text(o.evidence, LINE_CHARS) }] : [];
  });
}

/**
 * The investigation a report gives (its `investigation` object), kept to its shape and sizes, or why it cannot be read. Each verdict
 * needs its own evidence: `confirmed` the test (path, content and the command that runs it), the root cause with at least one
 * file:line location and the fix direction; `cannot-reproduce` the steps tried and the question for the reporter;
 * `already-fixed` what fixes it; `not-a-bug` the reason.
 */
export function investigationOf(v: unknown): { ok: true; investigation: Investigation } | { ok: false; why: string } {
  const o = obj(v);
  if (!o) return { ok: false, why: "the report has no investigation" };
  const verdict = verdictOf(o.verdict);
  if (!verdict) return { ok: false, why: "the investigation has no verdict of confirmed, cannot-reproduce, already-fixed or not-a-bug" };
  const reproduction = list(o.reproduction, STEPS_MAX).flatMap((x) => {
    const r = obj(x);
    const command = r ? text(r.command, COMMAND_CHARS) : "";
    return command ? [{ command, output: block(r!.output, OUTPUT_CHARS) }] : [];
  });
  const out: Investigation = { verdict, reproduction };
  const no = (what: string): { ok: false; why: string } => ({ ok: false, why: `a ${verdict} investigation without ${what}` });
  switch (verdict) {
    case "confirmed": {
      const rc = obj(o.rootCause ?? o.root_cause);
      const cause = rc ? text(rc.text, TEXT_CHARS) : "";
      const locations = rc ? locationsOf(rc.locations) : [];
      if (!cause || !locations.length) return no("a root cause with a file and line");
      const t = obj(o.test);
      const test = t ? { path: pathOf(t.path), content: block(t.content, CONTENT_CHARS), command: text(t.command, COMMAND_CHARS), output: block(t.output, OUTPUT_CHARS) } : null;
      if (!test?.path || !test.content || !test.command) return no("the failing test (its path, content and command)");
      const fix = text(o.fix, LINE_CHARS);
      if (!fix) return no("a fix direction");
      return { ok: true, investigation: { ...out, rootCause: { text: cause, locations }, test, fix } };
    }
    case "cannot-reproduce": {
      const tried = list(o.tried, TRIED_MAX).map((x) => text(x, LINE_CHARS)).filter(Boolean);
      const question = text(o.question, TEXT_CHARS);
      if (!tried.length || !question) return no("the steps tried and the question for the reporter");
      return { ok: true, investigation: { ...out, tried, question } };
    }
    case "already-fixed": {
      const fixedBy = text(o.fixedBy ?? o.fixed_by, TEXT_CHARS);
      return fixedBy ? { ok: true, investigation: { ...out, fixedBy } } : no("the commit or code that fixes it");
    }
    case "not-a-bug": {
      const reason = text(o.reason, TEXT_CHARS);
      return reason ? { ok: true, investigation: { ...out, reason } } : no("the reason the behaviour is intended");
    }
  }
}

/**
 * The recommendation of an investigation, built by the harness from its verdict: `confirmed` implements it; `cannot-reproduce`
 * asks the reporter, with the steps tried and the question; `already-fixed` closes it as completed, naming what fixes it; `not-a-bug`
 * closes it as not planned, with the reason. Model words are cleaned (no mentions, raw HTML or links outside `owner`'s repositories):
 * an `ask author` posts them to the reporter when a maintainer says yes.
 */
export function investigationRecommendation(inv: Investigation, owner?: string): { text: string; commands: Command[] } {
  const clean = (s: string): string => cleanLine(stripLinks(s, owner));
  /** `s` ended with a full stop when it has no closing punctuation, so the next sentence does not run on. */
  const sentence = (s: string): string => (s === "" || /[.!?…]$/.test(s) ? s : `${s}.`);
  switch (inv.verdict) {
    case "confirmed": {
      const at = inv.rootCause?.locations[0];
      return {
        text: `The bug is reproduced by a failing test${at ? `; it goes wrong at ${at.file}:${at.line}` : ""}. Implement the fix: ${clean(inv.fix ?? "")}`,
        commands: [{ word: "implement", thenMerge: false }],
      };
    }
    case "cannot-reproduce": {
      const words = [
        "AutoCraft could not reproduce this on the default branch. What it tried:",
        ...(inv.tried ?? []).map((s, i) => `${i + 1}. ${clean(s)}`),
        "",
        clean(inv.question ?? ""),
      ].join("\n");
      return { text: `The bug could not be reproduced. Ask the reporter: ${clean(inv.question ?? "")}`, commands: [{ word: "ask-author", words }] };
    }
    case "already-fixed": {
      const by = sentence(clean(inv.fixedBy ?? ""));
      return { text: `The default branch already fixes this: ${by} Close it as completed.`, commands: [{ word: "close", reason: { as: "completed" } }] };
    }
    case "not-a-bug": {
      const reason = sentence(clean(inv.reason ?? ""));
      return { text: `This is the intended behaviour: ${reason} Close it as not planned.`, commands: [{ word: "close", reason: { as: "not-planned" } }] };
    }
  }
}

/** The verdict in words, as the review post, the status comment and the item page name it. */
export const VERDICT_WORDS: Record<InvestigationVerdict, string> = {
  confirmed: "reproduced", "cannot-reproduce": "could not reproduce", "already-fixed": "already fixed", "not-a-bug": "not a bug",
};

/** A code fence longer than any run of backticks in `s`, so the text cannot close it. */
export function fenceFor(s: string): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}
const fenced = (s: string): string => {
  const f = fenceFor(s);
  return `${f}\n${s}\n${f}`;
};

/**
 * A confirmed investigation as the plan, the implementation and the review of the implementation PR read it: the root cause with
 * its locations, the fix direction, the reproduction, and the failing test with what it printed at the default branch's head.
 */
export function investigationLines(inv: Investigation): string[] {
  return [
    ...(inv.rootCause ? [`Root cause: ${inv.rootCause.text}`, ...inv.rootCause.locations.map((l) => `- ${l.file}:${l.line}${l.evidence ? `: ${l.evidence}` : ""}`)] : []),
    ...(inv.fix ? [`Fix direction: ${inv.fix}`] : []),
    ...(inv.reproduction.length ? ["Reproduction:", ...inv.reproduction.flatMap((r) => [`$ ${r.command}`, ...(r.output ? [fenced(r.output)] : [])])] : []),
    ...(inv.test ? [`The failing test, ${inv.test.path} (run with \`${inv.test.command}\`):`, fenced(inv.test.content), ...(inv.test.output ? ["What it printed at the default branch's head:", fenced(inv.test.output)] : [])] : []),
  ];
}

/** An investigation task that ended with its report. */
const ended = (t: Task): boolean => t.kind === "review" && t.scope === "investigate" && t.state === "done" && t.outcome === "replied" && !!t.result?.investigation && !t.restricted;

/** The newest investigation among `tasks` (before task `beforeId` when given), whatever its verdict; null when none ended. */
export function newestInvestigation(tasks: readonly Task[], beforeId?: number): { taskId: number; investigation: Investigation } | null {
  const t = tasks.filter((x) => ended(x) && (beforeId === undefined || x.id < beforeId)).sort((a, b) => b.id - a.id)[0];
  return t ? { taskId: t.id, investigation: t.result!.investigation! } : null;
}

/** The newest investigation when it confirmed the bug: what the plan, the implementation and the PR's review are given. */
export function latestInvestigation(tasks: readonly Task[], beforeId?: number): { taskId: number; investigation: Investigation } | null {
  const n = newestInvestigation(tasks, beforeId);
  return n?.investigation.verdict === "confirmed" ? n : null;
}
