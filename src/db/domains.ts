// Writer-lock domains (WriteOptions.locks): a write transaction that names the domains its reads and writes stay inside takes
// each domain's lock exclusive and then the one writer lock shared, so it runs alongside every write of other domains and
// waits only for transactions of the same domain and for undeclared ones, which still take the writer lock exclusive. Its
// wait for a domain comes first and holds no writer lock (src/db/postgres.ts beginWrite).
// A domain class counts only while the setting `writer_lock_domains` names it; otherwise the transaction takes the writer
// lock exclusive as an undeclared one does. Postgres only: SQLite runs every write alone and ignores domains.

/** Domain classes in the order their locks are taken; within a class the locks go in the order of their ids. */
export const DOMAIN_CLASSES = ["item", "merge", "jobs", "calls", "workspace", "gh-pace", "stream"] as const;
export type DomainClass = (typeof DOMAIN_CLASSES)[number];

/** The setting that names the enabled classes: a comma list, or `none` (also when absent). */
export const DOMAINS_SETTING = "writer_lock_domains";

/** How long a process keeps the setting it read before it reads it again: the longest a change, or a rollback to `none`, takes. */
export const DOMAINS_TTL_MS = 5_000;

/**
 * First keys of the domain locks, one per class (`acd0` + the class's place), each taken with a 32-bit hash of the domain
 * key as the second key: a space apart from the writer and migration locks (single 64-bit keys) and from the fence, named
 * and exclusive locks, whose first keys differ.
 */
export const DOMAIN_LOCKS = 0x61636430; // "acd0"

/** The lock of one domain: the class's first key and the key's hash. */
export type DomainLock = { key: string; cls: DomainClass; k1: number; k2: number };

export const classOf = (key: string): string => {
  const i = key.indexOf(":");
  return i < 0 ? key : key.slice(0, i);
};

/** The domain of one item's core rows (row, events, tasks, runs, questions, effects). */
export const itemDomain = (item: { repo: string; number: number }): string => `item:${item.repo}#${item.number}`;

/** The domain of one repo's merge train rows (cars, their members, runs, checks and ejections, the main mark). */
export const mergeDomain = (repo: string): string => `merge:${repo}`;

/**
 * The domain of the job queue: the `jobs` rows' states (queued, running, ended) with their work leases and lane state. One key
 * for every job: a claim's block rules reach across steps, repos and lanes (src/data/jobs/queue.ts claimJob), so claims,
 * enqueues, resumes, ends and cancels all wait for each other.
 */
export const JOBS_DOMAIN = "jobs:queue";

/** The domain of every workspace slot: a claim that checks the session environment's free slots and takes one. */
export const WORKSPACE_SLOTS = "workspace:slots";

/** The domain of the agent build share (class workspace): the line of agent build pods, its grants and releases (src/build/agent-build-slots.ts). */
export const AGENT_BUILD_SLOTS = "workspace:agent-builds";

/** The domain of one workspace's bound calls (class workspace): a call queued for the workspace checks that no other holds it. */
export const workspaceDomain = (id: number): string => `workspace:ws:${id}`;

/** The domain of one item session's workspace request (class workspace): the new workspace row and the session's move to it. */
export const sessionWorkspaceDomain = (sessionId: number): string => `workspace:session:${sessionId}`;

/** The domain of one build environment's claims of queued build tasks (class workspace). */
export const envDomain = (envId: string): string => `workspace:env:${envId}`;

/** The domain of one GitHub write budget (src/data/control/audit.ts paceWait): its identity and the owner it is kept for. */
export const paceDomain = (pace: { identity: string; owner: string }): string => `gh-pace:${pace.identity}\t${pace.owner}`;

/**
 * The insert lock of one stream (Db.lockStreams): the rows of `table` under `key`, which a reader pages by `id > cursor`. The
 * key is what the reader pages within (one workspace's calls), so inserts into the table's other streams do not wait.
 */
export const streamDomain = (table: string, key: string | number): string => `stream:${table}:${key}`;

/** FNV-1a over the key's UTF-8 bytes, as a signed 32-bit integer (advisory lock keys are int4). */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(s, "utf8")) {
    h ^= b;
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

/**
 * The locks of `keys`, deduplicated and in the order every transaction takes them: class order, then lock id, so two
 * declared transactions never wait for each other's locks in a cycle. Throws on a key of no known class.
 */
export function domainLocks(keys: readonly string[]): DomainLock[] {
  const out = new Map<string, DomainLock>();
  for (const key of keys) {
    const cls = classOf(key) as DomainClass;
    const rank = DOMAIN_CLASSES.indexOf(cls);
    if (rank < 0 || !key) throw new Error(`db: unknown writer-lock domain "${key}" (classes: ${DOMAIN_CLASSES.join(", ")})`);
    const lock = { key, cls, k1: DOMAIN_LOCKS + rank, k2: hash32(key) };
    out.set(lockId(lock), lock);
  }
  return [...out.values()].sort((a, b) => a.k1 - b.k1 || a.k2 - b.k2);
}

/** The lock a domain takes: two keys whose hashes collide within one class share it, and holding one holds the other. */
export const lockId = (l: DomainLock): string => `${l.k1}:${l.k2}`;

/** The statements that take `locks`, for the BEGIN round trip. */
export const domainLockSql = (locks: readonly DomainLock[]): string[] => locks.map((l) => `SELECT pg_advisory_xact_lock(${l.k1}, ${l.k2})`);

/** The same locks taken at session level, held past the transaction until pg_advisory_unlock_all (src/db/write-mode.ts, joins). */
export const domainSessionLockSql = (locks: readonly DomainLock[]): string[] => locks.map((l) => `SELECT pg_advisory_lock(${l.k1}, ${l.k2})`);

/** The enabled classes of a stored setting value: known class names in a comma list; `none`, empty or absent is none. */
export function parseDomainClasses(raw: string | null | undefined): ReadonlySet<DomainClass> {
  const names = (raw ?? "").split(",").map((s) => s.trim().toLowerCase());
  return new Set(names.filter((n): n is DomainClass => (DOMAIN_CLASSES as readonly string[]).includes(n)));
}

/** Whether `inner` (a nested write's domains) is covered by `outer` (the open transaction's). */
export const domainsCover = (outer: readonly string[], inner: readonly string[]): boolean => inner.every((k) => outer.includes(k));

/** Bumped by forgetDomainSetting: a cached setting read before it is read again at the next declared write, before its TTL ends. */
let generation = 0;
export const forgetDomainSetting = (): void => { generation++; };
export const domainSettingGeneration = (): number => generation;

/**
 * Thrown inside a transaction that holds the writer lock shared when the code reaches state outside its domains
 * (Db.requireWriter). The handle rolls the transaction back and runs it again under the writer lock exclusive.
 */
export class RestartUnderWriter extends Error {}
