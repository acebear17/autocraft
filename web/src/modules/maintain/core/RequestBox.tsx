// The chat box: sends the typed text as one request for the named items and shows the confirmation line, or what was understood when nothing ran.
// Every surface sends the same request (design 7.3); this box has no logic of its own.
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { PaperPlaneRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemKey, ItemResponse } from "../../../api/v2";
import { useRequest } from "../../../lib/useRequest";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";
import { ConfirmButton } from "../../../ui/molecules/ConfirmButton";
import { openKey } from "./itemsUrl";

/**
 * `head` is the pull request head the page showed and `questionId` the question it showed; the server refuses an answer to a question that has moved on.
 * `quick`: commands sent as they are, each as { text, label, confirm? }. One press sends an entry without `confirm`; an entry with it shows `confirm` on the first press
 * and sends on a second one, and any change to `items` disarms it, so the label it showed matches what is sent.
 */
export function RequestBox({ items, placeholder, label, head, questionId, quick, onDone }: { items: ItemKey[]; placeholder?: string; label?: string; head?: string | null; questionId?: number; quick?: { text: string; label: string; confirm?: string }[]; onDone?: (view: ItemResponse | null) => void }) {
  const id = useId();
  const itemsKey = items.map(openKey).join(" ");
  const [text, setText] = useState("");
  const req = useRequest({ items, head, ...(questionId !== undefined ? { questionId } : {}) });
  const last = req.sent[req.sent.length - 1];

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body || req.busy || items.length === 0) return;
    const r = await req.send(body);
    // A message waiting for its reading and a note were taken: their reply or delivery follows on the item.
    if (r.ok) setText("");
    onDone?.(r.item);
  };
  const press = async (body: string) => {
    if (req.busy || items.length === 0) return;
    onDone?.((await req.send(body)).item);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
  };
  return (
    <form onSubmit={send} className="flex flex-col gap-2">
      <label htmlFor={id} className="sr-only">{label ?? t("Tell AutoCraft")}</label>
      <div className="flex items-end gap-2">
        <Textarea id={id} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder={placeholder ?? t("Review, fix-up, merge, hold, or ask")} className="flex-1" />
        <Button type="submit" variant="primary" icon={PaperPlaneRightIcon} loading={req.busy} disabled={!text.trim() || items.length === 0} aria-label={t("Send")}>{t("Send")}</Button>
      </div>
      {quick && quick.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {quick.map((q) => q.confirm
            ? <ConfirmButton key={q.text} idle="secondary" size="md" label={q.label} confirmLabel={q.confirm} disabled={req.busy || items.length === 0} reset={itemsKey} onConfirm={() => void press(q.text)} />
            : <Button key={q.text} type="button" className="max-md:h-11" disabled={req.busy || items.length === 0} onClick={() => void press(q.text)}>{q.label}</Button>)}
        </div>
      )}
      <div role="status" aria-live="polite" className={last?.ok ? "whitespace-pre-line text-sm text-ink/80" : "whitespace-pre-line text-sm text-warn"}>{last?.reply ?? ""}</div>
    </form>
  );
}
