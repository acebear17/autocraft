// The posted-text lint of a review's report: every text AutoCraft would post from it (the summary, findings, the recommendation,
// the question and its options, an investigation's root cause, fix, steps tried, question and reasons, its reproduction commands and
// outputs and its test, and the conflicts the item page shows) may not name the reference folder, the maintainers'
// documents or a reference page, quote the repo's reference documentation, repeat an owner statement the prompt showed, or (for a
// repo with reference documentation and for words, not code) refer to outside documentation, which Jev and then Haiku judge.
// Problems go back to the session as one fix turn; what is left after it is removed from the report (src/task/session.ts).
import type { Db } from "../../db/index.ts";
import { defaultSemanticDeps, referenceProblems, statementProblems, type PublicText, type SemanticDeps } from "../../reference-lint.ts";
import { referenceDir } from "../../reference.ts";
import type { SessionReport, Task, TextProblem } from "../contract.ts";

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The texts of a report that are posted or shown, each with its place in the report (`findings.2.detail`). */
export function reportTexts(report: SessionReport): PublicText[] {
  const r = report as SessionReport & Raw;
  const out: PublicText[] = [];
  const add = (field: string, v: unknown, code = false): void => { const s = str(v); if (s) out.push({ field, text: s, ...(code && { code }) }); };
  add("summary", r.summary);
  list(r.findings).forEach((f, i) => { add(`findings.${i}.title`, obj(f)?.title); add(`findings.${i}.detail`, obj(f)?.detail); });
  add("recommendation.text", obj(r.recommendation)?.text);
  const q = obj(r.question);
  add("question.text", q?.text);
  list(q?.options).forEach((o, i) => add(`question.options.${i}.label`, obj(o)?.label));
  list(r.conflicts).forEach((c, i) => add(`conflicts.${i}.reason`, obj(c)?.reason));
  // An investigation's words are posted with the review and in the status comment. Its commands, outputs and test go into the
  // status comment fenced: as code, they get the reference folder, reference quote and owner statement checks, not the outside
  // documentation one.
  const inv = obj(r.investigation);
  const cause = obj(inv?.rootCause);
  add("investigation.rootCause.text", cause?.text);
  list(cause?.locations).forEach((l, i) => add(`investigation.rootCause.locations.${i}.evidence`, obj(l)?.evidence));
  for (const k of ["fix", "question", "fixedBy", "reason"]) add(`investigation.${k}`, inv?.[k]);
  list(inv?.tried).forEach((s, i) => add(`investigation.tried.${i}`, s));
  list(inv?.reproduction).forEach((s, i) => { add(`investigation.reproduction.${i}.command`, obj(s)?.command, true); add(`investigation.reproduction.${i}.output`, obj(s)?.output, true); });
  const test = obj(inv?.test);
  for (const k of ["path", "command", "content", "output"]) add(`investigation.test.${k}`, test?.[k], true);
  return out;
}

export type ReviewLintDeps = { dir(repo: string): Promise<string | undefined>; semantic(db: Db, ref: string, login: string | null): SemanticDeps };
export const reviewLintDeps: ReviewLintDeps = {
  dir: referenceDir,
  semantic: (db, ref, login) => defaultSemanticDeps(db, ref, login ? { fallbackLogin: login } : {}),
};

/** The problems of a review report's public texts; the model checks (Jev, Haiku) only for a repo with reference documentation; Haiku on a shared Task Runner first, else on the session runner's user's (`login`). */
export async function lintReview(db: Db, task: Task, report: SessionReport, o: { stage: "first" | "fix"; statements: string[]; login: string | null }, d: ReviewLintDeps = reviewLintDeps): Promise<TextProblem[]> {
  const texts = reportTexts(report);
  if (!texts.length) return [];
  // Conflict reasons are shown to staff only, never posted, so they may name what a statement said.
  const own = statementProblems(texts.filter((t) => !t.field.startsWith("conflicts.")), o.statements.map((text) => ({ text })));
  const dir = await d.dir(task.item.repo);
  const ref = await referenceProblems(texts, dir, dir ? d.semantic(db, `${task.item.repo}#${task.item.number}`, o.login) : undefined, { stage: o.stage, otherProblems: own.length });
  const seen = new Set<string>();
  return [...ref, ...own].filter((p) => !seen.has(p.field) && !!seen.add(p.field)).map((p) => ({ field: p.field, message: p.message, text: p.text ?? "" }));
}

/**
 * The report without the texts the fix turn left: a summary or a finding's detail is emptied, a finding whose title is refused is
 * dropped, a recommendation keeps its commands as its text, an option or a conflict is dropped, and a question's text is emptied,
 * so the review kind fails the try as one with no readable question.
 */
export function stripReview(report: SessionReport, problems: TextProblem[]): SessionReport {
  const bad = new Set(problems.map((p) => p.field));
  if (!bad.size) return report;
  const r = structuredClone(report) as SessionReport & Raw;
  if (bad.has("summary")) r.summary = "";
  if (Array.isArray(r.findings)) {
    r.findings = (r.findings as unknown[]).flatMap((f, i) => {
      const x = obj(f);
      if (!x || bad.has(`findings.${i}.title`)) return [];
      return [bad.has(`findings.${i}.detail`) ? { ...x, detail: "" } : x];
    }) as SessionReport["findings"];
  }
  const rec = obj(r.recommendation);
  if (rec && bad.has("recommendation.text")) {
    const c = rec.commands ?? rec.command;
    r.recommendation = { ...rec, text: Array.isArray(c) ? c.filter((x) => typeof x === "string").join(", ") : typeof c === "string" ? c : "" } as SessionReport["recommendation"];
  }
  const q = obj(r.question);
  if (q) {
    r.question = {
      ...q, ...(bad.has("question.text") && { text: "" }),
      ...(Array.isArray(q.options) && { options: (q.options as unknown[]).filter((_o, i) => !bad.has(`question.options.${i}.label`)) }),
    } as SessionReport["question"];
  }
  if (Array.isArray(r.conflicts)) r.conflicts = (r.conflicts as unknown[]).filter((_c, i) => !bad.has(`conflicts.${i}.reason`));
  // An investigation's refused text is emptied: one its verdict needs then fails the try, as a question without text does. A
  // reproduction step whose command is refused is dropped, a refused output is not shown, and a refused test path, command or
  // content fails a confirmed investigation.
  for (const field of bad) if (field.startsWith("investigation.")) emptyAt(r, field.split("."));
  return r;
}

/** Empties the text at `path` (field names and list indexes) of a report, when it is there. */
function emptyAt(r: Raw, path: string[]): void {
  let at: unknown = r;
  for (const k of path.slice(0, -1)) at = Array.isArray(at) ? at[Number(k)] : obj(at)?.[k];
  const last = path.at(-1)!;
  if (Array.isArray(at)) { if (typeof at[Number(last)] === "string") at[Number(last)] = ""; } else if (obj(at) && typeof obj(at)![last] === "string") obj(at)![last] = "";
}
