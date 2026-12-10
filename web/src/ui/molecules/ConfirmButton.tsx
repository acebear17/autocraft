import { useEffect, useState } from "react";
import { Button } from "../atoms/Button";
import { cn } from "../cn";

/**
 * A destructive action that takes a second click within four seconds. `target` names what it acts on, after the visible label in the accessible name, where several such buttons share a list.
 * It disarms while `disabled` is set and whenever `reset` changes, so the confirm label it showed still describes what the second click does.
 */
export function ConfirmButton({ label, confirmLabel, loading, disabled, onConfirm, className, idle = "ghost", size = "sm", target, reset }: { label: string; confirmLabel: string; loading?: boolean; disabled?: boolean; onConfirm: () => void; className?: string; idle?: "ghost" | "secondary"; size?: "sm" | "md" | "lg"; target?: string; reset?: unknown }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (disabled) setArmed(false);
  }, [disabled]);
  useEffect(() => {
    setArmed(false);
  }, [reset]);
  return (
    <Button
      type="button"
      size={size}
      variant={armed ? "destructive" : idle}
      loading={loading}
      disabled={disabled}
      className={cn("max-md:h-11", className)}
      aria-label={target ? `${armed ? confirmLabel : label} ${target}` : undefined}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onConfirm();
      }}
    >
      {armed ? confirmLabel : label}
    </Button>
  );
}
