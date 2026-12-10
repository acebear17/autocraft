// The dashboard's side of the core v2 request path (design 7.3): the text a person typed goes to the same request() as GitHub,
// Discord and the agent, and the reply is its result with the item's page. POST /api/v2/request, GET /api/v2/enabled
import { request } from "../../../commands/request.ts";
import { COMMAND_TEXT_MAX } from "../../../commands/parsed.ts";
import type { Request } from "../../../commands/contract.ts";
import type { ItemKey, Via } from "../../../item/contract.ts";
import { setting, SETTINGS } from "../../../data/control/index.ts";
import { mentionNames } from "../../../github/slugs.ts";
import { HttpError } from "../../server/util.ts";
import type { Req } from "../../types.ts";
import { needVisible } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { itemResponse } from "./item.ts";
import type { RequestReply, V2Enabled, WithdrawReply } from "./shapes.ts";
import { withdraw as withdrawSaid } from "../../../commands/withdraw.ts";

/** Selected rows in one request. */
export const ITEMS_MAX = 200;

export async function enabled(db: Db): Promise<V2Enabled> {
  return { on: SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name)) };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * What a request body costs from the login's command-item budget before the request reads it: its number of items, or 1 when
 * the list is missing or empty (the text may name the item, or the composer's message goes to no item) or is not one a request
 * takes (it is refused with a 400). Items the text lists are charged beyond this when request() reads them.
 */
export function itemCount(json: unknown): number {
  const raw = obj(json).items;
  return Array.isArray(raw) && raw.length >= 1 && raw.length <= ITEMS_MAX ? raw.length : 1;
}

function itemOf(v: unknown): ItemKey {
  const o = obj(v);
  if (typeof o.repo === "string" && o.repo && Number.isInteger(o.number) && (o.number as number) > 0) return { repo: o.repo, number: o.number as number };
  throw new HttpError(400, "each item is { repo, number }");
}

/** The request the body describes; the selected items must be visible to the sender. */
async function requestOf(db: Db, req: Req): Promise<Request> {
  const body = obj(req.json);
  const text = body.text;
  if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "text is required");
  if (text.length > COMMAND_TEXT_MAX) throw new HttpError(400, `text is longer than ${COMMAND_TEXT_MAX} characters`);
  const raw = body.items ?? [];
  if (!Array.isArray(raw)) throw new HttpError(400, "items is a list");
  if (raw.length > ITEMS_MAX) throw new HttpError(400, `at most ${ITEMS_MAX} items`);
  const items = raw.map(itemOf);
  for (const repo of new Set(items.map((i) => i.repo))) await needVisible(db, req, repo);
  const head = typeof body.head === "string" && /^[0-9a-f]{7,64}$/i.test(body.head) ? body.head : undefined;
  const questionId = Number.isInteger(body.questionId) ? (body.questionId as number) : undefined;
  return {
    actor: { login: req.user.login, githubId: null },
    on: items.length === 1 ? items[0]! : null,
    items,
    text,
    via: "dashboard",
    ...(head ? { head } : {}),
    ...(questionId !== undefined ? { questionId } : {}),
  };
}

export async function send(db: Db, req: Req): Promise<RequestReply> {
  const r = await requestOf(db, req);
  // The dashboard shows a late reply on the item, takes notes, and its sender waits for the outcome; one open item is its chat.
  const result = await request(db, r, {
    canWrite: (repo) => req.user.canWrite(repo), permissionError: async (repo) => (await req.user.permissionError?.(repo)) ?? null, slug: await mentionNames(db), replyLater: true, notes: true, refuseWithoutRunner: true,
    ...(req.spendItems && { itemBudget: { charged: itemCount(req.json), max: ITEMS_MAX, spend: req.spendItems } }),
  });
  const named = result.kind === "applied" ? result.items.map((i) => i.item) : r.items;
  const one = named.length === 1 ? named[0]! : null;
  const item = one ? await itemResponse(db, req, one).catch((e) => (e instanceof HttpError ? null : Promise.reject(e))) : null;
  return { result, item };
}

/** POST /api/v2/items/:repo/:n/withdraw: the sender, or an operator, withdraws a message whose work waits for a Task Runner. */
export async function withdraw(db: Db, req: Req, via: Via = "dashboard"): Promise<WithdrawReply> {
  const number = Number(req.params.n);
  if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, "not an item number");
  const item = { repo: req.params.repo!, number };
  await needVisible(db, req, item.repo);
  const key = obj(req.json).key;
  if (typeof key !== "string" || !key || key.length > 300) throw new HttpError(400, "key is the message's key");
  const r = await withdrawSaid(db, { item, said: key, login: req.user.login, operator: req.user.role === "operator", via });
  if (!r.ok) throw new HttpError(r.code === "not-found" ? 404 : r.code === "not-yours" ? 403 : 409, r.line);
  const view = await itemResponse(db, req, item).catch((e) => (e instanceof HttpError ? null : Promise.reject(e)));
  return { line: r.line, item: view };
}
