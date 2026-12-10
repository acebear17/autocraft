// A page of an earlier build asks for a chunk no server has any more, or the access proxy in front of the dashboard
// answers an asset request with its sign-in page: the dynamic import fails. Reloading loads the current build (or the
// proxy's sign-in). The last reload's time is kept in sessionStorage, so a chunk that still fails after a reload shows
// the bar (StaleBuildBar) instead of reloading again.
import { useSyncExternalStore } from "react";

const RELOAD_KEY = "autocraft.staleBuildReloadAt";
const RELOAD_WINDOW_MS = 60_000;

// Chrome, Firefox and Safari word a failed module load differently; the MIME line is an HTML page served for a script.
const CHUNK_ERROR = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Failed to load module script|not a valid JavaScript MIME type/i;

let reloading = false;
let shown = false;
const listeners = new Set<() => void>();

export function isChunkLoadError(e: unknown): boolean {
  return CHUNK_ERROR.test(e instanceof Error ? e.message : String(e ?? ""));
}

function show(): "shown" {
  if (!shown) {
    shown = true;
    for (const fn of listeners) fn();
  }
  return "shown";
}

/**
 * Reloads the page, once: "reloading" when it does. When the page already reloaded for this within the last minute,
 * or sessionStorage cannot keep the time (a reload could then loop), it shows the bar instead and returns "shown".
 */
export function recoverStaleBuild(): "reloading" | "shown" {
  if (reloading) return "reloading";
  const now = Date.now();
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0;
    if (now - last >= 0 && now - last < RELOAD_WINDOW_MS) return show();
    sessionStorage.setItem(RELOAD_KEY, String(now));
  } catch {
    return show();
  }
  reloading = true;
  location.reload();
  return "reloading";
}

/** Whether the bar is up: a chunk failed again right after a reload. */
export function useStaleBuildShown(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => shown,
  );
}
