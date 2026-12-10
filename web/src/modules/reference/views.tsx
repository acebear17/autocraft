// Reference pages of the new dashboard: Prompts and Environments (Repos is in repos.tsx). Each page opens with a short
// list; detail sits in folds.
import { Link } from "react-router-dom";
import { PencilSimpleIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { useQuery } from "../../api/client";
import type { ViewProps } from "../../registry/types";
import { Badge } from "../../ui/atoms/Badge";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { TimeAgo } from "../../ui/atoms/TimeAgo";
import { CommentCard, PromptCard } from "../prompts/views";
import { EnvsPanel, PhoneEnvs, Tasks } from "../envs/views";
import { Caches } from "../envs/Caches";
import { WorkspacesList } from "../workspaces/views";
import { Fold, List, Loading, RefPage } from "./parts";

const STAGE_ORDER = ["classify", "priority", "duplicates", "item"];
const stageRank = (s: string) => {
  const i = STAGE_ORDER.findIndex((x) => s.toLowerCase().includes(x));
  return i < 0 ? STAGE_ORDER.length : i;
};

export function PromptsView(_: ViewProps) {
  const { data: r, error } = useQuery("prompts", (api) => api.prompts());
  if (!r) return <RefPage title={t("Prompts")}><Loading error={error} /></RefPage>;
  const stages = [...new Set(r.prompts.map((p) => p.stage))].map((s, i) => ({ s, i })).sort((x, y) => stageRank(x.s) - stageRank(y.s) || x.i - y.i).map((x) => x.s);
  // A link to /prompts#<id> opens that prompt's stage; the card opens itself.
  const target = decodeURIComponent(location.hash.slice(1));
  return (
    <RefPage title={t("Prompts")}>
      <p className="text-sm text-ink/70">{t("Every prompt the pipeline sends to a model, as it is sent. Item text is quoted into prompts as untrusted data.")}</p>
      <div className="flex flex-col gap-1">
        {stages.map((s) => {
          const list = r.prompts.filter((p) => p.stage === s);
          return (
            <Fold key={s} title={<span className="font-medium">{s}</span>} summary={list.length} open={list.some((p) => p.id === target)}>
              <div className="space-y-3 py-2">{list.map((p) => <PromptCard key={p.id} p={p} fold />)}</div>
            </Fold>
          );
        })}
        {r.comments.length > 0 && (
          <Fold title={<span className="font-medium">{t("Comments posted on GitHub")}</span>} summary={r.comments.length}>
            <div className="space-y-3 py-2">{r.comments.map((c) => <CommentCard key={c.id} c={c} />)}</div>
          </Fold>
        )}
        <GuidanceFold />
      </div>
    </RefPage>
  );
}

/** Every repo the viewer can see with its guidance state; each links to its repo page, where guidance is read and edited. */
function GuidanceFold() {
  const { data: list } = useQuery("prompt-guidance", (a) => a.guidance.list());
  const data = list?.repos;
  if (!data?.length) return null;
  return (
    <section id="repo-guidance" className="flex flex-col gap-2 border-t border-line pt-3">
      <h2 className="text-md font-semibold">{t("Repo guidance")}</h2>
      {list && (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-ink/70">
          <span>{t("Added to")}</span>
          {list.prompts.map((id) => <span key={id} className="font-mono text-xs">{id}</span>)}
        </p>
      )}
      <List>
        {data.map((g) => (
          <li key={g.repo} className="flex items-center gap-1 pr-2">
            <Link to={`/repos/${encodeURIComponent(g.repo)}#guidance`} className="flex min-h-12 min-w-0 flex-1 items-center rounded px-3 py-2.5 hover:bg-ink/[0.04]">
              <span className="min-w-0 flex-1">
                <span className="block text-md font-medium">{g.repo}</span>
                <span className="block text-sm text-ink/70">
                  {g.rev === null ? t("None") : <>r{g.rev}{g.author ? ` · ${g.author}` : ""}{g.at ? <> · <TimeAgo iso={g.at} /></> : null}</>}
                </span>
              </span>
            </Link>
            {g.mayEdit && (
              <Link to={`/repos/${encodeURIComponent(g.repo)}#guidance`} aria-label={t("Edit guidance of {repo}", { repo: g.repo })}
                className="inline-flex min-h-11 items-center gap-1 rounded px-3 text-sm text-accent-ink hover:underline">
                <PencilSimpleIcon aria-hidden />{t("Edit")}
              </Link>
            )}
          </li>
        ))}
      </List>
    </section>
  );
}

export function EnvironmentsView(props: ViewProps) {
  const q = useQuery("envs", (a) => a.envs.list(), { pollMs: 30_000 });
  if (props.params.id) return <PhoneEnvs {...props} />;
  return (
    <RefPage title={t("Environments")}>
      <ErrorLine error={q.error?.message} />
      {!q.data ? (
        <Loading />
      ) : (
        <List>
          {q.data.map((e) => (
            <li key={e.id} className="flex items-center gap-3 px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-md font-medium">{e.label}</span>
                <span className="block text-sm text-ink/70">{t("{running} of {slots} in use", { running: e.running, slots: e.slots })}</span>
              </span>
              {!e.enabled ? <Badge>{t("Disabled")}</Badge> : e.pausedReason ? <Badge tone="warn">{t("Paused")}</Badge> : e.online ? <Badge tone="ok">{t("Online")}</Badge> : <Badge tone="bad">{t("Offline")}</Badge>}
            </li>
          ))}
        </List>
      )}
      <div className="flex flex-col gap-1">
        <Fold title={<span className="font-medium">{t("Details and settings")}</span>}>
          <div className="py-2"><EnvsPanel /></div>
        </Fold>
        <Fold title={<span className="font-medium">{t("Workspaces")}</span>}>
          <div className="py-2"><WorkspacesList /></div>
        </Fold>
        <Fold title={<span className="font-medium">{t("Caches")}</span>}>
          <div className="py-2"><Caches /></div>
        </Fold>
        <Fold title={<span className="font-medium">{t("Recent tasks")}</span>}>
          <div className="py-2"><Tasks /></div>
        </Fold>
      </div>
    </RefPage>
  );
}
