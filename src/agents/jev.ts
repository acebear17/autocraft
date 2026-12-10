// Whether Jev can be used right now. When it cannot, Haiku does Jev's work (classify, priority, duplicates).
//
// - Switched off (settings.jev_enabled = 'no'): stays off until an operator turns it on.
// - Not installed (the `jev` command cannot start): checked on every pass, cheap, until the command exists.
// - The account fails (out of credit, missing or rejected key): tried again on the first pass an hour after the last failure.
//
// - Answers cannot be read (JEV_UNREADABLE_LIMIT in a row, counted from the recorded Jev runs): same hourly retry; one readable answer ends it.
//
// The state is one settings row, settings.jev_unavailable, shown to operators.
//
// A rate limit (status 429) is not an outage: Jev is up and refuses requests for a while. It is a timed wait in its own row,
// settings.jev_rate_limit, until the time Retry-After names or, without one, a growing backoff (JEV_RATE_LIMIT_BACKOFF_MIN).
// Classify and priority send no Jev call while it runs, and their rate-limited items wait for Jev instead of going to Haiku.
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { jevCloudflareConfig } from "./jev-cloudflare.ts";
import { JEV_RATE_LIMIT_BACKOFF_MIN } from "../stages/registry.ts";
import { audit } from "../dash/audit.ts";
import type { Db } from "../db/index.ts";
import { loadRecentJevSummaries } from "../data/inference/index.ts";
import { deleteSetting, setting, settingFresh, writeSetting } from "../data/control/index.ts";

export const JEV_ENABLED_KEY = "jev_enabled";
export const JEV_UNAVAILABLE_KEY = "jev_unavailable";
/** How long after the last account failure the next pass tries Jev again. */
export const JEV_RETRY_MS = 60 * 60_000;
/** The same for a model the API does not serve: provider glitches end within minutes, and a retired model costs one failed call per try. */
export const JEV_MODEL_RETRY_MS = 10 * 60_000;

/** Consecutive Jev runs recorded as an unreadable answer that count as an outage. */
export const JEV_UNREADABLE_LIMIT = 20;
export const JEV_UNREADABLE_SUMMARY = "unreadable answer";

export type JevOutage = { kind: "off" | "missing" | "account" | "format" | "model"; reason: string; since: string; at: string };

// Through the control module, so a planner pass reads them from its snapshot.
const get = setting;
const put = writeSetting;

export const jevEnabled = async (db: Db): Promise<boolean> => await get(db, JEV_ENABLED_KEY) !== "no";

export async function jevOutage(db: Db): Promise<JevOutage | null> {
  try {
    const o = JSON.parse(await get(db, JEV_UNAVAILABLE_KEY) ?? "null") as JevOutage | null;
    return o && typeof o.since === "string" && typeof o.reason === "string" ? o : null;
  } catch { return null; }
}

const clear = async (db: Db): Promise<void> => await deleteSetting(db, JEV_UNAVAILABLE_KEY);

/** True when Jev can be reached: Cloudflare Workers AI is configured, or an executable `jev` is on PATH. */
export function jevInstalled(): boolean {
  if (jevCloudflareConfig()) return true;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, "jev"), constants.X_OK); return true; } catch { /* next directory */ }
  }
  return false;
}

// Search path, home, locale, temp and cache directories, TLS and proxy settings, and Jev's own (TYPESAFE_*, JEV_*) and its launcher's (UV_*) variables.
const JEV_ENV_KEYS = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]);
const JEV_ENV_PREFIXES = ["TYPESAFE_", "JEV_", "UV_"];

/** The whole environment of a `jev` child: the variables it needs to start and reach its API. The runner's GitHub and Claude tokens are not among them. */
export function jevEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (JEV_ENV_KEYS.has(k) || JEV_ENV_PREFIXES.some((p) => k.startsWith(p)))) out[k] = v;
  return out;
}

/** Turns Jev on or off; turning it on also forgets an earlier failure so the next pass tries it. */
export async function setJevEnabled(db: Db, on: boolean, by: string): Promise<void> {
  const was = await jevEnabled(db);
  await put(db, JEV_ENABLED_KEY, on ? "yes" : "no");
  if (on) await clear(db);
  else await put(db, JEV_UNAVAILABLE_KEY, JSON.stringify({ kind: "off", reason: "switched off", since: new Date().toISOString(), at: new Date().toISOString() } satisfies JevOutage));
  if (on !== was) await audit(db, by, "account-change", "jev", { jevEnabled: on, was });
}

/** Whether a pass may call Jev now, without writing: for readers such as the planner. */
export async function jevUsable(db: Db, nowMs: number = Date.now()): Promise<boolean> {
  if (!await jevEnabled(db)) return false;
  const o = await jevOutage(db);
  if (!o) return true;
  if (o.kind === "missing") return jevInstalled();
  if (o.kind === "account" || o.kind === "format" || o.kind === "model") return nowMs - Date.parse(o.at) >= (o.kind === "model" ? JEV_MODEL_RETRY_MS : JEV_RETRY_MS);
  return true;
}

/** Whether a pass may call Jev now. Also keeps the stored state in step with the switch and the installed command. */
export async function jevAvailable(db: Db, nowMs: number = Date.now()): Promise<boolean> {
  if (!await jevEnabled(db)) {
    if ((await jevOutage(db))?.kind !== "off") await put(db, JEV_UNAVAILABLE_KEY, JSON.stringify({ kind: "off", reason: "switched off", since: new Date(nowMs).toISOString(), at: new Date(nowMs).toISOString() } satisfies JevOutage));
    return false;
  }
  const usable = await jevUsable(db, nowMs), o = await jevOutage(db);
  // A switch turned back on or a command installed since the outage was recorded ends it; an account or format outage ends with a call that works.
  if (usable && o && o.kind !== "account" && o.kind !== "format" && o.kind !== "model") await clear(db);
  return usable;
}

/** Records a failure; `since` stays at the first failure of an outage. */
export async function markJevUnavailable(db: Db, kind: "missing" | "account" | "format" | "model", reason: string, nowMs: number = Date.now()): Promise<void> {
  const prev = await jevOutage(db);
  const at = new Date(nowMs).toISOString();
  await put(db, JEV_UNAVAILABLE_KEY, JSON.stringify({ kind, reason, since: prev?.kind === kind ? prev.since : at, at } satisfies JevOutage));
}

/**
 * A call that started at `startedMs` went through: an earlier outage or rate limit is over. One recorded after the call started (by a
 * parallel call) stays.
 */
export async function markJevWorking(db: Db, startedMs: number): Promise<void> {
  const o = await jevOutage(db);
  if (o && o.kind !== "off" && Date.parse(o.at) < startedMs) await clear(db);
  // Written only when the state changes: with no wait recorded before the call started (as a pass reads its settings, from its
  // snapshot) there is nothing to end, and a wait recorded after that reading ends at its own time.
  const seen = await jevRateLimit(db);
  if (!seen || Date.parse(seen.at) >= startedMs) return;
  // Read and deleted in one transaction, so a 429 recorded in between is not erased.
  await db.write(async () => {
    const l = parseRateLimit(await settingFresh(db, JEV_RATE_LIMIT_KEY));
    if (l && Date.parse(l.at) < startedMs) await deleteSetting(db, JEV_RATE_LIMIT_KEY);
  });
}

export const JEV_RATE_LIMIT_KEY = "jev_rate_limit";

/** The longest wait a 429 can record, whatever Retry-After says (a larger value, or a date years away, is a mistake or an attack). */
export const JEV_RATE_LIMIT_MAX_MS = 24 * 3_600_000;

/** A rate-limit wait: Jev calls wait until `until`; `at` is the last 429 recorded, `streak` the rate-limited periods in a row (from 0). */
export type JevRateLimit = { until: string; at: string; streak: number };

function parseRateLimit(raw: string | undefined): JevRateLimit | null {
  try {
    const l = JSON.parse(raw ?? "null") as JevRateLimit | null;
    return l && typeof l.until === "string" && typeof l.at === "string" && Number.isFinite(Date.parse(l.until)) && Number.isFinite(Date.parse(l.at)) && Number.isInteger(l.streak) && l.streak >= 0 ? l : null;
  } catch { return null; }
}

export async function jevRateLimit(db: Db): Promise<JevRateLimit | null> {
  return parseRateLimit(await get(db, JEV_RATE_LIMIT_KEY));
}

/**
 * The wait a 429 names, in ms from `nowMs`: the Retry-After value (seconds, or an HTTP date) that the Cloudflare path prints with
 * the response's limit headers (limitHeaders). null when it names none or it cannot be read.
 */
export function jevRetryAfterMs(stderr: string, nowMs: number = Date.now()): number | null {
  const v = /retry-after:\s*([^;)\n]+)/i.exec(stderr)?.[1]?.trim();
  if (!v) return null;
  if (/^\d+(?:\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/**
 * Records a 429: Jev calls wait `retryAfterMs` (at least a second), or without it the backoff period of the streak. A 429 while a
 * wait still runs (a parallel call hit the same limit) keeps the streak; one after the wait ended takes the next period. The wait
 * never ends earlier than one already recorded, and no wait is longer than JEV_RATE_LIMIT_MAX_MS. The row is read and written in
 * one transaction, so parallel 429s cannot shorten each other's wait.
 */
export async function markJevRateLimited(db: Db, retryAfterMs: number | null, nowMs: number = Date.now()): Promise<JevRateLimit> {
  return await db.write(async () => {
    const prev = parseRateLimit(await settingFresh(db, JEV_RATE_LIMIT_KEY));
    const prevUntil = prev ? Date.parse(prev.until) : 0;
    const streak = prev ? (prevUntil > nowMs ? prev.streak : prev.streak + 1) : 0;
    // At least a second, so a Retry-After of 0 does not let a pass send its next chunk into the same limit at once.
    const named = retryAfterMs === null ? JEV_RATE_LIMIT_BACKOFF_MIN[Math.min(streak, JEV_RATE_LIMIT_BACKOFF_MIN.length - 1)]! * 60_000 : Math.max(retryAfterMs, 1000);
    const waitMs = Math.min(named, JEV_RATE_LIMIT_MAX_MS);
    const row: JevRateLimit = { until: new Date(Math.max(nowMs + waitMs, prevUntil)).toISOString(), at: new Date(nowMs).toISOString(), streak };
    await put(db, JEV_RATE_LIMIT_KEY, JSON.stringify(row));
    return row;
  });
}

/** When the running rate-limit wait ends (ms), or null when none runs. */
export async function jevRateLimitedUntil(db: Db, nowMs: number = Date.now()): Promise<number | null> {
  const l = await jevRateLimit(db);
  const until = l ? Date.parse(l.until) : 0;
  return until > nowMs ? until : null;
}

/** The time a wait ends, as hh:mm UTC; with the date (yyyy-mm-dd) when it is not today (UTC, from `nowMs`). */
export function jevRetryAt(ms: number, nowMs: number = Date.now()): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10) ? "" : `${iso.slice(0, 10)} `}${iso.slice(11, 16)} UTC`;
}

/** The line a classify job logs and shows while Jev rate-limits it. */
export const jevRateLimitLine = (untilMs: number): string => `Jev is rate limiting; retry at ${jevRetryAt(untilMs)}`;

/**
 * Marks Jev unavailable when the latest JEV_UNREADABLE_LIMIT finished Jev runs (any process) were all unreadable answers.
 * Call after the run is recorded. Returns whether it marked.
 */
export async function markJevUnreadable(db: Db, nowMs: number = Date.now()): Promise<boolean> {
  const rows = await loadRecentJevSummaries(db, JEV_UNREADABLE_LIMIT);
  if (rows.length < JEV_UNREADABLE_LIMIT || rows.some((summary) => summary !== JEV_UNREADABLE_SUMMARY)) return false;
  await markJevUnavailable(db, "format", `Jev answers could not be read (${JEV_UNREADABLE_LIMIT} in a row)`, nowMs);
  return true;
}

// The API names a model it does not serve (unknown, missing, deprecated): every request fails the same way until the model is back.
const UNKNOWN_MODEL = /(?:unknown model|no such model|model not found|model does not exist|model (?:is )?(?:unavailable|deprecated|not available))(?::?\s*([\w./:-]+))?/i;
const modelReason = (name: string | undefined): string => name ? `model unavailable (${name})` : "model unavailable";

/**
 * Whether a finished `jev` process failed because Jev is unavailable (as opposed to a timeout, a server error or a bad answer,
 * which are retried): the command is missing, the API refused the account, or the API does not know the model.
 * The CLI prints `jev: API error status=<N> request_id=...: <message>` or `jev: <message>` on stderr.
 */
export function jevFailure(r: { code: number | null; stderr: string }): { kind: "missing" | "account" | "model"; reason: string } | null {
  if (r.code === -1 && /ENOENT/.test(r.stderr)) return { kind: "missing", reason: "not installed" };
  // The jev script exits 127 when the interpreter it starts through is missing.
  if (r.code === 127 && /no such file or directory|not found/i.test(r.stderr)) return { kind: "missing", reason: "not installed" };
  if (r.code === 0 || r.code === null || r.code === -1) return null;
  const line = r.stderr.split("\n").find((l) => l.startsWith("jev: ")) ?? "";
  const status = /API error status=(\d+)/.exec(line)?.[1];
  // With a status, the status decides: a 429 "quota" or a 503 "insufficient capacity" is not an account problem.
  if (status === "400" || status === "404") {
    const m = UNKNOWN_MODEL.exec(line);
    return m ? { kind: "model", reason: modelReason(m[1]) } : null;
  }
  if (status !== undefined) return status === "402" ? { kind: "account", reason: "out of credit" } : status === "401" || status === "403" ? { kind: "account", reason: "key rejected" } : null;
  if (/credit|balance|billing|payment|insufficient|quota/i.test(line)) return { kind: "account", reason: "out of credit" };
  if (/api key/i.test(line)) return { kind: "account", reason: "key rejected" };
  const m = UNKNOWN_MODEL.exec(line);
  return m ? { kind: "model", reason: modelReason(m[1]) } : null;
}

/** The API status a failed `jev ask` printed (`jev: API error status=<N> ...`), or null when it printed none. */
export const jevStatus = (stderr: string): string | null => /API error status=(\d+)/.exec(stderr)?.[1] ?? null;
