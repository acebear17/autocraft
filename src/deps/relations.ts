// The item-to-item relations as the item page and the Items rows show them: what an item waits on and what waits on it, with
// the other item's state. A person's autorepin counts while its task is live; found links while they are recorded and the
// waiting item's row does not ignore them.
import type { Db } from "../db/index.ts";
import { linkIgnored, loadLinks, type ItemLink, type LinkSource } from "../data/deps/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import type { ItemKey } from "../item/contract.ts";

/** One relation: the other item, how it was found, its state in the mirror (`unknown`: not mirrored) and the pin that names it. */
export type Relation = { item: ItemKey; source: LinkSource; state: "open" | "merged" | "closed" | "unknown"; pin: string | null };
export type Relations = { waitsOn: Relation[]; neededBy: Relation[] };

const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** The relations of `keys`, by `<repo>#<n>`; `visible`: whether the reader may see a repo's items. 4 statements. */
export async function relationsOf(db: Db, keys: readonly ItemKey[], visible: (repo: string) => boolean = () => true): Promise<Map<string, Relations>> {
  const out = new Map<string, Relations>();
  if (!keys.length) return out;
  const { from, to } = await loadLinks(db, keys);
  const others = new Map<string, ItemKey>();
  for (const ls of from.values()) for (const l of ls) others.set(keyOf(l.on), l.on);
  for (const ls of to.values()) for (const l of ls) others.set(keyOf(l.item), l.item);
  const waiting = new Map<string, ItemKey>([...from.values(), ...to.values()].flat().map((l) => [keyOf(l.item), l.item]));
  const [states, rows] = await db.together(() => Promise.all([
    others.size ? loadItems(db, [...others.values()], "ref") : Promise.resolve(new Map<string, { state: string }>()),
    loadItemRows(db, [...waiting.values()]),
  ]));
  const live = (l: ItemLink): boolean => !linkIgnored(rows.get(keyOf(l.item))?.ignored ?? [], l);
  const stateOf = (k: ItemKey): Relation["state"] => {
    const s = states.get(keyOf(k))?.state;
    return s === "OPEN" ? "open" : s === "MERGED" ? "merged" : s === undefined ? "unknown" : "closed";
  };
  // One entry per other item: a manifest pin says most, then the text, then a command.
  const order: LinkSource[] = ["manifest", "body", "command"];
  const pick = (ls: ItemLink[], other: (l: ItemLink) => ItemKey): Relation[] => {
    const by = new Map<string, Relation>();
    for (const l of [...ls].filter(live).sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source))) {
      const o = other(l);
      if (!visible(o.repo) || by.has(keyOf(o))) continue;
      by.set(keyOf(o), { item: o, source: l.source, state: stateOf(o), pin: l.pin });
    }
    return [...by.values()];
  };
  for (const k of keys) out.set(keyOf(k), { waitsOn: pick(from.get(keyOf(k)) ?? [], (l) => l.on), neededBy: pick(to.get(keyOf(k)) ?? [], (l) => l.item) });
  return out;
}
