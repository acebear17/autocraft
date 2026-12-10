import type { ReactNode } from "react";
import { cn } from "../cn";

/** A bordered list of rows separated by hairlines; put `<li>` rows in it. */
export function RowList({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cn("divide-y divide-line rounded border border-line bg-panel", className)}>{children}</ul>;
}
