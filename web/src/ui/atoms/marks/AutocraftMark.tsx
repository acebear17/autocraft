// The AutoCraft mark of the neutral build, the same drawing as web/public-neutral/autocraft-mark.svg (drawn for AutoCraft
// in this repository, MIT OR Apache-2.0).
export function AutocraftMark({ size, className }: { size: number; className?: string }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className={className} aria-hidden>
      <rect width="32" height="32" rx="7" fill="#3a6df0" />
      <path d="M9.5 24 16 8l6.5 16M12.2 18h7.6" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
