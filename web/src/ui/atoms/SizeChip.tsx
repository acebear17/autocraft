import { t } from "../../../../src/i18n/index.ts";

/** A pull request's size (S, M, XL ...) as a small outlined chip. */
export function SizeChip({ size }: { size: string }) {
  const label = t("Size {s}", { s: size });
  return <span role="img" aria-label={label} title={label} className="code relative z-10 inline-flex h-4 items-center rounded-sm border border-line-strong px-1 text-2xs text-ink/80">{size}</span>;
}
