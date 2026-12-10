// The Overview page: whether AutoCraft is healthy or stuck, from GET /api/v2/overview. Six parts in a grid of cards (one column on a
// phone); each number is a link to the list behind it. It refreshes when its live topics move, and every 15 s for the numbers that
// only change with time (the runner's marks, the averages, "not moved for 2 hours").
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { t, tk } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { OverviewCount, OverviewOldest, OverviewRebuildReason, OverviewResponse, OverviewSlots, OverviewWaitKind } from "../../api/v2";
import { num, span } from "../../lib/format";
import type { ViewProps } from "../../registry/types";
import { Pending } from "../../ui/atoms/Pending";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { Block } from "../../ui/molecules/Block";
import { ItemRef } from "../../ui/molecules/ItemRef";
import { Page } from "../../ui/organisms/Page";
import { Columns, type Column } from "../progress/charts";

const POLL_MS = 15_000;
const OURS = "var(--st-c1)";
const OTHERS = "rgb(var(--st-fg-rgb) / 0.35)";

const STATE_LABEL: Record<OverviewResponse["flow"]["states"][number]["state"], string> = {
  working: tk("Working"), waiting: tk("Waiting"), asking: tk("Needs an answer"), held: tk("On hold"),
};
const WAIT_LABEL: Record<OverviewWaitKind, string> = {
  ci: tk("Waiting on CI"), runner: tk("Waiting for a Task Runner"), pod: tk("Waiting for a build pod"), github: tk("Waiting on GitHub"), author: tk("Waiting for the author"),
  item: tk("Waiting for another item"), access: tk("Waiting for access"), paused: tk("Paused"), backoff: tk("Waiting to retry"), infra: tk("Waiting on infrastructure"),
};
const REBUILD_LABEL: Record<OverviewRebuildReason, string> = {
  outside: tk("Default branch moved outside the queue"), left: tk("A PR left"), ejected: tk("A PR was ejected"), silent: tk("No check reported"),
  below: tk("The car below ended"), other: tk("Other"),
};

/** A number, as a link to its list when it has one. The link's name starts with the number shown, then says what it counts. */
function N({ c, what }: { c: OverviewCount; what: string }) {
  if (!c.link) return <span className="num font-semibold">{num(c.n)}</span>;
  return (
    <Link to={c.link} aria-label={`${num(c.n)} ${what}`} className="num rounded font-semibold text-accent-ink underline-offset-2 hover:underline focus-visible:underline">
      {num(c.n)}
    </Link>
  );
}

/** One fact: its label on the left, the value (and a line under it) on the right. */
function Row({ label, children, sub }: { label: ReactNode; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex min-h-9 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-line py-1.5 last:border-b-0">
      <dt className="min-w-0 text-sm text-ink/75">{label}</dt>
      <dd className="text-right text-sm">
        {children}
        {sub && <div className="text-xs text-ink/55">{sub}</div>}
      </dd>
    </div>
  );
}

const Facts = ({ children }: { children: ReactNode }) => <dl className="flex flex-col">{children}</dl>;
const Note = ({ children }: { children: ReactNode }) => <p className="text-sm text-ink/60">{children}</p>;
const Sub = ({ children }: { children: ReactNode }) => <h3 className="mb-1 mt-4 text-xs font-semibold uppercase tracking-wide text-ink/55 first:mt-0">{children}</h3>;

function Oldest({ o }: { o: OverviewOldest }) {
  if (!o) return null;
  return (
    <span className="inline-flex flex-wrap items-baseline justify-end gap-x-1.5">
      {t("oldest")} <ItemRef repo={o.item.repo} number={o.item.number} title={null} github={false} size="sm" className="w-auto flex-none" /> <TimeAgo iso={o.since} />
    </span>
  );
}

const minutes = (m: number | null) => (m === null ? "–" : span(m * 60_000));
const avg = (v: number) => v.toLocaleString("en", { maximumFractionDigits: 1 });

function SlotRows({ s, what }: { s: OverviewSlots; what?: string }) {
  const of = (label: string) => (what ? `${what}: ${label}` : label);
  return (
    <>
      <Row label={of(t("Call slots"))}><span className="num font-semibold">{num(s.total)}</span></Row>
      <Row label={of(t("In use now"))}><span className="num font-semibold">{num(s.busy)}</span></Row>
      <Row label={of(t("Average in use"))} sub={t("last hour · last 24 hours")}><span className="num font-semibold">{avg(s.avg1h)} · {avg(s.avg24h)}</span></Row>
    </>
  );
}

function Capacity({ c }: { c: OverviewResponse["capacity"] }) {
  return (
    <Block title={t("Capacity")}>
      <Facts>
        {c.runners ? <Row label={t("Task Runners connected")}><N c={c.runners} what={t("Task Runners connected")} /></Row> : null}
        {c.slots && <SlotRows s={c.slots} />}
        <Row label={t("Model calls waiting for a slot")} sub={c.waiting.oldest ? <>{t("oldest since")} <TimeAgo iso={c.waiting.oldest} /></> : undefined}>
          <N c={c.waiting} what={t("model calls waiting for a slot")} />
        </Row>
      </Facts>
      {c.families && c.families.length > 0 && (
        <>
          <Sub>{t("By model family")}</Sub>
          <Facts>
            {c.families.map((f) => (
              <Row key={f.harness} label={`${f.harness} · ${t("{n} Task Runners", { n: f.runners })}`} sub={t("{now} in use now · {h} last hour · {d} last 24 hours", { now: num(f.busy), h: avg(f.avg1h), d: avg(f.avg24h) })}>
                <span className="num font-semibold">{t("{n} slots", { n: num(f.total) })}</span>
              </Row>
            ))}
          </Facts>
        </>
      )}
    </Block>
  );
}

function Flow({ f }: { f: OverviewResponse["flow"] }) {
  const unmoved = t("not moved for {n} hours", { n: f.stuckHours });
  return (
    <Block title={t("Flow of work")} aside={<span>{t("Stuck")}: <N c={f.stuck} what={t("items stuck")} /></span>}>
      <Facts>
        {f.states.map((s) => (
          <Row key={s.state} label={t(STATE_LABEL[s.state])} sub={<><Oldest o={s.oldest} />{s.stuck.n > 0 && <div><N c={s.stuck} what={unmoved} /> {unmoved}</div>}</>}>
            <N c={s.count} what={t(STATE_LABEL[s.state])} />
          </Row>
        ))}
      </Facts>
      {f.waits.length > 0 && (
        <>
          <Sub>{t("Waiting, by what it waits on")}</Sub>
          <Facts>
            {f.waits.map((w) => (
              <Row key={w.kind} label={t(WAIT_LABEL[w.kind])} sub={<><Oldest o={w.oldest} />{w.stuck.n > 0 && <div><N c={w.stuck} what={unmoved} /> {unmoved}</div>}</>}>
                <N c={w.count} what={t(WAIT_LABEL[w.kind])} />
              </Row>
            ))}
          </Facts>
        </>
      )}
      <Note>{t("Stuck counts the working, waiting and asking items whose item has not been updated for {n} hours.", { n: f.stuckHours })}</Note>
    </Block>
  );
}

function Throughput({ d }: { d: OverviewResponse["throughput"] }) {
  const total = d.merged.ours.n + d.merged.others.n;
  const cols: Column[] = d.hours.map((h) => ({
    key: h.hour, tick: h.hour.slice(11, 13),
    parts: [{ key: "ours", value: h.ours, fill: OURS }, { key: "others", value: h.others, fill: OTHERS }],
    readout: t("{hour} · {ours} by AutoCraft · {others} by hand", { hour: h.hour.slice(11, 16), ours: num(h.ours), others: num(h.others) }),
  }));
  return (
    <Block title={t("Throughput")} aside={t("last 24 hours")}>
      <Facts>
        <Row label={t("PRs merged by AutoCraft")}><N c={d.merged.ours} what={t("PRs merged by AutoCraft")} /></Row>
        <Row label={t("PRs merged by hand")}><N c={d.merged.others} what={t("PRs merged by hand")} /></Row>
      </Facts>
      <div className="mt-3">
        <Columns cols={cols} height={90} counts axis={(v) => num(v)} ariaLabel={t("PRs merged per hour over the last 24 hours, total {n}", { n: num(total) })} />
      </div>
      <table className="sr-only">
        <caption>{t("PRs merged per hour")}</caption>
        <tbody>{d.hours.map((h) => <tr key={h.hour}><th scope="row">{h.hour.slice(11, 16)}</th><td>{t("{n} by AutoCraft", { n: num(h.ours) })}</td><td>{t("{n} by hand", { n: num(h.others) })}</td></tr>)}</tbody>
      </table>
      {d.repos.length > 0 && (
        <>
          <Sub>{t("Per repository")}</Sub>
          <Facts>
            {d.repos.map((r) => (
              <Row key={r.repo} label={r.repo}>
                <Link to={r.link} className="num rounded text-accent-ink underline-offset-2 hover:underline">{t("{ours} by AutoCraft · {others} by hand", { ours: num(r.ours), others: num(r.others) })}</Link>
              </Row>
            ))}
          </Facts>
        </>
      )}
      <Sub>{t("Work done")}</Sub>
      <Facts>
        <Row label={t("Approval to merge")} sub={t("{n} merges approved first", { n: num(d.approvalToMerge.n) })}>
          <span className="num font-semibold">{t("p50 {a} · p90 {b}", { a: minutes(d.approvalToMerge.p50), b: minutes(d.approvalToMerge.p90) })}</span>
        </Row>
        <Row label={t("Reviews finished")}><N c={{ n: d.finished.reviews, link: d.finished.link }} what={t("reviews finished")} /></Row>
        <Row label={t("Fix-ups finished")}><N c={{ n: d.finished.fixups, link: d.finished.link }} what={t("fix-ups finished")} /></Row>
        <Row label={t("Implementations finished")}><N c={{ n: d.finished.implementations, link: d.finished.link }} what={t("implementations finished")} /></Row>
      </Facts>
    </Block>
  );
}

function Trains({ trains, waitMinutes }: { trains: OverviewResponse["train"]; waitMinutes: number }) {
  return (
    <Block title={t("Landing queues")}>
      {trains.length === 0 && <Note>{t("Nothing is queued to merge.")}</Note>}
      {trains.map((r) => (
        <div key={r.repo} className="mb-4 last:mb-0">
          <Sub>{r.repo}</Sub>
          <Facts>
            <Row label={t("PRs queued")}><N c={{ n: r.queued, link: r.link }} what={t("PRs queued in {repo}", { repo: r.repo })} /></Row>
            <Row label={t("Cars in CI")} sub={r.minutesLeft !== null ? t("about {m} minutes of CI left", { m: r.minutesLeft }) : undefined}>
              <N c={{ n: r.inCi, link: r.link }} what={t("cars in CI in {repo}", { repo: r.repo })} />
            </Row>
            <Row label={t("Cars rebuilt in 24 hours")} sub={r.rebuilt.map((x) => `${t(REBUILD_LABEL[x.reason])} ${num(x.n)}`).join(" · ") || undefined}>
              <span className="num font-semibold">{num(r.rebuilt.reduce((n, x) => n + x.n, 0))}</span>
            </Row>
            <Row label={t("CI jobs waiting for a runner over {m} minutes", { m: waitMinutes })}>
              <span className={r.waitingJobs.length ? "num font-semibold text-bad" : "num font-semibold"}>{num(r.waitingJobs.length)}</span>
            </Row>
          </Facts>
          {r.waitingJobs.length > 0 && (
            <ul className="mt-1 flex flex-col gap-1 text-sm">
              {r.waitingJobs.map((j) => (
                <li key={`${j.car}:${j.name}`} className="flex flex-wrap items-baseline gap-x-2">
                  {j.url ? <a href={j.url} target="_blank" rel="noreferrer" className="text-accent-ink underline-offset-2 hover:underline">{j.name}</a> : <span>{j.name}</span>}
                  <span className="text-ink/60">{j.pr !== null ? t("car {car}, PR #{pr}", { car: j.car, pr: j.pr }) : t("car {car}", { car: j.car })}</span>
                  <span className="text-ink/60">{t("queued")} <TimeAgo iso={j.since} /></span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </Block>
  );
}

function Queues({ q }: { q: OverviewResponse["queues"] }) {
  return (
    <Block title={t("AutoCraft queues")}>
      <Facts>
        <Row label={t("Tasks queued")}><N c={q.tasks.queued} what={t("tasks queued")} /></Row>
        <Row label={t("Tasks running")}><N c={q.tasks.running} what={t("tasks running")} /></Row>
        <Row label={t("Jobs running")} sub={t("{n} queued", { n: num(q.jobs.queued) })}>
          <span className="num font-semibold">{q.jobs.ceiling !== null ? t("{n} of {max}", { n: num(q.jobs.running), max: num(q.jobs.ceiling) }) : num(q.jobs.running)}</span>
        </Row>
        <Row label={t("Pending GitHub writes")} sub={q.effects.oldest ? <>{t("oldest since")} <TimeAgo iso={q.effects.oldest} /></> : undefined}>
          <span className="num font-semibold">{num(q.effects.n)}</span>
        </Row>
      </Facts>
      {q.writeBudget !== null && <Sub>{t("GitHub write budget, last hour")}</Sub>}
      {q.writeBudget === null ? null : q.writeBudget.length === 0 ? <Note>{t("No paced writes.")}</Note> : (
        <Facts>
          {q.writeBudget.map((w) => (
            <Row key={`${w.identity}:${w.owner}`} label={`${w.owner} · ${w.identity}`}>
              <span className={w.used >= w.limit * 0.8 ? "num font-semibold text-bad" : "num font-semibold"}>{t("{n} of {max}", { n: num(w.used), max: num(w.limit) })}</span>
            </Row>
          ))}
        </Facts>
      )}
      <Sub>{t("Failed jobs, last hour")}</Sub>
      {q.failedJobs.length === 0 ? <Note>{t("None.")}</Note> : (
        <Facts>
          {q.failedJobs.map((j) => <Row key={j.step} label={<span className="code">{j.step}</span>}><N c={{ n: j.n, link: j.link }} what={t("failed {step} jobs", { step: j.step })} /></Row>)}
        </Facts>
      )}
      <Sub>{t("Tripped breakers")}</Sub>
      {q.breakers.length === 0 ? <Note>{t("None.")}</Note> : (
        <ul className="flex flex-col gap-1 text-sm">
          {q.breakers.map((b) => (
            <li key={b.key}>
              <Link to={b.link} className="code text-accent-ink underline-offset-2 hover:underline">{b.key}</Link> <TimeAgo iso={b.since} className="text-ink/60" />
              {b.reason && <div className="text-xs text-ink/60">{b.reason}</div>}
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

function Service({ s }: { s: OverviewResponse["service"] }) {
  if (!s) return null;
  return (
    <Block title={t("Service")}>
      <Facts>
          <Row label={t("Runner copies")} sub={s.runnerPods ? undefined : t("no leader lease (SQLite)")}>
            <span className="num font-semibold">{s.runnerPods ? t("{leader} leading · {n} standby", { leader: s.runnerPods.leader ? 1 : 0, n: s.runnerPods.standbys }) : "–"}</span>
          </Row>
          <Row label={t("Database connections")}>
            <span className="num font-semibold">{s.database ? t("{n} of {max}", { n: num(s.database.connections), max: num(s.database.max) }) : "–"}</span>
          </Row>
          <Row label={t("Writer-lock wait p50")} sub={s.scaleAt ? <>{t("read")} <TimeAgo iso={s.scaleAt} /></> : undefined}>
            <span className="num font-semibold">{s.writerWaitP50Ms !== null ? t("{n} ms", { n: num(Math.round(s.writerWaitP50Ms)) }) : "–"}</span>
          </Row>
          <Row label={t("Build pods in use")}>
            <Link to={s.buildPods.link} className="num rounded font-semibold text-accent-ink underline-offset-2 hover:underline">{t("{n} of {max}", { n: num(s.buildPods.inUse), max: num(s.buildPods.slots) })}</Link>
          </Row>
          <Row label={t("Workspace pods in use")}>
            <Link to={s.workspacePods.link} className="num rounded font-semibold text-accent-ink underline-offset-2 hover:underline">{t("{n} of {max}", { n: num(s.workspacePods.inUse), max: num(s.workspacePods.slots) })}</Link>
          </Row>
          <Row label={t("Runner started")} sub={t("the last deploy or failover")}>
            {s.runnerStarted ? <TimeAgo iso={s.runnerStarted} className="font-semibold" /> : <span>–</span>}
          </Row>
      </Facts>
    </Block>
  );
}

export function OverviewView(_: ViewProps) {
  const { data: d, error } = useQuery("v2:overview", (a) => a.v2.overview(), { pollMs: POLL_MS });
  if (!d) return <Pending error={error} />;
  return (
    <Page title={t("Overview")}>
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        <Capacity c={d.capacity} />
        <Flow f={d.flow} />
        <Throughput d={d.throughput} />
        <Trains trains={d.train} waitMinutes={d.jobWaitMinutes} />
        <Queues q={d.queues} />
        <Service s={d.service} />
      </div>
    </Page>
  );
}
