// An issue's implementation plan (task kind `plan`): read from a report, numbered into revisions from the item's tasks, and
// rendered as text for a prompt or a surface. Pure; the web bundle may import it.
import { isIssueReview, PLAN_SIZES, type Plan, type PlanSize, type Task } from "./contract.ts";

const FILES_MAX = 40;
const TESTS_MAX = 40;
const RISKS_MAX = 20;
const TEXT_CHARS = 1000;
const APPROACH_CHARS = 4000;

const text = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const pathOf = (v: unknown): string => text(v, 300).replace(/^\/?work\/src\//, "").replace(/^\/+/, "");
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);

export const isPlanSize = (v: unknown): v is PlanSize => typeof v === "string" && (PLAN_SIZES as readonly string[]).includes(v);

/** The plan a report gives, kept to its shape and sizes; null without an approach or a known size. */
export function planOf(v: unknown): Plan | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const approach = text(o.approach, APPROACH_CHARS);
  const size = typeof o.size === "string" ? o.size.trim().toUpperCase() : "";
  if (!approach || !isPlanSize(size)) return null;
  const files = list(o.files, FILES_MAX).flatMap((f) => {
    const x = f as Record<string, unknown> | null;
    const path = x && typeof x === "object" ? pathOf(x.path) : "";
    const change = x && typeof x === "object" ? text(x.change, TEXT_CHARS) : "";
    return path && change ? [{ path, change }] : [];
  });
  const tests = list(o.tests, TESTS_MAX).flatMap((f) => {
    const x = f as Record<string, unknown> | null;
    if (typeof f === "string") return text(f, TEXT_CHARS) ? [{ change: text(f, TEXT_CHARS) }] : [];
    const change = x && typeof x === "object" ? text(x.change, TEXT_CHARS) : "";
    const path = x && typeof x === "object" ? pathOf(x.path) : "";
    return change ? [{ ...(path && { path }), change }] : [];
  });
  const risks = list(o.risks, RISKS_MAX).map((r) => text(r, TEXT_CHARS)).filter(Boolean);
  return { approach, files, tests, risks, size };
}

/** One revision of an item's plan: its task, number (from 1), the default branch head it read, and who asked for it. */
export type PlanRevision = { taskId: number; rev: number; head: string | null; plan: Plan; at: string; by: string | null };

/** The item's plans, oldest first: every plan task that ended with a plan. */
export function planRevisions(tasks: readonly Task[]): PlanRevision[] {
  return tasks
    .filter((t) => t.kind === "plan" && t.state === "done" && t.outcome === "replied" && t.result?.plan)
    .sort((a, b) => a.id - b.id)
    .map((t, i) => ({ taskId: t.id, rev: i + 1, head: t.headAtStart, plan: t.result!.plan!, at: t.endedAt ?? t.createdAt, by: t.requestedBy?.login ?? null }));
}

/**
 * The item's plan the implementation follows: the newest plan when it is newer than the newest issue review, which may have
 * changed what is wanted. Null when there is none, or the issue was reviewed after it.
 */
export function currentPlan(tasks: readonly Task[]): PlanRevision | null {
  const last = planRevisions(tasks).at(-1);
  if (!last) return null;
  const reviewed = tasks.filter((t) => isIssueReview(t) && t.state === "done" && t.outcome === "replied" && !t.restricted).reduce((m, t) => Math.max(m, t.id), 0);
  return last.taskId > reviewed ? last : null;
}

/** The plan as plain text lines: approach, files, tests, risks and size. Labels are the caller's (translated or not). */
export function planLines(plan: Plan, l: { approach: string; files: string; tests: string; risks: string; size: string } = PLAN_LABELS): string[] {
  return [
    `${l.approach}: ${plan.approach}`,
    ...(plan.files.length ? [`${l.files}:`, ...plan.files.map((f) => `- ${f.path}: ${f.change}`)] : []),
    ...(plan.tests.length ? [`${l.tests}:`, ...plan.tests.map((x) => `- ${x.path ? `${x.path}: ` : ""}${x.change}`)] : []),
    ...(plan.risks.length ? [`${l.risks}:`, ...plan.risks.map((r) => `- ${r}`)] : []),
    `${l.size}: ${plan.size}`,
  ];
}

/** The fixed English labels of a plan in a prompt, which stay the same so the prompt caches. */
export const PLAN_LABELS = { approach: "Approach", files: "Files to change", tests: "Tests", risks: "Risks and open choices", size: "Size" };
