// The item header's duplicates marker and the list it opens: the items the duplicate check paired with this one, the one kept
// as the main item first.
import { useState } from "react";
import { CopySimpleIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemDuplicate } from "../../../api/v2";
import { Badge } from "../../../ui/atoms/Badge";
import { BadgeButton } from "../../../ui/atoms/BadgeButton";
import { Dialog } from "../../../ui/molecules/Dialog";
import { ItemRef } from "../../../ui/molecules/ItemRef";

export function Duplicates({ items }: { items: ItemDuplicate[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const label = items.length === 1 ? t("1 duplicate") : t("{n} duplicates", { n: items.length });
  return (
    <>
      <BadgeButton tone="warn" icon={<CopySimpleIcon aria-hidden weight="bold" />} aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</BadgeButton>
      <Dialog open={open} onClose={() => setOpen(false)} title={t("Duplicates")} flush>
        <ul className="divide-y divide-line">
          {items.map((d) => (
            <li key={d.item.number} className="relative flex flex-col gap-1 px-4 py-2.5 hover:bg-ink/[0.03]">
              <ItemRef repo={d.item.repo} number={d.item.number} kind={d.kind} state={d.state} draft={d.draft} title={d.title} stretch />
              {d.main && <Badge tone="accent" className="ml-6 self-start">{t("Kept as the main item")}</Badge>}
            </li>
          ))}
        </ul>
      </Dialog>
    </>
  );
}
