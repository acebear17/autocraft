// Response shapes of the dashboard API on the new core (`/api/v2`). The one definition is src/dash/api/v2/shapes.ts; this file
// re-exports it, with the contract types the pages name.
import type { Command, RequestResult } from "../../../src/commands/contract.ts";
import type { EventKind, ItemKey, ItemKind, Part, ViewLabel } from "../../../src/item/contract.ts";
import type { InfraLayer, Outcome, TaskKind, TaskState } from "../../../src/task/contract.ts";

export type * from "../../../src/dash/api/v2/shapes.ts";
export type { CarFeedEntry, CarWait } from "../../../src/merge/car-feed.ts";
export type { CarLanding, NextCarLanding } from "../../../src/merge/landing.ts";
export type { Command, RequestResult, ItemKey, ItemKind, Part, ViewLabel, EventKind, TaskKind, TaskState, Outcome, InfraLayer };
