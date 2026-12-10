// The GitHub tab of the item page: the item's text, its CI summary and its conversation as the mirror holds them.
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import { Pending } from "../../../ui/atoms/Pending";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { Markdown } from "../../../ui/molecules/Markdown";

export function GithubTab({ repo, number }: { repo: string; number: number }) {
  const { data: g, error } = useQuery(`v2:github:${repo}#${number}`, (a) => a.v2.github(repo, number));
  if (!g || g.item.repo !== repo || g.item.number !== number) return <Pending error={error} />;
  return (
    <div className="flex flex-col gap-4">
      {(g.ci || g.ciLog) && (
        <p className="flex flex-wrap items-center gap-x-3 text-sm text-ink/70">
          {g.ci && <span>{t("CI")}: {g.ci}</span>}
          {g.ciLog && <a href={g.ciLog} target="_blank" rel="noreferrer" className="text-accent-ink hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center">{t("AutoCraft CI log")}</a>}
        </p>
      )}
      {g.body ? <Markdown source={g.body} /> : <p className="text-sm text-ink/60">{t("No description.")}</p>}
      <section aria-labelledby={`comments-${number}`}>
        <h2 id={`comments-${number}`} className="mb-1 text-sm font-semibold">{t("Conversation")}</h2>
        {g.comments.length === 0 ? <p className="text-sm text-ink/60">{t("No comments.")}</p> : (
          <ol className="flex flex-col gap-3">
            {g.comments.map((c) => (
              <li key={c.id} className="rounded border border-line bg-panel p-3">
                <p className="mb-1 flex flex-wrap gap-x-2 text-xs text-ink/60">
                  <span className="font-medium text-ink/80">{c.author ?? t("unknown")}</span>
                  {c.reviewState && <span>{c.reviewState.toLowerCase()}</span>}
                  {c.at && <TimeAgo iso={c.at} />}
                </p>
                <Markdown source={c.body} />
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
