// POST /api/web-errors: a signed-in page reports an uncaught error or unhandled rejection (web/src/shell/errorReports.ts).
import type { WebErrorReport } from "../../../web/src/api/types.ts";
import { addWebError } from "../../data/control/index.ts";
import type { Db } from "../../db/index.ts";
import { HttpError } from "../server/util.ts";
import type { Req } from "../types.ts";

const MESSAGE_MAX = 1000;
const STACK_MAX = 4096;
const PATH_MAX = 300;
const BUILD_MAX = 64;
const AGENT_MAX = 300;

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.slice(0, max) : null);

/** Stores the report under the session's login, with the server's time; a report past the login's daily allowance is dropped. */
export async function report(db: Db, req: Req): Promise<void> {
  const b = (req.json ?? {}) as Partial<Record<keyof WebErrorReport, unknown>>;
  const message = text(b.message, MESSAGE_MAX);
  if (!message) throw new HttpError(400, "message is required");
  // Only the path: a query or fragment can carry search text or tokens.
  const path = text(typeof b.path === "string" ? b.path.split(/[?#]/)[0] : null, PATH_MAX);
  await addWebError(db, {
    at: new Date().toISOString(), login: req.user.login, message, stack: text(b.stack, STACK_MAX), path,
    build: text(b.build, BUILD_MAX), userAgent: text(b.userAgent, AGENT_MAX),
  });
}
