// Why each Task Runner does or does not take an item's queued model tasks, as the item page and the agent's get_item show it to
// staff: one entry per task and login, with the answer in one line (src/runner/core-route.ts runnerReasons and reasonText).
import type { Db } from "../../../db/index.ts";
import type { ItemKey } from "../../../item/contract.ts";
import { reasonText } from "../../../runner/core-route.ts";
import { taskRunnerReasons } from "../../../runner/why-queued.ts";
import type { ItemRunnerReason } from "./shapes.ts";

/** Each login's answer for each queued model task of the item, oldest task first; empty with none queued. Names logins: staff only. */
export async function itemRunnerReasons(db: Db, item: ItemKey): Promise<ItemRunnerReason[]> {
  return (await taskRunnerReasons(db, item)).flatMap((x) => x.reasons.map((r) => ({
    task: x.taskId, kind: x.kind, since: x.since, login: r.login, place: r.place, takes: r.takes, why: r.why, text: reasonText(r),
  })));
}
