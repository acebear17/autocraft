import { useApi } from "../../api/client";
import type { TrackedRepo } from "../../api/types";
import { t } from "../../../../src/i18n/index.ts";
import { Badge } from "../../ui/atoms/Badge";
import { Button } from "../../ui/atoms/Button";
import { Switch } from "../../ui/atoms/Switch";
import { num, eventTime } from "../../lib/format";
import { useUser } from "../../shell/UserContext";
import { ConfirmButton } from "../../ui/molecules/ConfirmButton";
import { useWrite } from "../../lib/hooks";
import { setRepoOwners } from "../../lib/links";
import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Select } from "../../ui/atoms/Select";
import { Block } from "../../ui/molecules/Block";

/** Fields of one repo to show at once on a press, before the server answers. */
export interface Optimistic {
  repo: string;
  patch: (r: TrackedRepo) => Partial<TrackedRepo>;
  /** Fields the request has already confirmed; a failure later in the same request leaves them as they are. */
  confirmed?: Set<string>;
}

export type Write = Omit<ReturnType<typeof useWrite>, "run"> & {
  /** With `optimistic`, the new state shows at once and is rolled back (with the error text) when the request fails. */
  run: (key: string, f: () => Promise<unknown>, optimistic?: Optimistic) => Promise<boolean>;
};

const isRepo = (x: unknown): x is TrackedRepo => !!x && typeof x === "object" && !Array.isArray(x) && "name" in x;

/**
 * useWrite for the repo-admin writes. An endpoint answers with the one repo it changed; that repo replaces its entry in
 * the cached list (only the optimistic fields when there is a patch, so presses in flight keep their own state).
 * Presses on one switch are sent in order.
 */
export function useRepoWrite(): Write {
  const qc = useQueryClient();
  const w = useWrite();
  const api = useApi();
  const { run: base } = w;
  // Presses are sent in order per repo; `pending` counts the presses in flight per repo field.
  const queue = useRef(new Map<string, Promise<unknown>>());
  const pending = useRef(new Map<string, number>());
  const edit = useCallback(
    (fn: (list: TrackedRepo[]) => TrackedRepo[]) => qc.setQueriesData<TrackedRepo[]>({ queryKey: ["repo-admin"] }, (list) => (list ? fn(list) : list)),
    [qc],
  );
  const run = useCallback(
    (key: string, f: () => Promise<unknown>, opt?: Optimistic) => {
      // Fields of `out` that no newer press is waiting on; a newer press's optimistic state stays until its own answer.
      const settled = (fields: string[]) => fields.filter((k) => (pending.current.get(`${opt?.repo}:${k}`) ?? 0) <= 1);
      const send = async () => {
        const out = await f();
        if (Array.isArray(out)) {
          // Owners first: the views that re-render with the new list build links from them.
          await api.repoOwners().then(setRepoOwners, () => {});
          qc.setQueriesData({ queryKey: ["repo-admin"] }, out);
        } else if (isRepo(out)) {
          const fields = opt ? settled(Object.keys(opt.patch(out)).filter((k) => k in out)) : null;
          edit((l) => l.map((x) => (x.name !== out.name ? x : fields ? { ...x, ...Object.fromEntries(fields.map((k) => [k, out[k as keyof TrackedRepo]])) } : out)));
        }
        return out;
      };
      if (!opt) return base(key, send);
      // A refetch that started before this press would bring back the old state.
      void qc.cancelQueries({ queryKey: ["repo-admin"] });
      let before: Partial<TrackedRepo> = {};
      edit((l) =>
        l.map((x) => {
          if (x.name !== opt.repo) return x;
          const patch = opt.patch(x);
          before = Object.fromEntries(Object.keys(patch).map((k) => [k, x[k as keyof TrackedRepo]]));
          return { ...x, ...patch };
        }),
      );
      const fields = Object.keys(before);
      const slot = (k: string) => `${opt.repo}:${k}`;
      for (const k of fields) pending.current.set(slot(k), (pending.current.get(slot(k)) ?? 0) + 1);
      const qk = `repo:${opt.repo}`;
      const done = (queue.current.get(qk) ?? Promise.resolve()).then(() =>
        base(key, async () => {
          try {
            return await send();
          } catch (e) {
            const undo = settled(fields).filter((k) => !opt.confirmed?.has(k));
            edit((l) => l.map((x) => (x.name === opt.repo ? { ...x, ...Object.fromEntries(undo.map((k) => [k, (before as Record<string, unknown>)[k]])) } : x)));
            throw e;
          } finally {
            for (const k of fields) pending.current.set(slot(k), (pending.current.get(slot(k)) ?? 1) - 1);
            // A refetch that landed while presses were in flight may carry old state; once none is, read the truth again.
            if (![...pending.current.values()].some((n) => n > 0)) void qc.invalidateQueries({ queryKey: ["repo-admin"] });
          }
        }),
      );
      queue.current.set(qk, done);
      return done;
    },
    [base, qc, api, edit],
  );
  return { ...w, run };
}
export function Toggle({ r, write }: { r: TrackedRepo; write: Write }) {
  const api = useApi();
  const operator = useUser().role === "operator";
  const key = `${r.tracked ? "untrack" : "track"}:${r.name}`;
  if (!operator) return null;
  if (!r.tracked)
    return (
      <Button
        size="sm"
        loading={write.busy === key}
        onClick={() => void write.run(key, () => api.repoAdmin.track(r.name))}
        className="max-md:h-11"
      >
        Track
      </Button>
    );
  return (
    <ConfirmButton
      label="Untrack"
      confirmLabel="Untrack: hides its items"
      loading={write.busy === key}
      onConfirm={() => void write.run(key, () => api.repoAdmin.untrack(r.name))}
    />
  );
}

export const synced = (r: TrackedRepo) =>
  r.syncedAt ? `${eventTime(r.syncedAt)}` : "never";
export const maybe = (n: number | null) => (n === null ? "–" : num(n));

/** The checks whose failure does not stop a merge: a list for everyone, with remove and add for whoever may manage the repo. */
export function OptionalChecks({ r, write }: { r: TrackedRepo; write: Write }) {
  const api = useApi();
  const operator = r.canManage;
  const [pick, setPick] = useState("");
  const offered = r.seenChecks.filter((c) => !r.optionalChecks.includes(c));
  const choice = offered.includes(pick) ? pick : offered[0] ?? "";
  const key = `optional:${r.name}`;
  return (
    <Block className="mt-4" title="Optional checks">
      {!r.optionalChecks.length && <p className="text-sm text-ink/50">None</p>}
      <ul className="divide-y divide-line">
        {r.optionalChecks.map((c) => (
          <li key={c} className="flex items-center justify-between gap-3 py-1.5 text-sm">
            <span className="num min-w-0 break-words">{c}</span>
            {operator && (
              <Button size="sm" variant="ghost" loading={write.busy === `${key}:${c}`} onClick={() => void write.run(`${key}:${c}`, () => api.repoAdmin.setOptionalCheck(r.name, c, false))}>
                Remove
              </Button>
            )}
          </li>
        ))}
      </ul>
      {operator && offered.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Select aria-label="Check to add" value={choice} onChange={(e) => setPick(e.target.value)} className="min-w-0 max-w-full">
            {offered.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
          <Button size="sm" loading={write.busy === key} onClick={() => void write.run(key, () => api.repoAdmin.setOptionalCheck(r.name, choice, true))}>
            Add
          </Button>
        </div>
      )}
    </Block>
  );
}

/** Fix red main: its own approval beside the repo switch; a person gives it, so it acts whether or not automatic work is on. A switch for whoever may manage the repo, the state for others. */
export function MainFixing({ r, write }: { r: TrackedRepo; write: Write }) {
  const api = useApi();
  const me = useUser().login;
  const m = r.mainFixing;
  if (!m) return null;
  const name = t("Fix red main");
  const key = `mainFixing:${r.name}`;
  return (
    <Block className="mt-4" flush title={name}>
      <div className="flex items-center gap-x-4 gap-y-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm text-ink/60">{t("Reruns flaky failed jobs on a red default branch, pushes a fix pull request and opens an issue for an infrastructure failure")}</div>
          {m.approved && (
            <div className="num text-xs text-ink/50">
              {m.approvedBy} {m.approvedAt ? eventTime(m.approvedAt) : ""}
            </div>
          )}
        </div>
        {r.canManage ? (
          <Switch
            on={m.approved}
            label={name}
            onChange={(on) =>
              void write.run(key, () => api.repoAdmin.approveMainFixing(r.name, on), {
                repo: r.name,
                patch: () => ({ mainFixing: { approved: on, approvedBy: on ? me : null, approvedAt: null } }),
              })
            }
          />
        ) : m.approved ? (
          <Badge tone="ok">{t("Approved")}</Badge>
        ) : (
          <Badge>{t("Not approved")}</Badge>
        )}
      </div>
    </Block>
  );
}
