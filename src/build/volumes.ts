// Volume provisioning, as the build and workspace launchers see it: a claim that waits on the cluster's volume provisioner,
// and an outage of that provisioner (a stall). A pod that waits on its volume waits for the cluster's storage layer: it uses
// no attempt and is not given up; while a stall stands the environment's health fails with a fixed text, and the
// `build-volumes` health check names it (src/health-checks.ts). Pure.
import type { KPod, KPvc } from "./kube-api.ts";

/** A claim that has waited on the provisioner this long makes a stall. */
export const VOLUME_STALL_MS = 10 * 60_000;

/** Set by the PV controller once it hands a claim to an external provisioner; the beta name on older clusters. */
const PROVISIONER_ANNOTATIONS = ["volume.kubernetes.io/storage-provisioner", "volume.beta.kubernetes.io/storage-provisioner"] as const;

/** Claims of an environment waiting on the volume provisioner: the oldest since `since` (its creation), `claims` of them in all. */
export type VolumeStall = { provisioner: string; claims: number; since: string; namespace: string };

/** The provisioner a Pending claim waits on (its `ExternalProvisioning` wait), or null for a bound, deleting or unhanded claim. */
export function provisioningClaim(pvc: KPvc): string | null {
  if (pvc.metadata.deletionTimestamp || pvc.status?.phase !== "Pending") return null;
  const a = pvc.metadata.annotations ?? {};
  for (const k of PROVISIONER_ANNOTATIONS) if (a[k]) return a[k];
  return null;
}

/**
 * The stall among `pvcs`, or null: once a claim has waited on the provisioner for over VOLUME_STALL_MS, every claim waiting on
 * that claim's provisioner, the oldest first.
 */
export function volumeStall(pvcs: readonly KPvc[], nowMs: number, namespace: string): VolumeStall | null {
  const waiting = pvcs.flatMap((p) => {
    const provisioner = provisioningClaim(p);
    const at = Date.parse(p.metadata.creationTimestamp ?? "");
    return provisioner && !Number.isNaN(at) ? [{ provisioner, at }] : [];
  }).sort((a, b) => a.at - b.at);
  const oldest = waiting[0];
  if (!oldest || nowMs - oldest.at <= VOLUME_STALL_MS) return null;
  const claims = waiting.filter((w) => w.provisioner === oldest.provisioner).length;
  return { provisioner: oldest.provisioner, claims, since: new Date(oldest.at).toISOString(), namespace };
}

/**
 * Whether a pod that has not started waits on its volume: its claim waits on the provisioner, or the scheduler could not bind
 * its volumes (`running PreBind plugin "VolumeBinding": binding volumes: …`).
 */
export function waitsOnVolume(pod: KPod, pvc: KPvc | undefined): boolean {
  if (pod.status?.phase !== "Pending") return false;
  const statuses = [...(pod.status.initContainerStatuses ?? []), ...(pod.status.containerStatuses ?? [])];
  if (statuses.some((s) => s.state?.running || s.state?.terminated)) return false;
  if (pvc && provisioningClaim(pvc)) return true;
  const sched = pod.status.conditions?.find((c) => c.type === "PodScheduled");
  return sched?.status === "False" && /VolumeBinding|binding volumes/.test(sched.message ?? "");
}

/** The environment's health text while a stall stands; the same each pass, so the health's `since` holds. */
export const volumeWaitText = (provisioner: string): string => `Waiting for build volumes: the volume provisioner ${provisioner} is not creating volumes`;
