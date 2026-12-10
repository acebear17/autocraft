// The diff of a workspace's change, read out of the workspace by an own call. A session's diff is untrusted data:
// src/task/workspace.ts readChange commits it in AutoCraft's clone, and the gate (src/task/gate.ts) checks that commit.
import type { Db } from "../db/index.ts";
import type { KubeApi } from "../build/kube-api.ts";
import { describeHeader, execInWorkspace, execWs, getWorkspace } from "../build/workspaces.ts";
import { diffScript, MAX_CHECKPOINT_BYTES } from "../build/workspace-launch.ts";

/** Renames show as a deletion and an addition, so every path is checked; colour and prefixes are pinned against the workspace's git config. */
const DIFF_FLAGS = "--no-renames --no-color --src-prefix=a/ --dst-prefix=b/";
const DIFF_NAME = "implement";

/**
 * The workspace's diff against its base commit, read by an own call (it does not count as a session tool call): every
 * change of the working tree, untracked files included (`git add -A -N` on a copy of the index), at most MAX_CHECKPOINT_BYTES.
 * `infra`: the workspace is not ready, or the exec connection failed (ExecResult.transport), so the tree said nothing.
 */
/** A failure with `change` is a problem of the tree's change itself (too large, not text), not of the workspace or its transport. */
export async function workspaceDiff(db: Db, api: KubeApi, workspaceId: number, now: () => number = Date.now, purpose = "implement"): Promise<{ ok: true; diff: string; base: string } | { ok: false; reason: string; infra?: true; change?: true }> {
  const w = await getWorkspace(db, workspaceId);
  if (!w || w.state !== "ready") return { ok: false, reason: `workspace ${workspaceId} is not ready`, infra: true };
  if (!w.base_commit) return { ok: false, reason: `workspace ${workspaceId} has no base commit` };
  const r = await execWs(db, api, workspaceId, ["run", "300", "--", "sh", "-c", diffScript(DIFF_NAME, DIFF_FLAGS), DIFF_NAME, w.base_commit],
    { tool: "checkpoint", args: { purpose }, timeoutMs: 310_000 }, now);
  if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
    const last = r.output.trim().split("\n").pop()?.slice(0, 200);
    return { ok: false, reason: `the diff failed (${r.error ?? describeHeader(r.header)})${last ? `: ${last}` : ""}`, ...(r.transport && { infra: true as const }) };
  }
  const raw = await execInWorkspace(db, api, workspaceId, ["head", "-c", String(MAX_CHECKPOINT_BYTES + 1), `/work/.ws/${DIFF_NAME}.diff`], { maxOut: MAX_CHECKPOINT_BYTES + 1, timeoutMs: 120_000 });
  if (raw.exitCode !== 0) return { ok: false, reason: `the diff could not be read (${raw.error ?? `exit ${raw.exitCode}`})`, ...(raw.transport && { infra: true as const }) };
  if (raw.stdout.length > MAX_CHECKPOINT_BYTES) return { ok: false, reason: `the diff is over ${MAX_CHECKPOINT_BYTES / 1024 ** 2} MiB`, change: true };
  try {
    return { ok: true, diff: new TextDecoder("utf-8", { fatal: true }).decode(raw.stdout), base: w.base_commit };
  } catch {
    return { ok: false, reason: "the diff is not UTF-8 text", change: true };
  }
}
