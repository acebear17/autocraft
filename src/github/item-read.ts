// A read of one item from GitHub that a command in a comment waits for, made at once by the runner's command loop instead of
// queued behind the webhook drain's re-reads (src/github/commands.ts drainCommands). It reads and writes the item as the drain
// does (src/github/webhooks.ts drainSyncRequests): one ONE_QUERY read, written by writeItemNodes, keeping the rate reserve.
import { dropSyncRequestsReadBy } from "../data/mirror/index.ts";
import { isFenced } from "../db/fence.ts";
import type { Db } from "../db/index.ts";
import { ONE_QUERY, writeItemNodes, type Querier } from "../mirror.ts";
import { ownerOf } from "../owners.ts";

const iso = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, "Z");

/** `read`: the item was read and written; `low`: no read was sent, the rate is below the reserve; `failed`: the read or write failed. */
export type ItemReadNow = "read" | "low" | "failed";

/**
 * Reads `ref` from GitHub now and writes it to the mirror, its core rows applied before it returns (so a command on it finds them),
 * and drops its re-read requests queued before the read. Nothing is sent while `client.remaining` is below `o.reserve`. A failure
 * is logged and returned; a fenced write is rethrown.
 */
export async function readItemNow(db: Db, client: Querier, ref: { repo: string; number: number }, o: { reserve: number; log?: (l: string) => void }): Promise<ItemReadNow> {
  if (client.remaining !== null && client.remaining < o.reserve) return "low";
  const readAt = new Date();
  try {
    const data = await client.query(ONE_QUERY, { owner: ownerOf(ref.repo), name: ref.repo, number: ref.number });
    const written = await writeItemNodes(db, [{ repo: ref.repo, n: data.repository?.issueOrPullRequest, readAt }]);
    if (!written.length) {
      o.log?.(`command read ${ref.repo}#${ref.number}: GitHub returned no item to write (missing, transferred or of another owner)`);
      return "failed";
    }
    await dropSyncRequestsReadBy(db, [ref], iso(readAt));
    return "read";
  } catch (e) {
    if (isFenced(e)) throw e;
    o.log?.(`command read ${ref.repo}#${ref.number}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    return "failed";
  }
}
