// The operator release of a PR the merge train ejected from a car at its head: the ejection is set aside so the merge queue considers
// the PR again. It changes only local tables, is audited and writes nothing to GitHub.
import { loadPrMirror } from "./data/mirror/index.ts";
import { ejectionReleased, loadEjectionsAt, loadReleasedHeads, releaseEjection } from "./data/merge/index.ts";
import { headOf } from "./core/rules.ts";
import type { Db } from "./db/index.ts";
import { openDb } from "./db/open.ts";
import { emit } from "./item/events.ts";

export class ActionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Item = { kind: string; state: string; head: string | null };

/** The item's kind, state and current head (the newer of the item's and its checks' heads), or null when the mirror lacks it. */
async function itemOf(db: Db, repo: string, n: number): Promise<Item | null> {
  const m = (await loadPrMirror(db, [{ repo, number: n }])).get(`${repo}#${n}`);
  if (!m) return null;
  const c = m.checks;
  return { kind: m.item.kind, state: m.item.state, head: headOf({ head_oid: m.item.head_oid, updated_at: m.item.updated_at, c_head: c?.head_oid ?? null, c_at: c?.fetched_at ?? null }) };
}

async function openItem(db: Db, repo: string, n: number): Promise<Item> {
  const r = await itemOf(db, repo, n);
  if (!r) throw new ActionError(404, `no item ${repo}#${n} in the mirror`);
  if (r.state !== "OPEN") throw new ActionError(409, `${repo}#${n} is not open`);
  return r;
}

/** Sets aside the ejection that holds the PR's current head, so the merge queue considers the PR again. */
export async function batchAgain(db: Db, by: string, repo: string, n: number): Promise<void> {
  const it = await openItem(db, repo, n);
  if (it.kind !== "pr") throw new ActionError(409, `${repo}#${n} is not a pull request`);
  const key = `${repo}#${n}@${it.head}`;
  const ejection = it.head ? (await loadEjectionsAt(db, [{ repo, number: n, head: it.head }])).get(key) : undefined;
  // An ejection already set aside holds nothing. Setting it aside again would also cover an ejection that a running pass of the train
  // writes next, since that one is stamped with the pass's start.
  if (!it.head || !ejection || ejectionReleased(await loadReleasedHeads(db, [{ repo, number: n }]), key, ejection)) {
    throw new ActionError(409, `${repo}#${n} is not held by a merge-car ejection at its current head`);
  }
  const why = `${by} set the ejection aside`;
  await releaseEjection(db, by, { repo, number: n, head: it.head }, ejection.car, why);
  // The core re-reads the item at once: nothing else it waits on marks the release.
  const item = { repo, number: n };
  await emit(db, { item, at: new Date().toISOString(), key: `batch-again:${ejection.car}`, kind: "merge-event", event: { kind: "left-car", item, car: ejection.car, reason: why } });
}

export const commands = {
  item: {
    summary: "item batch-again REPO NUMBER --by LOGIN: release a PR held by a merge-car ejection",
    async run(args: string[]): Promise<void> {
      const [sub, repo, num] = args;
      const by = args[args.indexOf("--by") + 1];
      if (sub !== "batch-again" || !repo || !/^\d+$/.test(num ?? "") || !args.includes("--by") || !by) {
        console.error("usage: autocraft-server item batch-again <repo> <number> --by <login>");
        process.exit(2);
      }
      const db = await openDb();
      try {
        await batchAgain(db, by, repo, Number(num));
        console.log(`${repo}#${num}: released from its ejection`);
      } catch (e) {
        if (!(e instanceof ActionError) && typeof (e as { status?: unknown }).status !== "number") throw e;
        console.error((e as Error).message);
        process.exit(1);
      }
    },
  },
};
