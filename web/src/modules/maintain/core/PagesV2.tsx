// Home, the Work queue, the Landing queue page and Agents on the new core: each renders the one response of its /api/v2 read (design 8.3), with the same state line as every page.
import { Link } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { AgentTask, ItemKey } from "../../../api/v2";
import type { ViewProps } from "../../../registry/types";
import { EmptyState } from "../../../ui/atoms/EmptyState";
import { Pending } from "../../../ui/atoms/Pending";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { cn } from "../../../ui/cn";
import { clock, costText } from "../../../lib/format";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { RowList } from "../../../ui/molecules/RowList";
import { Section } from "../../../ui/molecules/Section";
import { Page } from "../../../ui/organisms/Page";
import { MergeTrains } from "./MergeTrain";
import { labelText, StateLine } from "./StateLine";

const ref = (k: ItemKey) => `${k.repo}#${k.number}`;
const ItemLink = ({ k, title }: { k: ItemKey; title?: string }) => <ItemRef repo={k.repo} number={k.number} title={title} github={false} className="w-auto flex-none" />;
const Rows = RowList;
const Empty = ({ text }: { text: string }) => <EmptyState className="px-0 py-0 text-ink/60">{text}</EmptyState>;

export function HomeV2View(_: ViewProps) {
  const { data: d, error } = useQuery("v2:home", (a) => a.v2.home());
  if (!d) return <Pending error={error} />;
  // A server of the release before runnerCount sends only the logins with runs.
  const { connected, runs: calls } = d.runnerCount ?? { connected: d.runners.length, runs: d.runners.reduce((n, r) => n + r.runs, 0) };
  const runnerLine = connected === 0
    ? t("0 Task Runners connected")
    : connected === 1 ? t("1 Task Runner running {n} calls", { n: calls }) : t("{count} Task Runners running {n} calls", { count: connected, n: calls });
  return (
    <Page narrow title={t("Home")}>
      {/* The status line opens the Overview; with no Task Runner connected, setting one up keeps its own link to the Runner page. */}
      <div className="relative flex min-h-11 items-center gap-2.5 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-sm hover:bg-ink/[0.04]">
        <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", connected ? "bg-ok" : "bg-bad")} />
        <span className="min-w-0 flex-1">
          <Link to="/overview" className="rounded before:absolute before:inset-0 before:rounded-xl">{runnerLine}</Link>
          {connected === 0 && <> · <Link to="/runner" className="relative z-10 rounded font-semibold text-accent-ink hover:underline">{t("Set up a Task Runner")}</Link></>}
        </span>
      </div>
      <Section title={t("Needs your answer")}>
        {d.inbox.length === 0 ? <Empty text={t("Nothing waits for you.")} /> : (
          <Rows>{d.inbox.map((r) => (
            <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5">
              <ItemLink k={r.item} title={r.title} />
              <StateLine s={r} />
            </li>
          ))}</Rows>
        )}
      </Section>
      {d.notes.length > 0 && (
        <Section title={t("Notes to you")} count={d.notes.length}>
          <Rows>{d.notes.map((r) => (
            <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5">
              <ItemLink k={r.item} title={r.title} />
              <p className="min-w-0 break-words text-sm text-ink/80"><span className="font-medium">@{r.note.from}</span>: {r.note.text} <TimeAgo iso={r.note.at} className="text-ink/50" /></p>
            </li>
          ))}</Rows>
        </Section>
      )}
      {d.delayed.length > 0 && (
        <Section title={t("Waiting longer than expected")}>
          <Rows>{d.delayed.map((r) => <li key={ref(r.item)} className="flex flex-col gap-1 px-3 py-2.5"><ItemLink k={r.item} title={r.title} /><StateLine s={r} /></li>)}</Rows>
        </Section>
      )}
      <Section title={t("Repositories")}>
        {d.repos.length === 0 ? <Empty text={t("No tracked repositories.")} /> : (
          <Rows>{d.repos.map((r) => (
            <li key={r.repo} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
              <Link className="font-medium underline" to={`/items?q=${encodeURIComponent(r.repo)}`}>{r.repo}</Link>
              <span className="text-ink/70">{t("{n} queued", { n: r.queued })} · {t("{n} working", { n: r.working })} · {t("{n} asking", { n: r.asking })} · {t("{n} waiting", { n: r.waiting })}</span>
            </li>
          ))}</Rows>
        )}
      </Section>
      <Section title={t("Running now")}>
        {d.running.length === 0 ? <Empty text={t("Nothing is running.")} /> : (
          <Rows>{d.running.map((r) => (
            <li key={r.taskId} className="flex flex-wrap items-center gap-x-3 px-3 py-2 text-sm">
              <ItemLink k={r.item} /><span>{r.kind}</span><span className="text-ink/60">{r.runner ?? ""}</span><TimeAgo iso={r.since} className="text-ink/50" />
            </li>
          ))}</Rows>
        )}
      </Section>
      <p className="text-xs text-ink/50">{Object.entries(d.counts).filter(([, n]) => n > 0).map(([l, n]) => `${labelText(l as never)} ${n}`).join(" · ")}</p>
    </Page>
  );
}

/** The tasks running and waiting; the landing queues are on the Landing queue page, which one line links to. */
export function QueueV2View(_: ViewProps) {
  const { data: agents, error } = useQuery("v2:agents", (a) => a.v2.agents());
  const { data: queue, error: queueError } = useQuery("v2:queue", (a) => a.v2.queue());
  if (!agents) return <Pending error={error} />;
  const live = [...agents.running, ...agents.queued];
  const prs = queue?.repos.reduce((n, r) => n + r.entries.length, 0) ?? 0;
  const ats = queue?.repos.flatMap((r) => r.cars.flatMap((c) => (c.lands ? [c.lands.at] : []))) ?? [];
  const next = ats.length ? ats.reduce((a, b) => (b < a ? b : a)) : null;
  return (
    <Page narrow title={t("Work queue")}>
      <Section title={t("Tasks")} count={live.length}>{live.length ? <TaskRows tasks={live} /> : <Empty text={t("Nothing is running or waiting.")} />}</Section>
      {!queue && queueError && <p role="alert" className="text-sm text-bad">{t("Could not read the landing queue: {error}", { error: queueError.message })}</p>}
      {prs > 0 && (
        <p className="text-sm text-ink/70">
          {prs === 1 ? t("1 PR queued to merge") : t("{n} PRs queued to merge", { n: prs })}
          {next && <span className="num">{` · ${t("next lands ~{time}", { time: clock(next) })}`}</span>}
          {" · "}<Link to="/landing-queue" className="text-accent-ink hover:underline">{t("Landing queue")}</Link>
        </p>
      )}
    </Page>
  );
}

/** When the queued PRs land: each repo's landing queue, with filters. */
export function MergeTrainV2View(_: ViewProps) {
  const { data: d, error, refetch } = useQuery("v2:queue", (a) => a.v2.queue());
  if (!d) return <Pending error={error} />;
  const queued = d.repos.filter((r) => r.entries.length > 0);
  const idle = d.repos.filter((r) => r.entries.length === 0).map((r) => r.repo);
  return (
    <Page narrow title={t("Landing queue")}>
      <MergeTrains repos={d.repos} onAdded={refetch} />
      {queued.length > 0 && idle.length > 0 && <p className="text-sm text-ink/60">{t("Nothing queued in {repos}", { repos: idle.join(", ") })}</p>}
    </Page>
  );
}

function TaskRows({ tasks }: { tasks: AgentTask[] }) {
  return (
    <Rows>{tasks.map((k) => (
      <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
        <ItemLink k={k.item} /><span>{k.kind}{k.scope ? ` (${k.scope})` : ""}</span><span className="text-ink/70">{k.state}{k.outcome ? `, ${k.outcome}` : ""}</span>
        {k.runner && <span className="text-ink/60">{k.runner}</span>}
        {k.requestedBy && <span className="text-ink/60">{t("by {who}", { who: k.requestedBy })}</span>}
      </li>
    ))}</Rows>
  );
}

export function AgentsV2View(_: ViewProps) {
  const { data: d, error } = useQuery("v2:agents", (a) => a.v2.agents());
  if (!d) return <Pending error={error} />;
  return (
    <Page narrow title={t("Agents")}>
      <Section title={t("Running")}>{d.running.length ? <TaskRows tasks={d.running} /> : <Empty text={t("Nothing is running.")} />}</Section>
      <Section title={t("Waiting")}>{d.queued.length ? <TaskRows tasks={d.queued} /> : <Empty text={t("Nothing is waiting.")} />}</Section>
      <Section title={t("Recently finished")}>{d.recent.length ? <TaskRows tasks={d.recent} /> : <Empty text={t("Nothing yet.")} />}</Section>
      {d.byRunner.length > 0 && (
        <Section title={t("Task Runners")}>
          <Rows>{d.byRunner.map((r) => <li key={r.login} className="px-3 py-2 text-sm">{r.login}: {t("{n} running", { n: r.running })} · {costText(r.cost24h, r.costUnreported24h)} / 24h</li>)}</Rows>
        </Section>
      )}
    </Page>
  );
}
