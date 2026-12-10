// Steering a running call: a message for a call that a Task Runner runs now, which the runner writes to the harness as a further
// user turn (protocol TaskBundle.steer). The message is queued for the call's live lease and goes out in its heartbeat replies until a
// heartbeat acknowledges it (calls.ts leaseHeartbeat). A call that is not leased, or whose lease cannot be steered (a runner before
// protocol 6 or older than STEER_HELPER, Codex, a call without stream-json output), takes no message: the sender is told it was not delivered and falls back.
import type { ItemRef } from "../../web/src/api/types.ts";
import { HttpError } from "../dash/server/util.ts";
import type { Role } from "../dash/types.ts";
import type { Db } from "../db/index.ts";
import { addAudit } from "../data/control/index.ts";
import { insertSteer, loadSteers, loadSteerTarget, type SteerRecord } from "../data/runners/index.ts";
import { scrub } from "../runner/scrub.ts";
import { STEER_HELPER } from "./calls.ts";
import { STEER_PENDING_MAX, STEER_TEXT_MAX } from "./protocol.ts";

/** The longest sender name kept with a message. */
export const STEER_BY_MAX = 100;

/** Queued as message `seq` of the call; or not delivered, with the reason. */
export type SteerResult = { queued: true; seq: number } | { delivered: false; reason: string };

const plain = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ");

/**
 * Queues `text` for the running call `callId`, sent by `by` (a login, or the part of AutoCraft that sends it). The text is scrubbed
 * of credentials and must hold 1 to STEER_TEXT_MAX characters (HttpError 400 otherwise). Not delivered: no such call, a call that is
 * not running on a Task Runner now (queued, or ended), a lease that is already lost, or a lease that cannot be steered.
 */
export async function steerCall(db: Db, callId: number, text: string, by: string, nowMs: number = Date.now()): Promise<SteerResult> {
  const body = scrub(plain(text)).trim();
  if (!body) throw new HttpError(400, "the message is empty");
  if (body.length > STEER_TEXT_MAX) throw new HttpError(400, `the message is ${body.length} characters, over the ${STEER_TEXT_MAX} a steer message takes`);
  const sender = plain(by).replace(/\s+/g, " ").trim().slice(0, STEER_BY_MAX) || "autocraft";
  const r = await insertSteer(db, { callId, text: body, by: sender, now: nowMs });
  if (r === "full") return { delivered: false, reason: `${STEER_PENDING_MAX} messages already wait for the Task Runner to take them; send this one after it has` };
  if (r === "lost") return { delivered: false, reason: "the Task Runner running the call stopped answering: its lease is lost" };
  if (r === "unsteerable") return { delivered: false, reason: `the Task Runner running the call cannot steer it (a runner before protocol 6 or older than the steering minimum ${STEER_HELPER}, a Codex harness, or a call without stream-json output)` };
  if ("state" in r) return { delivered: false, reason: r.state === null ? "no such model call" : r.state === "queued" ? "the call is not running: it waits for a Task Runner" : `the call is not running: it is ${r.state}` };
  return { queued: true, seq: r.seq };
}

/**
 * The call's messages, oldest first: delivered (acknowledged), pending (its lease has not ended; a lost lease too, until the
 * lease expiry) or not delivered (that lease ended first). A person reads it through steersByUser (`model_call_steers`,
 * `autocraft steer-status`).
 */
export async function steerState(db: Db, callId: number): Promise<SteerRecord[]> {
  return await loadSteers(db, callId);
}

export type Steerer = { login: string; role: Role; canWrite: (repo: string) => Promise<boolean> };

const targetOf = (refs: ItemRef[]): string | null => (refs.length ? `${refs[0]!.repo}#${refs[0]!.number}` : null);

/**
 * The call a person may steer, or read the messages of: an operator, or a maintainer with write access to every repo the call
 * names; a call that names no repo is for operators only. HttpError 403 otherwise, 404 for no such call; `verb` names the act
 * in the plural and the singular ("steer", "steers").
 */
async function requireSteerer(db: Db, user: Steerer, callId: number, [verb, verbs]: [string, string]): Promise<NonNullable<Awaited<ReturnType<typeof loadSteerTarget>>>> {
  if (user.role !== "operator" && user.role !== "maintainer") throw new HttpError(403, `only operators and maintainers ${verb} model calls`);
  const c = await loadSteerTarget(db, callId);
  if (!c) throw new HttpError(404, "no such model call");
  if (user.role !== "operator") {
    if (!c.repos.length) throw new HttpError(403, `only operators ${verb} a call that names no repository`);
    for (const repo of c.repos) if (!(await user.canWrite(repo).catch(() => false))) throw new HttpError(403, `only an operator, or a maintainer with write access to ${repo}, ${verbs} this call`);
  }
  return c;
}

/**
 * steerCall for a person, with the permission of cancelling work: an operator, or a maintainer with write access to every repo the
 * call names; a call that names no repo is for operators only. Audited as `call-steer`, delivered or not.
 */
export async function steerByUser(db: Db, user: Steerer, callId: number, text: string, via?: string): Promise<SteerResult> {
  const c = await requireSteerer(db, user, callId, ["steer", "steers"]);
  const r = await steerCall(db, callId, text, user.login);
  await addAudit(db, [{ login: user.login, action: "call-steer", target: targetOf(c.items), details: { id: callId, promptId: c.promptId, ...("seq" in r ? { seq: r.seq } : { notDelivered: r.reason }), ...(via && { via }) } }]);
  return r;
}

/** One message of a call as its senders read it later: steerState without the text. */
export type SteerStatus = Omit<SteerRecord, "text">;

/**
 * steerState for a person, with steerByUser's permission (the messages may hold what only those who steer the call should read):
 * whether each message was delivered, still pends, or was left behind when its lease ended. Not audited; it changes nothing.
 */
export async function steersByUser(db: Db, user: Steerer, callId: number): Promise<SteerStatus[]> {
  await requireSteerer(db, user, callId, ["read the steer messages of", "reads the steer messages of"]);
  return (await steerState(db, callId)).map(({ seq, by, createdAt, deliveredAt, state }) => ({ seq, by, createdAt, deliveredAt, state }));
}
