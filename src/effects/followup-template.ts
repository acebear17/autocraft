// The issue the postmerge-file step opens for a defect. Fixed layout; the variable parts are the PR number, the finding's
// own text (untrusted model output, cleaned) and the model name (shown in the note line). No Node imports: the Prompts page lists the template.
import { cleanLine, outsideCode } from "../task/review/post-format.ts";
import { dropMarkup, scrubMarkdown, settle } from "../task/review/public-text.ts";

/** The label of every follow-up issue AutoCraft files, by which grooming and the comparison of new follow-ups find them. */
export const FOLLOWUP_LABEL = { name: "autocraft-followup", color: "c5def5", description: "Follow-up work AutoCraft found in a pull request" };

export const ISSUE_TITLE_MAX = 120;
/** Well above the 20,000 characters a finding's detail keeps, and under GitHub's 65,536 for an issue body with its note line and marker. */
export const ISSUE_BODY_MAX = 30_000;

// {found} is empty, or, for a security or data-loss finding of a post-merge review, ", which merged: its post-merge review found a security problem" (or "data loss").
export const ISSUE_TEMPLATE = "_AI-generated issue ({model}). Not a maintainer decision._\n\nFollow-up to #{number}{found}.\n\n{body}\n\nLocation: `{file}:{line}` (only when the finding names a file)";

/** The post-merge finding classes a follow-up names in its title and first line, so maintainers see them in the item queue. */
export type NamedClass = "security" | "data-loss";
export const isNamedClass = (c: string | undefined): c is NamedClass => c === "security" || c === "data-loss";
const CLASS_PREFIX: Record<NamedClass, string> = { security: "Security: ", "data-loss": "Data loss: " };
/** What the post-merge review found, as the follow-up's text says it. */
export const CLASS_FOUND: Record<NamedClass, string> = { security: "a security problem", "data-loss": "data loss" };

/** `title` without a class prefix, so a classed finding and the same text unclassed read as one finding. */
export const classless = (title: string): string => {
  for (const prefix of Object.values(CLASS_PREFIX)) if (title.toLowerCase().startsWith(prefix.toLowerCase())) return title.slice(prefix.length);
  return title;
};
/** `title` as filed under each class prefix, and as it is. */
export const classVariants = (title: string): string[] => [title, ...Object.keys(CLASS_PREFIX).map((c) => classTitle(c as NamedClass, title))];

/** `title` with the class's prefix (unless it starts with it already), cut to `max`. */
export function classTitle(cls: NamedClass, title: string, max = ISSUE_TITLE_MAX): string {
  const prefix = CLASS_PREFIX[cls];
  return cleanLine(title.toLowerCase().startsWith(prefix.toLowerCase()) ? title : `${prefix}${title}`, max);
}

/**
 * Public text outside code: no raw HTML, no URLs, Markdown links reduced to their text, and no issue
 * references (`owner/repo#n`, `#n`, `GH-n`), which would link or notify other threads. A reference reads "issue n".
 */
function cleanOutsideCode(t: string): string {
  return t
    .replace(/(^|\n)[ \t>]*\[[^\]]*\]:[^\n]*/g, "$1")
    .replace(/!?\[([^[\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/!?\[([^[\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .replace(/<?(?<![A-Za-z0-9])(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*>?/gi, "")
    .replace(/(?<![A-Za-z0-9])GH-(\d+)(?![A-Za-z0-9])/gi, "issue $1")
    .replace(/(\b(?:issues?|pull requests?|PRs?)\s+)?(?<![A-Za-z0-9/])(?:[\w.-]+\/[\w.-]+)?#(\d+)(?![A-Za-z0-9])/gi, (_m, pre: string | undefined, n: string) => (pre ? `${pre}${n}` : `issue ${n}`));
}

// Mentions go everywhere, code included (scrubMarkdown, dropMarkup): a mention pings once the text is edited or quoted.
const cleanBody = (s: string): string => scrubMarkdown(s, cleanOutsideCode).trim();

/** Untrusted model text for a public issue or comment: cleanBody (no mentions, URLs, raw HTML or issue references). */
export const issueText = cleanBody;

export function issueTitle(title: string): string {
  return cleanLine(settle(title, (t) => dropMarkup(outsideCode(t, cleanOutsideCode))), ISSUE_TITLE_MAX);
}

/** Why a title or body must not be filed: it names the product or the pipeline's account. Null when it is fine. */
export function refusal(texts: string[], login: string): string | null {
  const all = texts.join("\n");
  if (/autocraft/i.test(all)) return "the text names the product";
  if (login && new RegExp(`(?<![\\w-])${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(all)) return "the text names the pipeline's account";
  return null;
}

/** The file and line of a follow-up body's Location line (issueBody), or null when it has none. */
export function locationOf(body: string): { file: string; line: number | null } | null {
  const m = /^Location: `([^`\n]+?)(?::(\d+))?`[ \t]*$/m.exec(body);
  return m ? { file: m[1]!, line: m[2] ? Number(m[2]) : null } : null;
}

/**
 * `from`: the pull request as named in another repo's issue (`owner/repo#n`); `#n` in the item's own repo. `found`: the class
 * of the post-merge finding it follows up, named in the first line.
 */
export function issueBody(o: { number: number; body: string; file: string | null; line: number | null; from?: string; found?: NamedClass }): string {
  const where = o.file ? `\n\nLocation: \`${o.file.replace(/`/g, "")}${o.line ? `:${o.line}` : ""}\`` : "";
  // A body over the limit is cut before the Location line goes on (grooming and the comparison of new follow-ups read that line),
  // and says so.
  const room = Math.max(0, ISSUE_BODY_MAX - where.length), cleaned = cleanBody(o.body);
  const text = `${cleaned.length > room ? `${cleaned.slice(0, room)}\n\n[The rest of the text is cut here: it is over ${ISSUE_BODY_MAX} characters.]` : cleaned}${where}`;
  const found = o.found ? `, which merged: its post-merge review found ${CLASS_FOUND[o.found]}` : "";
  return `Follow-up to ${o.from ?? `#${o.number}`}${found}.\n\n${text}\n`;
}
