// GitHub side of the Label stage: ensure the label set exists, add labels to items.
// Every call goes through the mirror's Querier (gh api graphql, rate-limit aware).
import { CLI_BY, type By } from "../github/guard.ts";
import { guardLabelsAll, guardRepo, type GuardedItem } from "../github/guard.ts";
import { setTimeout as sleepMs } from "node:timers/promises";
import { addLabels, createLabel, WritePacedError, type LabelApplied, type Writer } from "../github/write.ts";
import { Transient, type Querier } from "../mirror.ts";
import { runnable, triageDue } from "../triage/select.ts";
import { ALL_LABELS, PRIORITY_LABELS, type LabelDef } from "./set.ts";
import { jobItem } from "../runner/job-items.ts";
import { ownerOf } from "../owners.ts";
import { applyLocal, type LocalPatch } from "../data/mirror/index.ts";
import { countAudit } from "../data/control/index.ts";
import { LABEL_AUTO_PER_HOUR } from "../stages/registry.ts";
import type { Db } from "../db/index.ts";

export const BATCH = 10;          // mutations per request
export const WRITES_PER_MIN = 40; // below GitHub's content-creating limit, leaving the write pacing budget room for other writes
const NODE_LOOKUP = 25;
const PRIORITY_SET = new Set(PRIORITY_LABELS.map((l) => l.name.toLowerCase()));
const isPriority = (name: string): boolean => PRIORITY_SET.has(name.toLowerCase());

export class LabelsError extends Error {}

type Wait = (ms: number) => Promise<void>;

async function retrying<T>(f: () => Promise<T>, wait: Wait): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof Transient) || i >= 5) throw e;
      await wait(5_000 * i);
    }
  }
}

type Repo = { id: string; labels: Map<string, string> }; // lower-case name -> label id

export const repoLabelsQuery = (): string => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id
    ${ALL_LABELS.map((l, i) => `l${i}: label(name: ${JSON.stringify(l.name)}) { id name }`).join("\n")} } }`;

export async function repoLabels(client: Querier, repo: string, wait: Wait = sleepMs as Wait): Promise<Repo> {
  const d = await retrying(() => client.query(repoLabelsQuery(), { owner: ownerOf(repo), name: repo }), wait);
  if (!d.repository) throw new LabelsError(`repo ${repo} not found`);
  const labels = new Map<string, string>();
  ALL_LABELS.forEach((l, i) => {
    const hit = d.repository[`l${i}`];
    if (hit) labels.set(l.name.toLowerCase(), hit.id);
  });
  return { id: d.repository.id, labels };
}

/**
 * Creates the missing labels of the set, or of `only` (lower-case names) when given. Returns the names missing (created when apply).
 * `members`: the verdicts of the items the labels are for (src/github/guard.ts guardRepo).
 */
export async function ensureLabels(client: Querier, repo: string, apply: boolean, w: Writer, wait: Wait = sleepMs as Wait, by: By = CLI_BY, o: { only?: ReadonlySet<string>; members?: readonly { ok: boolean }[] } = {}): Promise<LabelDef[]> {
  const have = await repoLabels(client, repo, wait);
  const missing = ALL_LABELS.filter((l) => !have.labels.has(l.name.toLowerCase()) && (!o.only || o.only.has(l.name.toLowerCase())));
  if (apply && missing.length) {
    const g = await guardRepo(w.db, repo, "labels", by, undefined, o.members ? { members: o.members } : {});
    if ("refused" in g) throw new LabelsError(g.refused);
    for (const l of missing) {
      await createLabel(w, g, client, repo, have.id, { name: l.name, color: l.color, description: l.description }, (f) => retrying(f, wait));
      await wait(1_000);
    }
  }
  return missing;
}

/**
 * The labels that may still be written this clock hour on items no person started (registry LABEL_AUTO_PER_HOUR, "Label pacing"),
 * and when the next hour starts (ms). One count of the hour's label writes, those that failed left out (writes in flight count).
 */
export async function labelRoom(db: Db, now: number = Date.now()): Promise<{ room: number; next: number }> {
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const used = await countAudit(db, { action: "labels-apply", since: new Date(hour).toISOString(), not: { state: "failed" } });
  return { room: Math.max(0, LABEL_AUTO_PER_HOUR - used), next: hour + 3_600_000 };
}

export type ApplyResult = { planned: number; labeled: number; failed: number[]; skipped: number; batches: number; dryRun: boolean; /** Why items that miss labels may not get them now, or null. */ held: string | null; /** True when applyLabels stopped before the last batch because `stopAt` passed. */ stopped?: boolean; /** True when applyLabels stopped because the GitHub write budget for bulk writes was used up. */ paced?: boolean;
  /** Items no person started left for the hourly label cap (labelRoom), and when it frees. */ capped?: { waiting: number; until: string } };
export type ApplyOpts = { runId: string; limit?: number; apply: boolean; login?: string; /** Who asked; default: an operator at the command line. */ by?: By; wait?: Wait; log?: (s: string) => void;
  /** Called with the running count of items labelled, after each batch. */
  onLabeled?: (labeled: number) => void;
  /** Epoch ms after which no new batch starts. The items left still lack their labels, so the next run takes them. */
  stopAt?: number;
};

/** An item due for labels (src/triage/select.ts), and the labels to add. */
type Todo = { number: number; add: string[] };

export async function applyLabels(db: Db, client: Querier, repo: string, o: ApplyOpts): Promise<ApplyResult> {
  const wait = o.wait ?? (sleepMs as Wait);
  const log = o.log ?? (() => {});
  const w: Writer = { db, login: o.login ?? "cli" };
  const { may, held } = runnable(await triageDue(db, "label", { repo, run: o.runId, refused: true }), o.by ?? CLI_BY);
  if (held) log(`${repo}: ${held}`);
  let todo: Todo[] = may.map((p) => ({ number: p.facts.number, add: p.action.params!.add as string[] }));
  // Items a person started come first (triageDue) and are never held; the rest share the hour's room.
  let capped: ApplyResult["capped"];
  const person = new Set(may.filter((p) => p.facts.person).map((p) => p.facts.number));
  const { room, next } = await labelRoom(db);
  let auto = 0;
  const now = todo.filter((r) => person.has(r.number) || auto++ < room);
  if (now.length < todo.length) {
    capped = { waiting: todo.length - now.length, until: new Date(next).toISOString() };
    log(`${repo}: ${capped.waiting} items wait for the hourly label cap (${LABEL_AUTO_PER_HOUR} an hour) until ${capped.until.slice(11, 16)} UTC`);
  }
  todo = now;
  if (o.limit !== undefined) todo = todo.slice(0, o.limit);
  const res: ApplyResult = { planned: todo.length, labeled: 0, failed: [], skipped: 0, batches: 0, dryRun: !o.apply, held, ...(capped ? { capped } : {}) };
  if (!o.apply) for (const r of todo) log(`${repo}#${r.number}: would add ${r.add.join(", ")}`);
  if (!o.apply || !todo.length) return res;
  let have = await repoLabels(client, repo, wait);
  const needed = new Set(todo.flatMap((r) => r.add.map((a) => a.toLowerCase())));
  const lacking = new Set([...needed].filter((n) => !have.labels.has(n)));
  if (lacking.size) {
    // The labels the items need: each item's label action may run, so its verdict passes, also in a repo that is off when a person started it.
    for (const l of await ensureLabels(client, repo, true, w, wait, o.by ?? CLI_BY, { only: lacking, members: todo.map(() => ({ ok: true })) })) log(`${repo}: created "${l.name}"`);
    have = await repoLabels(client, repo, wait);
  }
  const unknown = [...needed].filter((n) => !have.labels.has(n));
  if (unknown.length) throw new LabelsError(`missing labels on ${repo}: ${unknown.join(", ")}; run labels ensure --repo ${repo} --apply`);

  for (let i = 0; i < todo.length; i += BATCH) {
    if (o.stopAt !== undefined && Date.now() >= o.stopAt) { res.stopped = true; break; }
    let chunk = todo.slice(i, i + BATCH);
    // The hour's room is read again before each batch: the job may run past the hour's end, and jobs of other repos spend it too.
    const left = await labelRoom(db);
    let spend = 0;
    const fit = chunk.filter((r) => person.has(r.number) || spend++ < left.room);
    if (fit.length < chunk.length) {
      const waiting = (res.capped?.waiting ?? 0) + chunk.length - fit.length;
      res.capped = { waiting, until: new Date(left.next).toISOString() };
      log(`${repo}: ${chunk.length - fit.length} more items wait for the hourly label cap (${LABEL_AUTO_PER_HOUR} an hour) until ${res.capped.until.slice(11, 16)} UTC`);
      chunk = fit;
      if (!chunk.length) continue;
    }
    const started = Date.now();
    const ids = await nodeIds(client, repo, chunk.map((r) => r.number), wait);
    const live = (r: Todo) => ids.get(r.number);
    const gone = chunk.filter((r) => live(r)?.id && live(r)!.state && live(r)!.state !== "OPEN");
    await applyLocal(db, gone.map((r) => ({ kind: "state" as const, repo, number: r.number, state: live(r)!.state as "CLOSED" | "MERGED" })));
    for (const r of gone) log(`${repo}#${r.number}: skipped, now ${live(r)!.state} on GitHub`);
    res.skipped += gone.length;
    // A priority label a person set on GitHub that the mirror may never show (it reads only some labels): only the planned priority
    // label is dropped, so the item still gets its other labels, and the stage note does not record the dropped one. Its mirror row
    // takes the live labels, so the planner sees that priority label and does not plan one again.
    const writable: Todo[] = [];
    const seen: LocalPatch[] = [];
    for (const r of chunk) {
      if (!live(r)?.id || gone.includes(r)) continue;
      const theirs = live(r)!.labels.filter(isPriority);
      if (!theirs.length || !r.add.some(isPriority)) { writable.push(r); continue; }
      log(`${repo}#${r.number}: priority not added: has ${theirs.join(", ")} on GitHub`);
      seen.push({ kind: "labels", repo, number: r.number, labels: live(r)!.labels });
      const add = r.add.filter((a) => !isPriority(a));
      if (add.length) writable.push({ ...r, add });
      else { log(`${repo}#${r.number}: not labelled: nothing else is due`); res.skipped++; }
    }
    await applyLocal(db, seen);
    for (const r of chunk) if (!live(r)?.id) res.failed.push(r.number);
    const idMap = new Map([...ids].map(([n, v]) => [n, v.id] as [number, string | null]));
    // Each item of the batch is guarded just before the batch's write: its planned labels must still be due.
    const grants = new Map<number, GuardedItem>();
    const verdicts = await guardLabelsAll(db, writable.map((r) => ({ ref: { repo, number: r.number }, add: r.add })), o.by ?? CLI_BY, o.runId);
    for (const r of writable) {
      const g = verdicts.get(`${repo}#${r.number}`)!;
      if ("refused" in g) { log(`${repo}#${r.number}: not labelled: ${g.refused}`); res.skipped++; } else grants.set(r.number, g);
    }
    const guarded = writable.filter((r) => grants.has(r.number));
    // The update time just before the write is read again right before it: a change between this read and the write is the only one
    // the mirror marks as stored without having read it.
    const right = guarded.length ? await nodeIds(client, repo, guarded.map((r) => r.number), wait) : new Map<number, Live>();
    const applied = new Map<number, LabelApplied>();
    try {
      if (guarded.length) for (const a of await mutate(w, client, repo, guarded, idMap, have, wait, o.runId, grants)) applied.set(a.number, a);
    } catch (e) {
      if (!(e instanceof WritePacedError)) throw e;
      res.paced = true;
      log(`${repo}: ${e.message}`);
      break;
    }
    for (const r of guarded) if (!applied.has(r.number)) res.failed.push(r.number);
    const ok = guarded.filter((r) => applied.has(r.number));
    if (ok.length) {
      const at = new Date().toISOString();
      // The mirror takes the labels and the update time the write produced, so neither the write's webhook delivery nor the next
      // poll reads the item again for it (applyLocal: only where the mirror held the item as it was just before the write). The
      // update time is taken only when the labels the write left are the live ones plus ours: others' label changes between the
      // live read and the write show as a difference, and then the item keeps its update time, so the poll reads it again.
      await applyLocal(db, ok.map((r): LocalPatch => {
        const a = applied.get(r.number)!, before = right.get(r.number)?.updatedAt ?? null;
        const expected = new Set([...(right.get(r.number)?.labels ?? live(r)!.labels), ...r.add].map((l) => l.toLowerCase()));
        const only = a.labels !== null && a.labels.length === expected.size && a.labels.every((l) => expected.has(l.toLowerCase()));
        return {
          kind: "labels", repo, number: r.number, labels: a.labels ?? [...new Set([...live(r)!.labels, ...r.add])],
          stage: { at, actor: "labels", note: `added: ${r.add.join(", ")}` },
          ...(before && a.updatedAt && only ? { updatedAt: { before, after: a.updatedAt } } : {}),
        };
      }));
      for (const r of ok) await jobItem(db, repo, r.number, `labelled ${r.add.join(", ")}`, log);
      res.labeled += ok.length;
      o.onLabeled?.(res.labeled);
    }
    res.batches++;
    log(`${repo}: batch ${res.batches}: labelled ${ok.length} of ${chunk.length}`);
    const minMs = (chunk.length * 60_000) / WRITES_PER_MIN;
    const spent = Date.now() - started;
    if (spent < minMs && i + BATCH < todo.length) await wait(minMs - spent);
  }
  return res;
}

type Live = { id: string | null; state: string | null; updatedAt: string | null; labels: string[] };

export const nodeIdsQuery = (numbers: number[]): string => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
      ${numbers.map((n) => `n${n}: issueOrPullRequest(number: ${n}) { ... on Issue { id state updatedAt labels(first: 100) { nodes { name } } } ... on PullRequest { id state updatedAt labels(first: 100) { nodes { name } } } }`).join("\n")} } }`;

// One batched read per chunk: the node id to write to, the live state and the live labels, which can be ahead of the mirror.
async function nodeIds(client: Querier, repo: string, numbers: number[], wait: Wait): Promise<Map<number, Live>> {
  const out = new Map<number, Live>();
  for (let i = 0; i < numbers.length; i += NODE_LOOKUP) {
    const part = numbers.slice(i, i + NODE_LOOKUP);
    const d = await retrying(() => client.query(nodeIdsQuery(part), { owner: ownerOf(repo), name: repo }), wait);
    for (const n of part) {
      const node = d.repository?.[`n${n}`];
      out.set(n, { id: node?.id ?? null, state: node?.state ?? null, updatedAt: typeof node?.updatedAt === "string" ? node.updatedAt : null, labels: (node?.labels?.nodes ?? []).flatMap((l: { name: string } | null) => l?.name ? [l.name] : []) });
    }
  }
  return out;
}

// Returns the items whose mutation succeeded. A failed batch is retried item by item.
async function mutate(w: Writer, client: Querier, repo: string, rows: Todo[], ids: Map<number, string | null>, have: Repo, wait: Wait, runId: string, grants: Map<number, GuardedItem>): Promise<LabelApplied[]> {
  const run = (part: Todo[]): Promise<LabelApplied[]> => addLabels(w, client, repo,
    part.map((r) => ({ number: r.number, id: ids.get(r.number)!, labelIds: r.add.map((a) => have.labels.get(a.toLowerCase())!), names: r.add, g: grants.get(r.number)! })),
    (f) => retrying(f, wait), { run: runId });
  try {
    return await run(rows);
  } catch (e) {
    if (e instanceof Transient || e instanceof WritePacedError || rows.length === 1) {
      if (e instanceof Transient || e instanceof WritePacedError) throw e;
      return [];
    }
    const out: LabelApplied[] = [];
    for (const r of rows) {
      try {
        out.push(...(await run([r])));
      } catch (e2) {
        if (e2 instanceof Transient || e2 instanceof WritePacedError) throw e2;
      }
    }
    return out;
  }
}
