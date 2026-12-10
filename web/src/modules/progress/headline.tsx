// The top of Stats: PRs merged, PRs reviewed, issues implemented and the backlog change over 7 or 30 days, and the merges per
// day by AutoCraft and by others. Spend is in the cost section below.
import { useState } from "react";
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { HeadlineResponse } from "../../api/v2";
import { num } from "../../lib/format";
import { Pending } from "../../ui/atoms/Pending";
import { Block } from "../../ui/molecules/Block";
import { Segmented } from "../../ui/molecules/Segmented";
import { Stat } from "../../ui/molecules/Stat";
import { cn } from "../../ui/cn";
import { Columns, Legend, type Column } from "./charts";

type Period = "7" | "30";
const OURS = { fill: "var(--st-c1)", cls: "bg-c1" };
const OTHERS = { fill: "rgb(var(--st-fg-rgb) / 0.35)", cls: "bg-ink/35" };

const signed = (n: number) => (n > 0 ? `+${num(n)}` : n < 0 ? `−${num(-n)}` : "0");

export function Headline() {
  const [period, setPeriod] = useState<Period>("7");
  const days = Number(period) as 7 | 30;
  const { data: h, error, loading } = useQuery(`v2:stats-headline:${period}`, (a) => a.v2.statsHeadline(days));
  return (
    <Block title={t("Last {n} days", { n: days })} className="mt-4">
      <Segmented<Period> label={t("Period")} value={period} onChange={setPeriod} options={[{ value: "7", label: t("{n} days", { n: 7 }) }, { value: "30", label: t("{n} days", { n: 30 }) }]} />
      {!h ? <Pending error={error} /> : (
        <div className={cn("mt-4 space-y-4", loading && "opacity-70")}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={t("PRs merged")} value={num(h.merged)} sub={t("{n} by AutoCraft", { n: num(h.mergedOurs) })} />
            <Stat label={t("PRs reviewed")} value={num(h.reviewed)} />
            <Stat label={t("Issues implemented")} value={num(h.implemented)} />
            <Stat label={t("Backlog change")} value={signed(h.backlogChange)} sub={t("{n} open now", { n: num(h.backlog) })} />
          </div>
          <MergedPerDay h={h} />
        </div>
      )}
    </Block>
  );
}

function MergedPerDay({ h }: { h: HeadlineResponse }) {
  const cols: Column[] = h.perDay.map((d) => ({
    key: d.day, tick: d.day.slice(5),
    parts: [{ key: "ours", value: d.ours, fill: OURS.fill }, { key: "others", value: d.others, fill: OTHERS.fill }],
    readout: t("{day} · {n} merged · {ours} by AutoCraft", { day: d.day, n: num(d.ours + d.others), ours: num(d.ours) }),
  }));
  return (
    <section aria-labelledby="merged-day-h">
      <h3 id="merged-day-h" className="mb-2 text-sm font-semibold">{t("Merged per day")}</h3>
      <Columns cols={cols} counts axis={(v) => num(v)} ariaLabel={t("PRs merged per UTC day over the last {n} days, total {total}", { n: h.days, total: num(h.merged) })} />
      <div className="mt-3">
        <Legend items={[{ label: t("By AutoCraft"), cls: OURS.cls, value: h.mergedOurs }, { label: t("By others"), cls: OTHERS.cls, value: h.merged - h.mergedOurs }]} />
      </div>
      <table className="sr-only">
        <caption>{t("Merged per day")}</caption>
        <tbody>{h.perDay.map((d) => <tr key={d.day}><th scope="row">{d.day}</th><td>{t("{n} by AutoCraft", { n: num(d.ours) })}</td><td>{t("{n} by others", { n: num(d.others) })}</td></tr>)}</tbody>
      </table>
    </section>
  );
}
