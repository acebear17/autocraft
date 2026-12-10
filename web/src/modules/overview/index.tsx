// The Overview: whether AutoCraft is healthy or stuck. Everyone signed in sees it; the parts only operators and maintainers may see
// come back empty for the others and say so.
import type { FeatureModule } from "../../registry/types";
import { lazyView } from "../../registry/lazyView";
import { t } from "../../../../src/i18n/index.ts";

const OverviewView = lazyView(() => import("./views"), "OverviewView");

export const overviewModule: FeatureModule = {
  id: "overview",
  permission: "viewer",
  commands: [{ id: "go-overview", keys: "g o", label: t("Go to overview"), group: "Go to" }],
  routes: [{ path: "overview", scoped: true, view: { id: "overview", title: t("Overview"), phone: OverviewView, panels: [{ id: "main", title: t("Overview"), component: OverviewView, defaultSize: 100 }] } }],
};
