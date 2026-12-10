// The car row reads and writes the train's CI side needs beyond src/data/merge/train.ts: the batch row as stored, and its build
// columns. The rows live in the merge module (src/data/merge).
import { getBatch as loadBatch, updateBatches } from "../data/merge/index.ts";
import type { BatchPatch, BatchView } from "../data/merge/types.ts";
import type { Db } from "../db/index.ts";

/** Builds a car's tip task may take, counting every try, before the car fails as a failure with no culprit. */
export const MAX_BUILD_TRIES = 3;

export async function getBatch(db: Db, id: number): Promise<BatchView> {
  return (await loadBatch(db, id))!;
}

export async function updateBatch(db: Db, repo: string, id: number, at: string, set: BatchPatch): Promise<void> {
  await updateBatches(db, repo, [{ id, at, set }]);
}
