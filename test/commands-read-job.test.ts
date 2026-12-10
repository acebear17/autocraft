// A message a model reads after the request returned, on a real database: recorded once however often the surface sends it,
// its `read` job's params pass the step's validation, the sweep leaves it alone while that job is queued, and a deletion request
// by the sender's Discord id leaves no hash of them on the message, its reply or the reply's effect.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { MESSAGE_PREFIX, READ_STEP, readMessage, request, type RequestStore } from "../src/commands/request.ts";
import { DiscordKeys } from "../src/discord/keys.ts";
import { forgetFollowsOf } from "../src/discord/threads.ts";
import { loadMessage } from "../src/data/item/index.ts";
import { loadLiveJobs } from "../src/data/jobs/index.ts";
import { sweepStep } from "../src/runner/core-steps.ts";
import { STEPS, validateParams } from "../src/runner/steps.ts";
import { coreOn, coreRows } from "./helpers/core.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const ITEM = { repo: "app", number: 1 };
const SENT = new Date(Date.parse(T0) + 60 * 60_000).toISOString();
const later = (minutes: number): string => new Date(Date.parse(SENT) + minutes * 60_000).toISOString();

test("a replayed message is one message and one read job, its job's params are valid, and the sweep answers it only once its job is gone", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  await coreOn(w.db);
  await coreRows(w.db);
  const store: Partial<RequestStore> = { refusal: async () => null, talk: async () => ({ state: "own", changes: true }) };
  const send = () => request(w.db, { actor: { login: "op", githubId: null }, on: null, items: [ITEM], text: "could you get this one in please", via: "discord", replyTo: "discord:1/2/3" },
    { replyLater: true, refuseWithoutRunner: true, readers: { choose: async () => null, translate: async () => "no-runner", score: async () => null }, store, now: () => SENT });
  const [a, b] = [await send(), await send()];
  assert.equal(a.kind, "waiting");
  const key = a.kind === "waiting" ? a.said : "";
  assert.equal(b.kind === "waiting" && b.said, key);

  const msg = await loadMessage(w.db, ITEM, key);
  assert.equal(msg?.text, "could you get this one in please");
  assert.equal(msg?.replyTo, "discord:1/2/3");
  assert.equal(msg?.by.login, "op");
  const messages = await w.db.prepare("SELECT count(*) AS n FROM item_events WHERE kind = 'message'").get();
  assert.equal(Number(messages?.n), 1, "the replay records nothing more");

  const jobs = (await loadLiveJobs(w.db)).filter((j) => j.step === READ_STEP);
  assert.equal(jobs.length, 1);
  const step = STEPS.find((s) => s.name === READ_STEP)!;
  const params = validateParams(step, JSON.parse(jobs[0]!.params), ["app"]);
  assert.equal(`${MESSAGE_PREFIX}${params.message}`, key);
  assert.throws(() => validateParams(step, { ...JSON.parse(jobs[0]!.params), message: "Not An Id" }, ["app"]));

  const replies = async () => Number((await w.db.prepare("SELECT count(*) AS n FROM item_events WHERE kind = 'reply'").get())?.n);
  await sweepStep(w.db, later(20));
  assert.equal(await replies(), 0, "a message whose read job is queued is a pending reading");
  await w.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(jobs[0]!.id);
  await sweepStep(w.db, later(30));
  assert.equal(await replies(), 1, "with its job gone, the sweep answers it");
});

test("a deletion request by the sender's Discord id removes their keyed hash from the message, its replies and the reply effect", async () => {
  const w = (current = await (await world()).repo());
  await w.pr(1);
  await w.pr(2);
  await coreOn(w.db);
  await coreRows(w.db);
  const keys = new DiscordKeys("k".repeat(40));
  const author = keys.hash("author", "4242");
  const readers = { choose: async () => null, translate: async () => ({ plan: { kind: "skills" as const, skills: [{ skill: "hold" as const }], weight: null }, confidence: 0.9 }), score: async () => 0.97 };
  const store: Partial<RequestStore> = { refusal: async () => null, talk: async () => ({ state: "own", changes: true }) };
  const r = await request(w.db, { actor: { login: "op", githubId: null }, on: null, items: [ITEM, { repo: "app", number: 2 }], text: "please park both of these for now", via: "discord", replyTo: "discord:1/2/3", replyAuthor: author },
    { replyLater: true, refuseWithoutRunner: true, readers, store, now: () => SENT });
  assert.equal(r.kind, "waiting");
  await readMessage(w.db, { item: ITEM, key: r.kind === "waiting" ? r.said : "" }, { readers, store, now: () => later(1) });
  const holding = async () => {
    const events = await w.db.prepare("SELECT kind, data FROM item_events WHERE kind IN ('message', 'reply')").all();
    const effects = await w.db.prepare("SELECT payload FROM effects WHERE kind = 'reply'").all();
    return { events: events.filter((e) => String(e.data).includes(author)).map((e) => e.kind).sort(), effects: effects.filter((e) => String(e.payload).includes(author)).length };
  };
  assert.deepEqual(await holding(), { events: ["message", "reply"], effects: 1 }, "the first item's message and reply, and the one reply effect");
  await forgetFollowsOf(w.db, keys, "4242");
  assert.deepEqual(await holding(), { events: [], effects: 0 });
  const msg = await loadMessage(w.db, ITEM, r.kind === "waiting" ? r.said : "");
  assert.equal(msg?.replyTo, "discord:1/2/3", "the rest of the message stays");
});
