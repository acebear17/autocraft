// The order of a closed car's PRs and its split into stacked layers: a red-main PR first and alone, then the queue's rank, clean PRs
// before resolved ones, and each risky PR alone on top, so a failure holds back as few PRs as possible. Pure.
import type { CloseOn, Waiting } from "./types.ts";

/** A burst splits into layers once it holds more than this many layer targets. */
export const SPLIT_OVER = 1.5;

/** `items` cut into `m` consecutive parts whose sizes differ by at most one, the larger ones first; no empty part. */
function evenParts<T>(items: readonly T[], m: number): T[][] {
  const parts = Math.max(1, Math.min(m, items.length));
  const base = Math.floor(items.length / parts), extra = items.length % parts;
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < parts; i++) {
    const size = base + (i < extra ? 1 : 0);
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out.filter((p) => p.length > 0);
}

/** A PR that rides in a car of its own on top of the train: it has reasons (risk.ts), and is no red-main PR, which rides alone anyway. */
export const ridesAlone = (w: Waiting): boolean => w.redMain === null && !!w.alone?.length;

/**
 * The layers of a closed car, bottom first, each non-empty. A red-main PR is a layer of its own at the bottom. A risky PR (`alone`)
 * is a layer of its own above the others, in rank order, so its failure holds back no other PR. The slots are handed out walking the
 * rank order: the other PRs take one at the first of them, each risky PR one, until the free slots run out; a risky PR that ranks
 * high is never starved. Slots left over go to the other PRs: resolved PRs go into their last layer, and a close on quiet time with
 * more than 1.5 × `layer` of them splits them evenly into at most their slots' layers of about `layer` PRs; a close on the hold limit
 * does not split. PRs that do not fit (a red-main layer took the only free slot, a second red-main PR, PRs past the last slot) are
 * left out and stay in the queue for the next car.
 */
export function orderLayers(waiting: readonly Waiting[], o: { on: CloseOn; layer: number; freeSlots: number }): Waiting[][] {
  const slots = Math.max(1, o.freeSlots);
  const red = waiting.find((w) => w.redMain !== null);
  const layers: Waiting[][] = red ? [[red]] : [];
  const rest = waiting.filter((w) => w.redMain === null);
  let left = slots - layers.length;
  if (!rest.length || left < 1) return layers;
  const alone: Waiting[] = [];
  let others = false;
  for (const w of rest) {
    if (left < 1) break;
    if (ridesAlone(w)) { alone.push(w); left--; }
    else if (!others) { others = true; left--; }
  }
  const packed = others ? splitLayers(rest.filter((w) => !ridesAlone(w)), o.on, o.layer, left + 1) : [];
  return [...layers, ...packed, ...alone.map((w) => [w])];
}

/** `rest` (no red-main or risky PR) in at most `room` layers: clean PRs before resolved ones, split evenly only on a quiet close. */
function splitLayers(rest: readonly Waiting[], on: CloseOn, target: number, room: number): Waiting[][] {
  if (!rest.length) return [];
  const clean = rest.filter((w) => w.resolution === null);
  const resolved = rest.filter((w) => w.resolution !== null);
  const layer = Math.max(1, target);
  const m = on === "quiet" && rest.length > SPLIT_OVER * layer ? Math.min(room, Math.ceil(rest.length / layer)) : 1;
  if (m === 1) return [[...clean, ...resolved]];
  const even = evenParts([...clean, ...resolved], m);
  // Resolved PRs build on the tip of the clean layers: when they overflow the last even part, they take the last layer alone.
  if (resolved.length <= even[even.length - 1]!.length) return even;
  return [...(clean.length ? evenParts(clean, m - 1) : []), resolved];
}
