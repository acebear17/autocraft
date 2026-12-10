// What becomes of the pull requests of an integration batch that closes, for its closing comment.
import { repoInScope } from "../core/scope.ts";
import { loadRepoScopes } from "../data/control/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { TERMINAL_STATES } from "../item/contract.ts";
import type { Db } from "../db/index.ts";

const refOf = (repo: string, number: number): string => `${repo}#${number}`;

/** What becomes of pull requests whose batch closes, as a sentence of its closing comment: in a repo whose Pipeline is off only started ones go on. `others`: the batch had more. */
export async function afterBatch(db: Db, repo: string, numbers: readonly number[], others: boolean): Promise<string> {
  if (!numbers.length) return "";
  const rebuilt = `${others ? "The other pull requests" : "The pull requests"} are rebuilt in a new batch.`;
  const [scopes, rows] = await db.together(() => Promise.all([loadRepoScopes(db, [repo]), loadItemRows(db, numbers.map((number) => ({ repo, number })))]));
  // A PR someone started holds a goal in the item core until it is merged or closed.
  const started = (n: number): boolean => { const r = rows.get(refOf(repo, n)); return !!r?.goal && !TERMINAL_STATES.includes(r.state); };
  const idle = repoInScope(scopes.get(repo), "builds") ? [] : numbers.filter((n) => !started(n));
  if (!idle.length) return ` ${rebuilt}`;
  const wait = `Automatic work is off for the repo, so ${idle.map((n) => `#${n}`).join(", ")} ${idle.length === 1 ? "waits until someone starts it" : "wait until someone starts them"} or automatic work is on again`;
  return ` ${wait}${idle.length < numbers.length ? "; the others are rebuilt in a new batch" : ""}.`;
}
