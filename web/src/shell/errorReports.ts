// Browser errors reach the server (POST /api/web-errors, listed by `autocraft-server web-errors`): uncaught errors,
// unhandled rejections and failed chunk loads, at most MAX_REPORTS per page load, each distinct error once. Reports
// made before the API is ready wait for it.
import type { Api } from "../api/client";
import type { WebErrorReport } from "../api/types";
import { isChunkLoadError, recoverStaleBuild } from "./staleBuild";

const MAX_REPORTS = 20;
const STACK_MAX = 4096;
// Browsers raise this for a layout that settles over two frames; it is harmless.
const IGNORED = /^(Uncaught )?ResizeObserver loop/;

let sender: Api["reportError"] | null = null;
const waiting: WebErrorReport[] = [];
const seen = new Set<string>();
let made = 0;

/** The content hash in the entry chunk's name (/assets/index-<hash>.js), which names the build this page runs. */
function buildId(): string | undefined {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]')?.src ?? "";
  return /\/assets\/index-([\w-]+)\.js$/.exec(src)?.[1];
}

/** Sends one report about `error` (an Error or anything thrown); `fallbackStack` stands in when it has no stack. */
export function reportBrowserError(error: unknown, fallbackStack?: string): void {
  const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "unknown error")).slice(0, 1000);
  if (IGNORED.test(message) || made >= MAX_REPORTS) return;
  const stack = ((error instanceof Error && error.stack) || fallbackStack || "").slice(0, STACK_MAX) || undefined;
  const key = `${message}\n${stack ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  made++;
  const report: WebErrorReport = { message, stack, path: location.pathname, build: buildId(), userAgent: navigator.userAgent };
  if (sender) void sender(report);
  else waiting.push(report);
}

/** Listens for uncaught errors, unhandled rejections and Vite's failed preloads; a failed chunk load also reloads onto the current build. */
export function installErrorReports(): void {
  window.addEventListener("error", (e) => {
    reportBrowserError(e.error ?? e.message, e.filename ? `at ${e.filename}:${e.lineno}:${e.colno}` : undefined);
  });
  window.addEventListener("unhandledrejection", (e) => {
    reportBrowserError(e.reason);
    if (isChunkLoadError(e.reason)) recoverStaleBuild();
  });
  // A dynamic import (or its preloads) failed. Cancelling the event makes the import resolve to nothing; lazyView
  // waits on that while the page reloads.
  window.addEventListener("vite:preloadError", (e) => {
    reportBrowserError((e as Event & { payload?: unknown }).payload);
    if (recoverStaleBuild() === "reloading") e.preventDefault();
  });
}

/** Sends the waiting reports and every later one through `api`. */
export function startErrorReports(api: Api): void {
  sender = (r) => api.reportError(r);
  for (const r of waiting.splice(0)) void sender(r);
}
