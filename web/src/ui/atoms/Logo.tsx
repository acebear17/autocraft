import { ArtcraftMark } from "./marks/ArtcraftMark";
import { AutocraftMark } from "./marks/AutocraftMark";

// The mark of the build's branding: the AutoCraft mark in a neutral build (VITE_BRANDING=neutral), else the ArtCraft mark.
// Vite replaces the comparison with a constant, so a neutral bundle leaves the ArtCraft drawing out
// (scripts/web-branding.ts checks that it does).
export function Logo({ size = 20, className }: { size?: number; className?: string }) {
  return import.meta.env.VITE_BRANDING === "neutral" ? <AutocraftMark size={size} className={className} /> : <ArtcraftMark size={size} className={className} />;
}
