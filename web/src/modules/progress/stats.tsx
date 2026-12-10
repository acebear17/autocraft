// The Stats page: the headline of the last 7 or 30 days, the item numbers (open items by label, what AutoCraft carried to done,
// closes per hour, each repo), the work of the last 7 days from tasks, the inference cost, and the model calls per step folded
// under Details. Everyone reads it; costs are staff only.
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import { Pending } from "../../ui/atoms/Pending";
import { costText, num } from "../../lib/format";
import { useUser } from "../../shell/UserContext";
import { CostBlock, StatsDetails } from "./cost";
import { Overview } from "./views";

function TasksBlock() {
  const { data: s, error } = useQuery("v2:stats", (a) => a.v2.stats());
  if (!s) return <Pending error={error} />;
  const heads = [t("Task"), t("Ended"), t("Pushed"), t("Replied"), t("Nothing to do"), t("Needs decision"), t("Failed"), t("Cancelled"), t("Lost tries")];
  return (
    <section aria-labelledby="work-h" className="mt-4 min-w-0 overflow-hidden rounded-md border border-line">
      <div className="flex h-10 items-center gap-2 border-b border-line px-4">
        <h2 id="work-h" className="text-sm font-semibold">{t("Work of the last {n} days", { n: s.days })}</h2>
        <span className="ml-auto text-xs text-ink/50">
          {t("{q} queued, {r} running", { q: s.queued, r: s.running })}{s.cost !== null ? ` · ${costText(s.cost, s.costUnreported)}` : ""}
        </span>
      </div>
      {s.kinds.length === 0 ? <p className="p-4 text-sm text-ink/60">{t("No tasks yet.")}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead className="bg-ink/[0.03] text-xs text-ink/55">
              <tr className="border-b border-line">
                {heads.map((h, i) => <th key={h} scope="col" className={i === 0 ? "px-3 py-2 text-left font-medium" : "px-3 py-2 text-right font-medium"}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {s.kinds.map((k) => (
                <tr key={k.kind} className="border-b border-line last:border-0">
                  <th scope="row" className="px-3 py-1.5 text-left font-medium">{k.kind}</th>
                  {[k.done, k.pushed, k.replied, k.nothing, k.needsDecision, k.failed, k.cancelled, k.infraFailures].map((n, i) => <td key={i} className="num px-3 py-1.5 text-right">{num(n)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function StatsView() {
  const staff = useUser().role !== "viewer";
  return (
    <Overview>
      <TasksBlock />
      {staff && <CostBlock />}
      <StatsDetails />
    </Overview>
  );
}
