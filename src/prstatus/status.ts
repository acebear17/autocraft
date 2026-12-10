// The status comment of a started item, rendered from view() (design 7.3, 8.3): one comment per item, edited when its
// `line` changes. Pure; the write is in write.ts. A change of the place in the merge queue past QUEUE_EXACT does not change
// the line, so a merge or a new batch edits only the items near the front.
import { skillsForView } from "../skills/registry.ts";
import { t } from "../i18n/index.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import type { Part, View, ViewInvestigation, ViewPlan } from "../item/contract.ts";
import { planLines } from "../task/plan.ts";
import { fenceFor } from "../task/investigate.ts";

export const MARKER = "<!-- autocraft:pr-status -->";
/** Places up to this one show as a number; the others show as "in the merge queue". */
export const QUEUE_EXACT = 10;

export type StatusText = { line: string; body: string };

/**
 * What the item does with its parts, for their labels: `fix`, the parts the open question's fix commands name (for a fix-up, every
 * planned part and every listed one without a placement: it leaves a part that belongs upstream to its follow-up); `merges`, a yes
 * to it merges; `approved`, the item is approved for merge (mergeApproved). Plain data,
 * so a Discord result carries it.
 */
export type PartsShown = { fix: number[]; approved: boolean; merges: boolean };

export function partsShown(v: Pick<View, "kind" | "goal" | "people" | "question" | "parts">): PartsShown {
  const runs = v.question?.yesRuns ?? [];
  const fixes = runs.filter((c) => c.word === "fix");
  const all = fixes.some((c) => c.parts === null);
  const fix = all ? v.parts.filter((p) => (p.state === "listed" && !p.placement) || p.state === "planned").map((p) => p.n) : [...new Set(fixes.flatMap((c) => c.parts ?? []))];
  return { fix, approved: v.kind === "pr" && v.goal === "merge" && v.people.approvedBy !== null, merges: runs.some((c) => c.word === "merge") };
}

/**
 * One part's line. A listed part the open question fixes has no tag; one it leaves is tagged a follow-up only where it is one:
 * on an item approved for merge, which files it at the merge, or when a yes merges without it.
 */
export const partLine = (p: Pick<Part, "n" | "title" | "state">, s: PartsShown): string => {
  const followUp = p.state === "listed" && !s.fix.includes(p.n) && (s.approved || s.merges);
  return `- ${p.state === "dropped" ? t("**{n}** {title} (dropped)", { n: p.n, title: p.title }) : p.state === "fixed" ? t("**{n}** {title} (fixed)", { n: p.n, title: p.title }) : followUp ? t("**{n}** {title} (follow-up)", { n: p.n, title: p.title }) : `**${p.n}** ${p.title}`}`;
};

/** A plan of more lines than this is folded under its heading. */
export const PLAN_OPEN_LINES = 8;

/** Model text in a comment: no mention pings anyone and no HTML is rendered. */
const plain = (s: string): string => s.replace(/(?<![\w`])@(?=[A-Za-z0-9])/g, "").replace(/</g, "&lt;");

/** The plan section: its heading, and the plan folded under it when it is long. */
export function planSection(p: ViewPlan): string {
  const head = t("Plan, revision {rev} (size {size})", { rev: p.rev, size: p.plan.size });
  const lines = planLines(p.plan, { approach: t("Approach"), files: t("Files to change"), tests: t("Tests"), risks: t("Risks and open choices"), size: t("Size") }).slice(0, -1).map(plain);
  if (lines.length <= PLAN_OPEN_LINES) return [`**${head}:**`, ...lines].join("\n");
  return [`<details><summary>${head}</summary>`, "", ...lines, "", "</details>"].join("\n");
}

/** The most characters of an investigation's output or test the status comment shows; the item page shows them whole. */
export const INVESTIGATION_TEXT_MAX = 2000;

/** Model text in a fenced block: the fence is longer than any run of backticks in it, and it is cut at INVESTIGATION_TEXT_MAX. */
function codeBlock(s: string): string {
  const text = s.length > INVESTIGATION_TEXT_MAX ? `${s.slice(0, INVESTIGATION_TEXT_MAX)}\n…` : s;
  const fence = fenceFor(text);
  return `${fence}\n${text}\n${fence}`;
}

/** The verdict of an investigation in words, as its heading says it. */
function verdictText(v: ViewInvestigation["investigation"]["verdict"]): string {
  switch (v) {
    case "confirmed": return t("reproduced");
    case "cannot-reproduce": return t("could not reproduce");
    case "already-fixed": return t("already fixed");
    case "not-a-bug": return t("not a bug");
  }
}

/**
 * The most characters of one model prose text of an investigation the status comment shows, and of all of an investigation's prose
 * together: its fields keep up to 20,000 characters each (src/task/investigate.ts), and the comment has a size limit. The item page
 * shows them whole.
 */
export const INVESTIGATION_PROSE_MAX = 1500;
export const INVESTIGATION_PROSE_TOTAL = 10_000;

/** Model prose in the comment: one line, no mentions or HTML, and no item reference (`#12`), which would link and notify that item. */
const prose = (s: string): string => plain(s.replace(/\s+/g, " ").trim()).replace(/(?<![A-Za-z0-9&/])(?:[\w.-]+\/[\w.-]+)?#(\d+)(?![A-Za-z0-9])/g, "issue $1");
/** Model text as inline code: one line, with no backtick to end the span. */
const inline = (s: string): string => `\`${s.replace(/\s+/g, " ").trim().replace(/`/g, "'")}\``;

/**
 * The investigation section: its heading with the verdict, then, folded, the root cause with its file and line, the reproduction's
 * commands and output, and the failing test. Model prose has no mentions, HTML or item references; code is fenced. Each part is a
 * block of its own, so no line runs on into a list before it.
 */
export function investigationSection(v: ViewInvestigation): string {
  const inv = v.investigation;
  // The prose is cut at INVESTIGATION_PROSE_MAX a text and INVESTIGATION_PROSE_TOTAL in all, in the order the blocks are built; a text
  // with no room left shows as "…".
  let left = INVESTIGATION_PROSE_TOTAL;
  const fit = (s: string): string => {
    const whole = prose(s), room = Math.min(INVESTIGATION_PROSE_MAX, left);
    if (whole.length <= room) { left -= whole.length; return whole; }
    left -= room;
    const cut = whole.slice(0, room);
    return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
  };
  const head = t("Bug investigation: {verdict}", { verdict: verdictText(inv.verdict) });
  const blocks = [
    ...(inv.rootCause ? [[`**${t("Root cause:")}** ${fit(inv.rootCause.text)}`, ...inv.rootCause.locations.map((l) => `- ${inline(`${l.file}:${l.line}`)}${l.evidence ? ` ${fit(l.evidence)}` : ""}`)].join("\n")] : []),
    ...(inv.fix ? [`**${t("Fix direction:")}** ${fit(inv.fix)}`] : []),
    ...(inv.fixedBy ? [`**${t("Fixed by:")}** ${fit(inv.fixedBy)}`] : []),
    ...(inv.reason ? [`**${t("Reason:")}** ${fit(inv.reason)}`] : []),
    ...(inv.tried?.length ? [[`**${t("Tried:")}**`, ...inv.tried.map((s, i) => `${i + 1}. ${fit(s)}`)].join("\n")] : []),
    ...(inv.question ? [`**${t("Question for the reporter:")}** ${fit(inv.question)}`] : []),
    ...inv.reproduction.flatMap((r) => [`**${t("Reproduction:")}** ${inline(r.command)}`, ...(r.output ? [codeBlock(r.output)] : [])]),
    ...(inv.test ? [`**${t("Failing test:")}** ${inline(inv.test.path)}, ${t("run with")} ${inline(inv.test.command)}`, codeBlock(inv.test.content), ...(inv.test.output ? [codeBlock(inv.test.output)] : [])] : []),
  ];
  return [`<details><summary>${head}</summary>`, ...blocks, "</details>"].join("\n\n");
}

/** The most characters of one suggested text the status comment shows, of one part's suggestion, and of all parts' suggestions together. */
export const SUGGESTED_TEXT_MAX = 1000;
export const SUGGESTED_SECTION_MAX = 6000;
export const SUGGESTED_TOTAL_MAX = 20_000;

/** `s` cut at SUGGESTED_TEXT_MAX characters, not inside a surrogate pair. */
function shown(s: string): string {
  if (s.length <= SUGGESTED_TEXT_MAX) return s;
  const cut = s.slice(0, SUGGESTED_TEXT_MAX);
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/**
 * A description change a fix suggested for a part on a PR AutoCraft did not open (Part.suggested), as the view's parts hold it
 * (an applied suggestion, and every one on a merged or closed PR, is gone from them): the new title, and for each edit the
 * wording it replaces on one line and the new wording quoted. Model text, so no mentions, HTML or item references.
 * The comment has a size limit, so each text is cut at SUGGESTED_TEXT_MAX and the edits stop once the section is `max` characters;
 * the rest are counted, not shown.
 */
export function suggestedSection(n: number, s: NonNullable<Part["suggested"]>, max = SUGGESTED_SECTION_MAX): string {
  const lines = [`**${t("Suggested description change (part {n}):", { n })}**`];
  if (s.title) lines.push(`${t("Title:")} ${prose(s.title)}`);
  let size = lines.join("\n").length;
  for (const [i, e] of s.edits.entries()) {
    const quoted = shown(e.new).split(/\r?\n/).map((l) => prose(l));
    const block = ["", `${t("Replace:")} ${shown(prose(e.old))}`, t("With:"), ...(quoted.some(Boolean) ? quoted.map((l) => (l ? `> ${l}` : ">")) : [`> ${t("(nothing)")}`])];
    const text = block.join("\n");
    if (size + text.length + 1 > max) {
      lines.push("", t("Edits not shown here: {count}.", { count: s.edits.length - i }));
      break;
    }
    lines.push(...block);
    size += text.length + 1;
  }
  return lines.join("\n");
}

// The comment names the car, not the minutes left: it is edited when the PR moves to another car, not as CI runs.
function queueLine(q: NonNullable<View["queue"]>): string {
  if (q.car) return t("In car {index} of the landing queue.", { index: q.car.index + (q.car.pr ? ` (#${q.car.pr.number})` : "") });
  if (q.batch !== null) return t("In merge batch {batch}.", { batch: q.batch });
  return q.place <= QUEUE_EXACT ? t("Place {place} in the landing queue.", { place: q.place }) : t("In the landing queue.");
}

/** The downstream consumers the newest full review found the change breaks: "Breaks: app (12 uses), tool (1 use)." */
export function breaksLine(breaks: NonNullable<View["breaks"]>): string {
  const list = breaks.map((b) => (b.uses === 1 ? t("{consumer} (1 use)", { consumer: b.consumer }) : t("{consumer} ({uses} uses)", { consumer: b.consumer, uses: b.uses }))).join(", ");
  return t("Breaks: {list}.", { list });
}

function peopleLine(p: View["people"]): string | null {
  // One clause per person, naming each role they hold in order: "Started and approved by a, held by b."
  const roles: [string, string | null | undefined][] = [
    [t("started"), p.startedBy], [t("approved"), p.approvedBy], [t("held"), p.heldBy], [t("answered"), p.answeredBy],
  ];
  const byLogin = new Map<string, string[]>();
  for (const [role, login] of roles) if (login) byLogin.set(login, [...(byLogin.get(login) ?? []), role]);
  if (!byLogin.size) return null;
  const list = (xs: string[]): string => (xs.length === 1 ? xs[0]! : t("{list} and {last}", { list: xs.slice(0, -1).join(", "), last: xs.at(-1)! }));
  const line = [...byLogin].map(([login, rs]) => t("{roles} by {login}", { roles: list(rs), login })).join(", ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}.`;
}

/**
 * The comment for a view. `slug`: the name the app is mentioned by (no `@`), null when unknown; `base`: the dashboard's
 * address. No logins are mentioned: an edit notifies nobody. `line` is what the comment says except the dashboard link and the commands line, so the comment is edited exactly when that text changes;
 * the commands line goes out with the next edit.
 */
export function statusText(v: View, o: { slug: string | null; base: string | null }): StatusText {
  // The state's public form (View.public): no runner, login, slot, quota or infrastructure detail, no counts and not what ends the
  // wait, which live on the item page, so the comment is not edited at every check that settles. A state whose public form is
  // only its label prints the label once.
  const out: string[] = [v.public === `${v.label}.` ? `**${v.label}.**` : `**${v.label}.** ${v.public}`];
  const people = peopleLine(v.people);
  if (people) out.push(people);
  if (v.queue) out.push(queueLine(v.queue));
  if (v.parts.length) {
    const s = partsShown(v);
    out.push([t("Parts:"), ...v.parts.map((p) => partLine(p, s))].join("\n"));
  }
  if (v.breaks?.length) out.push(breaksLine(v.breaks));
  let suggestedLeft = SUGGESTED_TOTAL_MAX;
  for (const p of v.parts) {
    if (!p.suggested || p.state === "dropped") continue;
    const section = suggestedSection(p.n, p.suggested, Math.min(SUGGESTED_SECTION_MAX, suggestedLeft));
    suggestedLeft = Math.max(0, suggestedLeft - section.length);
    out.push(section);
  }
  if (v.investigation) out.push(investigationSection(v.investigation));
  if (v.plan) out.push(planSection(v.plan));
  // A proposal of a message sent off GitHub quotes that message, which is not public.
  if (v.question && !v.question.offGithub) {
    const q = [`**${t("Question:")}** ${v.question.text}`];
    if (o.slug && v.question.yesRuns.length) q.push(t("Reply `@{slug} yes` to run: {commands}.", { slug: o.slug, commands: v.question.yesLine }));
    else if (o.slug && v.question.carries) q.push(t("Reply `@{slug} yes` to {commands}.", { slug: o.slug, commands: v.question.yesLine }));
    else if (o.slug) q.push(t("Reply to `@{slug}` with what to do.", { slug: o.slug }));
    for (const x of v.question.options) q.push(`- ${x.label}`);
    out.push(q.join("\n"));
  }
  const main = out.join("\n\n");
  const commands = o.slug ? skillsForView(v) : [];
  const last = commands.length ? t("Take actions (reply `@{slug} <command>`): {commands}", { slug: o.slug!, commands: commands.map((c) => `\`${c}\``).join(", ") }) : null;
  const link = o.base ? `\n\n${t("Details for maintainers: {link}", { link: `[${t("this item")}](${o.base}${itemPath(v.item.repo, v.item.number)})` })}` : "";
  return { line: main, body: `${main}${link}${last ? `\n\n${last}` : ""}\n\n${MARKER}` };
}
