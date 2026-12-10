// Hand-drawn SVG/HTML charts in the ArtCraft idiom: hairline axes, square
// marks, mono labels. Colours come from the --st-c* slots (validated for
// colour-vision separation on both theme surfaces).
import { useLayoutEffect, useRef, useState } from "react";
import type { Done, Funnel } from "../../api/types";
import { cn } from "../../ui/cn";
import { clock, num, pct } from "../../lib/format";

/** The labels of an open item, as the item page names them. */
export const OUTCOMES: { key: keyof Funnel; label: string; cls: string }[] = [
  { key: "working", label: "Working", cls: "bg-c1" },
  { key: "needsAnswer", label: "Needs answer", cls: "bg-c5" },
  { key: "waiting", label: "Waiting", cls: "bg-c4" },
  { key: "waitingForAuthor", label: "Waiting for author", cls: "bg-c3" },
  { key: "onHold", label: "On hold", cls: "bg-c2" },
  { key: "backlog", label: "Backlog", cls: "bg-ink/35" },
  { key: "notStarted", label: "Not started", cls: "bg-ink/15" },
];

export const DONE_PARTS: { key: keyof Done; label: string; cls: string }[] = [
  { key: "mergedByPipeline", label: "Merged by AutoCraft", cls: "bg-c1" },
  { key: "closedByPipeline", label: "Closed by AutoCraft", cls: "bg-c2" },
  { key: "closedByOthers", label: "Closed by others", cls: "bg-ink/35" },
];

export function Legend({ items }: { items: { label: string; cls: string; value?: number }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1.5">
      {items.map((i) => (
        <li key={i.label} className="flex items-center gap-1.5 text-xs text-ink/70">
          <span className={cn("size-2 rounded-sm", i.cls)} />
          {i.label}
          {i.value !== undefined && <span className="num font-medium text-ink">{num(i.value)}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Stacked bar with 2px surface gaps between segments and a hover readout. */
export function StackBar({ parts, height = 10, total }: { parts: { label: string; cls: string; value: number }[]; height?: number; total?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const sum = total ?? parts.reduce((a, p) => a + p.value, 0);
  return (
    <div className="relative">
      <div className="flex gap-[2px] overflow-hidden rounded-sm" style={{ height }} onMouseLeave={() => setHover(null)}>
        {parts.map((p, i) => (
          <div
            key={p.label}
            className={cn("h-full transition-opacity duration-fast", p.cls, hover !== null && hover !== i && "opacity-40")}
            style={{ width: `${sum ? (p.value / sum) * 100 : 0}%` }}
            onMouseEnter={() => setHover(i)}
            role="img"
            aria-label={`${p.label}: ${num(p.value)}`}
          />
        ))}
      </div>
      {hover !== null && (
        <div className="pointer-events-none absolute -top-8 left-0 z-10 whitespace-nowrap rounded border border-line-strong bg-raised px-2 py-1 text-xs shadow-md">
          {parts[hover].label} · {num(parts[hover].value)} · {pct(parts[hover].value, sum)}
        </div>
      )}
    </div>
  );
}

export function DoneSplit({ done }: { done: Done }) {
  const parts = DONE_PARTS.map((p) => ({ ...p, value: done[p.key] }));
  return (
    <div>
      <StackBar parts={parts} height={12} />
    </div>
  );
}

/** Open items by label: one stacked bar and a legend with the counts. */
export function FunnelChart({ f }: { f: Funnel }) {
  const parts = OUTCOMES.map((o) => ({ ...o, value: f[o.key] }));
  return (
    <div>
      <StackBar parts={parts} height={20} total={f.open} />
      <div className="mt-4">
        <Legend items={parts} />
      </div>
    </div>
  );
}

/** Items done per hour, last 24 h: single-hue columns with an average line and hover readout. */
export function Throughput({ perHour, nowIso }: { perHour: number[]; nowIso: string }) {
  const [hover, setHover] = useState<number | null>(null);
  // Drawn at the container's real pixel width so axis text stays at its type size.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const Hh = 150;
  const pad = { l: 28, r: 48, t: 8, b: 20 };
  const max = Math.ceil(Math.max(...perHour) / 20) * 20;
  const avg = perHour.reduce((a, b) => a + b, 0) / perHour.length;
  const bw = (W - pad.l - pad.r) / perHour.length;
  const y = (v: number) => pad.t + (Hh - pad.t - pad.b) * (1 - v / max);
  // Buckets are UTC hours; label each by its start in the viewer's time zone (not always :00).
  const lastStart = Math.floor(Date.parse(nowIso) / 3600_000) * 3600_000;
  const startLabel = (i: number) => clock(lastStart - (perHour.length - 1 - i) * 3600_000);
  return (
    <div className="relative w-full overflow-hidden" ref={box}>
      <svg width={W} height={Hh} viewBox={`0 0 ${W} ${Hh}`} className="block" role="img" aria-label={`Items done per hour, last 24 hours, average ${Math.round(avg)}`} onMouseLeave={() => setHover(null)}>
        {[0, max / 2, max].map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--st-line)" strokeDasharray={t === 0 ? undefined : "2 3"} />
            <text x={pad.l - 6} y={y(t) + 3} textAnchor="end" className="fill-current text-[11px] text-ink/45">
              {t}
            </text>
          </g>
        ))}
        {perHour.map((v, i) => {
          const x = pad.l + i * bw;
          return (
            <g key={i} onMouseEnter={() => setHover(i)}>
              <rect x={x} y={pad.t} width={bw} height={Hh - pad.t - pad.b} fill="transparent" />
              <rect x={x + bw * 0.18} y={y(v)} width={bw * 0.64} rx={2} height={y(0) - y(v)} fill="var(--st-c1)" opacity={hover === null || hover === i ? 1 : 0.45} />
              {i % (W < 500 ? 8 : 4) === 0 && (
                <text x={x + bw / 2} y={Hh - 6} textAnchor="middle" className="fill-current text-[11px] text-ink/45">
                  {startLabel(i)}
                </text>
              )}
            </g>
          );
        })}
        <line x1={pad.l} x2={W - pad.r} y1={y(avg)} y2={y(avg)} stroke="rgb(var(--st-fg-rgb))" strokeOpacity={0.7} strokeDasharray="4 3" />
        <text x={W - pad.r + 6} y={y(avg) + 4} textAnchor="start" className="fill-current text-[11px] text-ink/75">
          avg {Math.round(avg)}
        </text>
      </svg>
      {hover !== null && (
        <div className="pointer-events-none absolute top-0 whitespace-nowrap rounded border border-line-strong bg-raised px-2 py-1 text-xs shadow-md" style={{ left: `calc(${((pad.l + hover * bw) / W) * 100}% - 20px)` }}>
          {startLabel(hover)} · {perHour[hover]} done
        </div>
      )}
    </div>
  );
}

export function Sparkline({ values, className }: { values: number[]; className?: string }) {
  const W = 72;
  const H = 18;
  // one day of tracking has no trend yet
  if (values.length < 2) return <span className={cn("text-2xs text-ink/35", className)}>from today</span>;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * W},${H - 2 - ((v - min) / (max - min || 1)) * (H - 4)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className={className} aria-hidden>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={1.5} />
    </svg>
  );
}

/** One column of `Columns`: stacked parts from the bottom up, an optional marker dot above it, and its hover readout. */
export type Column = { key: string; tick: string; readout: string; parts: { key: string; value: number; fill: string }[]; mark?: boolean };

/** A "nice" axis top at or above `v` whose half is a round number too; for counts at least 4 and even, so the half line is whole. */
const niceTop = (v: number, counts: boolean) => {
  if (v <= 0) return counts ? 4 : 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  const top = [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((x) => x * mag >= v)! * mag;
  if (!counts) return top;
  const whole = Math.max(4, Math.ceil(top));
  return whole % 2 ? whole + 1 : whole;
};

/**
 * Columns drawn at the container's pixel width, stacked when a column has several parts (2 px surface gap between parts), with a
 * dashed half line, tick labels thinned to fit, a red dot above a marked column, and a hover or tap readout.
 */
export function Columns({ cols, height = 140, ariaLabel, axis, counts }: { cols: Column[]; height?: number; ariaLabel: string; axis: (v: number) => string; counts?: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(320);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pad = { l: 40, r: 6, t: 12, b: 18 };
  const top = niceTop(Math.max(0, ...cols.map((c) => c.parts.reduce((a, p) => a + p.value, 0))), !!counts);
  const bw = (W - pad.l - pad.r) / Math.max(1, cols.length);
  const y = (v: number) => pad.t + (height - pad.t - pad.b) * (1 - v / top);
  const every = Math.max(1, Math.ceil(52 / bw));
  return (
    <div ref={box} className="relative w-full">
      <svg width={W} height={height} className="block" role="img" aria-label={ariaLabel} onMouseLeave={() => setHover(null)}>
        {[0, top / 2, top].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="var(--st-line)" strokeDasharray={v === 0 ? undefined : "2 3"} />
            <text x={pad.l - 5} y={y(v) + 3} textAnchor="end" className="fill-current text-[11px] text-ink/45">{axis(v)}</text>
          </g>
        ))}
        {cols.map((c, i) => {
          const x = pad.l + i * bw;
          let base = 0;
          return (
            <g key={c.key} onMouseEnter={() => setHover(i)} onTouchStart={() => setHover(i)} opacity={hover === null || hover === i ? 1 : 0.45}>
              <rect x={x} y={0} width={bw} height={height - pad.b} fill="transparent" />
              {c.parts.map((p) => {
                if (p.value <= 0) return null;
                const y0 = y(base);
                base += p.value;
                const h = Math.max(1, y0 - y(base) - (base > p.value ? 2 : 0));
                return <rect key={p.key} x={x + bw * 0.15} y={y0 - (base > p.value ? 2 : 0) - h} width={Math.max(1, bw * 0.7)} height={h} fill={p.fill} />;
              })}
              {c.mark && <circle cx={x + bw / 2} cy={5} r={3} className="fill-bad" />}
              {i % every === 0 && (
                <text x={x + bw / 2} y={height - 5} textAnchor="middle" className="fill-current text-[11px] text-ink/45">{c.tick}</text>
              )}
            </g>
          );
        })}
      </svg>
      {hover !== null && cols[hover] && (
        <div className="pointer-events-none absolute top-3 z-10 whitespace-nowrap rounded border border-line-strong bg-raised px-2 py-1 text-xs shadow-md" style={{ left: Math.min(Math.max(pad.l + hover * bw - 40, 0), Math.max(0, W - 220)) }}>
          {cols[hover].readout}
        </div>
      )}
    </div>
  );
}
