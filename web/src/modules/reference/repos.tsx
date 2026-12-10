// Repos: each repository with its counts and its switch for automatic work; a repository page with, folded, its settings.
import { useState } from "react";
import { Link } from "react-router-dom";
import { t } from "../../../../src/i18n/index.ts";
import { useApi, useQuery } from "../../api/client";
import type { MaintainRepo, TrackedRepo } from "../../api/types";
import type { ViewProps } from "../../registry/types";
import { Button } from "../../ui/atoms/Button";
import { Input } from "../../ui/atoms/Input";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { RepoOnOff } from "../../ui/molecules/RepoOnOff";
import { useRepoFlip, useWrite } from "../../lib/hooks";
import { useUser } from "../../shell/UserContext";
import { RepoSettings } from "../admin/repoDetail";
import { Toggle, useRepoWrite } from "../admin/repoParts";
import { RepoGuidanceSection } from "./guidance";
import { Fold, List, Loading, RefPage } from "./parts";

const counts = (r: MaintainRepo) => t("{open} open · {started} started · {waiting} waiting · {merged} merged this week", { open: r.open, started: r.started, waiting: r.waiting, merged: r.mergedWeek });

function OnOff({ r, flip, label }: { r: MaintainRepo; flip: ReturnType<typeof useRepoFlip>; label?: string }) {
  return <RepoOnOff repo={r.name} on={r.on} mayFlip={r.canRun} label={label} onFlip={(on) => void flip.flip(r.name, on)} />;
}

/** Operators: adds a repo to the tracked ones; it syncs at the next sync. */
function TrackRepo({ onDone }: { onDone: () => void }) {
  const api = useApi();
  const write = useRepoWrite();
  const [name, setName] = useState("");
  const n = name.trim();
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!n) return;
        void write.run("track", () => api.repoAdmin.track(n)).then((ok) => {
          if (!ok) return;
          setName("");
          onDone();
        });
      }}
    >
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Repo name or owner/name")} aria-label={t("Repo to track")} className="min-w-0 flex-1 max-md:h-11" />
      <Button type="submit" disabled={!n} loading={write.busy === "track"} className="max-md:h-11">
        {t("Track")}
      </Button>
      <ErrorLine error={write.error} className="basis-full" />
    </form>
  );
}

/** A repo's paused merge breakers, each with Resume for whoever runs the repo. */
function Paused({ r, refetch }: { r: MaintainRepo; refetch: () => void }) {
  const api = useApi();
  const write = useWrite();
  if (!r.trips.length) return null;
  return (
    <section aria-label={t("Paused")} className="flex flex-col gap-2 border-t border-line pt-4">
      <h2 className="text-md font-semibold">{t("Paused")}</h2>
      <ErrorLine error={write.error} />
      {r.trips.map((p) => (
        <div key={p.key} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 break-words">{p.text}</span>
          {p.canResume && (
            <Button className="h-11" loading={write.busy === `resume:${p.key}`} onClick={() => void write.run(`resume:${p.key}`, () => api.pipeline.resumeTrip(p.key)).then((ok) => ok && refetch())}>{t("Resume")}</Button>
          )}
        </div>
      ))}
    </section>
  );
}

function ReposList() {
  const user = useUser();
  const q = useQuery("maintain-repos", (a) => a.maintain.repos());
  const flip = useRepoFlip();
  return (
    <RefPage title={t("Repos")}>
      <ErrorLine error={flip.error ?? q.error?.message} />
      {user.role === "operator" && <TrackRepo onDone={q.refetch} />}
      {!q.data ? (
        <Loading />
      ) : (
        <List>
          {q.data.map((r) => (
            <li key={r.name} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <Link to={`/repos/${r.name}`} className="code rounded text-md font-semibold hover:underline">{r.name}</Link>
                <p className="text-sm text-ink/70">{counts(r)}</p>
                {r.trips.length > 0 && <p className="text-sm text-warn">{t("{n} paused", { n: r.trips.length })}</p>}
              </div>
              <OnOff r={r} flip={flip} label={t("Automatic work on {repo}", { repo: r.name })} />
            </li>
          ))}
        </List>
      )}
    </RefPage>
  );
}

/** The settings of a repo (build features, checks), for whoever runs it; operators also untrack it. */
function Settings({ name }: { name: string }) {
  const { data } = useQuery("repo-admin", (a) => a.repoAdmin.list());
  const write = useRepoWrite();
  const operator = useUser().role === "operator";
  const r: TrackedRepo | undefined = data?.find((x) => x.name === name);
  if (!r?.tracked) return null;
  return (
    <Fold title={t("Settings")} className="border-t border-line pt-3">
      <div className="pb-2">
        <ErrorLine error={write.error} />
        <RepoSettings r={r} write={write} />
        {operator && <div className="mt-4"><Toggle r={r} write={write} /></div>}
      </div>
    </Fold>
  );
}

function RepoPage({ name }: { name: string }) {
  const user = useUser();
  const q = useQuery("maintain-repos", (a) => a.maintain.repos());
  const flip = useRepoFlip();
  const r = q.data?.find((x) => x.name === name);
  return (
    <RefPage title={<span className="code text-xl">{name}</span>} back={{ to: "/repos", label: t("Repos") }}>
      <ErrorLine error={flip.error ?? q.error?.message} />
      {!q.data ? (
        <Loading />
      ) : !r ? (
        <p className="text-sm">{t("No such repo.")}</p>
      ) : (
        <>
          <p className="text-sm text-ink/80">
            {counts(r)} · <Link to={`/items?repo=${encodeURIComponent(name)}`} className="rounded text-accent-ink underline underline-offset-2">{t("Items")}</Link>
          </p>
          <div className="flex min-h-11 items-center justify-between gap-3 text-md">
            <span className="flex flex-col">
              <span>{t("Automatic work")}</span>
              <span className="text-sm text-ink/70">{t("Triage, reviews, fixes and merges of items nobody started")}</span>
            </span>
            <OnOff r={r} flip={flip} label={t("Automatic work on {repo}", { repo: r.name })} />
          </div>
          <Paused r={r} refetch={q.refetch} />
          <RepoGuidanceSection repo={name} />
          <Fold title={t("Unattended fixes")} className="border-t border-line pt-3">
            <p className="py-2 text-sm">
              {t("Small and medium bug fixes from listed authors run without a maintainer. The rule and the author lists are on")}{" "}
              <Link to="/contributors" className="rounded text-accent-ink underline underline-offset-2">{t("Contributors")}</Link>.
            </p>
          </Fold>
          {user.role !== "viewer" && r.canRun && <Settings name={name} />}
        </>
      )}
    </RefPage>
  );
}

export function ReposView({ params }: ViewProps) {
  return params.name ? <RepoPage name={params.name} /> : <ReposList />;
}
