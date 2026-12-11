import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCommands, seenHeadOf } from "../src/commands/apply.ts";
import { commandsOf, readMessage, request, type RequestOptions, type RequestStore } from "../src/commands/request.ts";
import { parse } from "../src/commands/parse.ts";
import type { Request } from "../src/commands/contract.ts";
import type { Facts, ItemEvent, ItemRow, Part, Question, Reduced, View } from "../src/item/contract.ts";
import type { SessionReport, Task, TaskSpec } from "../src/task/contract.ts";
import { conflictKind } from "../src/task/kinds/conflict.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { availableEntries } from "../src/skills/registry.ts";
import { failedTwiceAsk } from "../src/item/next.ts";
import type { Db } from "../src/db/index.ts";
import { SerializationGaveUp } from "../src/db/write-mode.ts";

const ITEM = { repo: "photocraft", number: 12 };
const AT = "2026-11-29T10:00:00.000Z";

const part = (n: number, title: string): Part => ({ n, title, source: "review", blocking: false, state: "listed" });

function rowOf(o: Partial<ItemRow> = {}): ItemRow {
  return {
    item: ITEM, kind: "pr", state: "idle", goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, seenHead: null, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: AT, ...o,
  };
}

function recommendation(): Question {
  return {
    id: 7, item: ITEM, kind: "recommendation", text: "Fix 1 and 2, then merge?", recommendation: [{ word: "fix", parts: [1, 2] }, { word: "merge", fullReview: false }],
    options: [], cause: { kind: "recommendation", head: "h1", taskId: 3 }, taskId: 3, askedAt: AT, inbox: ["mira"], state: "open",
  };
}

const factsOf = (row: ItemRow, question: Question | null, asker: Task | null = null): Facts =>
  ({ item: ITEM, kind: "pr", row, question, asker, live: { pushing: null, readOnly: [] }, github: { head: "h1", author: "dev" }, review: { fullCovered: false, recommendation: null } }) as unknown as Facts;

/** A store over one item; the reducer stand-in applies a command or answer the way the reducer does and records the event. */
function world(row: ItemRow, question: Question | null, o: { asked?: Question; asker?: Task } = {}) {
  const events: ItemEvent[] = [];
  const tasks: TaskSpec[] = [];
  const notes: string[][] = [];
  const queued: { item: { repo: string; number: number }; key: string }[] = [];
  let state = { row, question };
  const store: Partial<RequestStore> = {
    enabled: async () => true,
    tracked: async () => new Set(["photocraft"]),
    facts: async () => factsOf(state.row, state.question, o.asker),
    question: async (_db, id) => (o.asked?.id === id ? o.asked : null),
    questions: async () => (o.asked ? [o.asked] : []),
    quiet: async () => new Set(),
    refusal: async () => null,
    reduce: async (_db, e) => {
      events.push(e);
      if ((e.kind === "command" || e.kind === "answer") && e.commands) {
        const q = e.kind === "answer" ? state.question : null;
        const applied = applyCommands(state.row, e.commands, e.by, { question: q, head: "h1", seenHead: seenHeadOf(e), live: { pushing: null, readOnly: [] }, asker: o.asker ?? null });
        tasks.push(...applied.tasks);
        state = { row: applied.row, question: e.kind === "answer" ? null : state.question };
      }
      return {} as Reduced;
    },
    view: async () => ({}) as View,
    ownRunner: async () => ({ first: "mira", ready: true }),
    talk: async () => ({ state: "own", changes: true }),
    audience: async (_db, _repo, logins) => ({ to: [...logins], refused: [] }),
    note: async (_db, n) => { notes.push([...n.to]); },
    queueReading: async (_db, m) => { queued.push(m); },
    message: async (_db, item, key) => (events.find((e) => e.kind === "message" && e.key === key && e.item.number === item.number) as Extract<ItemEvent, { kind: "message" }> | undefined) ?? null,
    applied: async (_db, item, key) => events.some((e) => e.key === key && e.item.number === item.number),
    said: async (_db, item, key) => (events.some((e) => e.key === key && e.item.number === item.number && e.kind === "command") ? { line: "Approved for merge by mira.", ran: true } : null),
    write: async (_db, fn) => await fn(),
    slug: async () => [],
  };
  // The set reads and writes readMessage makes, over the stubs above.
  store.factsOf = async (db, items, now) => new Map(await Promise.all(items.map(async (i) => [`${i.repo}#${i.number}`, (await store.facts!(db, i, now))!] as const)));
  store.reduceEach = async (db, es) => { for (const e of es) await store.reduce!(db, e); };
  return { store, events, notes, queued, tasks, now: () => state };
}

/** The dashboard's options (src/dash/api/v2/request.ts). */
const DASHBOARD: RequestOptions = { replyLater: true, notes: true, refuseWithoutRunner: true };

const send = (text: string, w: ReturnType<typeof world>, extra: Partial<Request> = {}, o: RequestOptions = {}) =>
  request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "github", ...extra }, { store: w.store, readers: false, now: () => AT, ...o });

test("merge approves without a full review; review and merge asks for one first", async () => {
  const a = world(rowOf(), null);
  const ra = await send("merge", a);
  assert.equal(ra.kind, "applied");
  assert.equal(a.events[0]!.kind, "command");
  assert.deepEqual([a.now().row.goal, a.now().row.approved?.login, a.now().row.fullReview], ["merge", "mira", false]);

  const b = world(rowOf(), null);
  await send("review and merge", b);
  assert.deepEqual([b.now().row.goal, b.now().row.approved?.login, b.now().row.fullReview], ["merge", "mira", true]);
});

test("a command whose write gives up on contention is run again and recorded once", async (t) => {
  t.mock.method(console, "warn", () => {});
  const w = world(rowOf(), null);
  // The real store's write, on a database whose first writes give up: a serializable write's conflicts, then a deadlock.
  delete w.store.write;
  const failures: Error[] = [new SerializationGaveUp(8, new Error("could not serialize access")), Object.assign(new Error("deadlock detected"), { code: "40P01" })];
  const db = {
    inTransaction: () => false,
    write: async (fn: () => Promise<unknown>) => {
      const failure = failures.shift();
      if (failure) throw failure;
      return await fn();
    },
  } as unknown as Db;
  const r = await request(db, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "merge", via: "github" }, { store: w.store, readers: false, now: () => AT });
  assert.equal(r.kind, "applied");
  assert.deepEqual(w.events.map((e) => e.kind), ["command"]);
});

test("fix 1, drop 2, then merge answers the open recommendation as written", async () => {
  const w = world(rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals"), part(2, "Export dialog"), part(3, "Lint")] }), recommendation());
  const r = await send("fix 1, drop 2, then merge", w);
  assert.equal(r.kind, "applied");
  const e = w.events[0]!;
  assert.equal(e.kind, "answer");
  assert.equal(e.kind === "answer" && e.questionId, 7);
  const row = w.now().row;
  assert.deepEqual(row.parts.map((p) => p.state), ["planned", "dropped", "listed"]);
  assert.equal(row.parts[1]!.droppedBy, "mira");
  assert.deepEqual([row.goal, row.approved?.login], ["merge", "mira"]);
});

test("an ambiguous answer runs nothing and is kept on the question", async () => {
  const before = rowOf({ goal: "review", state: "asking", parts: [part(1, "Seam normals")] });
  const w = world(before, recommendation());
  const r = await send("maybe merge it?", w);
  assert.equal(r.kind, "ambiguous");
  assert.ok(r.kind === "ambiguous" && r.line.length > 0);
  assert.equal(w.events.length, 1);
  const e = w.events[0]!;
  assert.ok(e.kind === "answer" && e.commands === null);
  assert.deepEqual(w.now().row, before);
});

test("a second answer to an answered question is refused", async () => {
  const answered: Question = { ...recommendation(), state: "answered", answer: { by: { login: "ola", at: AT, via: "discord" }, text: "yes", commands: [{ word: "yes" }] } };
  const w = world(rowOf({ goal: "merge", state: "working", approved: { login: "ola", at: AT, via: "discord" } }), null, { asked: answered });
  const named = await send("yes", w, { questionId: 7 });
  assert.equal(named.kind, "refused");
  assert.equal(named.kind === "refused" && named.code, "already-answered");
  const bare = await send("drop 1", w, { questionId: 7 });
  assert.equal(bare.kind === "refused" && bare.code, "already-answered");
  assert.equal(w.events.length, 0);
});

test("a merge accepts the head the person saw, so a later push is reviewed", async () => {
  const w = world(rowOf(), null);
  await send("merge", w, { head: "h0" } as Partial<Request>);
  assert.equal(seenHeadOf(w.events[0]!), "h0");
  assert.equal(w.now().row.acceptedHead, "h0");
});

test("a yes to the approver's lost access approves in the answerer's name", async () => {
  const lost: Question = {
    id: 9, item: ITEM, kind: "cannot", text: "ola no longer has write access.", recommendation: [{ word: "merge", fullReview: false }], options: [],
    cause: { kind: "cannot", head: "h1", rule: "approver-access" }, taskId: null, askedAt: AT, inbox: ["mira"], state: "open",
  };
  const ola = { login: "ola", at: AT, via: "discord" as const };
  const w = world(rowOf({ goal: "merge", state: "asking", started: ola, approved: ola }), lost);
  await send("yes", w);
  assert.equal(w.now().row.approved?.login, "mira");
});

test("close on several items makes one effect per item", () => {
  const by = { login: "mira", at: AT, via: "dashboard" as const };
  const keys = [12, 13].map((number) =>
    applyCommands(rowOf({ item: { repo: "photocraft", number } }), [{ word: "close" }, { word: "ask-author" }], by, { question: null, head: "h1", live: { pushing: null, readOnly: [] }, author: "dev" }).effects.map((e) => e.key));
  assert.equal(new Set(keys.flat()).size, 4);
});

test("close: <words> closes the item with the person's words as its closing comment", () => {
  const by = { login: "mira", at: AT, via: "github" as const };
  const closeEffect = (text: string) => {
    const p = parse(text, { repo: "photocraft" });
    assert.notEqual(p.kind, "ambiguous", text);
    if (p.kind === "ambiguous") return undefined;
    const commands = commandsOf(p, { repo: "photocraft", parts: null });
    return applyCommands(rowOf({ kind: "issue" }), commands, by, { question: null, head: null, live: { pushing: null, readOnly: [] } }).effects.find((e) => e.kind === "close");
  };
  const said = closeEffect("close: fixed by #121 (the loader rewrite)");
  assert.ok(said?.kind === "close" && said.comment === "mira: fixed by #121 (the loader rewrite)");
  const bare = closeEffect("close");
  assert.ok(bare?.kind === "close" && bare.comment === undefined);
});

test("a question from the dashboard with no Task Runner of the sender's own is refused at once; commands still run", async () => {
  const offline = (w: ReturnType<typeof world>) => { w.store.ownRunner = async () => ({ first: "mira", ready: false, why: "offline" }); return w; };
  const q = offline(world(rowOf(), null));
  const r = await send("ask why does the export drop the alpha channel?", q, { via: "dashboard" }, DASHBOARD);
  assert.equal(r.kind, "refused");
  assert.equal(r.kind === "refused" && r.code, "no-runner");
  assert.equal(q.events.length, 0);

  const m = offline(world(rowOf(), null));
  assert.equal((await send("merge", m, { via: "dashboard" }, DASHBOARD)).kind, "applied");

  // On GitHub (no refuseWithoutRunner) the question waits on the item for the sender's runner.
  const g = offline(world(rowOf(), null));
  assert.equal((await send("ask why does the export drop the alpha channel?", g)).kind, "applied");
});

test("on a surface that takes a late reply, text the parser cannot read is recorded at once and its read job answers it once", async () => {
  const w = world(rowOf(), null);
  w.store.talk = async () => ({ state: "busy", ahead: 2, changes: false });
  const readers = { choose: async () => null, translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "merge" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.97 };
  const r = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "get this in", via: "dashboard" }, { ...DASHBOARD, store: w.store, now: () => AT, readers });
  assert.equal(r.kind, "waiting");
  assert.deepEqual(w.events.map((e) => e.kind), ["message"]);
  assert.deepEqual(w.queued.map((q) => q.key), [r.kind === "waiting" ? r.said : ""], "the reading is a job keyed by the message");
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "command", "reply"]);
  const reply = w.events[2]!;
  assert.equal(reply.kind === "reply" && reply.to, r.kind === "waiting" && r.said);
  assert.equal(w.now().row.goal, "merge");
  // A job that resumes after a restart finds the reply and applies nothing again.
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  assert.equal(w.events.length, 3);

  // A job that stopped after it applied the reading, before it replied, answers with what ran and reads nothing again.
  w.events.pop();
  let reads = 0;
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers: { ...readers, translate: async () => (reads++, { plan: { kind: "skills" as const, skills: [{ skill: "merge" as const }], weight: null }, confidence: 0.9 }) } });
  assert.equal(reads, 0);
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "command", "reply"]);
  assert.equal(w.events[2]!.kind === "reply" && w.events[2]!.text, "Approved for merge by mira.");
});

test("prose goes to the router whatever command words it holds: instructions become the fix's words as written, and a natural command reads as that command", async () => {
  const paragraph = "The loader drops rows when two ids match.\nKeep both, merge them into one entry with a counter, and do not touch the export path.";
  const instructions = world(rowOf(), null);
  const asFix = { choose: async () => ({ "fix as written": 0.95, merge: 0.02 }), translate: async () => null, score: async () => null };
  const r = await send(paragraph, instructions, {}, { readers: asFix });
  assert.equal(r.kind, "applied");
  assert.deepEqual(r.kind === "applied" && r.reading.commands, [{ word: "do", instructions: paragraph, form: "push" }], "the paragraph, line break included, is the instructions; its merge approves nothing");

  // Jev choosing none of the commands is not the end: Haiku reads the text, and Jev's score of that reading decides.
  const natural = world(rowOf(), null);
  const viaHaiku = { choose: async () => ({ "none of these": 0.8 }), translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "merge" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.97 };
  await send("could you get this one in for me", natural, {}, { readers: viaHaiku });
  assert.equal(natural.now().row.goal, "merge");
  const polite = world(rowOf(), null);
  await send("go ahead and merge this one", polite, {}, { readers: { choose: async () => ({ merge: 0.97, "fix as written": 0.01 }), translate: async () => null, score: async () => 0.97 } });
  assert.equal(polite.now().row.goal, "merge", "a command in polite words is the router's: Jev's clear choice runs it, with Jev's score of merge against the text alone");
  // Without that text-only score a merge Jev chose does not run: the choice question shows model-written recommendation text.
  const unscored = world(rowOf(), null);
  await send("go ahead and merge this one", unscored, {}, { readers: { choose: async () => ({ merge: 0.97, "fix as written": 0.01 }), translate: async () => null, score: async () => null } });
  assert.equal(unscored.now().row.goal, null);

  // Neither reader reads it: nothing runs, and the reply quotes no command word picked out of the prose.
  const unread = world(rowOf(), null);
  const none = await send(paragraph, unread, {}, { readers: { choose: async () => ({ "none of these": 0.8 }), translate: async () => null, score: async () => null } });
  assert.equal(none.kind, "ambiguous");
  assert.doesNotMatch(none.kind === "ambiguous" ? none.line : "", /I read “/);
  assert.equal(unread.now().row.goal, null);
});

test("on an item approved for merge, a reading that runs a fix merges after it: hedges, later times and process clauses stay proposals, and a merge Haiku reads needs Jev's clear lead", async () => {
  const approved = { goal: "merge" as const, state: "working" as const, approved: { login: "ola", at: AT, via: "discord" as const } };
  const asFix = { choose: async () => ({ "fix as written": 0.95, merge: 0.02 }), translate: async () => null, score: async () => null };
  const hedged = world(rowOf(approved), null);
  const r = await send("maybe rename the helper later?", hedged, {}, { readers: asFix });
  assert.equal(r.kind, "ambiguous");
  assert.equal(hedged.now().row.requests.length + hedged.events.filter((e) => e.kind === "command").length, 0, "nothing runs");

  // The not and when of instructions doubt nothing on an item with no approval; on an approved one the fix would merge, so it is proposed.
  const words = "When the file is empty, do not write the header.";
  const free = await send(words, world(rowOf(), null), {}, { readers: asFix });
  assert.equal(free.kind, "applied");
  assert.equal((await send(words, world(rowOf(approved), null), {}, { readers: asFix })).kind, "ambiguous");

  // Words after a work word's colon are the instructions as written: they never take the item off the merge.
  const waits = world(rowOf(approved), null);
  assert.equal((await send("fix-up: rename the helper, let me look before it goes in", waits)).kind, "applied");
  assert.notEqual(waits.now().row.approved, null);

  // Jev chose none and Haiku reads a merge that Jev scores low: proposed, not run.
  const low = world(rowOf(), null);
  const lowMerge = { choose: async () => ({ "none of these": 0.8 }), translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "merge" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.75 };
  assert.equal((await send("could you get this one in for me", low, {}, { readers: lowMerge })).kind, "ambiguous");
  assert.equal(low.now().row.goal, null);
  // A high score with Jev's own choice close behind is proposed too.
  const close = world(rowOf(), null);
  const rivalled = { choose: async () => ({ "fix as written": 0.7, "none of these": 0.1 }), translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "merge" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.97 };
  assert.equal((await send("could you get this one in for me", close, {}, { readers: rivalled })).kind, "ambiguous");
  assert.equal(close.now().row.goal, null);
});

test("a replayed surface message is recorded and read once, and its reply goes to the surface once, from the first item", async () => {
  const w = world(rowOf(), null);
  w.store.facts = async (_db, item) => factsOf({ ...w.now().row, item }, null);
  w.store.tracked = async () => new Set(["photocraft"]);
  const readers = { choose: async () => null, translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "hold" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.97 };
  const items = [ITEM, { repo: "photocraft", number: 13 }];
  const sent = () => request(null as never, { actor: { login: "mira", githubId: 1 }, on: null, items, text: "pause these two", via: "discord", replyTo: "discord:1/2/3" },
    { store: w.store, now: () => AT, readers, replyLater: true });
  const [a, b] = [await sent(), await sent()];
  assert.equal(a.kind === "waiting" && b.kind === "waiting" && a.said === b.said, true, "the same message key");
  assert.deepEqual(w.events.map((e) => e.kind), ["message", "message"]);
  assert.equal(w.queued.length, 1);
  await readMessage(null as never, w.queued[0]!, { store: w.store, now: () => AT, readers });
  const replies = w.events.filter((e): e is Extract<ItemEvent, { kind: "reply" }> => e.kind === "reply");
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.map((r) => !!r.replyTo), [true, false]);
  assert.deepEqual(replies[0]!.replyTo?.items?.map((x) => x.item.number), [12, 13]);
});

test("with no Task Runner that can read, plain commands run, free text is read and says no Task Runner was free; a note to a person runs nothing and needs none", async () => {
  const none = (w: ReturnType<typeof world>) => { w.store.talk = async () => ({ state: "none", changes: false }); return w; };
  const opts = (w: ReturnType<typeof world>) => ({ ...DASHBOARD, store: w.store, now: () => AT, readers: { choose: async () => null, translate: async () => "no-runner" as const, score: async () => null } });
  const ask = (w: ReturnType<typeof world>, text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, opts(w));

  const free = none(world(rowOf(), null));
  const r = await ask(free, "get this in");
  assert.equal(r.kind, "waiting");
  await readMessage(null as never, free.queued[0]!, opts(free));
  const reply = free.events.at(-1)!;
  assert.match(reply.kind === "reply" ? reply.text : "", /Task Runner/);
  assert.equal(free.now().row.goal, null);
  assert.equal((await ask(none(world(rowOf(), null)), "merge")).kind, "applied");

  const n = none(world(rowOf(), null));
  const noted = await ask(n, "@lee can you merge this when you are back?");
  assert.equal(noted.kind, "noted");
  assert.deepEqual(n.notes, [["lee"]]);
  assert.deepEqual(n.events.map((e) => e.kind), ["note"]);
  assert.equal(n.now().row.goal, null);
  // A message to the app is no note.
  assert.equal((await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "@autocraftbot merge", via: "dashboard" }, { ...opts(n), slug: "autocraftbot" })).kind, "applied");
});

test("a note goes only to the people who may read the item, and the reply names the others", async () => {
  const w = world(rowOf(), null);
  w.store.audience = async (_db, _repo, logins) => ({ to: logins.filter((l) => l !== "stranger"), refused: logins.filter((l) => l === "stranger") });
  const note = (text: string) => request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text, via: "dashboard" }, { ...DASHBOARD, store: w.store, readers: false, now: () => AT });

  const r = await note("@lee @stranger the export is fixed");
  assert.equal(r.kind, "noted");
  assert.deepEqual(w.notes, [["lee"]]);
  assert.ok(r.kind === "noted" && r.line.includes("@stranger"));
  const e = w.events[0]!;
  assert.deepEqual(e.kind === "note" && e.to, ["lee"]);

  const alone = await note("@stranger look at this");
  assert.equal(alone.kind, "refused");
  assert.ok(alone.kind === "refused" && alone.line.includes("@stranger"));
  assert.equal(w.events.length, 1);
});

test("ignore drops a link to a pull request the item waits on, and is refused for one it does not", async () => {
  const a = world(rowOf(), null);
  a.store.facts = async () => ({ ...factsOf(a.now().row, null), links: { waitsOn: [{ item: { repo: "lib", number: 212 }, source: "body", state: "open", pin: null, head: null, atHead: true, repinRan: false }], neededBy: [], neededByPeople: [], depsUnread: false } }) as Facts;
  const r = await send("ignore lib#212", a);
  assert.equal(r.kind, "applied");
  const e = a.events[0]!;
  assert.ok(e.kind === "command" && e.commands.some((c) => c.word === "ignore" && c.target === "lib#212"));
  const other = await send("ignore lib#213", a);
  assert.notEqual(other.kind, "applied", "a pull request the item does not wait on is refused");
  assert.equal(a.events.length, 1);
});

test("review and implement on an issue reviews it first, and implement: words become the implementation's instructions", async () => {
  const issue = () => world(rowOf({ kind: "issue" }), null);
  const a = issue();
  await send("review and implement", a);
  assert.deepEqual([a.now().row.goal, a.now().row.afterReview], ["review", "implement"]);
  const later = issue();
  await send("implement and review", later);
  assert.equal(later.now().row.goal, "implement", "a review named after implement is not a review first");

  const b = issue();
  await send("implement: store the setting per document", b);
  const e = b.events[0]!;
  assert.ok(e.kind === "command" && !e.commands?.some((c) => c.word === "do"), "no change is pushed to an issue");
  assert.equal(b.now().row.goal, "implement");
  assert.ok(b.now().row.parts.some((p) => p.source === "person" && p.state === "planned" && p.title.includes("per document")));
});

test("autorepin off ends the autorepins people asked for, and says when there is none", () => {
  const by = { login: "mira", at: AT, via: "github" as const };
  const repin = (id: number, requestedBy: typeof by | null) => ({
    id, item: ITEM, kind: "do" as const, scope: "push" as const, pushes: true, instruction: "lib#4", trigger: { preset: "autorepin" as const }, requestedBy, headAtStart: "h1",
    state: "queued" as const, outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: AT, endedAt: null,
  });
  const { id: _id, state: _s, outcome: _o, result: _r, pushedHead: _p, tries: _t, infraFailures: _i, notBefore: _n, sessionId: _x, createdAt: _c, endedAt: _e, ...queued } = repin(0, by);
  const off = [{ word: "autorepin" as const, target: "off" }];
  const on = applyCommands(rowOf({ goal: "merge", requests: [queued] }), off, by, { question: null, head: "h1", live: { pushing: { task: repin(5, by), claimed: true }, readOnly: [] } });
  assert.deepEqual([on.tasks.length, on.cancel, on.row.requests.length], [0, [5], 0]);

  const none = applyCommands(rowOf({ goal: "merge" }), off, by, { question: null, head: "h1", live: { pushing: { task: repin(6, null), claimed: true }, readOnly: [] } });
  assert.deepEqual([none.tasks.length, none.cancel], [0, []], "AutoCraft's own repin of a merged pin is not a person's to turn off");
  assert.notEqual(none.line, on.line);
});

test("steps asked for in order run as the sequence they make, keep how they were read on the event, and never in another order", async () => {
  const text = "review it, fix what you find, leave the merge to me";
  const readers = (skills: { skill: "review" | "fix-up" | "merge" }[], dist: Record<string, number> = { "fix-up": 0.5, "none of these": 0.3, review: 0.1 }) => ({
    choose: async () => dist,
    translate: async () => ({ plan: { kind: "skills" as const, skills, weight: null }, confidence: 0.9 }),
    score: async () => 0.95,
  });
  // Review, then fix-up: the fix-up's full review finds what to fix, and it comes back with no merge approval.
  const w = world(rowOf(), null);
  await send(text, w, {}, { readers: readers([{ skill: "review" }, { skill: "fix-up" }]) });
  assert.deepEqual([w.now().row.goal, w.now().row.afterReview, w.now().row.approved], ["review", "fix-up", null]);
  const e = w.events.find((x) => x.kind === "command");
  assert.ok(e?.kind === "command" && e.read?.reader === "haiku" && e.read.score! >= e.read.bar! && e.read.haikuConfidence !== undefined, "the event says Haiku read it, with its score and bar");
  // On an item approved for merge the fix-up would merge after it, against the words about the merge: it is only proposed.
  const approved = world(rowOf({ goal: "merge", approved: { login: "mira", at: AT, via: "github" } }), null);
  assert.equal((await send(text, approved, {}, { readers: readers([{ skill: "review" }, { skill: "fix-up" }]) })).kind, "ambiguous");
  // A merge before a review is no sequence the workflow has: it does not run as review and merge.
  const reordered = world(rowOf(), null);
  assert.equal((await send("merge it, then review it", reordered, {}, { readers: readers([{ skill: "merge" }, { skill: "review" }], { "none of these": 0.9 }) })).kind, "ambiguous");
  assert.equal(reordered.now().row.goal, null);
});

test("an answer in words to the question a task asked runs that task again with the words; a bare yes runs its recommended option", async () => {
  const mira = { login: "mira", at: AT, via: "github" as const };
  const asker: Task = {
    id: 40, item: ITEM, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { update: "github:mira:1", replyTo: { via: "github" } }, requestedBy: mira,
    headAtStart: "h1", state: "done", outcome: "needs-decision", result: null, pushedHead: null, tries: 1, infraFailures: 0, notBefore: null, sessionId: null, createdAt: AT, endedAt: AT,
  };
  // The conflict session's options are prose: each becomes the task run again with it, the first the recommendation.
  const report: SessionReport = { outcome: "needs-decision", summary: "main deleted test/mcp.test.ts, which this PR changes.", question: { kind: "decision",
    text: "How should this merge handle test/mcp.test.ts?", recommendation: [], options: [
      { label: "Allow the deletion and move the new test into an existing file", commands: [] }, { label: "Keep the file", commands: [] },
    ] } };
  const end = conflictKind.end(asker, report);
  assert.ok(end.end === "outcome" && end.outcome === "needs-decision" && end.result.question);
  const asked = end.result.question;
  assert.deepEqual(asked.recommendation, [{ word: "answer", instructions: "Allow the deletion and move the new test into an existing file" }]);
  const question: Question = { id: 21, item: ITEM, ...asked, cause: { kind: "decision", head: "h1", taskId: 40 }, taskId: 40, askedAt: AT, inbox: ["mira"], state: "open" };

  // The maintainer's own words: the router's answer choice, which runs the conflict task again with them as written.
  const words = "A: allow the deletion of test/mcp.test.ts, since main removed it; move the pull request's 1 MiB request body test into an existing test file that covers MCP request handling.";
  const w = world(rowOf({ goal: "merge", state: "asking" }), question, { asker });
  const readers = { choose: async () => ({ "answer as written": 0.93, "none of these": 0.04 }), translate: async () => null, score: async () => null };
  const r = await send(words, w, {}, { readers });
  assert.equal(r.kind, "applied");
  assert.equal(w.events[0]!.kind === "answer" && w.events[0]!.questionId, 21, "the words answer the question, which closes");
  const [again] = w.tasks;
  assert.equal(again?.kind, "conflict");
  assert.ok(again.instruction?.includes(words), "the answer reaches the task as written");
  assert.ok(!again.instruction?.includes(question.text), "the model's question is no part of the instruction the gate reads");
  assert.equal(again.trigger.asked, question.text);
  assert.equal(again.trigger.update, "github:mira:1", "the run again is the same update, which the work asked for after it waits on");
  assert.equal(again.requestedBy?.login, "mira");

  // A bare yes, through the reducer: the recommended option runs the same task again, and the answer is not refused.
  const facts = factsOf(rowOf({ goal: "merge", state: "asking" }), question, asker);
  const yes = applyIntent(facts.row, { item: ITEM, at: AT, kind: "answer", by: mira, questionId: 21, text: "yes", commands: [{ word: "yes" }] }, { facts });
  assert.equal(yes.refused, null);
  const run = [...yes.tasks, ...yes.row.requests][0];
  assert.equal(run?.kind, "conflict");
  assert.ok(!run.instruction?.includes("Allow the deletion"), "the option's words are the model's: never the instruction the gate reads");
  assert.equal(run.trigger.chose, "Allow the deletion and move the new test into an existing file");
});

test("a command naming an item the mirror lacks reads it and runs", async () => {
  const w = world(rowOf(), null);
  let read = false;
  const asked: { repo: string; number: number }[] = [];
  const known = w.store.facts!;
  w.store.facts = async (db, item, now) => (read ? await known(db, item, now) : null);
  w.store.missing = async (db, item, now) => {
    asked.push(item);
    read = true;
    return { facts: await known(db, item, now), pending: false };
  };
  const r = await send("merge", w);
  assert.equal(r.kind, "applied");
  assert.deepEqual(asked, [ITEM], "the item is read once");
  assert.equal(w.events[0]?.kind, "command");
  assert.equal(w.now().row.approved?.login, "mira");
});

test("a command on an item GitHub gives no copy of, or whose read has not finished, is refused and changes nothing", async () => {
  const lines: string[] = [];
  for (const pending of [false, true]) {
    const w = world(rowOf(), null);
    w.store.facts = async () => null;
    w.store.missing = async () => ({ facts: null, pending });
    const r = await send("merge", w);
    assert.equal(r.kind === "refused" && r.code, "not-found");
    assert.equal(w.events.length, 0);
    lines.push(r.kind === "refused" ? r.line : "");
  }
  // The two refusals say different things: only the unfinished read is worth sending again shortly.
  assert.notEqual(lines[0], lines[1]);
});

test("a sender who may not act on the repo, and a surface that reads nothing (a GitHub comment), never ask for a read", async () => {
  let reads = 0;
  const w = world(rowOf(), null);
  w.store.facts = async () => null;
  w.store.missing = async () => { reads++; return { facts: null, pending: false }; };
  const off = await send("merge", w, {}, { missingReadWaitMs: 0 });
  assert.equal(off.kind === "refused" && off.code, "not-found");
  w.store.refusal = async () => ({ code: "no-write-access", line: "mira has no write access to photocraft." });
  const no = await send("merge", w);
  assert.equal(no.kind === "refused" && no.code, "no-write-access");
  assert.equal(reads, 0);
});

test("a weight word beside a command sets the weight with the work, whether the exact match or the router reads the message", async () => {
  const issue = () => world(rowOf({ kind: "issue" }), null);
  const typed = issue();
  await send("review and implement low", typed);
  assert.deepEqual([typed.now().row.goal, typed.now().row.afterReview], ["review", "implement"]);
  assert.ok(typed.now().row.weight < rowOf().weight, "the work starts at the lower weight");
  const pr = world(rowOf(), null);
  await send("merge urgent", pr);
  assert.equal(pr.now().row.goal, "merge");
  assert.ok(pr.now().row.weight > rowOf().weight);

  // Jev's choices carry no weight: the weight the message states in the exact match's words goes into the plan Jev chose.
  const sequence = availableEntries().find((e) => e.kind === "sequence" && e.of.join() === "review,implement")!;
  const routed = issue();
  const viaJev = { choose: async () => ({ [sequence.name]: 0.95, "none of these": 0.02 }), translate: async () => null, score: async () => null };
  const r = await send("please review and implement the change, low", routed, {}, { readers: viaJev });
  assert.equal(r.kind, "applied");
  assert.deepEqual([routed.now().row.goal, routed.now().row.afterReview], ["review", "implement"]);
  assert.ok(routed.now().row.weight < rowOf().weight);
  assert.match(r.kind === "applied" ? r.items[0]?.line ?? "" : "", /Read from your words as [^.]*weight/);

  // Haiku's plan with no weight of its own gets it too.
  const haiku = issue();
  const viaHaiku = { choose: async () => ({ "none of these": 0.9 }), translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "review" as const }, { skill: "implement" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.95 };
  await send("please review and implement the change, low", haiku, {}, { readers: viaHaiku });
  assert.equal(haiku.now().row.afterReview, "implement");
  assert.ok(haiku.now().row.weight < rowOf().weight);
});

test("after holds the work behind the items it names: a wait that comes back to the item is refused with its chain, a later command without after ends it, and pushing work waits meanwhile", async () => {
  const issue = () => world(rowOf({ kind: "issue" }), null);
  const k = (number: number) => ({ repo: "photocraft", number });
  const graph = (edges: { item: { repo: string; number: number }; on: { repo: string; number: number } }[]) =>
    async () => ({ known: new Set(["photocraft#20", "photocraft#21", "photocraft#30"]), publicRepos: new Set(["photocraft"]), edges });

  const cycle = issue();
  cycle.store.afterGraph = graph([{ item: k(20), on: k(21) }, { item: k(21), on: k(12) }]);
  const refused = await send("implement and merge after #20", cycle);
  assert.equal(refused.kind, "refused");
  assert.ok(refused.kind === "refused" && refused.line.includes("photocraft#12 → photocraft#20 → photocraft#21 → photocraft#12"), "the reply names the chain");
  assert.equal(cycle.events.length, 0, "nothing is applied");
  assert.equal(cycle.now().row.goal, null);
  assert.equal((await send("implement after #12", cycle)).kind, "refused", "an item cannot wait for itself");
  assert.equal((await send("implement after #99", cycle)).kind, "refused", "an item AutoCraft has not read holds nothing");

  const a = issue();
  a.store.afterGraph = graph([]);
  assert.equal((await send("implement and merge after #30", a)).kind, "applied");
  const e = a.events[0]!;
  assert.ok(e.kind === "command" && e.commands.some((c) => c.word === "after" && c.on[0]?.repo === "photocraft" && c.on[0]?.number === 30), "the event keeps the resolved item");
  assert.deepEqual(a.now().row.after, [k(30)]);
  assert.equal(a.now().row.goal, "implement");
  await send("implement", a);
  assert.equal(a.now().row.after, undefined, "a later command without after ends the wait");

  // While the item's text holds the work, pushing work a person sends waits in the requests, and a question still runs. Sent
  // without after, the same work ends a wait an after set, and runs.
  const started = { goal: "review" as const, started: { login: "mira", at: AT, via: "github" as const } };
  const work = [{ word: "do" as const, instructions: "rename the helper", form: "push" as const }, { word: "do" as const, instructions: "why?", form: "read-only" as const }];
  const ctx = { question: null, head: "h1", live: { pushing: null, readOnly: [] } };
  const held = applyCommands(rowOf(started), work, { login: "mira", at: AT, via: "github" }, { ...ctx, holds: [{ item: k(30), source: "body" }] });
  assert.deepEqual(held.tasks.map((x) => x.scope), ["read-only"]);
  assert.equal(held.row.requests.length, 1);
  const ended = applyCommands(rowOf({ ...started, after: [k(30)] }), work, { login: "mira", at: AT, via: "github" }, { ...ctx, holds: [{ item: k(30), source: "after" }] });
  assert.deepEqual(ended.tasks.map((x) => x.scope), ["push", "read-only"]);
  assert.equal(ended.row.after, undefined);
});

test("a router reading with after waits as the typed after does, and a proposal's after is refused on yes as a typed one is", async () => {
  const k = (number: number) => ({ repo: "photocraft", number });
  const text = "review, implement and merge after issue 30";
  const plan = { kind: "skills" as const, skills: [{ skill: "review" as const }, { skill: "implement" as const }, { skill: "merge" as const }, { skill: "after" as const, targets: ["#30"] }], weight: null };
  const readers = (score: number) => ({ choose: async () => null, translate: async () => ({ plan, confidence: 0.9 }), score: async () => score });
  const known = (items: string[]) => async () => ({ known: new Set(items), publicRepos: new Set(["photocraft"]), edges: [] });

  const ran = world(rowOf({ kind: "issue" }), null);
  ran.store.afterGraph = known(["photocraft#30"]);
  assert.equal((await send(text, ran, {}, { readers: readers(0.97) })).kind, "applied");
  const e = ran.events[0]!;
  assert.ok(e.kind === "command" && e.commands.some((c) => c.word === "after" && c.on[0]?.repo === "photocraft" && c.on[0]?.number === 30), "the event keeps the resolved item");
  assert.deepEqual(ran.now().row.after, [k(30)]);
  const typed = world(rowOf({ kind: "issue" }), null);
  typed.store.afterGraph = known(["photocraft#30"]);
  await send("review, implement and merge after #30", typed);
  assert.deepEqual(ran.now().row, typed.now().row, "the reading starts what the typed command starts");

  // Below the bar the reading is proposed, with its after resolved for the item; a yes to it is checked as sending the after is.
  const asked = world(rowOf({ kind: "issue" }), null);
  asked.store.afterGraph = known(["photocraft#30"]);
  assert.equal((await send(text, asked, {}, { readers: readers(0.5) })).kind, "ambiguous");
  const proposal = asked.events.find((x) => x.kind === "proposal");
  assert.ok(proposal?.kind === "proposal" && proposal.recommendation.some((c) => c.word === "after" && c.on[0]?.repo === "photocraft"), "the proposal waits for the item's own #30");
  const question = (): Question => ({
    id: 9, item: ITEM, kind: "recommendation", text: proposal.line, recommendation: proposal.recommendation, options: [],
    cause: { kind: "recommendation", head: "h1", taskId: null, proposal: { from: "mira", via: "github" } }, taskId: null, askedAt: AT, inbox: ["mira"], state: "open",
  });
  // An after that would be refused is not proposed: the reply says why, and asks for no yes.
  const never = world(rowOf({ kind: "issue" }), null);
  never.store.afterGraph = known([]);
  const refused = await send(text, never, {}, { readers: readers(0.5) });
  assert.ok(refused.kind === "ambiguous" && refused.line.includes("photocraft#30") && !/reply yes|to run it/.test(refused.line), JSON.stringify(refused));
  assert.equal(never.events.length, 0, "no proposal is stored");
  const unread = world(rowOf({ kind: "issue" }), question());
  unread.store.afterGraph = known([]);
  const no = await send("yes", unread);
  assert.equal(no.kind, "refused", "an item AutoCraft has not read holds nothing");
  assert.equal(unread.events.length, 0, "nothing is applied");
  const read = world(rowOf({ kind: "issue" }), question());
  read.store.afterGraph = known(["photocraft#30"]);
  assert.equal((await send("yes", read)).kind, "applied");
  assert.deepEqual(read.now().row.after, [k(30)]);
});

test("a command that ends an after names only the items that still hold: one that has landed leaves the row silently", () => {
  const k = (number: number) => ({ repo: "photocraft", number });
  const by = { login: "mira", at: AT, via: "github" as const };
  const ctx = { question: null, head: "h1", live: { pushing: null, readOnly: [] } };
  const review = [{ word: "review" as const }];
  const landed = applyCommands(rowOf({ after: [k(30)] }), review, by, { ...ctx, holds: [] });
  assert.equal(landed.row.after, undefined, "the landed item leaves the row");
  assert.doesNotMatch(landed.line ?? "", /No longer waits/, "nothing waited for it since it landed");

  const mixed = applyCommands(rowOf({ after: [k(30), k(31)] }), review, by, { ...ctx, holds: [{ item: k(31), source: "after" }] });
  assert.equal(mixed.row.after, undefined);
  assert.match(mixed.line ?? "", /No longer waits for photocraft#31\./, "the item that still holds is named");
  assert.doesNotMatch(mixed.line ?? "", /photocraft#30/, "the landed one is not");
});

test("an after's refused chain does not name an item of a private repo the sender cannot see", async () => {
  const pc = (number: number) => ({ repo: "photocraft", number });
  const vault = { repo: "vault", number: 5 };
  const run = async (canSeeVault: boolean) => {
    const w = world(rowOf({ kind: "issue" }), null);
    // photocraft#20 waits on vault#5 through someone else's after, which waits on photocraft#12, the item the after is sent on.
    w.store.afterGraph = async () => ({ known: new Set(["photocraft#20", "vault#5"]), publicRepos: new Set(["photocraft"]), edges: [{ item: pc(20), on: vault }, { item: vault, on: pc(12) }] });
    const asked: string[] = [];
    w.store.refusal = async (_db, login, repo) => {
      asked.push(repo);
      return repo === "vault" && !canSeeVault ? { code: "no-write-access", line: `${login} has no write access to vault.` } : null;
    };
    const r = await send("implement after #20", w);
    assert.equal(r.kind, "refused");
    return { line: r.kind === "refused" ? r.line : "", asked: asked.filter((x) => x === "vault").length };
  };
  const hidden = await run(false);
  assert.ok(hidden.line.includes("a private repository's item"), hidden.line);
  assert.ok(!hidden.line.includes("vault"), "the private repo is not named");
  assert.ok(hidden.line.includes("photocraft#20"), "the items the sender may see are still named");
  assert.equal(hidden.asked, 1, "the sender's access is asked once per repo");
  const shown = await run(true);
  assert.ok(shown.line.includes("vault#5"), "a sender who may see the repo gets the item named");
});

test("free text answering a plan question changes the plan on every surface, with no reader; plain commands and questions still read as they are", async () => {
  const planQuestion = (): Question => ({
    id: 8, item: ITEM, kind: "recommendation", text: "Plan revision 1 is ready (size L). Implement it as planned? Or reply with changes to the plan.",
    recommendation: [{ word: "implement", thenMerge: false }], options: [], cause: { kind: "recommendation", head: null, taskId: 4, plan: 5 }, taskId: 4, askedAt: AT, inbox: ["mira"], state: "open",
  });
  const planned = (question: Question | null = planQuestion()) => {
    const w = world(rowOf({ kind: "issue", goal: "review", state: "asking", afterReview: "plan" }), question);
    w.store.facts = async () => ({ ...factsOf(w.now().row, w.now().question), kind: "issue", plan: { taskId: 5, rev: 1, head: "h1", size: "L" }, implementationPr: null }) as unknown as Facts;
    return w;
  };
  let asked = 0;
  const readers = { choose: async () => (asked++, { "none of these": 0.9 }), translate: async () => (asked++, null), score: async () => (asked++, null) };
  const words = "Change the plan: keep the parser where it is instead of moving it into a new module.\nRead the cached copy first and only fetch when it is older than a day.";

  const github = planned();
  const r = await send(`@autocraftbot ${words}`, github, {}, { readers, slug: "autocraftbot" });
  assert.equal(r.kind, "applied");
  assert.deepEqual(r.kind === "applied" && r.reading.commands, [{ word: "plan", instructions: words }], "the words as written, without the mention");
  const e = github.events[0]!;
  assert.equal(e.kind === "answer" && e.questionId, 8, "the words answer the plan's question");
  assert.deepEqual(github.tasks.map((x) => x.kind), ["plan"]);
  assert.ok(github.tasks[0]!.instruction?.includes("older than a day"), "the new revision gets the words");
  assert.equal(asked, 0, "no reader is asked");

  // A surface that takes a late reply applies it at once: no message is recorded for a read job.
  const dash = planned();
  const d = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: words, via: "dashboard" }, { ...DASHBOARD, store: dash.store, now: () => AT, readers });
  assert.equal(d.kind, "applied");
  assert.deepEqual(dash.events.map((x) => x.kind), ["answer"]);
  assert.equal(dash.queued.length, 0);
  assert.deepEqual(dash.tasks.map((x) => x.kind), ["plan"]);

  // The same message delivered again (a gateway resume, a second replica) is not recorded as a new message or read.
  const again = async () => await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: words, via: "discord", replyTo: "discord:1/2/3" }, { ...DASHBOARD, store: dash2.store, now: () => AT, readers });
  const dash2 = planned();
  assert.equal((await again()).kind, "applied");
  const copy = await again();
  assert.equal(copy.kind, "refused");
  assert.deepEqual(dash2.events.map((x) => x.kind), ["answer"]);
  assert.equal(dash2.queued.length, 0);
  assert.deepEqual(dash2.tasks.map((x) => x.kind), ["plan"]);

  // Quoted lines, code and HTML comments are not the sender's words: they stay out of the plan change.
  const quoted = planned();
  const said = "> Someone else's idea: rewrite everything.\n<!-- hidden note -->\nKeep the parser where it is.\n```\ncode block\n```";
  const qd = await send(said, quoted, {}, { readers });
  assert.deepEqual(qd.kind === "applied" && qd.reading.commands, [{ word: "plan", instructions: "Keep the parser where it is." }]);

  // A plain command and a question read as they always did.
  const yes = planned();
  await send("implement", yes, {}, { readers });
  assert.equal(yes.now().row.goal, "implement");
  // Short approvals and `implement this` answer the question and implement; they start no plan revision.
  for (const approval of ["implement this", "great, implement", "sure", "sure thing", "👍", "lgtm 👍"]) {
    const ok = planned();
    await send(approval, ok, {}, { readers });
    assert.equal(ok.now().row.goal, "implement", approval);
    const answer = ok.events[0];
    assert.equal(answer?.kind === "answer" && answer.questionId, 8, approval);
    assert.ok(!ok.tasks.some((x) => x.kind === "plan"), approval);
  }
  const why = planned();
  const q = await send("ask why the parser moves?", why, {}, { readers });
  assert.deepEqual(q.kind === "applied" && q.reading.commands.map((c) => c.word === "do" && c.form), ["read-only"]);
  assert.equal(asked, 0);

  // With no plan question open, the same words go to the router.
  const none = planned(null);
  const n = await send(words, none, {}, { readers });
  assert.equal(n.kind, "ambiguous");
  assert.ok(asked > 0, "the router read it");
});

test("try again and retry on a failed-twice question answer it with a yes, no reader asked, and keep the goal, approval and weight", async () => {
  const p = parse("review, implement and merge", { repo: "photocraft" });
  assert.ok(p.kind !== "ambiguous");
  const by = { login: "mira", at: AT, via: "github" as const };
  const started = { ...applyCommands(rowOf({ kind: "issue" }), commandsOf(p, { repo: "photocraft", parts: null }), by, { question: null, head: null, live: { pushing: null, readOnly: [] } }).row, state: "asking" as const };
  assert.deepEqual([started.goal, started.afterReview, started.approved?.login], ["review", "implement", "mira"], "the item is started as review, implement and merge");
  const asked = failedTwiceAsk({ kind: "review", scope: "issue", instruction: null, trigger: {}, headAtStart: "fff0000" }, 7);
  const failedTwice = (options = asked.options ?? []): Question => ({ ...asked, options, id: 30, item: ITEM, taskId: 7, askedAt: AT, inbox: ["mira"], state: "open" });
  const issue = (q: Question) => {
    const w = world(started, q);
    w.store.facts = async () => ({ ...factsOf(w.now().row, w.now().question), kind: "issue", plan: null, implementationPr: null }) as unknown as Facts;
    return w;
  };
  const readers = { choose: async () => assert.fail("no reader"), translate: async () => assert.fail("no reader"), score: async () => assert.fail("no reader") };
  const stored = failedTwice([{ label: "Try again", commands: [] }, { label: "Hold", commands: [{ word: "hold" }] }]);
  for (const [text, q] of [["try again", failedTwice()], ["Retry", failedTwice()], ["@autocraftbot run it again, please", failedTwice()], ["Try again.", stored]] as const) {
    const w = issue(q);
    const r = await send(text, w, {}, { readers, slug: "autocraftbot" });
    assert.equal(r.kind, "applied", text);
    assert.equal(w.events.length, 1, text);
    const e = w.events[0]!;
    assert.ok(e.kind === "answer" && e.questionId === 30, `${text}: answers the question`);
    assert.deepEqual(e.kind === "answer" && e.commands, [{ word: "yes" }], text);
    assert.equal(e.kind === "answer" && e.read?.reader, "parser", text);
    const row = w.now().row;
    assert.deepEqual([row.goal, row.afterReview, row.approved?.login, row.weight], [started.goal, started.afterReview, started.approved?.login, started.weight], text);
  }
  // On the dashboard, which reads unclear text later, the option applies at once.
  const dash = issue(failedTwice());
  const d = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: ITEM, items: [], text: "try again", via: "dashboard" }, { ...DASHBOARD, store: dash.store, now: () => AT, readers });
  assert.equal(d.kind, "applied");
  assert.deepEqual(dash.events.map((x) => x.kind), ["answer"]);
});

test("instructions sent on an issue whose implementation PR is open are planned on that PR at once, and the reply names it", async () => {
  const issueKey = { repo: "photocraft", number: 12 };
  const mira = { login: "mira", at: AT, via: "github" as const };
  let issue = rowOf({ kind: "issue", state: "waiting", goal: "merge", started: mira, approved: mira, prNumber: 31 });
  const events: ItemEvent[] = [];
  const facts = (): Facts => ({
    item: issueKey, kind: "issue", row: issue, question: null, asker: null, live: { pushing: null, readOnly: [] }, github: { author: "dev" },
    reviewEnded: false, review: null, implementationPr: { number: 31, state: "open" },
  }) as unknown as Facts;
  const w = world(issue, null);
  const store: Partial<RequestStore> = {
    ...w.store,
    facts: async () => facts(),
    reduce: async (_db, e) => {
      events.push(e);
      if (e.kind === "command" && e.item.number === issueKey.number) {
        issue = applyCommands(issue, e.commands, e.by, { question: null, head: null, live: { pushing: null, readOnly: [] }, implementationPr: 31 }).row;
      }
      return {} as Reduced;
    },
  };
  const r = await request(null as never, { actor: { login: "mira", githubId: 1 }, on: issueKey, items: [], text: "implement and merge: keep the alpha channel", via: "github" }, { store, readers: false, now: () => AT });
  assert.equal(r.kind, "applied");
  assert.match(r.kind === "applied" ? r.items.map((x) => x.line).join(" ") : "", /#31/);
  const onPr = events.find((e) => e.item.number === 31);
  assert.ok(onPr?.kind === "command" && onPr.commands.length === 0 && onPr.handed?.length === 1, `the PR gets the instructions: ${JSON.stringify(events)}`);
  assert.equal(issue.parts.find((p) => p.source === "person")?.handedTo, 31, "the issue's part is handed to the PR");
});

test("a review-only request runs one plain review without the sender's write access, and nothing else", async () => {
  const noWrite: Partial<RequestStore> = { refusal: async () => ({ code: "no-write-access", line: "no write access", noWrite: true }) };
  for (const commands of [[{ word: "merge", fullReview: false }], [{ word: "review" }, { word: "merge", fullReview: true }], [{ word: "review", investigate: true }]] as const) {
    const w = world(rowOf(), null);
    const r = await send("review", w, { commands: [...commands] }, { reviewOnly: true, store: { ...w.store, ...noWrite } });
    assert.equal(r.kind, "refused", JSON.stringify(commands));
    assert.equal(w.events.length, 0);
  }
  const w = world(rowOf(), null);
  const r = await send("review", w, { commands: [{ word: "review" }] }, { reviewOnly: true, store: { ...w.store, ...noWrite } });
  assert.equal(r.kind, "applied");
  assert.deepEqual([w.now().row.goal, w.now().row.approved], ["review", null]);
  // What a maintainer decided stays: an open question, an approval for merge, a hold.
  for (const [row, q] of [[rowOf({ state: "asking", goal: "review" }), recommendation()], [rowOf({ goal: "merge", approved: { login: "mira", at: AT, via: "github" } }), null]] as const) {
    const kept = world(row, q);
    const k = await send("review", kept, { commands: [{ word: "review" }] }, { reviewOnly: true, store: { ...kept.store, ...noWrite } });
    assert.equal(k.kind, "refused");
    assert.equal(kept.events.length, 0);
  }
});
