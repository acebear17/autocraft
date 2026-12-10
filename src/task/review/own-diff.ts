// The PR's own change as the lines it adds and removes, without the context lines and line numbers that a merge of the base branch moves.
import { createHash } from "node:crypto";

/** Per file: the header lines that say more than the text (mode, rename, binary) and each hunk's added and removed lines. */
type Parsed = Map<string, string[]>;

const META = /^(new file mode|deleted file mode|old mode|new mode|rename from|rename to|Binary files|GIT binary patch)/;

function parse(diff: string): Parsed {
  const out: Parsed = new Map();
  let hunks: string[] | null = null, cur: string[] | null = null;
  const flush = () => { if (cur?.length && hunks) hunks.push(cur.join("\n")); cur = null; };
  for (const line of diff.split("\n")) {
    const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (m) { flush(); hunks = []; out.set(m[1]!, hunks); continue; }
    if (!hunks) continue;
    if (line.startsWith("@@")) { flush(); cur = []; continue; }
    if (!cur) { if (META.test(line)) hunks.push(`# ${line}`); continue; }
    if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("\\")) cur.push(line);
  }
  flush();
  return out;
}

/** A file's header lines, sorted, and its added and removed lines in order, whatever hunks the diff split them into. */
const fileOf = (hunks: string[]): { meta: string; lines: string[] } => ({
  meta: hunks.filter((x) => x.startsWith("# ")).sort().join("\n"),
  lines: hunks.filter((x) => !x.startsWith("# ")).flatMap((x) => x.split("\n")),
});

/**
 * A hash of what the diff adds and removes, equal for two diffs whose changes are the same lines in the same order whatever the surrounding
 * context: a merge of the base that changes lines near the PR's moves line numbers and splits or joins hunks.
 */
function ownDiffKey(diff: string): string {
  const h = createHash("sha256");
  for (const [path, hunks] of [...parse(diff)].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const f = fileOf(hunks);
    h.update(`${path}\0${f.meta}\0${f.lines.join("\n")}\0\0`);
  }
  return h.digest("hex");
}

/** True when the diff touches a binary file, whose content the added and removed lines do not show. */
const hasBinary = (diff: string): boolean => /^(Binary files |GIT binary patch)/m.test(diff);

/** Two diffs of one PR make the same change: the same added and removed lines, and no binary file whose content they cannot show. */
export const sameOwnDiff = (before: string, after: string): boolean => !hasBinary(before) && !hasBinary(after) && ownDiffKey(before) === ownDiffKey(after);

/**
 * What the PR's diff changed from `before` to `after`, as diff text: the hunks of `after` that are not in `before` (with their file headers, which also
 * shows a mode or rename change), then a section of the PR's earlier hunks that `after` no longer has. Empty when nothing changed.
 */
export function changedHunks(before: string, after: string, touched: readonly string[] = []): string {
  const all = new Set(touched);
  const was = parse(before), now = parse(after);
  // One block per path, so a path's header appears once and its dropped hunks sit inside its own block.
  const blocks = new Map<string, string[]>();
  let file: string | null = null, header: string[] = [], hunk: string[] = [];
  const body = (h: string[]) => h.filter((l) => l.startsWith("+") || l.startsWith("-")).join("\n");
  const block = (path: string, head: string[]) => { let b = blocks.get(path); if (!b) blocks.set(path, (b = [...head])); return b; };
  const endHunk = () => {
    if (file && hunk.length && (all.has(file) || !(was.get(file) ?? []).includes(body(hunk)))) block(file, header).push(...hunk);
    hunk = [];
  };
  const endFile = () => {
    endHunk();
    if (!file) return;
    const metaOf = (m: string[]) => m.filter((h) => h.startsWith("# ")).sort().join("\n");
    if (all.has(file) || metaOf(was.get(file) ?? []) !== metaOf(now.get(file) ?? [])) block(file, header);
  };
  for (const line of after.split("\n")) {
    const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (m) { endFile(); file = m[1]!; header = [line]; continue; }
    if (!file) continue;
    if (line.startsWith("@@")) { endHunk(); hunk = [line]; continue; }
    if (hunk.length) hunk.push(line);
    else header.push(line);
  }
  endFile();
  // The PR's earlier hunks that `after` no longer has; every line is marked so none reads as an addition.
  for (const [path, hunks] of was) {
    const kept = new Set(now.get(path) ?? []);
    const lost = hunks.filter((h) => !h.startsWith("# ") && !kept.has(h));
    if (lost.length) block(path, [`diff --git a/${path} b/${path}`]).push(...lost.flatMap((h) => ["@@ PR change no longer in the diff @@", ...h.split("\n").map((l) => `(gone) ${l}`)]));
  }
  const out = [...blocks.values()].flat();
  return out.length ? `${out.join("\n")}\n` : "";
}
