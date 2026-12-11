// The work of the triage steps (classify, referee, prioritize, embed, dupes, label): which open items each is due for, from
// the triage facts of the items. Triage is frozen periphery beside the item core: it holds no item, and the item core reads its
// results (labels, priority, duplicates) as facts. The rules are those the steps have always followed; only where they live moved.
import type { Item } from "../classify/parse.ts";
import { JEV_FLAG_NO, JEV_NEEDS_DECISION_YES, JEV_SECURITY_YES } from "../classify/parse.ts";
import { needsDecisionOf, refereeClosed, securityOf, settle, topOf, SURE, type Referee, type SettledStatus } from "../classify/settled.ts";
import { REFEREE_RETRY_MS, alreadyLabeled, isScope, labelsToAdd, sameLabel } from "../core/item-rules.ts";
import { byScore } from "../core/work-score.ts";
import { embedderId, modelName } from "../embed/model.ts";
import { classifyHash, embedHash as hashOfText, SCHEME_ID } from "../itemhash.ts";
import type { By } from "../github/guard.ts";
import { freshConfig, loadTrackedRepos, SETTINGS } from "../data/control/index.ts";
import { loadBacklogRefs, loadInScope, loadStartedRefs } from "../data/control/index.ts";
import { loadOwnLogins } from "../data/access/index.ts";
import { loadOwnIntegration } from "../data/merge/index.ts";
import { loadItems, loadItemsWithHashes, openItemKeys } from "../data/mirror/index.ts";
import { PRIORITY_LABEL_OF, PRIORITY_LABELS } from "../labels/set.ts";
import { levelWith, type Level } from "../priority/score.ts";
import type { KeySource } from "../data/keys.ts";
import { listQuietPrs } from "../data/security/index.ts";
import { loadLabeledNotes } from "../data/stages/index.ts";
import { classifyRun, loadDupeState, loadTriageFacts } from "../data/triage/index.ts";
import type { ClsRow } from "../data/triage/types.ts";
import type { Db } from "../db/index.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";

export type TriageKind = "classify" | "referee" | "prioritize" | "embed" | "dupes" | "dupes-compare" | "label";
export type TriageAction = { kind: TriageKind; params?: Record<string, unknown> };

/** What the triage rules read of one open item. */
export type TriageFacts = {
  repo: string; number: number; kind: "issue" | "pr"; now: number;
  /** The item's last change on GitHub, as the mirror has it. */
  updatedAt: string | null;
  /** The classification run whose verdicts count; null reads none. */
  run: string | null;
  pipelineOn: boolean; repoOn: boolean;
  /** A person started or approved work on it (the item core's row). */
  person: boolean;
  draft: boolean; inScope: boolean;
  /** An integration PR of a merge batch that we opened. */
  integration: boolean;
  /** A person put it in the backlog. */
  held: boolean;
  score: number | null;
  classification: {
    status: SettledStatus; label: string | null; flags: string[]; jevLabel: string | null; haikuLabel: string | null;
    referee: { sure: boolean; final: boolean; failedAt: string | null } | null;
    jev: { at: string; changed: boolean; unsure: boolean } | null;
    haiku: { at: string; aloneCurrent: boolean } | null;
    /** Jev's classify request failed for the item's current input. */
    jevFailed: boolean;
  };
  embedHash: string; embeddedHash: string | null; priorityHash: string | null; scannedHash: string | null;
  /** The stored priority level (of the text `priorityHash` names); null when unrated. */
  priority: Level | null;
  pairsToCheck: number; inCompareSet: boolean;
  labels: { quietFix: boolean; existing: string[]; labeledNote: string | null };
};

export type Triaged = { facts: TriageFacts; actions: TriageAction[] };
export type TriageDue = { facts: TriageFacts; action: TriageAction };

const act = (kind: TriageKind, params?: Record<string, unknown>): TriageAction => ({ kind, ...(params ? { params } : {}) });

/** Jev and Haiku chose different labels, not both scope labels: a referee (Sonnet, then Opus when Sonnet was unsure) settles it. */
const labelDisagreement = ({ classification: c }: TriageFacts): boolean => c.status === "disagree" && !(isScope(c.jevLabel) && isScope(c.haikuLabel));

/** The item has no priority row at its current text hash; the prioritize step asks it unless a classify request does. */
export const priorityDue = (f: TriageFacts): boolean => f.inScope && !f.integration && f.priorityHash !== f.embedHash;

/** The triage actions due for an open item. Pure. */
export function triageActions(f: TriageFacts): TriageAction[] {
  const c = f.classification;
  const live = f.inScope && !f.integration;
  const out: TriageAction[] = [];
  // Jev for items without a verdict or whose classifier input changed (unless Haiku classified the item alone at this input);
  // Haiku for items Jev is unsure of that have no Haiku verdict as new as Jev's.
  const jevDue = !c.haiku?.aloneCurrent && (!c.jev || c.jev.changed);
  const haikuDue = !!c.jev && c.jev.unsure && (!c.haiku || c.haiku.at < c.jev.at);
  if (f.run && live && (jevDue || haikuDue)) out.push(act("classify", { source: jevDue ? "jev" : "haiku" }));
  // A failed Opus call is asked again after a backoff; not while Jev or Haiku is due again, whose verdicts it would judge.
  const backoff = !!c.referee?.failedAt && Date.parse(c.referee.failedAt) > f.now - REFEREE_RETRY_MS;
  if (f.run && live && !f.draft && !f.held && labelDisagreement(f) && !backoff && !jevDue && !haikuDue) out.push(act("referee", { source: c.referee ? "opus" : "sonnet" }));
  // Not while Jev's classify call is due: that request asks the impact too (src/runner/classify.ts). The hold ends once a classify
  // request failed for the item's current input, so an item Jev cannot classify still gets a priority.
  if (priorityDue(f) && !(f.run && live && jevDue && !c.jevFailed)) out.push(act("prioritize"));
  // Every open item, with no scope test.
  if (f.embeddedHash !== f.embedHash) out.push(act("embed"));
  const scan = live && f.embeddedHash === f.embedHash && f.scannedHash !== f.embedHash;
  if (scan || f.pairsToCheck > 0) out.push(act("dupes", { scan, pairs: f.pairsToCheck }));
  if (f.inCompareSet) out.push(act("dupes-compare"));
  if (f.run && live && !f.held) {
    const settled = c.status === "settled" && c.label ? { type: c.label, security: c.flags.includes("security") && !f.labels.quietFix, needsDecision: c.flags.includes("needs decision") } : null;
    // A PR's priority label, from its rating for its current text; the security flag raises it whether or not the type is settled.
    // Labels are add-only, so it waits while Jev or Haiku, who decide that flag, are due (the referee does not touch it), even after a
    // classify request failed for the current input: rating still goes ahead (above), the label waits for the flag. A quiet fix gets none.
    // None while the item has a priority label already, or a pass once added one: the mirror can lag behind that write, and a
    // person who took it off keeps it off.
    const note = f.labels.labeledNote;
    const hasPriority = PRIORITY_LABELS.some(({ name }) => f.labels.existing.some((e) => sameLabel(e, name)) || alreadyLabeled(note, [name]));
    const priority = f.kind === "pr" && !f.labels.quietFix && f.priority !== null && f.priorityHash !== null && f.priorityHash === f.embedHash
      && !jevDue && !haikuDue && !hasPriority
      ? PRIORITY_LABEL_OF[levelWith(f.priority, c.flags.includes("security"))] : null;
    const add = labelsToAdd(settled, f.labels.existing, priority) ?? [];
    // A label a pass added once is not added again (a person may have taken it off since).
    const due = add.filter((a) => !alreadyLabeled(note, [a]));
    if (due.length) out.push(act("label", { add: due }));
  }
  return out;
}

/**
 * Why the action may not run for `by`, or null. The pipeline's own jobs need the global switch; labels are a GitHub write of
 * automatic work, so they need the repo's switch unless a person started or approved the item.
 */
export function triageRefusal(f: TriageFacts, a: TriageAction, by: By): string | null {
  if (by === "pipeline" && !f.pipelineOn) return "The pipeline is off";
  if (a.kind === "label" && !f.repoOn && !f.person) return `Automatic work is off for ${f.repo}`;
  return null;
}

export type TriageLoad = {
  repo?: string;
  /** Only these items, as "repo#number". */
  refs?: Iterable<string>;
  /** Decision time in ms (default: the clock). */
  now?: number;
  /** The embedding model whose vectors count (default: the configured one). */
  model?: string;
  /** The classification run (default: the current one); null reads no verdicts. */
  run?: string | null;
};

const json = <T>(s: string | null, d: T): T => { try { return s ? (JSON.parse(s) as T) : d; } catch { return d; } };
const flagsOf = (s: string | null): string[] => { const f = json<unknown>(s, []); return Array.isArray(f) ? f.filter((x): x is string => typeof x === "string") : []; };
const asRef = (key: string) => { const i = key.lastIndexOf("#"); return { repo: key.slice(0, i), number: Number(key.slice(i + 1)) }; };

/** The run's verdicts that count: a Haiku row without a Jev row only when Haiku classified alone (it carries the item's input hash). */
function verdictsOf(cls: readonly ClsRow[]) {
  const j = cls.find((c) => c.classifier === "jev");
  return { j, h: cls.find((c) => c.classifier === "haiku" && (j || c.input_hash !== null)), s: cls.find((c) => c.classifier === "sonnet") };
}

/** The stored classifier input hash, when it was made under the current scheme. */
const storedClassHash = (i: { class_hash: string | null; class_scheme: string | null }): string | null => (i.class_scheme === SCHEME_ID ? i.class_hash : null);

/** Facts and due actions of the open items of the tracked repos (of `repo`, or `refs`). Reads only. */
export async function loadTriage(db: Db, o: TriageLoad = {}): Promise<Triaged[]> {
  const now = o.now ?? Date.now();
  const refs = o.refs ? new Set(o.refs) : null;
  if (refs && !refs.size) return [];
  const model = o.model ?? embedderId(modelName());
  const run = o.run === undefined ? await classifyRun(db) : o.run;
  const keys: KeySource = refs ? [...refs].map(asRef) : openItemKeys({ tracked: true, ...(o.repo ? { repos: [o.repo] } : {}) });
  const repos = o.repo ? [o.repo] : undefined;
  const [cfg, tracked, items, triage, inScope, started, backlog, own, batchPrs, quiet, stages] = await db.together(() => Promise.all([
    freshConfig(db, [SETTINGS.pipelineEnabled.name]), loadTrackedRepos(db, repos), loadItemsWithHashes(db, keys), loadTriageFacts(db, keys, { model, run, nowMs: now, ...(o.repo && { dupes: () => loadDupeState(db, { repo: o.repo }) }) }),
    loadInScope(db, keys), loadStartedRefs(db, { ...(repos ? { repos } : {}), people: true }), loadBacklogRefs(db, o.repo ? { repo: o.repo } : {}), loadOwnLogins(db),
    loadOwnIntegration(db, repos), listQuietPrs(db, o.repo ? { repo: o.repo } : {}), loadLabeledNotes(db, keys),
  ]));
  const rows = [...items].filter(([ref, i]) => i.state === "OPEN" && triage.facts.has(ref) && (!o.repo || i.repo === o.repo))
    .sort(([, a], [, b]) => (a.repo === b.repo ? a.number - b.number : a.repo < b.repo ? -1 : 1));
  // The text of items whose stored hashes are missing or of another scheme.
  const needText = rows.filter(([ref, i]) => { const { j, h } = verdictsOf(triage.facts.get(ref)!.verdicts); return i.embed_hash === null || (storedClassHash(i) === null && (j || h)); });
  const texts = needText.length ? await loadItems(db, needText.map(([, i]) => ({ repo: i.repo, number: i.number })), "text") : new Map();
  return rows.map(([ref, r]): Triaged => {
    const t = triage.facts.get(ref)!;
    const text = texts.get(ref);
    const { j, h, s } = verdictsOf(t.verdicts);
    let referee: Referee | null = null;
    if (s && j && h && s.at >= j.at && s.at >= h.at) {
      const p = json<{ sure?: unknown; final?: unknown; opusFailures?: unknown; opusFailedAt?: unknown } | null>(s.probs, null);
      if (typeof p?.sure === "boolean" && s.type_label !== null) referee = { label: s.type_label, sure: p.sure, reason: "", ...(p.final === true && { final: true }), ...(typeof p.opusFailures === "number" && { failures: p.opusFailures }), ...(typeof p.opusFailedAt === "string" && { failedAt: p.opusFailedAt }) };
    }
    const settled = settle(
      j && j.type_label !== null ? { label: j.type_label, flags: flagsOf(j.flags), top: topOf(j.probs), nd: needsDecisionOf(j.probs), sec: securityOf(j.probs) } : null,
      h && h.type_label !== null ? { label: h.type_label, flags: flagsOf(h.flags) } : null,
      referee,
    );
    const classHash = storedClassHash(r) ?? ((j || h) && text ? classifyHash(text) : null);
    const unsureFlag = (key: string, yes: number): boolean => {
      const p = (json<Record<string, unknown> | null>(j?.probs ?? null, null) ?? {})[key];
      return typeof p === "number" && p >= JEV_FLAG_NO && p < yes;
    };
    const facts: TriageFacts = {
      repo: r.repo, number: r.number, kind: r.kind === "pr" ? "pr" : "issue", now, updatedAt: r.updated_at ?? null, run,
      pipelineOn: cfg.pipelineEnabled, repoOn: tracked.get(r.repo)?.on === true, person: started.has(ref),
      draft: !!r.is_draft, inScope: inScope.has(ref), integration: batchPrs.has(ref) && !!r.author && own.has(r.author.toLowerCase()), held: backlog.has(ref),
      score: t.score,
      classification: {
        status: settled.status, label: settled.label, flags: settled.flags, jevLabel: settled.jevLabel, haikuLabel: settled.haikuLabel,
        referee: settled.referee ? { sure: settled.referee.sure, final: refereeClosed(settled.referee), failedAt: settled.referee.failedAt ?? null } : null,
        jev: j ? {
          at: j.at,
          changed: j.input_hash !== null ? j.input_hash !== classHash : (r.updated_at ?? "") > j.at,
          unsure: (topOf(j.probs) ?? 0) < SURE || unsureFlag("security", JEV_SECURITY_YES) || unsureFlag("needs_decision", JEV_NEEDS_DECISION_YES),
        } : null,
        haiku: h ? { at: h.at, aloneCurrent: h.input_hash !== null && h.input_hash === classHash && (!j || h.at > j.at) } : null,
        jevFailed: classHash !== null && t.jevFailedHash === classHash,
      },
      embedHash: r.embed_hash ?? hashOfText(text!.title, text!.body), embeddedHash: t.embeddedHash, priorityHash: t.priority?.hash ?? null, scannedHash: t.scannedHash,
      priority: t.priority?.impact ?? null,
      pairsToCheck: t.pairsToCheck, inCompareSet: t.compare !== null,
      labels: { quietFix: quiet.has(ref), existing: json<unknown[]>(r.labels, []).map(String), labeledNote: stages.get(ref) ?? null },
    };
    return { facts, actions: triageActions(facts) };
  });
}

export type TriageOptions = TriageLoad & {
  /** Only actions whose `source` parameter is this (classify: jev | haiku). */
  bucket?: string;
  /** Items loaded already (loadTriage): nothing is read again. */
  loaded?: readonly Triaged[];
  /** Who the work is selected for (default: the pipeline, whose work also needs the global switch on). */
  by?: By;
  /** Also the actions that may not run for `by`. */
  refused?: boolean;
};

type Cmp = (a: TriageDue, b: TriageDue) => number;
type Keys = { created: string; updated: string };

const then = (...c: Cmp[]): Cmp => (a, b) => { for (const f of c) { const r = f(a, b); if (r) return r; } return 0; };
const str = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const byRef: Cmp = (a, b) => str(a.facts.repo, b.facts.repo) || a.facts.number - b.facts.number;
const score: Cmp = (a, b) => byScore(a.facts.score, b.facts.score);
const prFirst: Cmp = (a, b) => (b.facts.kind === "pr" ? 1 : 0) - (a.facts.kind === "pr" ? 1 : 0);
/** Items a person started go ahead of the rest. */
const personFirst: Cmp = (a, b) => (b.facts.person ? 1 : 0) - (a.facts.person ? 1 : 0);

/** The items due for `kind` that may run for `by`, one entry per due action, in the order the step works them. */
export async function triageDue(db: Db, kind: TriageKind, o: TriageOptions = {}): Promise<TriageDue[]> {
  const { bucket, loaded, by = "pipeline", refused, ...load } = o;
  let source: readonly Triaged[];
  if (loaded) {
    const refs = load.refs ? new Set(load.refs) : null;
    source = loaded.filter((p) => (!load.repo || p.facts.repo === load.repo) && (!refs || refs.has(`${p.facts.repo}#${p.facts.number}`)));
  } else source = await loadTriage(db, load);
  const out: TriageDue[] = [];
  for (const { facts, actions } of source) {
    for (const action of actions) if (action.kind === kind && (bucket === undefined || action.params?.source === bucket) && (refused || triageRefusal(facts, action, by) === null)) out.push({ facts, action });
  }
  if (out.length < 2) return out;
  const rows = await loadItems(db, out.map((p) => ({ repo: p.facts.repo, number: p.facts.number })), "card");
  const keys = new Map<TriageDue, Keys>(out.map((p) => { const r = rows.get(`${p.facts.repo}#${p.facts.number}`); return [p, { created: r?.created_at ?? "", updated: r?.updated_at ?? "" }]; }));
  const created: Cmp = (a, b) => str(keys.get(a)!.created, keys.get(b)!.created);
  const updatedDesc: Cmp = (a, b) => str(keys.get(b)!.updated, keys.get(a)!.updated);
  let cmp: Cmp;
  switch (kind) {
    // Items without a Jev verdict first, then changed ones; newest first within each. Haiku: the newest Jev verdicts first.
    case "classify":
      cmp = then((a, b) => (a.facts.classification.jev ? 1 : 0) - (b.facts.classification.jev ? 1 : 0),
        (a, b) => (a.action.params?.source === "haiku" ? str(b.facts.classification.jev?.at ?? "", a.facts.classification.jev?.at ?? "") : updatedDesc(a, b)), byRef);
      break;
    case "referee": cmp = then(score, prFirst, created, byRef); break;
    // Items without a priority row first, then changed ones; pull requests first, newest first.
    case "prioritize": cmp = then((a, b) => (a.facts.priorityHash === null ? 0 : 1) - (b.facts.priorityHash === null ? 0 : 1), prFirst, updatedDesc, byRef); break;
    default: cmp = byRef;
  }
  return out.sort(then(personFirst, cmp));
}

/** The due work that may run for `by`, and why the rest may not: the first reason, with how many it and others hold back (null: none). */
export function runnable(due: readonly TriageDue[], by: By): { may: TriageDue[]; held: string | null } {
  const may: TriageDue[] = [];
  let why: string | null = null;
  for (const p of due) {
    const r = triageRefusal(p.facts, p.action, by);
    if (r === null) may.push(p);
    else why ??= r;
  }
  return { may, held: why === null ? null : `${due.length - may.length} held back: ${why}` };
}

type ItemRowIn = { repo: string; number: number; kind: string; title: string | null; body: string | null; additions: number | null; deletions: number | null; changed_files: number | null; author_association: string | null };
const itemOfRow = (r: ItemRowIn): Item => ({
  repo: r.repo, number: Number(r.number), kind: r.kind === "pr" ? "pr" : "issue", title: r.title ?? "", body: withoutBotBlocks(r.body),
  lines_changed: r.additions === null || r.deletions === null ? null : Number(r.additions) + Number(r.deletions), files_changed: r.changed_files === null ? null : Number(r.changed_files), author_association: r.author_association,
});

/** The item as the model steps read it. */
export async function itemOf(db: Db, repo: string, number: number): Promise<Item> {
  const r = (await loadItems(db, [{ repo, number }], "text")).get(`${repo}#${number}`);
  if (!r) throw new Error(`${repo}#${number} is not in the database`);
  return itemOfRow(r);
}

/** The items as the model steps read them, with their stored classifier input hash, in the order given: one query. */
export async function itemsOf(db: Db, refs: readonly { repo: string; number: number }[]): Promise<(Item & { classHash: string | null })[]> {
  if (!refs.length) return [];
  const rows = await loadItems(db, refs.map((x) => ({ repo: x.repo, number: x.number })), "text");
  return refs.map((x) => {
    const r = rows.get(`${x.repo}#${x.number}`);
    if (!r) throw new Error(`${x.repo}#${x.number} is not in the database`);
    return { ...itemOfRow(r), classHash: r.class_hash };
  });
}
