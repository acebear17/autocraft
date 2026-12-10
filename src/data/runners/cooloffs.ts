// Cool-offs of Task Runner credentials after repeated drops or failures (`remote_runner_cooloffs`, `remote_lease_drops`) (package runners-b).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { scaled } from "../../remote/time-scale.ts";
import { addAudit } from "../control/index.ts";
import { DROP_COOLOFF_RESET_MS } from "./calls-shared.ts";
import { dropSnapshotCache } from "./snapshot-cache.ts";

/** Lease drops of one credential within DROP_WINDOW_MS that start its cool-off. */
export const DROP_LIMIT = 3;
export const DROP_WINDOW_MS = scaled(2 * 3600_000);
/** A token's drops count at most once in this long: one outage or one stuck machine is one drop. */
export const DROP_DEDUPE_MS = scaled(10 * 60_000);
/** How long a credential's first drop cool-off lasts; each one within DROP_COOLOFF_RESET_MS of the previous doubles it, up to DROP_COOLOFF_MAX_MS. */
export const COOLOFF_MS = scaled(15 * 60_000);
export const DROP_COOLOFF_MAX_MS = scaled(2 * 3600_000);
/** Failed replies in a row, within FAILURE_WINDOW_MS of the first, that start a cool-off. */
export const FAILURE_LIMIT = 5;
export const FAILURE_WINDOW_MS = scaled(30 * 60_000);
/** How long failed replies cool a credential off. */
export const FAILURE_COOLOFF_MS = scaled(3600_000);

export const DROP_REASON = `its leases were lost ${DROP_LIMIT} times within 2 hours (no heartbeat, or past the call's time limit)`;
/** `gaveBack`: why the drop that started the cool-off was a give-back of a bound call (giveBackCheck), else a lost lease. */
const dropReason = (ms: number, gaveBack?: string) =>
  `${gaveBack ? `it gave its calls back ${DROP_LIMIT} times within 2 hours (${gaveBack})` : DROP_REASON}; cooling off for ${Math.round(ms / 60_000)} minutes`;
export const FAILURE_REASON = `it failed ${FAILURE_LIMIT} calls in a row within 30 minutes`;

/** One Task Runner credential and its user. */
export type CoolRunner = { tokenId: number; login: string };
/** A live cool-off: until when (ISO) and why. */
export type Cooloff = { until: string; reason: string };

/** A lost lease, or with `gaveBack` (why, in words) a bound call its runner gave back. */
export type Drop = CoolRunner & { callId: number; gaveBack?: string };
type Held = { tokenId: number; callId: number | null; at: number; isNew: boolean; login: string };

const cooloffRow = (r: CoolRunner, until: number, reason: string) => ({ token_id: r.tokenId, login: r.login, until, reason, failures: 0, failures_since: null });

/**
 * Records dropped leases and given-back calls (Drop): one read of the recent drops of the batch's tokens, the rule applied in order over the batch in memory (a token's
 * drops count once per DROP_DEDUPE_MS, a call the same token lost again within the window counts once, the DROP_LIMIT-th drop of a token
 * within the window starts its cool-off and forgets its drops), then the cool-offs, the delete of the cooled tokens' drops, the surviving
 * new drops and the audit rows. The result equals calling the rule once per drop, in order. Returns the tokens that started a cool-off.
 * Drops of credentials of two or more logins within DROP_DEDUPE_MS are one server-side outage: they are not recorded and start no cool-off.
 * A credential's cool-off lasts dropCooloffMs of the drop cool-offs it had in the last DROP_COOLOFF_RESET_MS.
 */
export const dropCooloffMs = (previous: number): number => Math.min(COOLOFF_MS * 2 ** previous, DROP_COOLOFF_MAX_MS);

export async function noteDrops(db: Db, drops: Drop[], now: number): Promise<number[]> {
  if (!drops.length) return [];
  const q = queryDb(db);
  const tokens = [...new Set(drops.map((d) => d.tokenId))];
  const held: Held[] = (await q.all(q.k.selectFrom("main.remote_lease_drops").select(["token_id", "login", "call_id", "at"]).where("at", ">=", now - DROP_WINDOW_MS)
    .where(kx.inList(db, "token_id", tokens, "bigint"))))
    .map((r) => ({ tokenId: Number(r.token_id), login: r.login ?? "", callId: r.call_id === null ? null : Number(r.call_id), at: Number(r.at), isNew: false }));
  const recent = held.filter((h) => h.at > now - DROP_DEDUPE_MS);
  if (new Set([...recent.map((h) => h.login), ...drops.map((d) => d.login)].map((l) => l.toLowerCase())).size >= 2) {
    if (recent.length) await db.write(async () => {
      await q.run(q.k.deleteFrom("main.remote_lease_drops").where("at", ">", now - DROP_DEDUPE_MS).where(kx.inList(db, "token_id", tokens, "bigint")));
    });
    return [];
  }
  const cooled = new Map<number, CoolRunner & { gaveBack?: string }>();
  for (const d of drops) {
    if (held.some((h) => h.tokenId === d.tokenId && (h.at > now - DROP_DEDUPE_MS || h.callId === d.callId))) continue;
    held.push({ tokenId: d.tokenId, login: d.login, callId: d.callId, at: now, isNew: true });
    if (held.filter((h) => h.tokenId === d.tokenId).length >= DROP_LIMIT) {
      cooled.set(d.tokenId, { tokenId: d.tokenId, login: d.login, ...(d.gaveBack && { gaveBack: d.gaveBack }) });
      for (let i = held.length - 1; i >= 0; i--) if (held[i]!.tokenId === d.tokenId) held.splice(i, 1);
    }
  }
  const fresh = held.filter((h) => h.isNew);
  if (!fresh.length && !cooled.size) return [];
  await db.write(async () => {
    if (cooled.size) {
      const list = [...cooled.values()];
      const prior = new Map((await q.all(q.k.selectFrom("main.remote_runner_cooloffs").select(["token_id", "drop_cooloffs", "drop_cooloff_at"]).where(kx.inList(db, "token_id", [...cooled.keys()], "bigint"))))
        .map((r) => [Number(r.token_id), r.drop_cooloff_at !== null && Number(r.drop_cooloff_at) > now - DROP_COOLOFF_RESET_MS ? Number(r.drop_cooloffs) : 0] as const));
      const lasts = new Map(list.map((r) => [r.tokenId, dropCooloffMs(prior.get(r.tokenId) ?? 0)] as const));
      await q.run(q.k.insertInto("main.remote_runner_cooloffs").values(list.map((r) => ({ ...cooloffRow(r, now + lasts.get(r.tokenId)!, dropReason(lasts.get(r.tokenId)!, r.gaveBack)), drop_cooloffs: (prior.get(r.tokenId) ?? 0) + 1, drop_cooloff_at: now })))
        .onConflict((oc) => oc.column("token_id").doUpdateSet(kx.excluded(["login", "until", "reason", "failures", "failures_since", "drop_cooloffs", "drop_cooloff_at"]))));
      await q.run(q.k.deleteFrom("main.remote_lease_drops").where(kx.inList(db, "token_id", [...cooled.keys()], "bigint")));
      await addAudit(db, list.map((r) => ({ login: r.login, action: "remote-cooloff", target: r.login, details: { tokenId: r.tokenId, until: now + lasts.get(r.tokenId)!, reason: dropReason(lasts.get(r.tokenId)!, r.gaveBack) } })));
    }
    if (fresh.length) await q.run(q.k.insertInto("main.remote_lease_drops").values(fresh.map((h) => ({ token_id: h.tokenId, login: h.login, call_id: h.callId, at: h.at }))));
  });
  dropSnapshotCache(db);
  return [...cooled.keys()];
}

/** Counts a failed reply against the credential; cools it off at the limit. */
export async function noteFailure(db: Db, runner: CoolRunner, now: number): Promise<void> {
  const q = queryDb(db);
  await db.write(async () => {
    const r = await q.get(q.k.selectFrom("main.remote_runner_cooloffs").select(["failures", "failures_since"]).where("token_id", "=", runner.tokenId));
    const fresh = !r || r.failures_since === null || Number(r.failures_since) < now - FAILURE_WINDOW_MS;
    const failures = fresh ? 1 : Number(r.failures) + 1;
    if (failures >= FAILURE_LIMIT) {
      // The cool-off's audit row is outside the failure count's domain (failLease declares calls:runner:<token>).
      db.requireWriter("a Task Runner's cool-off and its audit");
      await q.run(q.k.insertInto("main.remote_runner_cooloffs").values(cooloffRow(runner, now + FAILURE_COOLOFF_MS, FAILURE_REASON))
        .onConflict((oc) => oc.column("token_id").doUpdateSet(kx.excluded(["login", "until", "reason", "failures", "failures_since"]))));
      await q.run(q.k.deleteFrom("main.remote_lease_drops").where("token_id", "=", runner.tokenId));
      await addAudit(db, [{ login: runner.login, action: "remote-cooloff", target: runner.login, details: { tokenId: runner.tokenId, until: now + FAILURE_COOLOFF_MS, reason: FAILURE_REASON } }]);
      return;
    }
    await q.run(q.k.insertInto("main.remote_runner_cooloffs").values({ token_id: runner.tokenId, login: runner.login, failures, failures_since: fresh ? now : r!.failures_since })
      .onConflict((oc) => oc.column("token_id").doUpdateSet(kx.excluded(["failures", "failures_since"]))));
  });
  dropSnapshotCache(db);
}

/** Resets the credentials' failure counts; joins `submitLease`'s transaction. */
export async function noteSuccess(db: Db, tokenIds: number[]): Promise<void> {
  if (!tokenIds.length) return;
  const q = queryDb(db);
  await q.run(q.k.updateTable("main.remote_runner_cooloffs").set({ failures: 0, failures_since: null }).where(kx.inList(db, "token_id", tokenIds, "bigint")).where("failures", ">", 0));
}

/**
 * Ends the cool-offs of one credential, or of every credential of a login, deletes their drops and audits each one that was cooling off.
 * Returns the tokens that were cooling off.
 */
export async function clearCooloff(db: Db, target: { tokenId: number } | { login: string }, by: string, now: number): Promise<number[]> {
  const q = queryDb(db);
  const was = await db.write(async () => {
    const gone = "tokenId" in target
      ? await q.all(q.k.deleteFrom("main.remote_runner_cooloffs").where("token_id", "=", target.tokenId).returning(["token_id", "login", "until"]))
      : await q.all(q.k.deleteFrom("main.remote_runner_cooloffs").where("login", "=", target.login).returning(["token_id", "login", "until"]));
    if ("tokenId" in target) await q.run(q.k.deleteFrom("main.remote_lease_drops").where("token_id", "=", target.tokenId));
    else await q.run(q.k.deleteFrom("main.remote_lease_drops").where("login", "=", target.login));
    const cooling = gone.filter((g) => g.until != null && Number(g.until) > now);
    if (cooling.length) await addAudit(db, cooling.map((g) => ({ login: by, action: "remote-cooloff-clear", target: g.login, details: { tokenId: Number(g.token_id) } })));
    return cooling.map((g) => Number(g.token_id));
  });
  dropSnapshotCache(db);
  return was;
}

/** Live cool-offs per credential. */
export async function loadCooloffs(db: Db, tokenIds: number[], now: number): Promise<Map<number, Cooloff>> {
  if (!tokenIds.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_runner_cooloffs").select(["token_id", "until", "reason"]).where("until", ">", now).where(kx.inList(db, "token_id", tokenIds, "bigint")));
  return new Map(rows.map((r) => [Number(r.token_id), { until: new Date(Number(r.until)).toISOString(), reason: r.reason ?? DROP_REASON }] as const));
}
