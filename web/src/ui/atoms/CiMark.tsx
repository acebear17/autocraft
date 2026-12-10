import { CheckCircleIcon, CircleDashedIcon, XCircleIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { cn } from "../cn";

/** The CI result as an icon with a name for screen readers. */
export function CiMark({ ci }: { ci: "green" | "red" | "pending" }) {
  const [Icon, cls, label] = ci === "green" ? [CheckCircleIcon, "text-ok", t("CI passed")] : ci === "red" ? [XCircleIcon, "text-bad", t("CI failed")] : [CircleDashedIcon, "text-warn", t("CI running")];
  return <span role="img" aria-label={label} title={label} className={cn("relative z-10 inline-flex items-center", cls)}><Icon weight="bold" /></span>;
}
