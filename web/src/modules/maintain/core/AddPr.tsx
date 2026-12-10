// "Add" on the Landing queue page: a button that opens an overlay with one large box for PR links or repo#12 refs, one or many, in any
// layout; one press approves each PR's merge and puts it in its repo's landing queue. It sends "merge" for those PRs through the one
// request call every surface uses (src/dash/api/v2/request.ts), so the server checks the sender's rights and each PR as for a typed
// command; a PR nobody started goes straight to the merge queue. The box lists the PRs it read and what it could not; once they are
// added (some of them, when the reply refuses others) the overlay closes and the reply stays beside the button, whether or not it took
// them all, also when the overlay was closed while the request ran.
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { PlusIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi } from "../../../api/client";
import { readPrs } from "../../../lib/pastedPrs";
import { resultLine, taken } from "../../../lib/useRequest";
import { useUser } from "../../../shell/UserContext";
import { Button } from "../../../ui/atoms/Button";
import { Textarea } from "../../../ui/atoms/Textarea";
import { Dialog } from "../../../ui/molecules/Dialog";

/** The button and its overlay; nothing for a viewer who runs no repo. PRs are read against every repo the viewer runs, not the page's list. */
export function AddPr({ onAdded }: { onAdded: () => void }) {
  const user = useUser();
  const api = useApi();
  const mine = user.runRepos;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ ok: boolean; text: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  if (!mine.length) return null;
  const { prs, skipped } = readPrs(text, mine);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!prs.length || busy) return;
    setBusy(true);
    try {
      const r = await api.v2.request({ items: prs, text: "merge" });
      const ok = taken(r.result);
      setReply({ ok, text: resultLine(r.result) });
      // Some of the PRs taken is enough to close the overlay and reload: the list changed, and the reply names what was refused.
      if (ok || (r.result.kind === "applied" && r.result.items.some((i) => i.ok))) { setText(""); setOpen(false); onAdded(); }
    } catch (err) {
      setReply({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(); };
  const status = (text: string, cls?: string) => <div role="status" aria-live="polite" className={`whitespace-pre-line text-sm ${reply?.ok ? "text-ink/80" : "text-warn"} ${cls ?? ""}`}>{text}</div>;

  return (
    <>
      <Button ref={button} icon={PlusIcon} onClick={() => { setReply(null); setOpen(true); }}>{t("Add")}</Button>
      {/* Always mounted, so a reply that arrives is announced: only its text changes. The overlay has its own while it is open. */}
      {status(!open && reply ? reply.text : "", "basis-full empty:hidden")}
      <Dialog open={open} onClose={() => setOpen(false)} title={t("Add PRs to the landing queue")} size="lg" returnFocusRef={button}>
        <form onSubmit={(e) => void send(e)} className="flex flex-col gap-3">
          <label htmlFor={id} className="sr-only">{t("PR links or repo#123")}</label>
          <Textarea id={id} rows={10} autoFocus value={text} onChange={(e) => { setText(e.target.value); setReply(null); }} onKeyDown={onKey}
            placeholder={t("Paste PR links or repo#123, one or many")} className="w-full font-mono text-sm" />
          <div className="text-xs">
            {prs.length > 0 && <p className="text-ink/70">{prs.map((p) => `${p.repo}#${p.number}`).join(", ")}</p>}
            {skipped.length > 0 && <p className="text-warn">{t("Not read: {list}", { list: skipped.join(", ") })}</p>}
            {!text.trim() && <p className="text-ink/60">{t("Approves each merge and queues it; CI and a final check of the code still run before it lands.")}</p>}
          </div>
          {status(open && reply ? reply.text : "", "empty:hidden")}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t("Cancel")}</Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!prs.length}>
              {prs.length === 0 ? t("Add") : prs.length === 1 ? t("Add 1 PR") : t("Add {n} PRs", { n: prs.length })}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
