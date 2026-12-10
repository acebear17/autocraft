// The item header's Task Runners marker and the list it opens, for staff: for each queued model task of the item, each Task Runner
// login its route considers, whether it takes the task now, and why not (GET /api/v2/items/:repo/:n `runners`). Plain text
// labels say whether a login takes it, so the list does not rely on colour. The marker counts per task: with one task, its
// takers; with several, whether every task has a Task Runner or how many have none (runnerTasks.ts).
import { useState } from "react";
import { CpuIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemRunnerReason } from "../../../api/v2";
import { Badge } from "../../../ui/atoms/Badge";
import { BadgeButton } from "../../../ui/atoms/BadgeButton";
import { Dialog } from "../../../ui/molecules/Dialog";
import { runnerLabel, runnerTasks, taskTakersLine } from "./runnerTasks";

const PLACE: Record<ItemRunnerReason["place"], () => string> = {
  shared: () => t("Shared"),
  interactive: () => t("Interactive slots"),
  asker: () => t("Who asked"),
  approver: () => t("Approver"),
  starter: () => t("Starter"),
  own: () => t("Own lane"),
};

export function RunnerReasons({ items }: { items: ItemRunnerReason[] | undefined }) {
  const [open, setOpen] = useState(false);
  if (!items?.length) return null;
  const tasks = runnerTasks(items);
  const label = runnerLabel(tasks);
  return (
    <>
      <BadgeButton tone="neutral" icon={<CpuIcon aria-hidden weight="bold" />} aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</BadgeButton>
      <Dialog open={open} onClose={() => setOpen(false)} title={t("Task Runners")} size="lg" flush>
        {tasks.map((task) => (
          <section key={task.task} aria-labelledby={`runner-task-${task.task}`} className="border-b border-line last:border-b-0">
            <h3 id={`runner-task-${task.task}`} className="px-4 pt-3 text-sm font-semibold">{t("{kind} task {id}, waiting since {since}", { kind: task.kind, id: task.task, since: new Date(task.since).toLocaleString() })}</h3>
            <p className="px-4 pt-1 text-sm text-ink/80">{taskTakersLine(task.takers)}</p>
            <ul className="divide-y divide-line">
              {task.reasons.map((r) => (
                <li key={`${r.login}:${r.place}`} className="flex flex-col gap-1 px-4 py-2.5 text-sm">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{r.login}</span>
                    <Badge tone="neutral">{PLACE[r.place]()}</Badge>
                    <Badge tone={r.takes ? "ok" : "warn"}>{r.takes ? t("Takes it now") : t("Does not take it")}</Badge>
                  </span>
                  <span className="break-words text-ink/80">{r.text}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </Dialog>
    </>
  );
}
