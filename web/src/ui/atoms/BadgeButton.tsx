import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../cn";
import { BADGE_BASE, BADGE_TONES, type Tone } from "./Badge";

/** A badge that opens something: the same pill as `Badge`, as a button with an invisible hit area that reaches 44 px on touch screens. */
export function BadgeButton({ children, tone = "neutral", icon, className, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & { tone?: Tone; icon?: ReactNode }) {
  return (
    <button
      type="button"
      {...rest}
      className={cn(BADGE_BASE, BADGE_TONES[tone], "relative hover:brightness-125 after:absolute after:left-1/2 after:top-1/2 after:h-7 after:w-full after:-translate-x-1/2 after:-translate-y-1/2 [@media(pointer:coarse)]:after:h-11", className)}
    >
      {icon}
      {children}
    </button>
  );
}
