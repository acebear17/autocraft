import type { ButtonHTMLAttributes } from "react";
import { cn } from "../cn";

/** An underlined accent text button for a small action inside text (Dismiss, Clear, Select all). */
export function TextButton({ className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...rest} className={cn("text-accent-ink underline max-md:min-h-11", className)} />;
}
