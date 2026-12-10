// withdraw(): a person takes back their command, answer or message on an item before a Task Runner took the work it asked
// for. The item's reducer cancels the queued tasks and drops the requests waiting on the row, then plans the item again; work
// that already runs stays (steering a running task is not this). The sender withdraws, or an operator. Every surface calls this.
import type { Db } from "../db/index.ts";
import { eventApplied, loadItemRow, saidByOf } from "../data/item/index.ts";
import { liveTasks } from "../data/task/index.ts";
import { askedBy } from "../task/contract.ts";
import { t } from "../i18n/index.ts";
import type { ItemKey, Via } from "../item/contract.ts";
import { reduceItem } from "../item/reduce.ts";

export type WithdrawResult = { ok: true; line: string } | { ok: false; code: "not-found" | "not-yours" | "not-applicable"; line: string };

const ref = (k: ItemKey): string => `${k.repo}#${k.number}`;

export async function withdraw(db: Db, o: { item: ItemKey; said: string; login: string; operator: boolean; via: Via; at?: string }): Promise<WithdrawResult> {
  const said = o.said.startsWith("read:") ? o.said.slice("read:".length) : o.said;
  const sent = await saidByOf(db, o.item, said);
  if (!sent) return { ok: false, code: "not-found", line: t("{ref} has no message of that key.", { ref: ref(o.item) }) };
  if (!o.operator && sent.by.login.toLowerCase() !== o.login.toLowerCase()) {
    return { ok: false, code: "not-yours", line: t("Only {login} or an operator can withdraw this message.", { login: sent.by.login }) };
  }
  const key = `withdraw:${said}`;
  if (await eventApplied(db, o.item, key)) return { ok: false, code: "not-applicable", line: t("This message was withdrawn already.") };
  if (sent.kind === "message" && !(await eventApplied(db, o.item, `reply:${said}`))) {
    return { ok: false, code: "not-applicable", line: t("AutoCraft is still reading this message. Withdraw it once the reading says what runs.") };
  }
  // What the reducer would refuse, in the sender's words; it still decides, since a Task Runner may take the work meanwhile.
  const [live, row] = await Promise.all([liveTasks(db, o.item), loadItemRow(db, o.item)]);
  const mine = live.filter((x) => askedBy(x.trigger, said));
  if (!mine.some((x) => x.state === "queued") && !(row?.requests ?? []).some((x) => askedBy(x.trigger, said))) {
    return { ok: false, code: "not-applicable", line: mine.length
      ? t("A Task Runner already runs the work of this message, so it cannot be withdrawn.")
      : t("Nothing of this message waits for a Task Runner.") };
  }
  const at = o.at ?? new Date().toISOString();
  const r = await reduceItem(db, { item: o.item, at, key, kind: "withdraw", by: { login: o.login, at, via: o.via }, said, from: sent.by.login });
  if (await eventApplied(db, o.item, key)) return { ok: true, line: r.line ?? t("Withdrawn.") };
  return { ok: false, code: "not-applicable", line: r.line ?? t("Nothing was withdrawn.") };
}
