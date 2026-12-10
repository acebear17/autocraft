// The rows of the item's chat, oldest first, built from the item's log and the messages sent from the box that the log does not
// hold yet. Plain data with no React, so the root test suite can load it.
import type { ItemEntry } from "../../../api/v2.ts";

type Said = Extract<ItemEntry, { kind: "said" }>;
type TaskEntry = Extract<ItemEntry, { kind: "task" }>;
export type Row<S extends { id: string; at: string } = { id: string; at: string }> =
  | { k: "said"; id: string; at: string; e: Said }
  | { k: "work"; id: string; at: string; e: TaskEntry }
  | { k: "reply"; id: string; at: string; text: string }
  | { k: "line"; id: string; at: string; e: ItemEntry }
  | { k: "github"; id: string; at: string; list: ItemEntry[] }
  /** The open question, where it was asked. */
  | { k: "question"; id: string; at: string }
  | { k: "sent"; id: string; at: string; s: S };

export const onGithub = (e: ItemEntry) => e.group === "github" || (e.kind === "write" && e.group !== "bookkeeping");

/**
 * The chat rows: bookkeeping and answered or withdrawn questions leave it, GitHub stretches fold, the open question
 * (`open`, with the time it was asked) sits where it was asked, and the messages sent from the box come last. When the open
 * question's entry is not loaded, its row goes first if it was asked before the oldest loaded row (an earlier page holds it),
 * else after the log's rows, before the sent ones (the log has not caught up yet).
 */
export function chatRows<S extends { id: string; at: string }>(entries: ItemEntry[], sent: S[], open: { id: number; askedAt: string } | null): Row<S>[] {
  const openQuestionId = open?.id ?? null;
  const out: Row<S>[] = [];
  let asked = false;
  for (const e of entries) {
    if (e.kind === "question") {
      if (openQuestionId !== null && e.question.id === openQuestionId && !asked) {
        out.push({ k: "question", id: e.id, at: e.at });
        asked = true;
      }
      continue;
    }
    // A withdraw shows on the message it took back.
    if (e.group === "bookkeeping" || (e.kind === "event" && e.event === "withdraw")) continue;
    if (onGithub(e)) {
      const last = out[out.length - 1];
      if (last?.k === "github") last.list.push(e);
      else out.push({ k: "github", id: e.id, at: e.at, list: [e] });
      continue;
    }
    if (e.kind === "said") out.push({ k: "said", id: e.id, at: e.at, e });
    else if (e.kind === "task") {
      out.push({ k: "work", id: e.id, at: e.at, e });
      if (e.task.reply) out.push({ k: "reply", id: `${e.id}-reply`, at: e.task.endedAt ?? e.at, text: e.task.reply });
    } else out.push({ k: "line", id: e.id, at: e.at, e });
  }
  const mine: Row<S>[] = sent.map((s) => ({ k: "sent" as const, id: s.id, at: s.at, s }));
  if (open && !asked) {
    // Its entry is not loaded: borrow a neighbour's time, so the row adds no day divider of its own.
    const id = `q${open.id}`;
    const oldest = out[0];
    if (oldest && Date.parse(open.askedAt) < Date.parse(oldest.at)) {
      out.unshift({ k: "question", id, at: oldest.at });
    } else {
      const at = out[out.length - 1]?.at ?? mine[0]?.at ?? open.askedAt;
      out.push({ k: "question", id, at });
    }
  }
  return [...out, ...mine];
}
