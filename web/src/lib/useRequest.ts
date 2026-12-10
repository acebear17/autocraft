// The one client of the request call (src/dash/api/v2/request.ts) for every box that sends what a person typed: it keeps the
// messages sent from the box until the item's log holds them, and names each by the entry key the result returns (`said`).
import { useCallback, useState } from "react";
import { useApi } from "../api/client";
import type { ItemKey, ItemResponse, RequestResult } from "../api/v2";

/** A message sent from a box that the log does not hold yet. */
export type Sent = {
  id: string; text: string; at: string; state: "sending" | "sent" | "failed"; reply?: string; ok?: boolean;
  /** The log entry's key, once the server has taken the message. */
  said?: string;
  /** Taken, and waits for a Task Runner to read it. */
  waiting?: boolean;
};

/** The sentence people read for a request's result. */
export function resultLine(r: RequestResult): string {
  if (r.kind === "applied") return r.items.map((i) => i.line).join("\n");
  return r.line;
}

/** A result that took the message: applied, a note, or a message waiting for its reading. */
export const taken = (r: RequestResult) => r.kind === "waiting" || r.kind === "noted" || (r.kind === "applied" && r.items.every((i) => i.ok));

export type RequestTarget = { items: ItemKey[]; /** The pull request head the page showed. */ head?: string | null; /** The question the page showed; the server refuses an answer to one that has moved on. */ questionId?: number };

export function useRequest(target: RequestTarget) {
  const api = useApi();
  const [sent, setSent] = useState<Sent[]>([]);
  const busy = sent.some((s) => s.state === "sending");

  /** Sends the text; the result's item is the item's view after it, when one item was named. Resolves false when nothing was taken. */
  const send = useCallback(async (text: string): Promise<{ ok: boolean; item: ItemResponse | null }> => {
    const id = `sent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setSent((xs) => [...xs, { id, text, at: new Date().toISOString(), state: "sending" }]);
    try {
      const r = await api.v2.request({ items: target.items, text, ...(target.head ? { head: target.head } : {}), ...(target.questionId !== undefined ? { questionId: target.questionId } : {}) });
      const ok = taken(r.result);
      const said = "said" in r.result ? r.result.said : undefined;
      setSent((xs) => xs.map((s) => (s.id === id ? { ...s, state: "sent", reply: resultLine(r.result), ok, waiting: r.result.kind === "waiting", ...(said ? { said } : {}) } : s)));
      return { ok, item: r.item };
    } catch (err) {
      setSent((xs) => xs.map((s) => (s.id === id ? { ...s, state: "failed", reply: (err as Error).message, ok: false } : s)));
      return { ok: false, item: null };
    }
  }, [api, target.items, target.head, target.questionId]);

  const dismiss = useCallback((id: string) => setSent((xs) => xs.filter((s) => s.id !== id)), []);
  /** Drops the sent messages whose entry the log now holds. */
  const settle = useCallback((keys: ReadonlySet<string>) => setSent((xs) => {
    const next = xs.filter((s) => !(s.state === "sent" && s.said && keys.has(s.said)));
    return next.length === xs.length ? xs : next;
  }), []);

  return { send, sent, busy, dismiss, settle };
}
