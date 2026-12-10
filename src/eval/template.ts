// The issue and comment the self-evaluation posts on the eval repo. Fixed layout; the variable parts are the model's
// investigation (cleaned like other public text) and the records, named only by their ids, times and public item refs.
// No logins, host names or private repository names reach the text.
import { cleanLine } from "../task/review/post-format.ts";
import { issueText, issueTitle } from "../effects/followup-template.ts";
import type { EvalCause, EvalEvidence } from "../data/eval/index.ts";
import type { EvalFinding } from "./prompt.ts";
import { DETECTOR_RULES, type Detector } from "./detect.ts";

export const EVAL_LABEL = { name: "autocraft-eval", color: "5319e7", description: "Found by AutoCraft's hourly self-evaluation" };
export const EVAL_BODY_MAX = 6000;
/** Records an issue or comment lists. */
export const RECORDS_SHOWN = 12;

const hhmm = (at: string): string => `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
const KIND: Record<string, string> = { job: "job", call: "model call", run: "task run", build: "build task", audit: "audit row", check: "health check", "agent-run": "agent run", car: "merge car", question: "question", task: "task" };

/** One record as public text: its kind and id, its time, and the item when its repo is public. */
function record(e: EvalEvidence, isPublic: (repo: string) => boolean): string {
  const [kind = "", ...rest] = e.id.split(":");
  const id = kind === "check" || kind === "item" ? "" : rest.join(":");
  const item = e.ref && isPublic(e.ref.repo) ? ` on \`${e.ref.repo}#${e.ref.number}\`` : e.ref ? " on an item in a private repository" : "";
  const noun = e.issue ? "issue" : "pull request";
  const what = kind === "item" ? (e.ref && isPublic(e.ref.repo) ? `${noun} \`${e.ref.repo}#${e.ref.number}\`` : `${e.issue ? "an" : "a"} ${noun} in a private repository`) : `${KIND[kind] ?? kind}${id ? ` ${cleanLine(id, 60)}` : ""}${item}`;
  return `- ${what}, ${hhmm(e.at)}`;
}

function records(list: readonly EvalEvidence[], isPublic: (repo: string) => boolean): string {
  const shown = list.slice(0, RECORDS_SHOWN).map((e) => record(e, isPublic));
  return [...shown, ...(list.length > RECORDS_SHOWN ? [`- and ${list.length - RECORDS_SHOWN} more`] : [])].join("\n");
}

export function evalIssueTitle(f: EvalFinding): string {
  return issueTitle(f.title);
}

const codeLines = (f: EvalFinding): string => f.evidence.map((e) => `- \`${e.where.replace(/`/g, "")}\`: ${cleanLine(issueText(e.what), 300)}`).join("\n");
const keyOf = (key: string): string => `\`${cleanLine(key, 120).replace(/`/g, "")}\``;

/**
 * The issue body: what the detector saw, the investigation's cause with its path:line evidence, the records, the proposed fix.
 * `linked`: the cause keys linked to the issue when it holds more than its own (an issue the grooming updated). `members`: the
 * causes a detector's misreadings issue gathers (src/eval/file.ts).
 */
export function evalIssueBody(c: EvalCause, f: EvalFinding, isPublic: (repo: string) => boolean, previous: number | null, linked: readonly string[] = [], members: readonly string[] = []): string {
  const text = [
    `Found by the hourly self-evaluation. Detector \`${c.detector}\`: ${DETECTOR_RULES[c.detector as Detector] ?? ""}`,
    `Severity: ${f.severity}. Cause key: \`${c.key}\`. Seen ${c.seen} times between ${hhmm(c.firstSeen)} and ${hhmm(c.lastSeen)}.`,
    ...(previous ? [`This cause was reported before in issue ${previous}, closed as completed; it came back.`] : []),
    ...(linked.length > 1 ? [`Causes linked to this issue: ${linked.map(keyOf).join(", ")}.`] : []),
    ...(f.detector_wrong ? [`The detector misreads its records: they show no defect of the work it watches.${members.length ? ` This issue gathers the ${members.length} cause${members.length === 1 ? "" : "s"} it misread: ${members.map(keyOf).join(", ")}.` : ""} Its other causes are not filed until this issue is closed and a new version is deployed.`] : []),
    `## What happens\n\n${issueText(f.cause)}`,
    `## Where in the code\n\n${codeLines(f)}`,
    `## Records\n\n${records(c.evidence, isPublic)}`,
    `## Proposed fix\n\n${issueText(f.fix)}`,
  ].join("\n\n");
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}

/** The comment that links a new cause to an open issue instead of filing it: the grooming's reason, the cause and its records. */
export function evalLinkedComment(c: EvalCause, f: EvalFinding, reason: string, isPublic: (repo: string) => boolean): string {
  const text = [
    `Another cause the hourly self-evaluation found belongs to this issue, and reports here from now on. Detector \`${c.detector}\`: ${DETECTOR_RULES[c.detector as Detector] ?? ""}`,
    `Cause key: ${keyOf(c.key)}. Seen ${c.seen} time${c.seen === 1 ? "" : "s"} between ${hhmm(c.firstSeen)} and ${hhmm(c.lastSeen)}. Why it belongs here: ${issueText(reason)}`,
    `## What happens\n\n${issueText(f.cause)}`,
    ...(f.evidence.length ? [`## Where in the code\n\n${codeLines(f)}`] : []),
    `## Records\n\n${records(c.evidence, isPublic)}`,
  ].join("\n\n");
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}

/** Why an issue closes as fixed: the deploy after a merged PR, or a quiet period with a deploy since. */
export type FixedBy = { pr: number; mergedAt: string; deployAt: string } | { pr: null; lastEvidence: string; quietDays: number; deployAt: string };

/** The comment before an issue closes as fixed. */
export function evalFixedComment(by: FixedBy, reason: string, causes: readonly string[]): string {
  const why = by.pr !== null
    ? `No cause of this issue has new evidence since the deploy of ${hhmm(by.deployAt)}, the first after pull request ${by.pr} was merged (${hhmm(by.mergedAt)}).`
    : `No cause of this issue has new evidence for ${by.quietDays} days (the last at ${hhmm(by.lastEvidence)}), and new code was deployed at ${hhmm(by.deployAt)} since.`;
  const text = [
    `Closing as fixed. ${why}`,
    `Causes: ${causes.map(keyOf).join(", ")}. ${issueText(reason)}`,
    "If a cause comes back, the self-evaluation reports it again in a new issue.",
  ].join("\n\n");
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}

/** The comment before a duplicate closes: the issue it points at and the causes that moved there. */
export function evalDuplicateComment(canonical: number, reason: string, moved: readonly string[]): string {
  const text = [
    `Closing as a duplicate of issue ${canonical}: the same root cause. ${issueText(reason)}`,
    ...(moved.length ? [`Its causes now report on issue ${canonical}, with their evidence: ${moved.map(keyOf).join(", ")}.`] : []),
  ].join("\n\n");
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}

/** The comment on the issue that stays open when duplicates close: the issues closed, and each moved cause with its records. */
export function evalMovedComment(duplicates: readonly number[], moved: readonly EvalCause[], reason: string, isPublic: (repo: string) => boolean): string {
  const each = moved.map((c) => `### ${keyOf(c.key)}\n\nDetector \`${c.detector}\`. Seen ${c.seen} time${c.seen === 1 ? "" : "s"} between ${hhmm(c.firstSeen)} and ${hhmm(c.lastSeen)}.\n\n${records(c.evidence, isPublic)}`);
  const text = [
    `Issue${duplicates.length === 1 ? "" : "s"} ${duplicates.join(", ")} closed as duplicate${duplicates.length === 1 ? "" : "s"} of this one: the same root cause. ${issueText(reason)}`,
    ...(moved.length ? ["Their causes report here from now on:", ...each] : []),
  ].join("\n\n");
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}

/** The comment for new evidence on an open issue: how much more, and the newest records. */
export function evalComment(c: EvalCause, isPublic: (repo: string) => boolean): string {
  const added = c.seen - c.reportedSeen;
  const text = `Seen ${added} more time${added === 1 ? "" : "s"} since the last report (${c.seen} in all, last ${hhmm(c.lastSeen)}).\n\n${records(c.evidence.slice(0, Math.max(1, Math.min(added, RECORDS_SHOWN))), isPublic)}`;
  return `${text.slice(0, EVAL_BODY_MAX)}\n`;
}
