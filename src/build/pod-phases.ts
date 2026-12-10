// The times of a pod's phases as its status shows them, written once per pod and phase (pod_phases) for the self-evaluation's
// slow-start and slow-build detectors (src/eval/detect.ts). Kubernetes reports no image pull time in the pod status: the gap
// before each container's start (after the sandbox, or the container before it) holds its image pull and mounts.
import type { Db } from "../db/index.ts";
import { savePodPhases, type PodPhaseKind, type PodPhaseRow } from "../data/build/index.ts";
import type { KPod } from "./kube-api.ts";

/** One phase: `created`, `scheduled`, `sandbox` (ready to start containers), `initialized`, `ready`, `container:<name>`, or `seeded` (a workspace's tree is in place). */
export type PodPhase = { phase: string; startedAt: string; endedAt: string | null };

export const CONTAINER_PHASE = "container:";
/** A workspace's seed ended and it became ready for its session (workspace-launch.ts). */
export const SEEDED_PHASE = "seeded";

const CONDITIONS: [type: string, phase: string][] = [["PodScheduled", "scheduled"], ["PodReadyToStartContainers", "sandbox"], ["Initialized", "initialized"], ["Ready", "ready"]];

/** The phases the pod's status has times for: its conditions that are True, then its containers in order (init containers first). */
export function podPhases(pod: KPod): PodPhase[] {
  const out: PodPhase[] = [];
  if (pod.metadata.creationTimestamp) out.push({ phase: "created", startedAt: pod.metadata.creationTimestamp, endedAt: null });
  for (const [type, phase] of CONDITIONS) {
    const c = pod.status?.conditions?.find((x) => x.type === type);
    if (c?.status === "True" && c.lastTransitionTime) out.push({ phase, startedAt: c.lastTransitionTime, endedAt: null });
  }
  for (const s of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    const t = s.state?.terminated, started = t?.startedAt ?? s.state?.running?.startedAt;
    if (started) out.push({ phase: `${CONTAINER_PHASE}${s.name}`, startedAt: started, endedAt: t?.finishedAt ?? null });
  }
  return out;
}

/**
 * Records `phases` of `pod` (a build task's stage pod or a workspace's pod), keyed by the launcher's create time of the pod as well,
 * since a workspace's pod keeps its name across resumes; a phase already recorded keeps its first times. Never throws.
 */
export async function recordPodPhases(db: Db, o: { kind: PodPhaseKind; refId: number; stage?: number | null; pod: string; podCreatedAt: string; phases: PodPhase[] }, log: (l: string) => void): Promise<void> {
  if (!o.phases.length) return;
  const rows: PodPhaseRow[] = o.phases.map((p) => ({ pod: o.pod, pod_created_at: o.podCreatedAt, phase: p.phase.slice(0, 120), kind: o.kind, ref_id: o.refId, stage: o.stage ?? null, started_at: p.startedAt, ended_at: p.endedAt }));
  await savePodPhases(db, rows).catch((e: unknown) => log(`pod phases of ${o.pod} not recorded: ${(e as Error).message}`));
}
