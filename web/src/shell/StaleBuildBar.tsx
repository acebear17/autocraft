import { ArrowClockwiseIcon, WarningIcon } from "@phosphor-icons/react";
import { t } from "../../../src/i18n/index.ts";
import { Button } from "../ui/atoms/Button";
import { useStaleBuildShown } from "./staleBuild";

/**
 * A slim bar over the page, in the setup bar's place and form, when part of the page's code still failed to load right
 * after the page reloaded for it (src/shell/staleBuild.ts). The page stays usable; Reload tries again.
 */
export function StaleBuildBar() {
  const shown = useStaleBuildShown();
  return (
    <div role="status" aria-live="polite">
      {shown && (
        <section aria-label={t("Page code")} className="flex min-h-10 shrink-0 items-center gap-x-3 border-b border-warn/40 bg-warn/10 pl-4 pr-1.5 text-sm max-md:pl-3 max-md:pr-0">
          <WarningIcon aria-hidden className="shrink-0 text-warn" />
          <p className="min-w-0 flex-1 py-1.5">{t("Part of this page could not load.")}</p>
          <Button icon={ArrowClockwiseIcon} variant="ghost" size="sm" onClick={() => window.location.reload()} className="shrink-0 max-md:h-11">
            {t("Reload")}
          </Button>
        </section>
      )}
    </div>
  );
}
