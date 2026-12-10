import type { ButtonHTMLAttributes } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { cn } from "../cn";

const cls = "inline-flex h-11 items-center gap-1.5 rounded border border-line-strong bg-raised px-2.5 text-sm text-ink/80 hover:bg-ink/[0.06] hover:text-ink max-md:px-3";

/** A bordered control that looks the same as a link (`to`) or a button (no `to`). */
export function ButtonLink(props: (LinkProps & { to: string }) | (ButtonHTMLAttributes<HTMLButtonElement> & { to?: undefined })) {
  if (props.to !== undefined) return <Link {...props} className={cn(cls, props.className)} />;
  const { className, ...rest } = props;
  return <button type="button" {...rest} className={cn(cls, className)} />;
}
