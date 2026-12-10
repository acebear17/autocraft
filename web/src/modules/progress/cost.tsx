// The Stats page's spend of model calls (operators and maintainers) and, folded under Details, the model calls per step.
import { useState } from "react";
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { CostResponse, RatesResponse, SpendTotals } from "../../api/v2";
import { num } from "../../lib/format";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Pending } from "../../ui/atoms/Pending";
import { Th } from "../../ui/atoms/Th";
import { Block } from "../../ui/molecules/Block";
import { compact } from "../../ui/molecules/BarList";
import { DisclosurePanel } from "../../ui/molecules/DisclosurePanel";
import { Segmented } from "../../ui/molecules/Segmented";
import { Stat } from "../../ui/molecules/Stat";
import { Tabs } from "../../ui/molecules/Tabs";
import { cn } from "../../ui/cn";
import { Columns, Legend, type Column } from "./charts";

const usd = (v: number) => (v > 0 && v < 0.01 ? "<$0.01" : `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const axisUsd = (v: number) => (v >= 1000 ? `$${compact(v)}` : v >= 10 || v === 0 ? `$${Math.round(v)}` : `$${v.toFixed(v < 1 ? 2 : 1)}`);
const tokens = (s: SpendTotals) => s.input + s.output + s.cacheRead + s.cacheWrite;
const calls = (n: number) => (n === 1 ? t("1 call") : t("{n} calls", { n: num(n) }));
const items = (n: number) => (n === 1 ? t("1 item") : t("{n} items", { n: num(n) }));
/** A spend cell: never $0.00 for calls that reported no cost. */
const spendText = (s: SpendTotals) => (s.usd === 0 && s.unpriced > 0 ? t("not reported") : usd(s.usd));

/** Series colours for the four steps or models with the most spend; the rest share one neutral. */
const SERIES = [
  { fill: "var(--st-c1)", cls: "bg-c1" },
  { fill: "var(--st-c2)", cls: "bg-c2" },
  { fill: "var(--st-c3)", cls: "bg-c3" },
  { fill: "var(--st-c4)", cls: "bg-c4" },
];
const OTHER = { fill: "rgb(var(--st-fg-rgb) / 0.35)", cls: "bg-ink/35" };

const PERIODS = [7, 30, 90] as const;
type Period = `${(typeof PERIODS)[number]}`;

export function CostBlock() {
  const [period, setPeriod] = useState<Period>("7");
  const { data: c, error, loading } = useQuery(`v2:stats-cost:${period}`, (a) => a.v2.statsCost(Number(period)));
  return (
    <Block title={t("Inference cost")} className="mt-4">
      <Segmented<Period> label={t("Period")} value={period} onChange={setPeriod} options={PERIODS.map((d) => ({ value: `${d}` as Period, label: t("{n} days", { n: d }) }))} />
      {!c ? <Pending error={error} /> : (
        <div className={cn("mt-4 space-y-4", loading && "opacity-70")}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            <Stat label={t("Spend")} value={usd(c.total.usd)} sub={c.total.unpriced > 0 ? t("{n} without cost", { n: num(c.total.unpriced) }) : undefined} />
            <Stat label={t("Calls")} value={num(c.total.calls)} sub={c.total.calls ? t("{usd} per call", { usd: usd(c.total.usd / c.total.calls) }) : undefined} />
            <Stat label={t("Tokens")} value={compact(tokens(c.total))} sub={t("{i} in · {o} out", { i: compact(c.total.input), o: compact(c.total.output) })} />
          </div>
          <SpendPerDay c={c} />
          {c.steps.length > 0 && (
            <div className="grid gap-x-6 gap-y-4 md:grid-cols-2">
              <StepCostPerCall c={c} />
              <StepTokens c={c} />
            </div>
          )}
        </div>
      )}
      {c && <SpendBy c={c} />}
    </Block>
  );
}

type Split = "step" | "model";

/** Spend per UTC day, stacked by step or by model: the four with the most spend in the period get a colour each, the rest share one. */
function SpendPerDay({ c }: { c: CostResponse }) {
  const [by, setBy] = useState<Split>("step");
  const totals = by === "step" ? c.steps.map((s) => ({ key: s.step, label: s.title, usd: s.usd })) : c.models.map((m) => ({ key: m.model, label: m.model, usd: m.usd }));
  const shares = (d: CostResponse["perDay"][number]) => (by === "step" ? d.steps.map((x) => ({ key: x.step, usd: x.usd })) : d.models.map((x) => ({ key: x.model, usd: x.usd })));
  const top = totals.filter((s) => s.usd > 0).slice(0, SERIES.length);
  const topKeys = top.map((s) => s.key);
  const otherUsd = totals.filter((s) => !topKeys.includes(s.key)).reduce((a, s) => a + s.usd, 0);
  const otherLabel = by === "step" ? t("Other steps") : t("Other models");
  const days = c.perDay.map((d) => {
    const sh = shares(d);
    return { d, parts: top.map((s) => sh.find((x) => x.key === s.key)?.usd ?? 0), rest: sh.filter((x) => !topKeys.includes(x.key)).reduce((a, x) => a + x.usd, 0) };
  });
  const cols: Column[] = days.map(({ d, parts, rest }) => ({
    key: d.day, tick: d.day.slice(5), parts: [...top.map((s, i) => ({ key: s.key, value: parts[i]!, fill: SERIES[i]!.fill })), { key: "other", value: rest, fill: OTHER.fill }],
    readout: `${d.day} · ${usd(d.usd)} · ${calls(d.calls)}`,
  }));
  const legend = [...top.map((s, i) => ({ label: `${s.label} ${usd(s.usd)}`, cls: SERIES[i]!.cls })), ...(otherUsd > 0 ? [{ label: `${otherLabel} ${usd(otherUsd)}`, cls: OTHER.cls }] : [])];
  const heading = by === "step" ? t("Spend per day, by step") : t("Spend per day, by model");
  return (
    <section aria-labelledby="spend-day-h">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 id="spend-day-h" className="text-sm font-semibold">{heading}</h3>
        <Segmented<Split> label={t("Split spend by")} value={by} onChange={setBy} className="ml-auto" options={[{ value: "step", label: t("By step") }, { value: "model", label: t("By model") }]} />
      </div>
      <Columns cols={cols} ariaLabel={by === "step" ? t("Spend per UTC day by step over the last {n} days, total {usd}", { n: c.days, usd: usd(c.total.usd) }) : t("Spend per UTC day by model over the last {n} days, total {usd}", { n: c.days, usd: usd(c.total.usd) })} axis={axisUsd} />
      {legend.length > 0 && <div className="mt-3"><Legend items={legend} /></div>}
      <table className="sr-only">
        <caption>{heading}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Day")}</th>
            <th scope="col">{t("Spend")}</th>
            <th scope="col">{t("Calls")}</th>
            {top.map((s) => <th key={s.key} scope="col">{s.label}</th>)}
            {otherUsd > 0 && <th scope="col">{otherLabel}</th>}
          </tr>
        </thead>
        <tbody>
          {days.map(({ d, parts, rest }) => (
            <tr key={d.day}>
              <th scope="row">{d.day}</th>
              <td>{usd(d.usd)}</td>
              <td>{calls(d.calls)}</td>
              {parts.map((v, i) => <td key={top[i]!.key}>{usd(v)}</td>)}
              {otherUsd > 0 && <td>{usd(rest)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Reported spend per call that reported a cost; null when none of the step's calls did. */
const perPricedCall = (s: SpendTotals) => (s.calls > s.unpriced ? s.usd / (s.calls - s.unpriced) : null);

/**
 * Horizontal bars, one row per entry (or a group of bars per entry), on one scale from zero to the largest value. Drawn for sight only:
 * each caller puts the same numbers in a table for screen readers.
 */
function HBars({ rows }: { rows: { key: string; label: string; bars: { key: string; value: number | null; text: string; cls: string }[] }[] }) {
  const top = Math.max(0, ...rows.flatMap((r) => r.bars.map((b) => b.value ?? 0)));
  return (
    <div className="num text-sm" aria-hidden>
      {rows.map((r) => (
        <div key={r.key} className="flex items-center gap-2 py-1">
          <div className="w-32 shrink-0 truncate text-ink/80 max-md:w-24" title={r.label}>{r.label}</div>
          <div className="min-w-0 flex-1 space-y-0.5">
            {r.bars.map((b) => (
              <div key={b.key} className="flex items-center gap-2">
                <div className={cn("relative min-w-0 flex-1", r.bars.length > 1 ? "h-2.5" : "h-5")}>
                  {b.value !== null && <div className={cn("h-full rounded-sm", b.cls)} style={{ width: `${top > 0 ? Math.max(b.value > 0 ? 0.5 : 0, (b.value / top) * 100) : 0}%` }} />}
                </div>
                <div className={cn("w-20 shrink-0 whitespace-nowrap text-right text-xs", b.value === null && "text-ink/55")}>{b.text}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Spend per call by step over the period, most first; a step whose calls reported no cost says so instead of $0. */
function StepCostPerCall({ c }: { c: CostResponse }) {
  const rows = c.steps.map((s) => ({ s, v: perPricedCall(s) })).sort((a, b) => (b.v ?? -1) - (a.v ?? -1));
  const text = (v: number | null) => (v === null ? t("not reported") : usd(v));
  return (
    <section aria-labelledby="cost-call-h" className="min-w-0">
      <h3 id="cost-call-h" className="mb-2 text-sm font-semibold">{t("Cost per call, by step")}</h3>
      <HBars rows={rows.map(({ s, v }) => ({ key: s.step, label: s.title, bars: [{ key: "usd", value: v, text: text(v), cls: SERIES[0]!.cls }] }))} />
      <table className="sr-only">
        <caption>{t("Cost per call, by step")}</caption>
        <thead><tr><th scope="col">{t("Step")}</th><th scope="col">{t("Cost per call")}</th><th scope="col">{t("Calls")}</th></tr></thead>
        <tbody>{rows.map(({ s, v }) => <tr key={s.step}><th scope="row">{s.title}</th><td>{text(v)}</td><td>{s.unpriced > 0 ? `${calls(s.calls)} · ${t("{n} without cost", { n: num(s.unpriced) })}` : calls(s.calls)}</td></tr>)}</tbody>
      </table>
    </section>
  );
}

/** Input and output tokens by step over the period, on one scale. */
function StepTokens({ c }: { c: CostResponse }) {
  const IN = SERIES[0]!;
  const OUT = SERIES[1]!;
  return (
    <section aria-labelledby="tokens-step-h" className="min-w-0">
      <h3 id="tokens-step-h" className="mb-2 text-sm font-semibold">{t("Tokens in and out, by step")}</h3>
      <HBars rows={c.steps.map((s) => ({ key: s.step, label: s.title, bars: [{ key: "in", value: s.input, text: compact(s.input), cls: IN.cls }, { key: "out", value: s.output, text: compact(s.output), cls: OUT.cls }] }))} />
      <div className="mt-2"><Legend items={[{ label: t("Input"), cls: IN.cls }, { label: t("Output"), cls: OUT.cls }]} /></div>
      <table className="sr-only">
        <caption>{t("Tokens in and out, by step")}</caption>
        <thead><tr><th scope="col">{t("Step")}</th><th scope="col">{t("Input")}</th><th scope="col">{t("Output")}</th></tr></thead>
        <tbody>{c.steps.map((s) => <tr key={s.step}><th scope="row">{s.title}</th><td>{num(s.input)}</td><td>{num(s.output)}</td></tr>)}</tbody>
      </table>
    </section>
  );
}

type Group = "model" | "step" | "repo";

function SpendBy({ c }: { c: CostResponse }) {
  const [group, setGroup] = useState<Group>("model");
  const rows = group === "model" ? c.models.map((m) => ({ key: m.model, name: m.model, s: m }))
    : group === "step" ? c.steps.map((s) => ({ key: s.step, name: s.title, s }))
    : c.repos.map((r) => ({ key: r.repo ?? "", name: r.repo ?? t("No repo"), s: r }));
  const head = { model: t("Model"), step: t("Step"), repo: t("Repo") }[group];
  return (
    <section className="mt-4">
      <Tabs<Group> idBase="spend" label={t("Spend by")} value={group} onChange={setGroup} options={[{ value: "model", label: t("By model") }, { value: "step", label: t("By step") }, { value: "repo", label: t("By repo") }]} />
      <div role="tabpanel" id={`spend-panel-${group}`} aria-labelledby={`spend-tab-${group}`} className="overflow-x-auto">
        {rows.length === 0 ? <p className="py-4 text-sm text-ink/60">{t("No model calls in this period.")}</p> : (
          <table className="num w-full border-collapse text-sm">
            <thead className="text-xs">
              <tr className="border-b border-line">
                <Th>{head}</Th>
                <Th right>{t("Calls")}</Th>
                <Th right className="max-md:hidden">{t("Input")}</Th>
                <Th right className="max-md:hidden">{t("Output")}</Th>
                <Th right className="max-md:hidden">{t("Cache read")}</Th>
                <Th right className="max-md:hidden">{t("Cache write")}</Th>
                <Th right>{t("Spend")}</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, name, s }) => (
                <tr key={key} className="border-b border-line last:border-0">
                  <th scope="row" className="px-3 py-1.5 text-left font-medium [overflow-wrap:anywhere]" title={name}>{name}</th>
                  <td className="px-3 py-1.5 text-right">{num(s.calls)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.input)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.output)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.cacheRead)}</td>
                  <td className="px-3 py-1.5 text-right max-md:hidden">{num(s.cacheWrite)}</td>
                  <td className={cn("whitespace-nowrap px-3 py-1.5 text-right", s.usd === 0 && s.unpriced > 0 && "text-xs text-ink/55")}>{spendText(s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** Stats details, folded: the model calls per step. Read only while open. */
export function StatsDetails() {
  const [open, setOpen] = useState(false);
  return (
    <DisclosurePanel title={t("Details")} className="mt-4" open={open} onOpenChange={setOpen}>
      {open && <CallRates />}
    </DisclosurePanel>
  );
}

type Win = "24h" | "7d";

function CallRates() {
  const [win, setWin] = useState<Win>("24h");
  const { data: r, error, loading } = useQuery(`v2:stats-rates:${win}`, (a) => a.v2.statsRates(win));
  const hourly = win === "24h";
  return (
    <section aria-labelledby="calls-h" className="p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 id="calls-h" className="text-sm font-semibold">{hourly ? t("Model calls per hour") : t("Model calls per day")}</h3>
        <Segmented<Win> label={t("Window")} value={win} onChange={setWin} className="ml-auto" options={[{ value: "24h", label: t("Last 24 hours") }, { value: "7d", label: t("Last 7 days") }]} />
      </div>
      <ErrorLine error={r ? error?.message : undefined} className="mt-2" />
      {!r ? <Pending error={error} /> : r.stages.length === 0 ? <p className="mt-3 text-sm text-ink/60">{t("No model calls in this window.")}</p> : (
        <div className={cn("mt-3", loading && "opacity-70")}>
          <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
            {r.stages.map((s) => <StepCalls key={s.step} s={s} hourly={hourly} />)}
          </div>
          <RatesTable r={r} />
        </div>
      )}
    </section>
  );
}

const sumOf = (s: RatesResponse["stages"][number], k: "runs" | "items" | "failed") => s.buckets.reduce((a, b) => a + b[k], 0);

function StepCalls({ s, hourly }: { s: RatesResponse["stages"][number]; hourly: boolean }) {
  const tick = (iso: string) => (hourly ? `${new Date(iso).getHours().toString().padStart(2, "0")}:00` : new Date(iso).toLocaleDateString("en", { weekday: "short" }));
  const cols: Column[] = s.buckets.map((b) => ({
    key: b.t, tick: tick(b.t), mark: b.failed > 0, parts: [{ key: "calls", value: b.runs, fill: "var(--st-c1)" }],
    readout: `${tick(b.t)} · ${calls(b.runs)} · ${items(b.items)}${b.failed ? ` · ${t("{n} failed", { n: b.failed })}` : ""}`,
  }));
  const failed = sumOf(s, "failed");
  return (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3">
        <h4 className="text-sm font-medium">{s.title}</h4>
        <span className="num text-xs text-ink/55">
          {calls(sumOf(s, "runs"))} · {items(sumOf(s, "items"))}
          {failed > 0 && <span className="text-bad"> · {t("{n} failed", { n: failed })}</span>}
        </span>
      </div>
      <Columns cols={cols} height={110} counts axis={(v) => compact(v)} ariaLabel={t("{step}: model calls per {unit}", { step: s.title, unit: hourly ? t("hour") : t("day") })} />
    </div>
  );
}

/** The same numbers as text. */
function RatesTable({ r }: { r: RatesResponse }) {
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="num w-full text-sm">
        <thead className="text-xs">
          <tr className="border-b border-line">
            <Th>{t("Step")}</Th>
            <Th right>{t("Calls")}</Th>
            <Th right>{t("Items")}</Th>
            <Th right>{t("Failed")}</Th>
          </tr>
        </thead>
        <tbody>
          {r.stages.map((s) => (
            <tr key={s.step} className="border-b border-line last:border-0">
              <th scope="row" className="px-3 py-1.5 text-left font-medium">{s.title}</th>
              <td className="px-3 py-1.5 text-right">{num(sumOf(s, "runs"))}</td>
              <td className="px-3 py-1.5 text-right">{num(sumOf(s, "items"))}</td>
              <td className={cn("px-3 py-1.5 text-right", sumOf(s, "failed") > 0 && "text-bad")}>{num(sumOf(s, "failed"))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
