// The item chat's composer: one box for commands, answers, questions and notes, the same text as on every other surface. A status
// row says when no Task Runner can read free text or when runners are busy; under the box a live line says what a plain command
// runs (read by the parser the server runs), that a note to @login runs nothing, that free text on a plan's open question changes
// the plan (read as a plan change with no Task Runner, but the new revision is written by one and waits for it), or that other
// free text only runs when it reads clearly without a Task Runner. Every
// message goes out: free text is read on the server, which replies with what ran.
import { useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { PaperPlaneRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { useQuery } from "../../../api/client";
import type { ItemResponse, QuestionShape } from "../../../api/v2";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";
import { cn } from "../../../ui/cn";
import { readingOf } from "./reading";

/** Whether a model can read what this reader writes here now (`ItemResponse.talk`). */
export type ComposerTalk = NonNullable<ItemResponse["talk"]>;

export function Composer({ repo, draft, onDraft, question, talk, onSend }: {
  repo: string;
  draft: string;
  onDraft: (text: string) => void;
  question: QuestionShape | null;
  talk: ComposerTalk;
  /** Sends the text; resolves false when it was not sent, and the text goes back in the box. */
  onSend: (text: string) => Promise<boolean>;
}) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const { data: mention } = useQuery("mention", (a) => a.mention());
  const slug = mention?.mention ?? undefined;
  const reading = readingOf(draft, question, { slug, repo });
  const to = reading.kind === "note" ? reading.to : [];
  const plain = reading.kind === "plain" ? reading.line : null;
  const free = !!draft.trim() && reading.kind === "free";
  const unaided = free && talk.state === "none";
  const status = !draft.trim() ? ""
    : to.length ? t("A note to {people}. It runs nothing.", { people: to.map((x) => `@${x}`).join(", ") })
    : plain !== null ? t("Runs: {cmd}", { cmd: plain })
    : reading.kind === "plan" ? (talk.state === "busy" || talk.state === "none"
      ? t("Changes the plan: a new revision with your words, written when a Task Runner frees up.")
      : t("Changes the plan: a new revision with your words."))
    : unaided ? t("With no Task Runner free, only a message that reads clearly without one runs. Commands such as merge or hold always run.")
    : talk.state === "busy" ? (talk.ahead ? t("Read when a Task Runner frees up ({n} calls ahead).", { n: talk.ahead }) : t("Read when a Task Runner frees up."))
    : "";
  const label = question ? t("Answer: yes, or say what to do instead") : t("Message AutoCraft");

  const send = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    onDraft("");
    const ok = await onSend(body);
    setBusy(false);
    if (!ok) onDraft(body);
    box.current?.focus();
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="shrink-0 border-t border-line bg-panel px-4 pb-3 pt-2.5">
      {(talk.state === "none" || talk.state === "busy") && (
        <p className="mb-2 flex flex-wrap items-center gap-x-2 text-sm">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", talk.state === "none" ? "bg-bad" : "bg-warn")} />
          {talk.state === "none" ? (
            <>
              <span>{t("No Task Runner can read messages")}</span>
              <Link to="/runner" className="font-medium text-accent-ink underline max-md:inline-flex max-md:min-h-11 max-md:items-center">{t("Set up a Task Runner")}</Link>
            </>
          ) : (
            <span>{talk.ahead ? t("Task Runners are busy: {n} calls ahead of yours", { n: talk.ahead }) : t("Task Runners are busy")}</span>
          )}
        </p>
      )}
      <label htmlFor={id} className="sr-only">{label}</label>
      <div className="flex items-end gap-2">
        <Textarea ref={box} id={id} rows={2} value={draft} onChange={(e) => onDraft(e.target.value)} placeholder={label}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
          className="min-w-0 flex-1 resize-none" />
        <Button type="submit" variant="primary" icon={PaperPlaneRightIcon} loading={busy} disabled={!draft.trim()} className="max-md:h-11">{t("Send")}</Button>
      </div>
      <p role="status" aria-live="polite" className={cn("mt-1 min-h-4 text-xs", unaided ? "text-warn" : "text-ink/65")}>{status}</p>
    </form>
  );
}
