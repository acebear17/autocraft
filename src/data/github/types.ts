import type { Selectable } from "kysely";
import type { DB } from "../../db/types.ts";
import type { RefKey } from "../mirror/types.ts";

export type { RefKey };
export type CommandRow = Selectable<DB["github_commands"]>;
export type NewCommand = Pick<CommandRow, "comment_id" | "repo" | "number" | "pr" | "login" | "github_id" | "created_at" | "requested_at" | "parsed">;
export type CommandState = "done" | "refused" | "ignored" | "expired" | "asked";
export type CommandSettle = { commentId: number; state: CommandState; result: string | null; reply: boolean; allowed: boolean; at: string };
export type CommandProgress = { commentId: number; triedAt?: string; retryInc?: boolean; reply?: "posted" | "failed" | "none" };
export type StatusRow = Selectable<DB["pr_status_comments"]>;
