// The first line of every text AutoCraft posts to GitHub. src/github/write.ts adds it, so no post can skip it.
// No Node imports: the Prompts page lists templates that show the line.
import { modelLabel } from "../task/review/post-format.ts";

/**
 * Who stands behind the post.
 * - `model`: a model wrote the text on its own; `kind` names the post ("review", "comment", "issue", "pull request").
 * - `operator`: a model wrote or proposed the text and an operator chose to post it.
 * - `fixed`: template text, no model, posted on the pipeline's own initiative.
 * - `fixed-operator`: template text posted on an operator's choice.
 */
export type Note =
  | { by: "model"; kind: string; model: string | null | undefined }
  | { by: "operator"; model: string | null | undefined }
  | { by: "fixed" }
  | { by: "fixed-operator" };

// A post never says "unknown model": without a recorded model the name is left out.
const named = (model: string | null | undefined): string => (model?.trim() ? ` (${modelLabel(model)})` : "");

export function noteLine(n: Note): string {
  switch (n.by) {
    case "model": return `_AI-generated ${n.kind}${named(n.model)}. Not a maintainer decision._`;
    case "operator": return `_AI-generated reply${named(n.model)}_`;
    case "fixed": return "_Automated message. Not a maintainer decision._";
    case "fixed-operator": return "_Automated reply_";
  }
}

/** The text as posted: the note line, a blank line, then `text`. */
export const withNote = (n: Note, text: string): string => `${noteLine(n)}\n\n${text}`;

/** GitHub's limit on the characters of one comment body. */
export const GITHUB_COMMENT_MAX = 65_536;
/**
 * Room each piece keeps for what posting adds: the note line, the effect's marker, an `@author ` mention and the fence a split
 * inside a code block closes and reopens. Credential scrubbing is not in it: callers scrub the body before they split it
 * (src/runner/scrub.ts), so no credential is cut in two and a piece is not made longer after it is cut.
 */
const POSTED_ROOM = 1_000;

/** A fenced code block an open line started: the line that reopens it in the next piece, and the fence that closes it. */
type Fence = { open: string; mark: string };
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The code block open after `line`, given the one open before it. */
function fenceAfter(line: string, fence: Fence | null): Fence | null {
  const m = FENCE_LINE.exec(line);
  if (!m) return fence;
  const mark = m[1]!, info = m[2]!;
  if (!fence) return mark[0] === "`" && info.includes("`") ? null : { open: line.length <= 100 ? line : mark, mark };
  return mark[0] === fence.mark[0] && mark.length >= fence.mark.length && !info.trim() ? null : fence;
}

/**
 * `body` as the comments it is posted in, each at most `max` characters, so the note and the marker still fit within GitHub's
 * limit. A body that fits is one piece. Otherwise it is split at line boundaries; a single line longer than a piece is split at
 * its last space before the limit (that space dropped), else at the limit, never inside a surrogate pair. A split inside a fenced
 * code block closes the fence at the end of the piece and reopens it at the start of the next, so every piece renders on its own.
 * No text is dropped or cut; only a piece of blank lines alone is left out.
 */
export function commentPieces(body: string, max = GITHUB_COMMENT_MAX - POSTED_ROOM): string[] {
  if (body.length <= max) return [body];
  const pieces: string[] = [];
  const keep = (s: string): void => { if (s.trim()) pieces.push(s); };
  let cur: string[] = [], size = 0, base = 0, fence: Fence | null = null;
  const room = (f: Fence | null): number => max - (f ? 1 + f.mark.length : 0);
  const used = (extra: number): number => (cur.length ? size + 1 + extra : extra);
  const push = (s: string): void => { size = used(s.length); cur.push(s); };
  // Ends the piece, closing a fence left open, and starts the next one, reopening it. `last`: no piece follows.
  const end = (last = false): void => {
    if (cur.length > base) keep(fence && !last ? `${cur.join("\n")}\n${fence.mark}` : cur.join("\n"));
    else if (!last && cur.length === base) return;
    cur = [];
    size = 0;
    base = 0;
    if (fence && !last) { push(fence.open); base = 1; }
  };
  for (const line of body.split("\n")) {
    const next = fenceAfter(line, fence);
    if (cur.length && used(line.length) <= room(next)) {
      push(line);
      fence = next;
      continue;
    }
    end();
    let rest = line;
    while (rest.length > room(fence) - (cur.length ? size + 1 : 0)) {
      const at = Math.max(1, room(fence) - (cur.length ? size + 1 : 0));
      const space = rest.lastIndexOf(" ", at);
      if (space > 0) {
        push(rest.slice(0, space));
        rest = rest.slice(space + 1);
      } else {
        const high = rest.charCodeAt(at - 1);
        const cut = high >= 0xd800 && high <= 0xdbff && at > 1 ? at - 1 : at;
        push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      end();
    }
    push(rest);
    fence = next;
  }
  end(true);
  return pieces;
}
