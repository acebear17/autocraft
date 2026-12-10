// The grooming's confirm step around the model call: the input (the issue text and every reference with its diff, cut to a
// size limit) and the check that each evidence place of a reply exists in the checkout of the default branch.
import { readFile, realpath } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import type { GroomIssue } from "../data/groom/index.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";
import { slugOf } from "../owners.ts";
import type { GhRead, Reference } from "./candidates.ts";
import { GROOM_BODY_CHARS, GROOM_DIFF_CHARS, type GroomInput, type GroomInputRef, type GroomReply } from "./prompt.ts";

/** A reference with what the prompt shows of it. */
export type ShownRef = Reference & { title: string };

/** The diff a reference landed, or why it could not be read. */
export type DiffOf = (repo: string, ref: Reference) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;

/** The diff of a merged pull request (base to head, src/task/review/diff.ts ghDiff) or of one commit. */
export function ghDiffOf(gh: GhRead, prDiff: (repo: string, n: number) => Promise<{ ok: true; text: string } | { ok: false; error: string }>): DiffOf {
  return async (repo, ref) => {
    if (ref.pr !== undefined) return await prDiff(repo, ref.pr);
    const r = await gh(["api", "-H", "Accept: application/vnd.github.diff", `repos/${slugOf(repo)}/commits/${ref.sha}`]);
    return r.code === 0 ? { ok: true, text: r.out } : { ok: false, error: r.err.trim().slice(0, 300) || `exit code ${r.code}` };
  };
}

/**
 * The input of one check: the issue and its references, each diff cut at an equal share of GROOM_DIFF_CHARS. `unavailable`: the
 * references whose diff could not be read: the caller makes no call on that input.
 */
export async function confirmInput(repo: string, issue: GroomIssue, refs: readonly ShownRef[], diffOf: DiffOf): Promise<{ input: GroomInput; unavailable: string[] }> {
  const unavailable: string[] = [];
  const share = Math.floor(GROOM_DIFF_CHARS / Math.max(1, refs.length));
  const references: GroomInputRef[] = [];
  for (const r of refs) {
    let diff: string;
    try {
      const d = await diffOf(repo, r);
      diff = d.ok ? (d.text.length > share ? `${d.text.slice(0, share)}\n[diff cut]` : d.text) : `[diff unavailable: ${d.error}]`;
      if (!d.ok) unavailable.push(r.pr !== undefined ? `#${r.pr}` : r.sha!.slice(0, 12));
    } catch (e) {
      unavailable.push(r.pr !== undefined ? `#${r.pr}` : r.sha!.slice(0, 12));
      diff = `[diff unavailable: ${String((e as Error).message ?? e).slice(0, 300)}]`;
    }
    references.push({ ref: r.pr !== undefined ? `#${r.pr}` : r.sha!, kind: r.pr !== undefined ? "pull request" : r.location !== undefined ? "change of the Location file" : "commit", title: r.title, landed: r.at, diff });
  }
  const body = withoutBotBlocks(issue.body);
  return {
    input: {
      ref: `${repo}#${issue.number}`,
      issue: { title: issue.title, body: body.length > GROOM_BODY_CHARS ? `${body.slice(0, GROOM_BODY_CHARS)}\n[cut]` : body, opened: issue.createdAt },
      references,
    },
    unavailable,
  };
}

/**
 * Whether every evidence place of `reply` exists in the checkout at `dir`: a file inside it that has that line. A not-done reply
 * has none and holds.
 */
export async function evidenceHolds(dir: string, reply: GroomReply): Promise<boolean> {
  let root: string;
  try { root = await realpath(dir); } catch { return false; }
  const lines = new Map<string, number | null>();
  for (const e of reply.evidence) {
    if (!lines.has(e.path)) {
      let count: number | null = null;
      try {
        const file = await realpath(join(root, e.path));
        const rel = relative(root, file);
        if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
          const text = await readFile(file, "utf8");
          count = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        }
      } catch { count = null; }
      lines.set(e.path, count);
    }
    const n = lines.get(e.path);
    if (n === null || n === undefined || e.line > n) return false;
  }
  return true;
}
