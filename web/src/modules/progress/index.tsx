import type { FeatureModule } from "../../registry/types";
import { lazyView } from "../../registry/lazyView";
import { t } from "../../../../src/i18n/index.ts";

const StatsView = lazyView(() => import("./stats"), "StatsView");

export const statsModule: FeatureModule = {
  id: "stats",
  permission: "viewer",
  routes: [{ path: "stats", scoped: true, view: { id: "stats", title: t("Stats"), phone: StatsView, panels: [{ id: "main", title: t("Stats"), component: StatsView, defaultSize: 100 }] } }],
};
