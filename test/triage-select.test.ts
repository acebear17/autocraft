// Triage selects its items from the item core's rows: in a repo that is off only items a person started are triaged (their
// labels too), every open item is embedded, and an item a person put in the backlog gets no labels.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { SCHEME_ID } from "../src/itemhash.ts";
import { ALL_LABELS, PRIORITY_LABELS } from "../src/labels/set.ts";
import { addStageEvents } from "../src/data/stages/index.ts";
import { guardLabels } from "../src/github/guard.ts";
import { applyLabels } from "../src/labels/github.ts";
import { syncBySearch, type Querier } from "../src/mirror.ts";
import { addAudit } from "../src/data/control/index.ts";
import { LABEL_AUTO_PER_HOUR } from "../src/stages/registry.ts";
import { queueDelivery } from "../src/github/webhooks.ts";
import { HOME_OWNER_KEY } from "../src/owners.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { validating } from "./gql.ts";
import { loadTriage, triageDue, triageRefusal } from "../src/triage/select.ts";
import type { Db } from "./helpers/raw-db.ts";
import { T0, T1, world } from "./world-db.ts";

const kinds = async (db: Db, n: number): Promise<string[]> =>
  (await loadTriage(db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions.map((a) => a.kind).sort() ?? [];

async function setRow(db: Db, n: number, change: Record<string, unknown>): Promise<void> {
  const row = await ensureItemRow(db, { repo: "app", number: n }, "issue", T0);
  assert.ok(await writeItemRow(db, { ...row, ...change } as typeof row, row.version));
}

test("triage follows the repo switch, a person's start and the backlog", async () => {
  const w = await (await (await (await world()).repo(false)).issue(1)).issue(2);
  assert.deepEqual(await kinds(w.db, 1), ["embed"], "off and unstarted: embedded only");

  await setRow(w.db, 1, { state: "working", goal: "review", started: { login: "bob", at: T0, via: "github" } });
  assert.ok((await kinds(w.db, 1)).includes("label"), "a person's start puts the item in scope");
  const [started] = await loadTriage(w.db, { refs: ["app#1"], run: "r1" });
  assert.equal(triageRefusal(started!.facts, { kind: "label" }, "pipeline"), null, "its labels go on in a repo that is off");
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1]);

  await w.repo(true);
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1, 2], "on: every item, started first");
  await setRow(w.db, 2, { state: "parked", parked: { kind: "backlog", by: "bob", at: T0 } });
  assert.deepEqual((await triageDue(w.db, "label", { run: "r1" })).map((d) => d.facts.number), [1], "the backlog takes its labels back");
});

test("a PR rated for its current text gets a priority label; security raises it, and a quiet fix gets none", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 4, 5, 6, 12]) await w.pr(n);
  for (const n of [2, 3, 11]) await w.pr(n, { flags: ["security"] });
  // 11's type is not settled (Jev unsure, Haiku gave another label) but its security flag is; 12 carries a type label a person set that is not its verdict.
  await w.db.prepare(`UPDATE classifications SET probs = '{"top":0.5}' WHERE repo = 'app' AND number = 11`).run();
  await w.db.prepare(`INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('app', 11, 'haiku', 'r1', ?, 'feature', '[]', '{}')`).run(T1);
  await w.db.prepare(`UPDATE items SET labels = '["infra"]' WHERE repo = 'app' AND number = 12`).run();
  await w.issue(7, { impact: "P2" });
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  // Rated alike for the current text, except 4 (unrated) and 5 (rated for an older text).
  for (const n of [1, 2, 3, 6, 11, 12]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', 5, 'old', 'P2', 0, 'jev', ?)").run(T0);
  // 3 is the quiet PR of a security finding.
  await w.db.run(w.db.k.insertInto("security_findings").values({ repo: "app", number: 1, scan_id: 1, area: "a", title: "t", severity: "high", urgent: 0, state: "landing", refs: "[]", reach: "r", impact: "i", fingerprint: "f", fix_pr: 3, created_at: "t", updated_at: "t" }));
  const names = PRIORITY_LABELS.map((l) => l.name);
  // 6 carries a priority label a person set, in another case and not the one its rating gives.
  await w.db.prepare("UPDATE items SET labels = ? WHERE repo = 'app' AND number = 6").run(JSON.stringify([names[names.length - 1]!.toUpperCase()]));

  const triaged = await loadTriage(w.db, { run: "r1" });
  const addOf = (n: number): string[] => (triaged.find((t) => t.facts.number === n)?.actions.find((a) => a.kind === "label")?.params?.add as string[] | undefined) ?? [];
  const priorityOf = (n: number): string[] => addOf(n).filter((l) => names.includes(l));
  const rank = (n: number): number => { const p = priorityOf(n); assert.equal(p.length, 1, `#${n} gets one priority label`); return names.indexOf(p[0]!); };

  assert.ok(rank(2) < rank(1), "security makes the same rating more urgent");
  assert.ok(addOf(3).length > 0 && priorityOf(3).length === 0, "a quiet security fix gets its type label but no priority label");
  assert.deepEqual(priorityOf(4), [], "an unrated PR gets none");
  assert.deepEqual(priorityOf(5), [], "a rating of an older text gives none");
  assert.deepEqual(priorityOf(6), [], "a priority label already there blocks another");
  assert.ok(addOf(6).length > 0 && addOf(6).every((l) => !names.includes(l)), "but the type label still goes on");
  assert.deepEqual(priorityOf(7), [], "an issue gets none");
  assert.ok(rank(11) < rank(1), "a decided security flag raises it while the type is not settled");
  assert.ok(priorityOf(12).length === 1 && addOf(12).length === 1, "a conflicting type label blocks the type part only");
});

test("a PR's priority label waits while Haiku is due to decide its security flag", async () => {
  const w = await (await (await world()).repo()).pr(1);
  await w.pr(2);
  // Jev is unsure of 2's type and of whether it is a security fix: Haiku decides the flag.
  await w.db.prepare(`UPDATE classifications SET probs = '{"top":0.5,"security":0.5}' WHERE repo = 'app' AND number = 2`).run();
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  for (const n of [1, 2]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const names = PRIORITY_LABELS.map((l) => l.name);
  const addOf = async (n: number): Promise<string[]> =>
    ((await loadTriage(w.db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions.find((a) => a.kind === "label")?.params?.add as string[] | undefined) ?? [];
  const rank = async (n: number): Promise<number> => { const p = (await addOf(n)).filter((l) => names.includes(l)); assert.equal(p.length, 1, `#${n} gets one priority label`); return names.indexOf(p[0]!); };

  assert.ok((await addOf(2)).every((l) => !names.includes(l)), "no priority label while Haiku is due");
  // Haiku gives another type, so the type stays unsettled, and calls it a security fix.
  await w.db.prepare(`INSERT INTO classifications (repo, number, classifier, run_id, at, type_label, flags, probs) VALUES ('app', 2, 'haiku', 'r1', ?, 'feature', '["security"]', '{}')`).run(T1);
  assert.ok(await rank(2) < await rank(1), "once Haiku calls it a security fix, the same rating gets a more urgent label");
});

test("a PR's priority label waits for its security flag after Jev's classify request failed", async () => {
  const w = await (await (await world()).repo()).pr(1);
  await w.pr(2);
  // Jev's request for 2 failed at its current input before any verdict; it was rated all the same.
  await w.db.prepare("DELETE FROM classifications WHERE repo = 'app' AND number = 2").run();
  await w.db.prepare("UPDATE items SET embed_hash = 'h', class_hash = 'c', class_scheme = ? WHERE repo = 'app'").run(SCHEME_ID);
  await w.db.prepare("INSERT INTO classify_state (kind, repo, number, value, at) VALUES ('jev_failed', 'app', 2, 'c', ?)").run(T0);
  for (const n of [1, 2]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const names = PRIORITY_LABELS.map((l) => l.name);
  const actions = async (n: number) => (await loadTriage(w.db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions ?? [];
  const priorityOf = async (n: number): Promise<string[]> =>
    (((await actions(n)).find((a) => a.kind === "label")?.params?.add as string[] | undefined) ?? []).filter((l) => names.includes(l));

  assert.equal((await priorityOf(1)).length, 1, "a classified PR rated alike gets its priority label");
  assert.ok((await actions(2)).some((a) => a.kind === "classify"), "Jev is still due for 2");
  assert.deepEqual(await priorityOf(2), [], "no priority label while its security flag is undecided");
});

test("a label a pass added and a person removed stays off, and a write whose plan went stale is refused", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 2, 3, 4]) await w.pr(n);
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  for (const n of [1, 2, 3, 4]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const plan = async (n: number): Promise<string[]> =>
    ((await loadTriage(w.db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions.find((a) => a.kind === "label")?.params?.add as string[] | undefined) ?? [];
  const [type, priority] = await plan(1);
  assert.ok(type && priority, "an unlabelled rated PR is due for its type and priority labels");

  // 1: a pass added the type, a person took it off, then a pass added the priority label. 2: the other way round.
  const pass = (number: number, at: string, label: string) => addStageEvents(w.db, [{ repo: "app", number, stage: "labeled", at, actor: "labels", note: `added: ${label}` }]);
  await pass(1, T0, type); await pass(1, T1, priority);
  await pass(2, T0, priority); await pass(2, T1, type);
  await w.db.prepare("UPDATE items SET labels = ? WHERE repo = 'app' AND number = 1").run(JSON.stringify([priority]));
  await w.db.prepare("UPDATE items SET labels = ? WHERE repo = 'app' AND number = 2").run(JSON.stringify([type]));
  assert.deepEqual(await plan(1), [], "the type label a person removed is not added again");
  assert.deepEqual(await plan(2), [], "the priority label a person removed is not added again");

  // 4: a pass added the priority label, the mirror has not caught up, and the rating moved since.
  await pass(4, T0, priority);
  await w.db.prepare("UPDATE item_priority SET impact = 'P0' WHERE repo = 'app' AND number = 4").run();
  assert.deepEqual(await plan(4), [type], "no second priority label once a pass added one");

  // 3: planned with its type, then a person sets another type label before the write.
  const planned = await plan(3);
  assert.ok(!("refused" in await guardLabels(w.db, { repo: "app", number: 3 }, "pipeline", "r1", planned)), "the plan still holds");
  await w.db.prepare(`UPDATE items SET labels = '["infra"]' WHERE repo = 'app' AND number = 3`).run();
  assert.ok("refused" in await guardLabels(w.db, { repo: "app", number: 3 }, "pipeline", "r1", planned), "a planned type label that conflicts now is refused");
});

test("a priority label a person set on GitHub that the mirror does not show keeps the batch's priority label off, and the item still gets its other labels", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 2, 3]) await w.pr(n);
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  for (const n of [1, 2, 3]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const names = PRIORITY_LABELS.map((l) => l.name);
  const plan = async (n: number): Promise<string[]> =>
    ((await loadTriage(w.db, { refs: [`app#${n}`], run: "r1" }))[0]?.actions.find((a) => a.kind === "label")?.params?.add as string[] | undefined) ?? [];
  const planned = await plan(1);
  const mine = planned.find((l) => names.includes(l));
  assert.ok(mine, "the mirror shows no priority label, so one is planned");
  // 3 already has its other labels, so only a priority label is due.
  const others = planned.filter((l) => !names.includes(l));
  await w.db.prepare("UPDATE items SET labels = ? WHERE repo = 'app' AND number = 3").run(JSON.stringify(others));
  assert.ok((await plan(3)).length > 0 && (await plan(3)).every((l) => names.includes(l)), "3 is due for its priority label alone");
  // A maintainer set another priority on 1 and 3 on GitHub; the mirror has not caught up.
  const theirs = names.find((l) => l !== mine)!;
  const written: { number: number; labels: string[] }[] = [];
  const gh: Querier = validating({
    spent: 0, remaining: 5000,
    async query(query: string, vars: Record<string, unknown>) {
      if (query.startsWith("mutation")) {
        const out: Record<string, unknown> = {};
        for (let k = 0; `i${k}` in vars; k++) {
          written.push({ number: Number(String(vars[`i${k}`]).slice(1)), labels: (vars[`l${k}`] as string[]).map((id) => id.slice(2)) });
          out[`m${k}`] = { clientMutationId: null };
        }
        return out;
      }
      if (query.includes("issueOrPullRequest")) {
        const nums = [...query.matchAll(/n(\d+): issueOrPullRequest/g)].map((m) => Number(m[1]));
        // GitHub's connection nodes are nullable: a null entry is passed over.
        return { repository: Object.fromEntries(nums.map((n) => [`n${n}`, { id: `P${n}`, state: "OPEN", labels: { nodes: n === 2 ? [null] : [null, { name: theirs }, ...(n === 3 ? others.map((name) => ({ name })) : [])] } }])) };
      }
      return { repository: { id: "R", ...Object.fromEntries(ALL_LABELS.map((l, i) => [`l${i}`, { id: `L:${l.name}`, name: l.name }])) } };
    },
  });
  const logs: string[] = [];
  const res = await applyLabels(w.db, gh, "app", { runId: "r1", apply: true, by: "pipeline", wait: async () => {}, log: (s) => logs.push(s) });

  assert.ok(written.some((x) => x.number === 2 && x.labels.some((l) => names.includes(l))), "a PR without a live priority label still gets its own");
  assert.deepEqual(written.filter((x) => x.number === 1).flatMap((x) => x.labels).filter((l) => names.includes(l)), [], "no second priority label goes on 1");
  const mineOn1 = written.filter((x) => x.number === 1).flatMap((x) => x.labels);
  assert.ok(mineOn1.some((l) => planned.includes(l)), "1 still gets its other planned labels");
  assert.ok(logs.some((l) => l.startsWith("app#1: priority not added")), "the dropped priority label is logged");
  const notes = (await w.db.prepare("SELECT note FROM stages WHERE repo = 'app' AND number = 1 AND stage = 'labeled'").all()) as { note: string }[];
  assert.ok(notes.length > 0 && notes.every((n) => !names.some((p) => n.note.toLowerCase().includes(p.toLowerCase()))), "the note records only what was written, not the dropped priority label");

  assert.ok(!written.some((x) => x.number === 3), "3, with nothing else due, gets no write");
  assert.ok(logs.some((l) => l.startsWith("app#3: not labelled: nothing else is due")) && res.skipped > 0, "3 is skipped and counted");

  // The mirror rows took the live labels: the next pass plans no priority label for 1 or 3, so neither takes a batch slot again.
  for (const n of [1, 3]) assert.ok(!(await plan(n)).some((l) => names.includes(l)), `no priority label is planned again for ${n}`);
  const before = written.length;
  const again = await applyLabels(w.db, gh, "app", { runId: "r1", apply: true, by: "pipeline", wait: async () => {}, log: (s) => logs.push(s) });
  assert.equal(written.length, before, "a second pass writes nothing more");
  assert.ok(again.planned < res.planned && again.skipped < res.skipped, "the second pass neither plans nor skips them again");
});

test("AutoCraft's own label write is not read again by its delivery or the poll, and the hourly cap holds a bulk pass but not a person's item", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 2, 3]) await w.pr(n);
  await w.issue(9);
  await setRow(w.db, 9, { state: "working", goal: "review", started: { login: "bob", at: T0, via: "github" } });
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  for (const n of [1, 2, 3]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const before = "2026-12-08T15:00:00Z", after = "2026-12-08T15:30:00Z";
  await w.db.prepare("UPDATE items SET updated_at = ? WHERE repo = 'app'").run(before);
  // The hour has room for one more label on an item no person started.
  await addAudit(w.db, Array.from({ length: LABEL_AUTO_PER_HOUR - 1 }, (_, i) => ({ login: "pipeline", action: "labels-apply", target: `other#${i}`, details: {} })));
  // Writes that failed do not use the room up.
  await addAudit(w.db, Array.from({ length: 5 }, (_, i) => ({ login: "pipeline", action: "labels-apply", target: `failed#${i}`, details: { state: "failed" } })));
  const written: number[] = [];
  const gh: Querier = validating({
    spent: 0, remaining: 5000,
    async query(query: string, vars: Record<string, unknown>) {
      if (query.startsWith("mutation")) {
        const out: Record<string, unknown> = {};
        for (let k = 0; `i${k}` in vars; k++) {
          written.push(Number(String(vars[`i${k}`]).slice(1)));
          out[`m${k}`] = { labelable: { updatedAt: after, labels: { nodes: (vars[`l${k}`] as string[]).map((id) => ({ name: id.slice(2) })) } } };
        }
        return out;
      }
      if (query.includes("issueOrPullRequest")) {
        const nums = [...query.matchAll(/n(\d+): issueOrPullRequest/g)].map((m) => Number(m[1]));
        return { repository: Object.fromEntries(nums.map((n) => [`n${n}`, { id: `P${n}`, state: "OPEN", updatedAt: before, labels: { nodes: [] } }])) };
      }
      return { repository: { id: "R", ...Object.fromEntries(ALL_LABELS.map((l, i) => [`l${i}`, { id: `L:${l.name}`, name: l.name }])) } };
    },
  });
  const res = await applyLabels(w.db, gh, "app", { runId: "r1", apply: true, by: "pipeline", wait: async () => {} });
  assert.deepEqual(written.sort((a, b) => a - b), [1, 9], "the person's item and one more within the hour's room");
  assert.equal(res.capped?.waiting, 2, "the rest wait for the next hour");

  // GitHub's delivery of our own label change: the mirror holds it, so nothing is queued; someone else's change is.
  const delivery = (login: string) => ({ action: "labeled", repository: { full_name: "storytold/app", name: "app" }, pull_request: { number: 1, updated_at: after }, sender: { login } });
  assert.equal(await queueDelivery(w.db, "pull_request", delivery("autocraft-test[bot]"), new Date(), "autocraft-test"), 0);
  assert.equal(await queueDelivery(w.db, "pull_request", delivery("alice"), new Date(), "autocraft-test"), 1);
  await w.db.prepare("DELETE FROM sync_requests").run();
  // An edited comment of ours moves no update time of the item: its delivery is read like any other.
  const edit = { action: "edited", repository: { full_name: "storytold/app", name: "app" }, issue: { number: 1, updated_at: after }, comment: { id: 5 }, sender: { login: "autocraft-test[bot]" } };
  assert.equal(await queueDelivery(w.db, "issue_comment", edit, new Date(), "autocraft-test"), 1);
  await w.db.prepare("DELETE FROM sync_requests").run();

  // The poll finds #1 at the update time of our write: the row is not written again (a rewrite would take the title), its read time moves.
  await w.db.prepare("INSERT INTO settings (key, value) VALUES (?, 'storytold') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(HOME_OWNER_KEY);
  await reloadRepoOwners(w.db);
  const row = (await w.db.prepare("SELECT title, ci_state, mergeable, review_decision FROM items WHERE repo = 'app' AND number = 1").get()) as Record<string, string | null>;
  const node = { __typename: "PullRequest", repository: { name: "app", owner: { login: "storytold" } }, number: 1, title: "retitled", updatedAt: after, state: "OPEN",
    mergeable: row.mergeable, reviewDecision: row.review_decision, commits: { nodes: [{ commit: { statusCheckRollup: row.ci_state ? { state: row.ci_state } : null } }] } };
  const search: Querier = validating({ spent: 0, remaining: 5000, async query() { return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } }; } });
  await syncBySearch(w.db, search, ["app"], before, new Date().toISOString().replace(/\.\d+Z$/, "Z"), []);
  const after1 = (await w.db.prepare("SELECT i.title, r.synced_at FROM items i JOIN item_reads r ON r.repo = i.repo AND r.number = i.number WHERE i.repo = 'app' AND i.number = 1").get()) as { title: string; synced_at: string };
  assert.equal(after1.title, row.title, "the item is not rewritten");
  assert.ok(after1.synced_at > after, "its read time moves");

  // With a re-read queued for the item (a comment edit leaves its row as it was), the page writes it and drops the request.
  await w.db.prepare("INSERT INTO sync_requests (repo, number, event, requested_at) VALUES ('app', 1, 'issue_comment', '2020-01-01T00:00:00Z')").run();
  // A node written to the mirror is a full read, which carries these columns (Postgres refuses the NaN of a missing one).
  const full: Querier = validating({ spent: 0, remaining: 5000, async query() { return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...node, isDraft: false, maintainerCanModify: false }] } }; } });
  await syncBySearch(w.db, full, ["app"], before, new Date().toISOString().replace(/\.\d+Z$/, "Z"), []);
  assert.equal(((await w.db.prepare("SELECT title FROM items WHERE repo = 'app' AND number = 1").get()) as { title: string }).title, "retitled", "an item with a queued re-read is written");
  assert.equal(((await w.db.prepare("SELECT count(*) AS n FROM sync_requests").get()) as { n: number }).n, 0, "and its request is dropped");
});

test("a label write whose answer shows a label change by someone else keeps the item's update time, so the poll reads it again", async () => {
  const w = await (await world()).repo();
  await w.pr(1);
  await w.pr(2);
  await w.db.prepare("UPDATE items SET embed_hash = 'h' WHERE repo = 'app'").run();
  for (const n of [1, 2]) await w.db.prepare("INSERT INTO item_priority (repo, number, text_hash, impact, score, model, at) VALUES ('app', ?, 'h', 'P2', 0, 'jev', ?)").run(n, T0);
  const before = "2026-12-08T15:00:00Z", after = "2026-12-08T15:30:00Z";
  await w.db.prepare("UPDATE items SET updated_at = ? WHERE repo = 'app'").run(before);
  const gh: Querier = validating({
    spent: 0, remaining: 5000,
    async query(query: string, vars: Record<string, unknown>) {
      if (query.startsWith("mutation")) {
        const out: Record<string, unknown> = {};
        for (let k = 0; `i${k}` in vars; k++) {
          // Someone else added a label to #2 between the live read and the write.
          const extra = String(vars[`i${k}`]) === "P2" ? [{ name: "theirs" }] : [];
          out[`m${k}`] = { labelable: { updatedAt: after, labels: { nodes: [...(vars[`l${k}`] as string[]).map((id) => ({ name: id.slice(2) })), ...extra] } } };
        }
        return out;
      }
      if (query.includes("issueOrPullRequest")) {
        const nums = [...query.matchAll(/n(\d+): issueOrPullRequest/g)].map((m) => Number(m[1]));
        return { repository: Object.fromEntries(nums.map((n) => [`n${n}`, { id: `P${n}`, state: "OPEN", updatedAt: before, labels: { nodes: [] } }])) };
      }
      return { repository: { id: "R", ...Object.fromEntries(ALL_LABELS.map((l, i) => [`l${i}`, { id: `L:${l.name}`, name: l.name }])) } };
    },
  });
  const res = await applyLabels(w.db, gh, "app", { runId: "r1", apply: true, by: "pipeline", wait: async () => {} });
  assert.equal(res.labeled, 2);
  const row = async (n: number) => (await w.db.prepare("SELECT updated_at, labels FROM items WHERE repo = 'app' AND number = ?").get(n)) as { updated_at: string; labels: string };
  assert.equal((await row(1)).updated_at, after, "only our labels: the write's update time is stored");
  assert.equal((await row(2)).updated_at, before, "another label in the answer: the update time stays, the poll reads the item");
  assert.ok((JSON.parse((await row(2)).labels) as string[]).includes("theirs"), "the labels are the answer's");
});
