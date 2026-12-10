import { lazy, type ComponentType } from "react";
import { matchPath } from "react-router-dom";
import type { FeatureModule, ViewProps } from "./types";
import { reportBrowserError } from "../shell/errorReports";
import { isChunkLoadError, recoverStaleBuild } from "../shell/staleBuild";

type LazyView = ComponentType<ViewProps> & { preload?: () => void };

/**
 * A view component loaded on first render. The registry declares routes and commands from the
 * module's small index file; the code behind a view loads as its own chunk when its route opens.
 */
export function lazyView<K extends string>(load: () => Promise<Record<K, ComponentType<ViewProps>>>, name: K): ComponentType<ViewProps> {
  const view: LazyView = lazy<ComponentType<ViewProps>>(() =>
    load().then(
      // No module: the vite:preloadError handler cancelled the failure because the page is reloading.
      (m: Record<K, ComponentType<ViewProps>> | undefined) => (m ? { default: m[name] } : untilReload()),
      (e: unknown) => {
        if (!isChunkLoadError(e)) throw e;
        reportBrowserError(e);
        if (recoverStaleBuild() === "reloading") return untilReload();
        throw e;
      },
    ),
  );
  // A failed preload is handled when the view renders and loads again.
  view.preload = () => void load().catch(() => {});
  return view;
}

/** Keeps the view suspended while the page reloads. */
const untilReload = () => new Promise<never>(() => {});

const preload = (c: unknown) => (c as LazyView | undefined)?.preload?.();

/** Starts loading the chunks of the view that `pathname` opens, before the shell has rendered it. */
export function preloadRoute(modules: FeatureModule[], pathname: string): void {
  for (const m of modules)
    for (const { path, view } of m.routes) {
      if (!matchPath({ path: path === "/" ? "/" : `/${path}`, end: true }, pathname)) continue;
      for (const c of [view.phone, view.toolbar, ...view.panels.map((p) => p.component)]) preload(c);
      return;
    }
}

/** Loads every view's chunks once the page is idle, so later navigation does not wait for code. */
export function preloadAll(modules: FeatureModule[]): void {
  const run = () => {
    for (const m of modules) {
      for (const { view } of m.routes) for (const c of [view.phone, view.toolbar, ...view.panels.map((p) => p.component)]) preload(c);
    }
  };
  window.addEventListener("load", () => setTimeout(() => ("requestIdleCallback" in window ? requestIdleCallback(run, { timeout: 5000 }) : run()), 1000), { once: true });
}
