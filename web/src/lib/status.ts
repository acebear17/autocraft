import type { ViewLabel } from "../api/v2";
import type { Tone } from "../ui/atoms/Badge";

/** The badge tone of each state label, the same on every page. */
export const STATE_TONE: Record<ViewLabel, Tone> = {
  "Not started": "neutral", Working: "accent", "Waiting for author": "warn", Waiting: "warn", "Needs answer": "bad", "On hold": "neutral", Backlog: "neutral", Merged: "merged", Closed: "neutral",
};
