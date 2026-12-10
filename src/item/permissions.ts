// What a change of the app's permissions on an owner's repositories ends (an installation webhook, src/github/webhooks.ts):
// fork-run approvals GitHub refused, items waiting on GitHub, and pushes GitHub refused for the identity's permissions. Each
// is tried again; GitHub's answer then decides, so a change that granted nothing asks again with the same reason.
import type { Db } from "../db/index.ts";
import { itemId, type ItemEvent, type ItemKey, type RecheckKey } from "./contract.ts";
import { emit } from "./events.ts";
import { itemsInStates, loadItemRows, openQuestionsOf } from "../data/item/index.ts";
import { runsOf } from "../data/task/index.ts";
import { retireRefusedApprovals } from "../data/effects/index.ts";
import { PERMISSION_REFUSALS } from "../github/push-error.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";

const refusedForPermission = (detail: string): boolean => PERMISSION_REFUSALS.some((r) => detail.startsWith(r.slice(0, 60)));

/**
 * The asking items whose question came from a push GitHub refused for the identity's permissions: a failed-twice question
 * whose try's last gate refusal was `push-refused`, or a `cannot-push` question, which a `push-denied` refusal asks at once.
 */
async function refusedPushAsks(db: Db, items: readonly ItemKey[]): Promise<ItemKey[]> {
  const out: ItemKey[] = [];
  const questions = await openQuestionsOf(db, items);
  for (const item of items) {
    const q = questions.get(itemId(item));
    if (!q) continue;
    const c = q.cause;
    const found = c.kind === "failed-twice" ? { taskId: c.taskId, code: "push-refused" }
      : c.kind === "cannot" && c.rule === "cannot-push" && c.taskId !== undefined ? { taskId: c.taskId, code: "push-denied" } : null;
    if (!found) continue;
    const last = (await runsOf(db, found.taskId)).at(-1);
    const refused = (last?.gate ?? []).at(-1)?.result;
    if (refused && !refused.pass && refused.problems.some((p) => p.code === found.code && refusedForPermission(p.detail))) out.push(item);
  }
  return out;
}

/**
 * For `repos` (the owner's tracked repositories): the refused fork-run approvals may be sent again, items waiting on GitHub
 * are re-checked (`permissions-changed`), and each question of a push refused for permissions gets `permissions-granted`,
 * which withdraws it and resets the tries so the task runs again. Nothing while the item core is off (core_v2). Returns how
 * many items it sent events for.
 */
export async function onPermissionsChanged(db: Db, owner: string, repos: readonly string[], at: string): Promise<number> {
  if (!repos.length || !(await readConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  await retireRefusedApprovals(db, repos, at);
  const waiting: ItemKey[] = [], asking: ItemKey[] = [];
  for (const repo of repos) {
    waiting.push(...(await itemsInStates(db, ["waiting"], { repo })));
    asking.push(...(await itemsInStates(db, ["asking"], { repo })));
  }
  const rows = await loadItemRows(db, waiting);
  const keys: RecheckKey[] = [];
  for (const r of rows.values()) if (r.wait?.kind === "github") keys.push({ kind: "github", ref: r.wait.ref });
  if (keys.length) await emit(db, { kind: "permissions-changed", owner, at, keys });
  const pushes = await refusedPushAsks(db, asking);
  if (pushes.length) await emit(db, ...pushes.map((item): ItemEvent => ({ item, at, key: `permissions:${owner}:${at}`, kind: "permissions-granted", owner })));
  return keys.length + pushes.length;
}
