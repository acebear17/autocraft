// The item pane's body: the chat with AutoCraft beside a dock with the GitHub and Events tabs when the pane is wide enough, or
// Chat · GitHub · Events as tabs when it is not (phones too). Every region scrolls itself. `tab=github|events` opens a tab (the
// dock's view when wide) and `event=<id>` opens Events at that entry. The dock's view, width and whether it is open are kept per
// viewer; the narrow tab is only in the URL.
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { t } from "../../../../../src/i18n/index.ts";
import { useApi, usePagedQuery } from "../../../api/client";
import type { ItemResponse } from "../../../api/v2";
import { useRequest } from "../../../lib/useRequest";
import { SideDock } from "../../../ui/organisms/SideDock";
import { Composer } from "./Composer";
import { GithubTab } from "./GithubTab";
import { ItemChat } from "./ItemChat";
import { ItemEvents } from "./ItemEvents";
import { entriesOf } from "./logParts";

export type DockSide = "github" | "events";

/** How long an earlier page of the item's log is kept while live changes read its newest page again. */
const EARLIER_PAGE_KEEP_MS = 60_000;

export function ItemBody({ d, me, narrow, dockView, onDockView, dockOpen, onDockOpen, onChange }: {
  d: ItemResponse;
  me: string;
  /** Tabs instead of the chat beside the dock. */
  narrow: boolean;
  dockView: DockSide;
  onDockView: (v: DockSide) => void;
  dockOpen: boolean;
  onDockOpen: (open: boolean) => void;
  onChange: () => void;
}) {
  const api = useApi();
  const { repo, number } = d.item;
  const [params, setParams] = useSearchParams();
  const urlTab = params.get("tab");
  const tab: "main" | DockSide = urlTab === "github" || urlTab === "events" ? urlTab : "main";
  const focus = params.get("event");
  // A running try's progress line comes from its model call: the log follows call changes only while a try of the item runs, and
  // workspace changes while a try's workspace is being prepared or its model call has shown nothing yet.
  const [running, setRunning] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const more = [...(running ? ["remote-calls" as const] : []), ...(preparing ? ["workspaces" as const] : [])];
  const log = usePagedQuery(`v2:events:${repo}#${number}`, (a, before) => a.v2.events(repo, number, before), (p) => p.older, { keepPageMs: EARLIER_PAGE_KEEP_MS, ...(more.length > 0 && { moreTopics: more }) });
  const entries = entriesOf(log.pages);
  const live = entries.flatMap((e) => (e.kind === "task" ? e.runs.filter((r) => r.endedAt === null) : []));
  const runs = live.length > 0;
  const prep = live.some((r) => r.preparing !== null || (r.turns === 0 && r.progress === null));
  useEffect(() => setRunning(runs), [runs]);
  useEffect(() => setPreparing(prep), [prep]);
  const cost = log.pages?.[0]?.cost ?? 0, costUnreported = log.pages?.[0]?.costUnreported;
  const [draft, setDraft] = useState("");
  const items = useMemo(() => [d.item], [d.item.repo, d.item.number]); // eslint-disable-line react-hooks/exhaustive-deps
  const req = useRequest({ items, head: d.head, ...(d.question ? { questionId: d.question.id } : {}) });

  // A tab named in the URL is the dock's view on a wide pane.
  useEffect(() => {
    if (tab === "main") return;
    if (dockView !== tab) onDockView(tab);
    if (!dockOpen) onDockOpen(true);
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  // A sent message leaves once the log holds its entry.
  useEffect(() => {
    req.settle(new Set(entries.flatMap((e) => (e.kind === "said" && e.key ? [e.key] : []))));
  }, [entries.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const select = (v: "main" | DockSide, event?: string) => {
    const n = new URLSearchParams(params);
    v === "main" ? n.delete("tab") : n.set("tab", v);
    event ? n.set("event", event) : n.delete("event");
    setParams(n, { replace: true });
    if (v !== "main") { onDockView(v); onDockOpen(true); }
  };

  const send = async (text: string): Promise<boolean> => {
    const r = await req.send(text);
    onChange();
    log.refetch();
    return r.ok;
  };

  const withdraw = async (key: string): Promise<string | null> => {
    try {
      await api.v2.withdraw(repo, number, key);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    } finally {
      onChange();
      log.refetch();
    }
  };

  const chat = (
    <ItemChat d={d} entries={entries} sent={req.sent} me={me} hasOlder={log.hasMore} loadingOlder={log.loadingMore} onOlder={log.loadMore}
      onNotesSeen={() => void api.v2.notesRead(repo, number).catch(() => undefined)}
      onShow={(v, event) => select(v, event)} onDismiss={req.dismiss} onWithdraw={withdraw} visible={!narrow || tab === "main"}
      composer={d.canAct && d.talk ? <Composer repo={repo} draft={draft} onDraft={setDraft} question={d.question} talk={d.talk} onSend={send} /> : null} />
  );
  const github = <div className="h-full overflow-y-auto"><div className="px-4 py-3"><GithubTab repo={repo} number={number} /></div></div>;
  const events = <ItemEvents entries={entries} cost={cost} costUnreported={costUnreported} focus={focus} hasOlder={log.hasMore} loadingOlder={log.loadingMore} onOlder={log.loadMore} />;

  return (
    <SideDock id="item-dock" login={me} main={chat} mainLabel={t("Chat")} narrow={narrow}
      tab={tab} onTab={(v) => select(v)} view={dockView} onView={(v) => select(v)} open={dockOpen} onOpen={onDockOpen}
      views={[
        { value: "github", label: t("GitHub"), content: github, defaultSize: 46 },
        { value: "events", label: t("Events"), content: events, defaultSize: 46 },
      ]} />
  );
}

