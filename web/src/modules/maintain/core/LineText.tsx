// A state line as text, with the merge car's integration PR ("#130") as a link to GitHub when the item is in a car that has one.
import type { StateFields } from "../../../api/v2";
import { t } from "../../../../../src/i18n/index.ts";
import { TextLink } from "../../../ui/atoms/TextLink";

export function LineText({ line, queue }: { line: string; queue?: StateFields["queue"] }) {
  const pr = queue?.car?.pr;
  const at = pr ? line.indexOf(`(#${pr.number})`) : -1;
  if (!pr || at < 0) return <>{line}</>;
  const mark = `#${pr.number}`;
  return (
    <>
      {line.slice(0, at + 1)}
      <TextLink href={pr.url} className="relative z-10" aria-label={t("Integration PR #{n} on GitHub", { n: pr.number })}>{mark}</TextLink>
      {line.slice(at + 1 + mark.length)}
    </>
  );
}
