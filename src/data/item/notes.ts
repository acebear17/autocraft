// Notes between people on an item (item_notes): one row per recipient, in their inbox until they open the item. The note's text
// is also the item's history line (item_events kind note); messages a model reads later wait for their reply there too.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { ItemEvent, ItemKey } from "../../item/contract.ts";
import { isWrite, loadPermissions, permKey } from "../access/permissions.ts";
import { loadAccess } from "../access/roles.ts";
import { loadVisibilityInputs } from "../views/visibility.ts";

export type NoteRow = { id: number; item: ItemKey; from: string; to: string; text: string; at: string; readAt: string | null };

/** Stores one row per recipient. */
export async function addNotes(db: Db, n: { item: ItemKey; from: string; to: readonly string[]; text: string; at: string }): Promise<void> {
  if (!n.to.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const to of n.to) {
      await q.run(q.k.insertInto("main.item_notes").values({ repo: n.item.repo, number: n.item.number, from_login: n.from, to_login: to, text: n.text, at: n.at }));
    }
  });
}

/** The notes to `login` they have not read, on `repos` (every repo when absent), oldest first. */
export async function unreadNotes(db: Db, login: string, repos?: readonly string[]): Promise<NoteRow[]> {
  if (repos && !repos.length) return [];
  const q = queryDb(db);
  let sel = q.k.selectFrom("item_notes").select(["id", "repo", "number", "from_login", "to_login", "text", "at", "read_at"])
    .where("read_at", "is", null).where((eb) => kx.ciEq(db, "to_login", eb.val(login)));
  if (repos) sel = sel.where(kx.inList(db, "repo", [...repos]));
  return (await q.all(sel.orderBy("id"))).map((r) => ({
    id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, from: r.from_login, to: r.to_login, text: r.text, at: r.at, readAt: r.read_at,
  }));
}

/** Marks `login`'s notes on the item read; returns how many were unread. */
export async function markNotesRead(db: Db, item: ItemKey, login: string, at: string): Promise<number> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.item_notes").set({ read_at: at })
    .where("repo", "=", item.repo).where("number", "=", item.number).where("read_at", "is", null).where((eb) => kx.ciEq(db, "to_login", eb.val(login)))));
  return r.changes;
}

/**
 * Whom a note on an item of `repo` may reach: AutoCraft users who can see the repo (operators, a public repo, or a cached read
 * permission or better), and only operators and maintainers when the item is quiet. `to` holds each login as AutoCraft knows it.
 */
export async function noteAudience(db: Db, repo: string, logins: readonly string[], quiet: boolean): Promise<{ to: string[]; refused: string[] }> {
  const [users, perms, inputs] = await Promise.all([loadAccess(db, logins), loadPermissions(db, logins.map((login) => ({ login, repo }))), loadVisibilityInputs(db)]);
  const isPublic = inputs.repos.get(repo)?.visibility?.toLowerCase() === "public";
  const to: string[] = [];
  const refused: string[] = [];
  for (const login of logins) {
    const user = users.get(login.toLowerCase());
    const perm = perms.get(permKey(login, repo))?.permission;
    const sees = !!user && (user.role === "operator" || isPublic || (!!perm && perm !== "none"));
    if (sees && (!quiet || user.role !== "viewer")) to.push(user.login);
    else refused.push(login);
  }
  return { to, refused };
}

/** The writers and recipients of the item's notes who are operators or maintainers with a cached write permission on its repo. */
export async function noteParticipants(db: Db, item: ItemKey): Promise<string[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_notes").select(["from_login", "to_login"]).where("repo", "=", item.repo).where("number", "=", item.number));
  return await withWriteAccess(db, item.repo, rows.flatMap((r) => [r.from_login, r.to_login]));
}

/** Of `logins`, those of dashboard users above viewer with write access to `repo` (as stored), by their own spelling. 2 statements. */
export async function withWriteAccess(db: Db, repo: string, logins: readonly string[]): Promise<string[]> {
  const lower = [...new Set(logins.map((l) => l.toLowerCase()))];
  if (!lower.length) return [];
  const [users, perms] = await Promise.all([loadAccess(db, lower), loadPermissions(db, lower.map((login) => ({ login, repo })))]);
  return lower.flatMap((l) => {
    const user = users.get(l);
    return user && user.role !== "viewer" && isWrite(perms.get(permKey(l, repo))?.permission) ? [user.login] : [];
  });
}

/**
 * Messages on the items written between `since` and `before` that have no reply (item_events kind message without a `reply:<key>`
 * event): their reading was lost, as when the process that read them stopped. `ran` is the history line of a command or answer
 * the same person sent with the same text on the item after the message, which the reading applied before it stopped.
 */
export async function unrepliedMessages(db: Db, o: { since: string; before: string }): Promise<{ item: ItemKey; key: string; ran: string | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["repo", "number", "event_key", "actor", "at", "data"])
    .where("kind", "=", "message").where("at", ">=", o.since).where("at", "<", o.before).where("event_key", "is not", null));
  if (!rows.length) return [];
  const replies = new Set((await q.all(q.k.selectFrom("item_events").select(["repo", "number", "event_key"])
    .where("kind", "=", "reply").where(kx.inList(db, "event_key", rows.map((r) => `reply:${r.event_key}`)))))
    .map((r) => `${r.repo}#${r.number}:${r.event_key}`));
  const lost = rows.filter((r) => !replies.has(`${r.repo}#${r.number}:reply:${r.event_key}`));
  const out: { item: ItemKey; key: string; ran: string | null }[] = [];
  for (const r of lost) {
    const text = textOf(r.data);
    const after = r.actor === null || text === null ? [] : await q.all(q.k.selectFrom("item_events").select(["data", "line"])
      .where("repo", "=", r.repo).where("number", "=", r.number).where("kind", "in", ["command", "answer"]).where("at", ">=", r.at)
      .where((eb) => kx.ciEq(db, "actor", eb.val(r.actor!))).orderBy("id").limit(20));
    const ran = after.find((e) => textOf(e.data) === text)?.line ?? null;
    out.push({ item: { repo: r.repo, number: Number(r.number) }, key: r.event_key!, ran });
  }
  return out;
}

/** The `message` event stored under `key` on the item, as it was sent; null when there is none. */
export async function loadMessage(db: Db, item: ItemKey, key: string): Promise<Extract<ItemEvent, { kind: "message" }> | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_events").select(["data"])
    .where("repo", "=", item.repo).where("number", "=", item.number).where("event_key", "=", key).where("kind", "=", "message"));
  if (!r) return null;
  try {
    const e = (typeof r.data === "string" ? JSON.parse(r.data) : r.data) as Extract<ItemEvent, { kind: "message" }> | null;
    return e && e.kind === "message" && typeof e.text === "string" && e.by ? { ...e, item, key } : null;
  } catch {
    return null;
  }
}

/** The text field of an event's data, or null. */
function textOf(data: unknown): string | null {
  try {
    const v = (typeof data === "string" ? JSON.parse(data) : data) as { text?: unknown } | null;
    return typeof v?.text === "string" ? v.text : null;
  } catch {
    return null;
  }
}

/**
 * Part of a deletion request by Discord user id: removes the sender's keyed hash (`author`) from the message and reply events
 * that carry it (MessageEvent.replyAuthor, ReplyEvent.replyTo.follow.author) and from reply effects, sent or not. Returns how
 * many rows changed. The hash is base64url, whose `_` LIKE reads as any character: the match is checked again on the parsed row.
 */
export async function forgetReplyAuthor(db: Db, author: string): Promise<number> {
  if (!author) return 0;
  const q = queryDb(db);
  const like = `%${author}%`;
  const strip = (v: unknown): boolean => {
    const e = v as { replyAuthor?: unknown; replyTo?: { follow?: { author?: unknown } }; follow?: { author?: unknown } } | null;
    let changed = false;
    if (e?.replyAuthor === author) { delete e.replyAuthor; changed = true; }
    for (const f of [e?.replyTo?.follow, e?.follow]) if (f?.author === author) { delete f.author; changed = true; }
    return changed;
  };
  return await db.write(async () => {
    let n = 0;
    const events = await q.all(q.k.selectFrom("item_events").select(["id", "data"]).where("kind", "in", ["message", "reply"]).where("data", "like", like));
    for (const r of events) {
      const data = parseJson(r.data);
      if (!strip(data)) continue;
      await q.run(q.k.updateTable("main.item_events").set({ data: JSON.stringify(data) }).where("id", "=", r.id));
      n++;
    }
    const effects = await q.all(q.k.selectFrom("effects").select(["id", "payload"]).where("kind", "=", "reply").where("payload", "like", like));
    for (const r of effects) {
      const payload = parseJson(r.payload);
      if (!strip(payload)) continue;
      await q.run(q.k.updateTable("main.effects").set({ payload: JSON.stringify(payload) }).where("id", "=", r.id));
      n++;
    }
    return n;
  });
}

function parseJson(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    return null;
  }
}
