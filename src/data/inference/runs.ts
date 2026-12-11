// Run records: write and lifecycle (`agent_runs`, `agent_run_items`, `agent_run_texts`, `agent_run_tools`). No writer takes a named lock.
// reads: runners.remote_calls
import type { Compilable } from "kysely";
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { keptRuns } from "../runners/fragments.ts";
import { USAGE_SET, usageDbRows, type UsageDbRow } from "./usage.ts";
import { ERROR_MAX, MAX_ITEM_REFS, RUN_KEEP_MS, TEXT_KEEP_MS, TEXT_MAX, packText, type RunEnd, type RunStart, type ToolRow, type UsageRow } from "./types.ts";

const now = (): string => new Date().toISOString();
export type Scrub = (s: string) => string;

/** A text in its stored form: bytes as they are, a string scrubbed, cut and compressed. A string with no `scrub` is refused, so no text is stored unscrubbed. */
function stored(text: string | Uint8Array, scrub: Scrub | undefined, what: string): Uint8Array {
  if (typeof text !== "string") return text;
  if (!scrub) throw new Error(`inference: ${what} is a string and no scrub function was given`);
  return packText(scrub(text.slice(0, TEXT_MAX)));
}

/**
 * Inserts running rows with their item rows and prompt texts, in the caller's transaction (`leaseCall` calls it under the login lock), else as a
 * write of its own, and returns their ids in order: one statement on Postgres (insertRuns). A run's first item (lowest repo and number, bytewise as
 * the columns compare) is kept in its columns, so the live board and the activity feed read it there.
 */
export async function openRuns(db: Db, starts: readonly RunStart[], scrub?: Scrub): Promise<number[]> {
  if (!starts.length) return [];
  const at = now();
  return await insertRuns(db, starts.map((s, i) => runRow(i, s, at, null, { state: "running" })), itemRows(starts), starts.map((s, i) => ({ ord: i + 1, prompt: stored(s.prompt, scrub, "the prompt"), output: null })), []);
}

/**
 * A call that ended before its run was written (a Jev call): its start, when it started and ended, its end, and the usage row it
 * carries, whose `runId` null stands for the new run's own id.
 */
export type RunRecord = { start: RunStart; startedAt: string; endedAt: string; end: Omit<RunEnd, "id">; usage?: Omit<UsageRow, "runId"> & { runId: string | null } };

/** The first item of a run's items: the lowest repo, then number, compared bytewise as the columns' collation does. */
function firstItem(items: readonly { repo: string; number: number }[]): { repo: string; number: number } | null {
  let best: { repo: string; number: number } | null = null;
  for (const r of items) if (!best || r.repo < best.repo || (r.repo === best.repo && r.number < best.number)) best = r;
  return best;
}

/**
 * Inserts ended runs with their item rows, texts and usage rows, and returns their ids in order. Postgres: one statement (a
 * data-modifying WITH), so a round of calls costs one round trip however many it made. SQLite: one transaction (insertRuns).
 * Inside an open write transaction it joins it.
 */
export async function recordRuns(db: Db, recs: readonly RunRecord[], scrub?: Scrub): Promise<number[]> {
  if (!recs.length) return [];
  const { runs, items, texts, usage } = runRows(recs, scrub);
  return await insertRuns(db, runs, items, texts, usage);
}

/**
 * Postgres: recordRuns' one statement, for a write that sends it with statements of its own (QueryDb.batch); null for no runs.
 * Its rows are the runs' ids in order.
 */
export function recordRunsStatement(db: Db, recs: readonly RunRecord[], scrub?: Scrub): Compilable<unknown> | null {
  if (!recs.length) return null;
  const { runs, items, texts, usage } = runRows(recs, scrub);
  return insertRunsPg(db, runs, items, texts, usage);
}

/** The stored rows of ended runs, each joined to its run by `ord`. */
function runRows(recs: readonly RunRecord[], scrub?: Scrub) {
  const runs = recs.map((rec, i) => runRow(i, rec.start, rec.startedAt, rec.endedAt, rec.end));
  const texts = recs.map((rec, i) => ({ ord: i + 1, prompt: stored(rec.start.prompt, scrub, "the prompt"), output: rec.end.output ? stored(rec.end.output, scrub, "the output") : null }));
  // A usage row of the new run is keyed by its index until the run has an id.
  const own = (i: number): string => `\0${i + 1}`;
  const usage = usageDbRows(recs.flatMap((rec, i) => (rec.usage ? [{ ...rec.usage, runId: rec.usage.runId ?? own(i) }] : [])))
    .map((u) => { const m = /^\0(\d+)$/.exec(u.run_id); return { ...u, ord: m ? Number(m[1]) : 0, run_id: m ? null : u.run_id }; });
  return { runs, items: itemRows(recs.map((r) => r.start)), texts, usage };
}

type RunDbRow = ReturnType<typeof runRow>;
type TextRow = { ord: number; prompt: Uint8Array; output: Uint8Array | null };
type UsageInsert = Omit<UsageDbRow, "run_id"> & { ord: number; run_id: string | null };

/** The stored row of run `i` (its `ord` is i + 1). */
function runRow(i: number, s: RunStart, startedAt: string, endedAt: string | null, e: Omit<RunEnd, "id" | "state"> & { state: RunEnd["state"] | "running" }) {
  const first = firstItem(s.items);
  return {
    ord: i + 1, job_id: s.jobId, step: s.step, stage: s.stage, prompt_id: s.promptId, prompt_version: s.promptVersion, provider: s.provider, model: s.model,
    items: JSON.stringify(s.items.slice(0, MAX_ITEM_REFS)), item_count: s.items.length, state: e.state, started_at: startedAt, ended_at: endedAt,
    input_tokens: e.tokens?.input ?? null, output_tokens: e.tokens?.output ?? null, cache_read_tokens: e.tokens?.cacheRead ?? null, cache_write_tokens: e.tokens?.cacheWrite ?? null,
    cost_usd: e.costUsd ?? null, summary: e.summary ?? null, error: e.error ? e.error.slice(0, ERROR_MAX) : null, refusal: e.refusal ?? null,
    first_repo: first?.repo ?? null, first_number: first?.number ?? null,
    user_login: s.remote?.userLogin ?? null, harness: s.remote?.harness ?? null, reported_model: s.remote?.reportedModel ?? null, call_id: s.remote?.callId ?? null, token_id: s.remote?.tokenId ?? null,
  };
}

/** The item rows of runs, by the runs' `ord`; an item named twice in one run is one row. */
const itemRows = (starts: readonly RunStart[]) =>
  starts.flatMap((s, i) => [...new Map(s.items.map((r) => [`${r.repo}#${r.number}`, { ord: i + 1, repo: r.repo, number: r.number }])).values()]);

const RUN_COLS = ["job_id", "step", "stage", "prompt_id", "prompt_version", "provider", "model", "items", "item_count", "state", "started_at", "ended_at", "input_tokens", "output_tokens",
  "cache_read_tokens", "cache_write_tokens", "cost_usd", "summary", "error", "refusal", "first_repo", "first_number", "user_login", "harness", "reported_model", "call_id", "token_id"] as const;
const USAGE_INSERT_COLS = ["run_id", "agent", "stage", "model", "items", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "started_at", "ended_at", "cost_usd"] as const;

/** insertRuns' one Postgres statement (a data-modifying WITH); its rows are the runs' ids in order. */
function insertRunsPg(db: Db, runs: readonly RunDbRow[], items: readonly { ord: number; repo: string; number: number }[], texts: readonly TextRow[], usage: readonly UsageInsert[]): Compilable<{ id: number }> {
  const q = queryDb(db);
  const v = kx.valuesTable(db, runs, {
    ord: "bigint", job_id: "bigint", step: "text", stage: "bigint", prompt_id: "text", prompt_version: "text", provider: "text", model: "text", items: "text", item_count: "bigint",
    state: "text", started_at: "text", ended_at: "text", input_tokens: "bigint", output_tokens: "bigint", cache_read_tokens: "bigint", cache_write_tokens: "bigint", cost_usd: "numeric",
    summary: "text", error: "text", refusal: "text", first_repo: "text", first_number: "bigint", user_login: "text", harness: "text", reported_model: "text", call_id: "bigint", token_id: "bigint",
  }, "v");
  const iv = kx.valuesTable(db, items, { ord: "bigint", repo: "text", number: "bigint" }, "x");
  const uv = kx.valuesTable(db, usage, {
    ord: "bigint", run_id: "text", agent: "text", stage: "text", model: "text", items: "bigint", input_tokens: "bigint", output_tokens: "bigint", cache_read_tokens: "bigint",
    cache_write_tokens: "bigint", started_at: "text", ended_at: "text", cost_usd: "numeric",
  }, "w");
  // The runs are inserted in `ord` order, and one statement's identity values rise in the order it inserts its rows: numbering
  // the returned ids in order gives each its `ord`, which the item, text and usage rows join on.
  const k = q.k as any;
  let stmt = k
    .with("r", (k: any) => k.insertInto("main.agent_runs").columns([...RUN_COLS]).expression(k.selectFrom(v).select(RUN_COLS.map((c) => `v.${c}`)).orderBy("v.ord")).returning("id"))
    .with("ids", (k: any) => k.selectFrom("r").select((eb: kx.Eb) => ["r.id", eb.fn.agg<number>("row_number").over((o) => o.orderBy("r.id")).as("ord")]))
    .with("i", (k: any) => k.insertInto("main.agent_run_items").columns(["run_id", "repo", "number"])
      .expression(k.selectFrom(iv).innerJoin("ids", "ids.ord", "x.ord").select(["ids.id", "x.repo", "x.number"])).onConflict((oc: any) => oc.doNothing()));
  if (texts.length) {
    stmt = stmt.with("t", (k: any) => k.insertInto("main.agent_run_texts").columns(["run_id", "prompt", "output"])
      .expression(k.selectFrom(kx.blobTable(db, texts, { ord: "bigint", prompt: "bytea", output: "bytea" }, "b")).innerJoin("ids", "ids.ord", "b.ord").select(["ids.id", "b.prompt", "b.output"])));
  }
  stmt = stmt.with("u", (k: any) => k.insertInto("main.token_usage").columns([...USAGE_INSERT_COLS])
    .expression(k.selectFrom(uv).leftJoin("ids", "ids.ord", "w.ord")
      .select((eb: kx.Eb) => [eb.fn.coalesce("w.run_id", eb.cast("ids.id", "text")).as("run_id"), ...USAGE_INSERT_COLS.slice(1).map((c) => `w.${c}`)]))
    .onConflict((oc: any) => oc.columns(["run_id", "agent"]).doUpdateSet(kx.excluded(USAGE_SET))));
  return stmt.selectFrom("ids").select("id").orderBy("ord");
}

/**
 * Inserts runs with their item rows, texts and usage rows (each joined to its run by `ord`; a usage row with no `run_id` takes its run's id) and
 * returns the runs' ids in order. Postgres: one statement (a data-modifying WITH). SQLite: one transaction, with an insert per table
 * (runs, items, texts, usage) for each 500 rows of that table.
 * Inside an open write transaction it joins it; else it is a write of row locks only (new rows, and an upsert of values computed here).
 */
async function insertRuns(db: Db, runs: readonly RunDbRow[], items: readonly { ord: number; repo: string; number: number }[], texts: readonly TextRow[], usage: readonly UsageInsert[]): Promise<number[]> {
  const q = queryDb(db);
  if (db.dialect === "postgres") {
    const stmt = insertRunsPg(db, runs, items, texts, usage);
    return (await retryRows(db, () => atomically(db, 1, () => q.all(stmt) as Promise<{ id: number }[]>))).map((r) => Number(r.id));
  }
  const write = async (): Promise<number[]> => {
    const ids: number[] = [];
    for (const part of kx.batches(runs)) {
      for (const r of await q.all(q.k.insertInto("main.agent_runs").values(part.map(({ ord: _, ...r }) => r)).returning("id"))) ids.push(Number(r.id));
    }
    for (const part of kx.batches(items)) await q.run(q.k.insertInto("main.agent_run_items").values(part.map((x) => ({ run_id: ids[x.ord - 1]!, repo: x.repo, number: x.number }))).onConflict((oc) => oc.doNothing()));
    for (const part of kx.batches(texts)) await q.run(q.k.insertInto("main.agent_run_texts").values(part.map((x) => ({ run_id: ids[x.ord - 1]!, prompt: x.prompt, output: x.output }))));
    for (const part of kx.batches(usage)) {
      await q.run(q.k.insertInto("main.token_usage").values(part.map(({ ord, ...u }) => ({ ...u, run_id: u.run_id ?? String(ids[ord - 1]!) })))
        .onConflict((oc) => oc.columns(["run_id", "agent"]).doUpdateSet(kx.excluded(USAGE_SET))));
    }
    return ids;
  };
  return db.inTransaction("write") ? await write() : await retryRows(db, () => atomically(db, 4, write));
}

/** One-run wrapper over `openRuns`. */
export async function openRun(db: Db, s: RunStart, scrub?: Scrub): Promise<number> {
  return (await openRuns(db, [s], scrub))[0]!;
}

/** Row writes a data function hands another to send with its own (finishRuns `also`); opaque outside src/data. */
export type RowWrites = readonly Compilable<unknown>[];

/**
 * Ends runs with one `UPDATE ... FROM` guarded by `state = 'running'` (per 500 runs), with the upsert of their outputs (a text is bytes, so it cannot
 * ride in the JSON values): on Postgres in the same statement, on SQLite one more. Returns the runs ended. A run that was no longer running keeps its
 * row, and its output is not written. `also`: the caller's row writes that do not depend on these, written with them: on Postgres in the
 * same round trip (one batch), on SQLite in the same transaction.
 */
export async function finishRuns(db: Db, ends: RunEnd[], scrub?: Scrub, also: RowWrites = []): Promise<number> {
  if (ends.length === 0) {
    if (also.length) await retryRows(db, () => queryDb(db).batch(also, { rows: true }));
    return 0;
  }
  const q = queryDb(db);
  const at = now();
  const byId = new Map(ends.map((e) => [e.id, e]));
  const rows = [...byId.values()].map((e) => ({
    id: e.id, state: e.state, ended_at: at, input_tokens: e.tokens?.input ?? null, output_tokens: e.tokens?.output ?? null,
    cache_read_tokens: e.tokens?.cacheRead ?? null, cache_write_tokens: e.tokens?.cacheWrite ?? null, cost_usd: e.costUsd ?? null,
    summary: e.summary ?? null, error: e.error ? e.error.slice(0, ERROR_MAX) : null, refusal: e.refusal ?? null,
  }));
  const set = ["state", "ended_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "summary", "error", "refusal"] as const;
  const outputs = new Map<number, Uint8Array>();
  for (const e of byId.values()) if (e.output) outputs.set(e.id, stored(e.output, scrub, "the output"));
  const parts = kx.chunks(rows, 500);
  const update = (k: any, chunk: typeof rows) => k.updateTable("agent_runs").from(kx.valuesTable(db, chunk, {
    id: "bigint", state: "text", ended_at: "text", input_tokens: "bigint", output_tokens: "bigint", cache_read_tokens: "bigint", cache_write_tokens: "bigint",
    cost_usd: "numeric", summary: "text", error: "text", refusal: "text",
  }, "v"))
    .set((eb: kx.Eb) => ({ ...Object.fromEntries(set.map((c) => [c, eb.ref(`v.${c}`)])), progress: null }))
    .where((eb: kx.Eb) => eb.and([eb("agent_runs.id", "=", eb.ref("v.id")), eb("agent_runs.state", "=", "running")]))
    .returning("agent_runs.id as id");
  // Postgres: the compare-and-set and the upsert of the outputs of the runs it ended in one statement per 500 runs.
  const pgStatement = (chunk: typeof rows) => {
    const outs = chunk.flatMap((r) => (outputs.has(r.id) ? [{ run_id: r.id, output: outputs.get(r.id)! }] : []));
    let stmt = (q.k as any).with("done", (k: any) => update(k, chunk));
    if (outs.length) {
      stmt = stmt.with("t", (k: any) => k.insertInto("main.agent_run_texts").columns(["run_id", "output"])
        .expression(k.selectFrom(kx.blobTable(db, outs, { run_id: "bigint", output: "bytea" }, "o")).innerJoin("done", "done.id", "o.run_id").select(["o.run_id", "o.output"]))
        .onConflict((oc: any) => oc.column("run_id").doUpdateSet(kx.excluded(["output"]))));
    }
    return stmt.selectFrom("done").select("id") as Compilable<{ id: number }>;
  };
  if (db.dialect === "postgres" && also.length) {
    // One batch: the runs' statements, then the caller's.
    const out = await retryRows(db, () => q.batch([...parts.map(pgStatement), ...also], { rows: true }));
    return out.slice(0, parts.length).reduce((n, r) => n + r.rows.length, 0);
  }
  if (db.dialect === "postgres") {
    return await retryRows(db, () => atomically(db, parts.length, async () => {
      let n = 0;
      for (const chunk of parts) n += (await q.all(pgStatement(chunk))).length;
      return n;
    }));
  }
  // A compare-and-set on the runs' own rows and an upsert of their texts: a row write, run again after a deadlock.
  return await retryRows(db, () => atomically(db, 2, async () => {
    let n = 0;
    for (const chunk of parts) {
      const done = await q.all(update(q.k, chunk)) as { id: number }[];
      n += done.length;
      const live = done.filter((d) => outputs.has(Number(d.id)));
      if (live.length) await recordTexts(db, live.map((d) => ({ runId: Number(d.id), output: outputs.get(Number(d.id))! })));
    }
    for (const x of also) await q.run(x);
    return n;
  }));
}

/** One-line wrapper over `finishRuns`. */
export async function finishRun(db: Db, end: RunEnd, scrub?: Scrub): Promise<number> {
  return await finishRuns(db, [end], scrub);
}

/** Sets the progress line of running runs; 1 statement per 500 rows. */
export async function setRunProgress(db: Db, rows: { id: number; line: string }[]): Promise<number> {
  return await patchRuns(db, rows.map((r) => ({ id: r.id, value: r.line })), "progress", true);
}

/** Sets the model a Task Runner reported; 1 statement per 500 rows. */
export async function setReportedModel(db: Db, rows: { id: number; model: string }[]): Promise<number> {
  return await patchRuns(db, rows.map((r) => ({ id: r.id, value: r.model })), "reported_model", false);
}

/**
 * Sets one text column of runs, taking only row locks: the value replaces the run's own column, computed before the write,
 * and nothing else depends on it. Callers set one run at a time; several rows are tried again after a deadlock.
 */
async function patchRuns(db: Db, rows: { id: number; value: string }[], col: "progress" | "reported_model", onlyRunning: boolean): Promise<number> {
  if (rows.length === 0) return 0;
  const q = queryDb(db);
  const last = new Map(rows.map((r) => [r.id, r]));
  const parts = kx.chunks([...last.values()], 500);
  return await retryRows(db, () => atomically(db, parts.length, async () => {
    let n = 0;
    for (const chunk of parts) {
      const v = kx.valuesTable(db, chunk, { id: "bigint", value: "text" }, "v");
      n += Number((await q.run((q.k as any).updateTable("agent_runs").from(v).set((eb: kx.Eb) => ({ [col]: eb.ref("v.value") }))
        .where((eb: kx.Eb) => eb.and([eb("agent_runs.id", "=", eb.ref("v.id")), ...(onlyRunning ? [eb("agent_runs.state", "=", "running")] : [])])))).changes);
    }
    return n;
  }));
}

/**
 * Fails running runs, except those of adoptable calls of resuming jobs (the runners fragment `keptRuns`): those of job `jobId`, those
 * of no job (`noJob`), or every one but those of the jobs `exceptJobs` (jobs that still run under a live holder).
 */
export async function failRunning(db: Db, reason: string, scope?: { jobId: number } | { exceptJobs: readonly number[] } | { noJob: true }): Promise<number> {
  const q = queryDb(db);
  const except = scope && "exceptJobs" in scope ? scope.exceptJobs : [];
  const r = await q.run(q.k.updateTable("main.agent_runs").set({ state: "failed", ended_at: now(), error: reason, summary: reason }).where("state", "=", "running")
    .$if(!!scope && "jobId" in scope, (b) => b.where("job_id", "=", (scope as { jobId: number }).jobId))
    .$if(!!scope && "noJob" in scope, (b) => b.where("job_id", "is", null))
    .$if(except.length > 0, (b) => b.where((eb) => eb.or([eb("job_id", "is", null), kx.inList(db, "job_id", [...except], "bigint", true)])))
    .where("id", "not in", keptRuns(db)));
  return Number(r.changes);
}

/** Upserts tool rows, 1 statement per 500 rows. */
export async function saveTools(db: Db, rows: ToolRow[]): Promise<void> {
  if (rows.length === 0) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(rows)) {
      await q.run(q.k.insertInto("main.agent_run_tools").values(part.map((t) => ({
        run_id: t.runId, seq: t.seq, tool: t.tool, args: t.args ?? "", result_bytes: t.resultBytes, is_error: t.isError ? 1 : 0, started_at: t.startedAt, ended_at: t.endedAt, check_id: t.checkId,
      }))).onConflict((oc) => oc.columns(["run_id", "seq"]).doUpdateSet(kx.excluded(["tool", "args", "result_bytes", "is_error", "started_at", "ended_at", "check_id"]))));
    }
  });
}

/**
 * Upserts prompt or output texts: one statement per column shape (prompt, output, both) per 500 rows, so at most 3. The last row of a run wins.
 * A string is stored scrubbed and needs `scrub`.
 */
export async function recordTexts(db: Db, rows: { runId: number; prompt?: string | Uint8Array; output?: string | Uint8Array }[], scrub?: Scrub): Promise<void> {
  if (rows.length === 0) return;
  const q = queryDb(db);
  const shapes = new Map<string, Map<number, { run_id: number; prompt?: Uint8Array; output?: Uint8Array }>>();
  for (const r of rows) {
    const shape = `${r.prompt !== undefined ? "p" : ""}${r.output !== undefined ? "o" : ""}`;
    if (!shape) continue;
    const m = shapes.get(shape) ?? shapes.set(shape, new Map()).get(shape)!;
    m.set(r.runId, {
      run_id: r.runId, ...(r.prompt !== undefined && { prompt: stored(r.prompt, scrub, "the prompt") }), ...(r.output !== undefined && { output: stored(r.output, scrub, "the output") }),
    });
  }
  // An upsert of values computed here: a row write.
  await retryRows(db, () => atomically(db, 2, async () => {
    for (const [shape, m] of shapes) {
      const cols = [...(shape.includes("p") ? ["prompt"] : []), ...(shape.includes("o") ? ["output"] : [])] as ("prompt" | "output")[];
      for (const part of kx.batches([...m.values()])) {
        await q.run(q.k.insertInto("main.agent_run_texts").values(part).onConflict((oc) => oc.column("run_id").doUpdateSet(kx.excluded(cols))));
      }
    }
  }));
}

/** Deletes texts of runs of the given steps, optionally only finished ones. */
export async function removeRunTexts(db: Db, f: { steps: string[]; finishedOnly: boolean }): Promise<number> {
  if (f.steps.length === 0) return 0;
  const q = queryDb(db);
  const runs = q.k.selectFrom("main.agent_runs").select("id").where(kx.inList(db, "step", f.steps)).$if(f.finishedOnly, (b) => b.where("state", "<>", "running"));
  return Number((await q.run(q.k.deleteFrom("main.agent_run_texts").where("run_id", "in", runs))).changes);
}

/**
 * Deletes old runs and texts as separate lone statements so the writer lock is not held across the large deletes. 6 statements: two
 * cutoff reads (by the started_at index) and four deletes by cutoff id.
 */
export async function pruneRuns(db: Db, nowMs: number): Promise<{ texts: number; runs: number }> {
  const q = queryDb(db);
  const maxBefore = async (ms: number): Promise<number> => Number((await q.get(q.k.selectFrom("main.agent_runs").select((eb) => eb.fn.coalesce(eb.fn.max("id"), eb.lit(0)).as("id"))
    .where("started_at", "<", new Date(nowMs - ms).toISOString())))!.id);
  const texts = Number((await q.run(q.k.deleteFrom("main.agent_run_texts").where("run_id", "<=", await maxBefore(TEXT_KEEP_MS)))).changes);
  const old = await maxBefore(RUN_KEEP_MS);
  await q.run(q.k.deleteFrom("main.agent_run_tools").where("run_id", "<=", old));
  await q.run(q.k.deleteFrom("main.agent_run_items").where("run_id", "<=", old));
  const runs = Number((await q.run(q.k.deleteFrom("main.agent_runs").where("id", "<=", old))).changes);
  return { texts, runs };
}
