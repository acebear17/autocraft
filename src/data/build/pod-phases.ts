// Pod phase times (`pod_phases`): one row per pod and phase, written once (src/build/pod-phases.ts).
import type { Db } from "../../db/index.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

/** build: a build task's stage pod (ref_id the task); workspace: a workspace's pod (ref_id the workspace). */
export type PodPhaseKind = "build" | "workspace";
export type PodPhaseRow = { pod: string; pod_created_at: string; phase: string; kind: PodPhaseKind; ref_id: number; stage: number | null; started_at: string; ended_at: string | null };

/** Inserts the rows; a phase of a pod already there keeps its first times. 1 statement per 500 rows. */
export async function savePodPhases(db: Db, rows: readonly PodPhaseRow[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  // Inserts that keep a stored phase: a row write.
  const parts = kx.batches([...rows]);
  await retryRows(db, () => atomically(db, parts.length, async () => {
    for (const part of parts) await q.run(q.k.insertInto("main.pod_phases").values(part).onConflict((oc) => oc.columns(["pod", "pod_created_at", "phase"]).doNothing()));
  }));
}

/** The phases of the pods of `kind` that belong to `refIds`, oldest first. 1 statement per chunk of ids. */
export async function loadPodPhases(db: Db, kind: PodPhaseKind, refIds: readonly number[]): Promise<PodPhaseRow[]> {
  if (!refIds.length) return [];
  const q = queryDb(db);
  const out: PodPhaseRow[] = [];
  for (const part of kx.chunks([...new Set(refIds)])) {
    const rows = await q.all(q.k.selectFrom("pod_phases").select(["pod", "pod_created_at", "phase", "kind", "ref_id", "stage", "started_at", "ended_at"]).where("kind", "=", kind).where(kx.inList(db, "ref_id", part, "bigint")));
    for (const r of rows) out.push({ pod: r.pod, pod_created_at: r.pod_created_at, phase: r.phase, kind, ref_id: Number(r.ref_id), stage: r.stage === null ? null : Number(r.stage), started_at: r.started_at, ended_at: r.ended_at });
  }
  return out.sort((a, b) => a.started_at.localeCompare(b.started_at) || a.pod.localeCompare(b.pod));
}
