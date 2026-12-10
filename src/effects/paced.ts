// An effect GitHub's limit held back (design 5.1 `github` wait: rate limit, write budget): not a failed try. The outbox keeps
// it pending until the limit frees, records the limit in its result, and sends `github-budget` once a held write of that limit
// went through, which re-checks the items whose next step waits on it.
import { WritePacedError } from "../github/write.ts";
import { rateLimited } from "../github/unsent.ts";
import { refs, type PacedEffect } from "../item/contract.ts";
import { RATE_LIMIT_RETRY_MS } from "./contract.ts";


export type PacedResult = { paced: { ref: PacedEffect["ref"]; reason: string } };

/** The limit an error of a send names, with when to try again; null for any other error. */
export function pacedBy(e: unknown, now: number): { ref: PacedEffect["ref"]; until: number; reason: string } | null {
  if (e instanceof WritePacedError) return { ref: refs.budget(e.key), until: now + e.waitMs, reason: e.message };
  const message = e instanceof Error ? e.message : String(e);
  if (rateLimited(message)) return { ref: "rate-limit", until: now + RATE_LIMIT_RETRY_MS, reason: message.slice(0, 300) };
  return null;
}

export function pacedResultOf(result: unknown): PacedResult["paced"] | null {
  const p = (result as Partial<PacedResult> | null)?.paced;
  return p && typeof p.ref === "string" ? p : null;
}
