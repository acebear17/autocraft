// Conversations and their messages (`chat_conversations`, `chat_messages`): the chat of an item.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { tk } from "../../i18n/index.ts";
import { ENTRY_LABEL } from "../../commands/vocab.ts";
import type { ChatKind, ChatMessageRow, ChatVia, ConversationRow, NewChatMessage, Ref } from "./types.ts";

/** The title of a conversation before its item has a goal. */
const UNTITLED = tk("Conversation");

const GOAL_LABEL = { review: ENTRY_LABEL.review, merge: ENTRY_LABEL.merge, implement: ENTRY_LABEL.implement } as const;

const keyOf = (repo: string, number: number): Ref => `${repo}#${number}`;

const parse = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const CONVERSATION_COLS = ["id", "repo", "number", "is_main", "title", "created_at", "created_by"] as const;
const MESSAGE_COLS = ["id", "conversation_id", "author", "via", "kind", "body", "payload", "github_comment_id", "at"] as const;

type ConversationDbRow = { id: number | string; repo: string | null; number: number | string | null; is_main: number | string; title: string; created_at: string; created_by: string };
type MessageDbRow = {
  id: number | string; conversation_id: number | string; author: string; via: string; kind: string; body: string; payload: string | null;
  github_comment_id: number | string | null; at: string;
};

const conversationOf = (r: ConversationDbRow): ConversationRow => ({
  id: Number(r.id), repo: r.repo, number: num(r.number), title: r.title, main: Number(r.is_main) === 1, createdAt: r.created_at, createdBy: r.created_by,
});
const messageOf = (r: MessageDbRow): ChatMessageRow => ({
  id: Number(r.id), conversationId: Number(r.conversation_id), author: r.author, via: r.via as ChatVia, kind: r.kind as ChatKind, body: r.body, payload: parse(r.payload),
  githubCommentId: num(r.github_comment_id), at: r.at,
});

/** The title a new main conversation takes: the label of the item's goal, or UNTITLED while it has none. */
const titleOf = (q: ReturnType<typeof queryDb>, repo: string, number: number) => {
  const first = q.k.selectFrom("main.item_state as s").select(kx.caseOf("s.goal", Object.entries(GOAL_LABEL)).as("title"))
    .where("s.repo", "=", repo).where("s.number", "=", number).limit(1);
  return q.k.fn.coalesce(first, kx.literal(UNTITLED));
};

/**
 * The main conversation of each item, made where there is none (`by` and `at` are its creator and time). Two statements per 500 items.
 * Joins the caller's `db.write`.
 */
async function ensureMainConversations(db: Db, items: readonly { repo: string; number: number; by: string; at?: string }[]): Promise<Map<Ref, number>> {
  const out = new Map<Ref, number>();
  const byKey = new Map(items.map((i) => [keyOf(i.repo, i.number), i]));
  if (!byKey.size) return out;
  const q = queryDb(db);
  const now = new Date().toISOString();
  await db.write(async () => {
    // A write may run again (src/db/write-mode.ts): nothing of a try that rolled back is kept.
    out.clear();
    for (const part of kx.batches([...byKey.values()])) {
      await q.run((q.k as any).insertInto("main.chat_conversations").values(part.map((i) => ({
        repo: i.repo, number: i.number, is_main: 1, title: titleOf(q, i.repo, i.number), created_at: i.at ?? now, created_by: i.by,
      // A conflict target repeats a partial index's predicate as written there: a bound value does not match it.
      }))).onConflict((oc: any) => oc.columns(["repo", "number"]).where("is_main", "=", kx.literal(1)).doNothing()));
      const got = await q.all(q.k.selectFrom("main.chat_conversations as c").select(["c.id", "c.repo", "c.number"]).where("c.is_main", "=", 1)
        .where(kx.refIn(db, "c", part.map((i) => keyOf(i.repo, i.number)))), { label: "chat.ensureMainConversations" });
      for (const r of got) out.set(keyOf(r.repo!, Number(r.number)), Number(r.id));
    }
  });
  return out;
}

/** The item's conversations, the main one first, then oldest first. */
export async function loadConversationsOfItem(db: Db, repo: string, number: number): Promise<ConversationRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.chat_conversations").select(CONVERSATION_COLS).where("repo", "=", repo).where("number", "=", number)
    .orderBy("is_main", "desc").orderBy("id"), { label: "chat.loadConversationsOfItem" });
  return rows.map((r) => conversationOf(r as ConversationDbRow));
}

/** The messages of each conversation in time order (`at`, then id); with `sinceId`, only those with a larger id. A conversation with none is absent. */
export async function loadMessages(db: Db, conversationIds: number[], sinceId?: number): Promise<Map<number, ChatMessageRow[]>> {
  const out = new Map<number, ChatMessageRow[]>();
  const q = queryDb(db);
  for (const ids of kx.chunks([...new Set(conversationIds)])) {
    const rows = await q.all(q.k.selectFrom("main.chat_messages").select(MESSAGE_COLS).where(kx.inList(db, "conversation_id", ids, "bigint"))
      .$if(sinceId !== undefined, (s) => s.where("id", ">", sinceId!)).orderBy("at").orderBy("id"), { label: "chat.loadMessages" });
    for (const r of rows) {
      const m = messageOf(r as MessageDbRow);
      const list = out.get(m.conversationId);
      if (list) list.push(m); else out.set(m.conversationId, [m]);
    }
  }
  return out;
}

/**
 * Stores the messages, each in its item's main conversation (made when missing), one insert per 500 rows. A GitHub comment that is
 * stored already (a redelivery) is not stored again: its stored row comes back. Returns the rows, inserted ones in input order.
 * Joins the caller's `db.write`.
 */
export async function recordMessages(db: Db, ms: readonly NewChatMessage[]): Promise<ChatMessageRow[]> {
  if (!ms.length) return [];
  const q = queryDb(db);
  const now = new Date().toISOString();
  return await db.write(async () => {
    const convs = await ensureMainConversations(db, ms.map((m) => ({ repo: m.repo, number: m.number, by: m.author, ...(m.at ? { at: m.at } : {}) })));
    const out: ChatMessageRow[] = [];
    for (const part of kx.batches(ms)) {
      const got = await q.all((q.k as any).insertInto("main.chat_messages").values(part.map((m) => ({
        conversation_id: convs.get(keyOf(m.repo, m.number))!, author: m.author, via: m.via, kind: m.kind, body: m.body,
        payload: m.payload === undefined || m.payload === null ? null : JSON.stringify(m.payload),
        github_comment_id: m.githubCommentId ?? null, at: m.at ?? now,
      }))).onConflict((oc: any) => oc.column("github_comment_id").where("github_comment_id", "is not", null).doNothing()).returning(MESSAGE_COLS)) as MessageDbRow[];
      out.push(...got.map(messageOf).sort((a, b) => a.id - b.id));
    }
    const stored = new Set(out.flatMap((m) => (m.githubCommentId === null ? [] : [m.githubCommentId])));
    const again = [...new Set(ms.flatMap((m) => (m.githubCommentId != null && !stored.has(m.githubCommentId) ? [m.githubCommentId] : [])))];
    if (again.length) {
      const rows = await q.all(q.k.selectFrom("main.chat_messages").select(MESSAGE_COLS).where(kx.inList(db, "github_comment_id", again, "bigint")), { label: "chat.recordMessages" });
      out.push(...rows.map((r) => messageOf(r as MessageDbRow)));
    }
    return out;
  });
}
