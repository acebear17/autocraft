// What the grooming writes on GitHub, only through src/github/write.ts under the repo grant the run took: for a done verdict a
// comment naming the references and the evidence, then a close as completed; for partly one comment listing what is missing.
// Each write is recorded
// on the issue's groom_refs rows as soon as it is made, so a run that stopped between the comment and the close closes without
// commenting again (and the write layer knows the comment by the references it names, so it is not posted twice even when that
// record was lost). A write GitHub keeps refusing is tried again GROOM_MAX_FAILURES times, then left until a new reference.
import { addGroomFailure, isGroomHeld, saveGroomActed, type GroomRef } from "../data/groom/index.ts";
import type { Db } from "../db/index.ts";
import type { Exec } from "../github/git.ts";
import type { GuardedRepo } from "../github/guard.ts";
import { readLive } from "../github/live.ts";
import { closeItem, ghComment, type Writer } from "../github/write.ts";
import type { Querier } from "../mirror.ts";
import { GROOM_MAX_FAILURES } from "./schedule.ts";

/** The audit login of the grooming's writes. */
export const GROOM_ACTOR = "groom";
/** The audit action of its comments. */
export const GROOM_COMMENT = "groom-comment";

export type ActCtx = { db: Db; w: Writer; g: GuardedRepo; q: Querier; exec: Exec; repo: string; branch: string; log: (l: string) => void };
export type ActResult = "closed" | "commented" | "skipped" | "failed";

const oneLine = (e: unknown): string => String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300);

/** A reference as a comment names it: #n for a pull request, the first 12 characters of a commit id (GitHub links both). */
export const refName = (key: string): string => {
  if (key.startsWith("pr:")) return `#${key.slice(3)}`;
  const sha = key.slice(key.indexOf(":") + 1);
  return sha.slice(0, 12);
};

const names = (keys: readonly string[]): string => {
  const n = keys.map(refName);
  return n.length <= 1 ? (n[0] ?? "") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
};
/**
 * The references a comment credits with the work. A change of the Location file (`file:`) is left out: it is only the newest
 * commit that touched the file, which need not be the one that did the work.
 */
const credited = (keys: readonly string[]): string => names(keys.filter((k) => !k.startsWith("file:")));
const evidenceLines = (r: GroomRef): string => r.evidence.map((e) => `- \`${e.path}:${e.line}\`: ${e.change}`).join("\n");

export function doneText(branch: string, keys: readonly string[], r: GroomRef): string {
  const by = credited(keys);
  return `What this issue asks for is on the default branch (\`${branch}\`) now${by && `, through ${by}`}. Closing it as completed.\n\nWhere it shows:\n${evidenceLines(r)}\n\nIf something is still missing, reopen the issue and say what.`;
}

export function partlyText(branch: string, keys: readonly string[], r: GroomRef): string {
  const by = credited(keys);
  const done = by ? `${by} did part of what this issue asks for on the default branch (\`${branch}\`).` : `Part of what this issue asks for is on the default branch (\`${branch}\`) now.`;
  return `${done} Still missing:\n${r.missing.map((m) => `- ${m}`).join("\n")}\n\nDone so far:\n${evidenceLines(r)}`;
}

/** The issue's live node id when it is still open on GitHub, else null (logged). */
async function openNow(x: ActCtx, number: number): Promise<string | null> {
  const live = await readLive(x.q, x.repo, number);
  if (!live || live.type !== "Issue") { x.log(`  #${number}: GitHub returned no such issue; nothing written`); return null; }
  if (live.state !== "OPEN") { x.log(`  #${number}: no longer open on GitHub; nothing written`); return null; }
  return live.id;
}

/** Whether the item core works on the issue or a person parked it now: the set the run read at its start can be out of date by a write. */
async function held(x: ActCtx, number: number): Promise<boolean> {
  if (!await isGroomHeld(x.db, x.repo, number)) return false;
  x.log(`  #${number}: the item core has taken it up; nothing more written`);
  return true;
}

/**
 * Writes what the verdict of the issue's latest check asks for. `rows`: the issue's references that check judged (same verdict),
 * with what was written for them so far; `keys`: every reference the comment names.
 */
export async function actOnVerdict(x: ActCtx, number: number, rows: readonly GroomRef[], keys: readonly string[]): Promise<ActResult> {
  const first = rows[0];
  if (!first || (first.verdict !== "done" && first.verdict !== "partly")) return "skipped";
  const rowKeys = rows.map((r) => r.key);
  const commented = rows.some((r) => r.acted === "commented" || r.acted === "closed");
  if (rows.every((r) => r.acted === "closed") || (first.verdict === "partly" && commented)) return "skipped";
  // Writes that failed GROOM_MAX_FAILURES times in a row wait for a new reference (its check starts the count again).
  if (rows.some((r) => r.failures >= GROOM_MAX_FAILURES)) return "skipped";
  try {
    const id = await openNow(x, number);
    if (!id) return "skipped";
    if (await held(x, number)) return "skipped";
    if (!commented) {
      const text = first.verdict === "done" ? doneText(x.branch, keys, first) : partlyText(x.branch, keys, first);
      const r = await ghComment(x.w, x.g, x.exec, GROOM_COMMENT, { repo: x.repo, number, pr: false }, { by: "model", kind: "comment", model: first.model }, text, { groom: rowKeys.join(" "), verdict: first.verdict });
      if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
      await saveGroomActed(x.db, x.repo, number, rowKeys, "commented", r.stdout.match(/https:\/\/github\.com\/\S+/)?.[0] ?? null);
      x.log(`  #${number}: commented (${first.verdict})`);
      if (first.verdict === "partly") return "commented";
    }
    // The item core may have taken the issue up while the comment was written.
    if (await held(x, number)) return "skipped";
    await closeItem(x.w, x.g, x.q, { repo: x.repo, number, id, pr: false }, { groom: rowKeys.join(" ") }, "COMPLETED");
    await saveGroomActed(x.db, x.repo, number, rowKeys, "closed");
    x.log(`  #${number}: closed as completed`);
    return "closed";
  } catch (e) {
    x.log(`  #${number}: ${first.verdict === "done" ? "comment and close" : "comment"} failed: ${oneLine(e)}${rows.every((r) => r.failures + 1 >= GROOM_MAX_FAILURES) ? "; not tried again until a new reference" : ""}`);
    await addGroomFailure(x.db, x.repo, number, rowKeys).catch((err: unknown) => x.log(`  #${number}: the failure was not recorded: ${oneLine(err)}`));
    return "failed";
  }
}
