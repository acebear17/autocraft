// The item core's re-checks for pods (design 5.1, waits `pod` and `infra` on the workspace layer): an environment whose
// health check stopped failing, or that an operator changed, lets workspace and build pods start again for every repo
// (environments are not per repo); a workspace that gets ready ends the infra waits of its repo's tasks on the workspace and
// pod layers; a workspace that leaves its slot lets the next waiting one start; an environment whose
// health check starts failing re-runs the items with queued tasks, so their hold names the failing layer.
import type { Db } from "../db/index.ts";
import { refs, type RecheckEvent, type RecheckKey } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import { loadTrackedRepos, readConfig, SETTINGS } from "../data/control/index.ts";
import { queuedTasks } from "../data/task/index.ts";

const note = (what: string, e: unknown): void => {
  // The sweep re-runs every waiting item: a lost re-check is a delay.
  console.error(`core: ${what} not sent: ${e instanceof Error ? e.message : String(e)}`);
};

export async function podsReady(db: Db): Promise<void> {
  try {
    const at = new Date().toISOString();
    const events = [...(await loadTrackedRepos(db)).keys()].map((repo): RecheckEvent => ({
      kind: "pod-ready", repo, pool: "workspace", at,
      keys: [{ kind: "pod", ref: refs.pool("workspace", repo) }, { kind: "pod", ref: refs.pool("build", repo) }, { kind: "infra", ref: "workspace" }, { kind: "infra", ref: "pod" }],
    }));
    if (events.length) await emit(db, ...events);
  } catch (e) {
    note("pod re-check", e);
  }
}

/**
 * A workspace of `repo` got ready: workspaces work there again, so the items of the repo whose tasks wait `infra` on the
 * workspace or pod layer try again (src/item/next.ts readySince, at least INFRA_READY_MIN_MS after their failure), and those
 * waiting for a workspace pod of the repo are re-run. The infra keys name no repo: items of other repos re-run and keep waiting.
 */
export async function workspaceReady(db: Db, repo: string): Promise<void> {
  try {
    await emit(db, {
      kind: "pod-ready", repo, pool: "workspace", at: new Date().toISOString(),
      keys: [{ kind: "pod", ref: refs.pool("workspace", repo) }, { kind: "infra", ref: "workspace" }, { kind: "infra", ref: "pod" }],
    });
  } catch (e) {
    note("workspace ready re-check", e);
  }
}

/**
 * The image reference of toolchains `toolchains` changed in a build environment: the items of the tracked repos on one of them
 * (repoToolchains) that wait because their toolchain image lacked packages (`paused` `packages:<repo>`) are re-run, so their task
 * runs once more on the new image. The item sweep covers a repo whose held build ran on another toolchain than its own.
 */
export async function toolchainImageChanged(db: Db, toolchains: readonly string[]): Promise<void> {
  if (!toolchains.length) return;
  try {
    // Loaded when used: the toolchain choice reads the environments, whose writes send this.
    const { repoToolchains } = await import("./toolchain-choice.ts");
    const choices = await repoToolchains(db, [...(await loadTrackedRepos(db)).keys()]);
    const at = new Date().toISOString();
    const events = [...choices].flatMap(([repo, c]): RecheckEvent[] => (toolchains.includes(c.toolchain)
      ? [{ kind: "toolchain-image-changed", repo, toolchain: c.toolchain, at, keys: [{ kind: "paused", ref: refs.packages(repo) }] }]
      : []));
    if (events.length) await emit(db, ...events);
  } catch (e) {
    note("toolchain image re-check", e);
  }
}

/** A workspace left its slot (parked, ended or failed): the items waiting for a workspace pod of a tracked repo are re-run. */
export async function workspaceFreed(db: Db): Promise<void> {
  try {
    const keys = [...(await loadTrackedRepos(db)).keys()].map((repo): RecheckKey => ({ kind: "pod", ref: refs.pool("workspace", repo) }));
    if (keys.length) await emit(db, { kind: "capacity-freed", at: new Date().toISOString(), keys });
  } catch (e) {
    note("workspace capacity re-check", e);
  }
}

/**
 * An environment's health check started failing: every item with a queued task is re-run, so its hold moves to the pod or
 * infra wait. Those rows wait on a runner or show their task as working, which no pod or infra key reaches. Nothing while
 * the core is off.
 */
export async function podsFailing(db: Db): Promise<void> {
  try {
    if (!(await readConfig(db, [SETTINGS.coreV2.name])).coreV2) return;
    const items = new Map((await queuedTasks(db)).map((t) => [`${t.item.repo}#${t.item.number}`, t.item]));
    if (!items.size) return;
    // Loaded when used, as the event intake loads it: a static import would make the launcher load the whole core.
    const { recheckItem } = await import("../item/reduce.ts");
    const at = new Date().toISOString();
    for (const item of items.values()) {
      try {
        await recheckItem(db, item, at, "recheck", { event: "health-changed" });
      } catch (e) {
        note(`health re-check of ${item.repo}#${item.number}`, e);
      }
    }
  } catch (e) {
    note("health re-check", e);
  }
}
