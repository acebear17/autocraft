// The list of feature modules. Adding a feature means adding its module here; the shell builds routes, panels and shortcut help
// from these declarations.
import type { FeatureModule } from "./types";
import { setListPages } from "../api/scope";
import { maintainHomeModule } from "../modules/maintain/home";
import { maintainQueueModule } from "../modules/maintain/queue";
import { maintainMergeTrainModule } from "../modules/maintain/merge-train";
import { maintainItemsModule } from "../modules/maintain/items";
import { maintainItemModule } from "../modules/maintain/item";
import { helpModule } from "../modules/help";
import { runnerModule } from "../modules/runner";
import { referenceModule } from "../modules/reference";
import { adminHubModule } from "../modules/admin/hub";
import { auditModule, contributorsModule } from "../modules/admin";
import { agentsModule } from "../modules/agents";
import { workspacesModule } from "../modules/workspaces";
import { connectModule } from "../modules/connect";
import { pipelineModule } from "../modules/pipeline";
import { mainCiModule } from "../modules/mainci";
import { statsModule } from "../modules/progress";
import { overviewModule } from "../modules/overview";
import { downloadsModule } from "../modules/downloads";
import { similarModule } from "../modules/similar";

export const modules: FeatureModule[] = [
  maintainHomeModule,
  overviewModule,
  maintainQueueModule,
  maintainMergeTrainModule,
  helpModule,
  runnerModule,
  maintainItemsModule,
  maintainItemModule,
  referenceModule,
  adminHubModule,
  agentsModule,
  workspacesModule,
  contributorsModule,
  auditModule,
  connectModule,
  pipelineModule,
  mainCiModule,
  similarModule,
  statsModule,
  downloadsModule,
];

setListPages(modules.flatMap((m) => m.routes.filter((r) => r.scoped).map((r) => r.path)));
