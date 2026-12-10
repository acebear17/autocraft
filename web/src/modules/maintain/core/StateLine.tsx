// The state label and the one state sentence every surface shows (design 8.3): the label as a badge, then the line, marked when the wait is past its bound.
import type { ReactNode } from "react";
import { t } from "../../../../../src/i18n/index.ts";
import type { StateFields, ViewLabel } from "../../../api/v2";
import { STATE_TONE } from "../../../lib/status";
import { LineText } from "./LineText";
import { Badge } from "../../../ui/atoms/Badge";
import { cn } from "../../../ui/cn";

/** The label's text in the reader's language; the label itself is the key. */
export const labelText = (l: ViewLabel): string => t(l);

export function StateLabel({ label, className }: { label: ViewLabel; className?: string }) {
  return <Badge tone={STATE_TONE[label]} className={className}>{labelText(label)}</Badge>;
}

/** `children` follow the line, as more markers of the item. */
export function StateLine({ s, className, children }: { s: Pick<StateFields, "label" | "line" | "delayed"> & { queue?: StateFields["queue"] } & { heldOutside?: boolean }; className?: string; children?: ReactNode }) {
  return (
    <p className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm", className)}>
      <StateLabel label={s.label} />
      <span className="min-w-0 break-words text-ink/80"><LineText line={s.line} queue={s.queue} /></span>
      {s.heldOutside && <Badge tone="warn">{t("Held: outside author")}</Badge>}
      {s.delayed && <Badge tone="warn">{t("Delayed")}</Badge>}
      {children}
    </p>
  );
}
