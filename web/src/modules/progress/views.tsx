import { PageFrame, PageTitle } from "../../ui/organisms/Page";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowDownIcon, ArrowUpIcon, CaretUpDownIcon } from "@phosphor-icons/react";
import { useQuery } from "../../api/client";
import { Pending } from "../../ui/atoms/Pending";
import type { Progress, RepoProgress } from "../../api/types";
import { cn } from "../../ui/cn";
import { day, num, pct } from "../../lib/format";
import { DoneSplit, FunnelChart, OUTCOMES, Sparkline, StackBar, Throughput, DONE_PARTS } from "./charts";
import { useIsPhone } from "../../shell/useMedia";
import { Headline } from "./headline";

const doneTotal = (d: RepoProgress["done"]) => d.mergedByPipeline + d.closedByPipeline + d.closedByOthers;

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: ReactNode; tone?: "warn" }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-raised/40 px-4 py-3">
      <div className="text-xs text-ink/55">{label}</div>
      <div className={cn("num mt-1 text-2xl font-semibold", tone === "warn" && "text-warn")}>{value}</div>
      {sub && <div className="mt-0.5 truncate text-xs text-ink/50">{sub}</div>}
    </div>
  );
}

function Block({ title, aside, children, className, flush }: { title: string; aside?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={cn("min-w-0 overflow-hidden rounded-md border border-line", className)}>
      <div className="flex h-10 items-center gap-2 border-b border-line px-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside && <span className="ml-auto text-xs text-ink/50">{aside}</span>}
      </div>
      <div className={flush ? "" : "p-4"}>{children}</div>
    </section>
  );
}

const NOT_STARTED = <span className="text-xs text-ink/45">not started yet</span>;

/** The item numbers of the Stats page: open items by label, what AutoCraft carried to done, closes per hour and each repo. */
export function Overview({ children }: { children?: ReactNode }) {
  const { data: p, error } = useQuery("progress", (api) => api.progress());
  const phone = useIsPhone();
  if (!p) return <Pending error={error} />;
  const done = doneTotal(p.done);
  const ours = p.done.mergedByPipeline + p.done.closedByPipeline;
  const lastDay = p.perHour.reduce((a, b) => a + b, 0);
  const lastDayOurs = p.perHourPipeline.reduce((a, b) => a + b, 0);
  const startOpen = p.repos.reduce((a, r) => a + (r.openTrend[0] ?? 0), 0);
  const since = day(p.trackingSince);
  return (
    <PageFrame>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <PageTitle>Stats</PageTitle>
          <span className="text-sm text-ink/55">
            Tracking since {since} · {p.repos.length} repos
          </span>
          <Link to="/downloads" className="ml-auto text-sm underline hover:text-accent-ink">Downloads</Link>
        </div>

        <Headline />

        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-3">
          <Stat label="Open now" value={num(p.funnel.open)} sub={<>{num(startOpen)} when tracking began</>} />
          <Stat
            label="Done by AutoCraft"
            value={num(ours)}
            sub={ours ? `${num(p.done.mergedByPipeline)} merged · ${num(p.done.closedByPipeline)} closed` : "not started yet"}
          />
          <Stat label="Closed by others" value={num(p.done.closedByOthers)} sub={`on GitHub since ${since}`} />
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">
          <Block title="Open items" aside={p.funnel.open ? `${pct(p.funnel.open - p.funnel.notStarted, p.funnel.open)} started` : undefined}>
            <FunnelChart f={p.funnel} />
          </Block>
          <Block title="Closed or merged since tracking began" aside={num(done)}>
            {done ? <DoneSplit done={p.done} /> : <p className="text-sm text-ink/50">Nothing closed yet.</p>}
            <table className="mt-4 w-full text-sm">
              <tbody>
                {DONE_PARTS.map((d) => (
                  <tr key={d.key} className="border-t border-line">
                    <td className="py-1.5">
                      <span className="flex items-center gap-2">
                        <span className={cn("size-2 rounded-sm", d.cls)} /> {d.label}
                      </span>
                    </td>
                    <td className="num py-1.5 text-right font-medium">{d.key !== "closedByOthers" && !ours ? NOT_STARTED : num(p.done[d.key])}</td>
                    <td className="num w-14 py-1.5 text-right text-ink/50">{pct(p.done[d.key], done)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Block>
        </div>

        <Block title="Items closed or merged per hour, by anyone" aside={`Last 24 h · ${num(lastDay)} in all, ${num(lastDayOurs)} by AutoCraft`} className="mt-4">
          <Throughput perHour={p.perHour} nowIso={p.now} />
        </Block>

        <Block title="By repo" aside={phone ? undefined : "Click a column header to sort"} className="mt-4" flush>
          {phone ? <RepoCards p={p} /> : <RepoTable p={p} />}
        </Block>
        {children}
    </PageFrame>
  );
}

type SortKey = "repo" | "open" | "done" | "started";

function RepoTable({ p }: { p: Progress }) {
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: "open", desc: true });
  const val = (r: RepoProgress): number | string => ({ repo: r.repo, open: r.funnel.open, done: doneTotal(r.done), started: r.funnel.open ? (r.funnel.open - r.funnel.notStarted) / r.funnel.open : 0 })[sort.k];
  const rows = [...p.repos].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
    return sort.desc ? -c : c;
  });
  const maxDone = Math.max(1, ...p.repos.map((r) => doneTotal(r.done)));
  const share = (n: number, d: number) => `${d ? (n / d) * 100 : 0}%`;
  const Th = ({ k, children, className, right }: { k?: SortKey; children: ReactNode; className?: string; right?: boolean }) => (
    <th className={cn("h-8 px-3 font-medium", right ? "text-right" : "text-left", className)} aria-sort={k && sort.k === k ? (sort.desc ? "descending" : "ascending") : undefined}>
      {k ? (
        <button onClick={() => setSort({ k, desc: sort.k === k ? !sort.desc : k !== "repo" })} className={cn("inline-flex items-center gap-1", sort.k === k ? "text-ink" : "text-ink/55 hover:text-ink")}>
          {children}
          {sort.k === k ? sort.desc ? <ArrowDownIcon className="text-[11px]" /> : <ArrowUpIcon className="text-[11px]" /> : <CaretUpDownIcon className="text-[11px] opacity-50" />}
        </button>
      ) : (
        <span className="text-ink/55">{children}</span>
      )}
    </th>
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[900px] border-collapse text-sm">
        <thead className="bg-ink/[0.03] text-xs">
          <tr className="border-b border-line">
            <Th k="repo">Repo</Th>
            <Th k="open" right className="w-[90px]">
              Open
            </Th>
            <Th k="started" className="w-[200px]">
              Started
            </Th>
            <Th className="w-[200px]">Open, by label</Th>
            <Th k="done" className="w-[220px]">
              Done
            </Th>
            <Th className="w-[110px]">Open, by day</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const f = r.funnel;
            const d = doneTotal(r.done);
            return (
              <tr key={r.repo} className="h-9 border-b border-line last:border-0 hover:bg-ink/[0.03]">
                <td className="px-3">
                  <Link to={`/items?repo=${r.repo}`} className="font-medium hover:text-accent-ink hover:underline">
                    {r.repo}
                  </Link>
                </td>
                <td className="num px-3 text-right">{num(f.open)}</td>
                <td className="num px-3 text-xs text-ink/55">{pct(f.open - f.notStarted, f.open)}</td>
                <td className="px-3">{f.open ? <StackBar parts={OUTCOMES.map((o) => ({ ...o, value: f[o.key] }))} height={6} /> : <span className="text-ink/30">–</span>}</td>
                <td className="px-3">
                  <div className="flex items-center gap-2">
                    <div className="flex-1">
                      <div style={{ width: share(d, maxDone) }}>
                        <StackBar parts={DONE_PARTS.map((x) => ({ ...x, value: r.done[x.key] }))} height={6} />
                      </div>
                    </div>
                    <span className="num w-12 text-right">{num(d)}</span>
                  </div>
                </td>
                <td className="px-3 text-ink/45">
                  <Sparkline values={r.openTrend} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RepoCards({ p }: { p: Progress }) {
  const rows = [...p.repos].sort((a, b) => b.funnel.open - a.funnel.open);
  return (
    <ul>
      {rows.map((r) => (
        <li key={r.repo} className="border-b border-line px-4 py-2.5 last:border-0">
          <div className="flex items-baseline gap-2 text-sm">
            <span className="font-medium">{r.repo}</span>
            <span className="num ml-auto">{num(r.funnel.open)} open</span>
          </div>
          {r.funnel.open > 0 && (
            <div className="mt-1.5">
              <StackBar parts={OUTCOMES.map((o) => ({ ...o, value: r.funnel[o.key] }))} height={5} />
            </div>
          )}
          <div className="num mt-1 flex justify-between text-xs text-ink/50">
            <span>
              {pct(r.funnel.open - r.funnel.notStarted, r.funnel.open)} started
            </span>
            <span>{num(doneTotal(r.done))} done</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

