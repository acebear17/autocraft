// The identity of an event in the inbox (item_event_inbox.event_key): one row per event, so a retry or a resend of an event the
// reducer keeps failing on updates its row instead of adding a copy. Used by addInbox and by the migration that filled the keys
// of the rows stored before them (src/db/inbox-keys.ts).
import { createHash } from "node:crypto";
import type { Event } from "../../item/contract.ts";

/**
 * The event's key: its item (`-` for a re-check), kind, task, run (`-` when it names none) and time, then a digest of the whole
 * event. The digest keeps apart distinct events that share the rest, which emitters send with one time (re-checks of several
 * batches or repos, checks of several heads); an event built again from the same rows (a lost run end the task step sends
 * again) is the same JSON, so it gets the same key. `json`: the event as stored, when it is at hand.
 */
export function inboxKey(event: Event, json: string = JSON.stringify(event)): string {
  const item = "item" in event ? `${event.item.repo}#${event.item.number}` : "-";
  const part = (name: "taskId" | "runId"): string => {
    const v = (event as Partial<Record<typeof name, unknown>>)[name];
    return typeof v === "number" || typeof v === "string" ? String(v) : "-";
  };
  const digest = createHash("sha256").update(json).digest("hex").slice(0, 16);
  return `${item}|${event.kind}|${part("taskId")}|${part("runId")}|${event.at}|${digest}`;
}
