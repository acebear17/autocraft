// The merge queue's order (design 4.1): a red-main PR first, then weight (higher first), then start order, then the number.
// The merge adapter merges in this order and the public status layer shows places in it.

export type QueueRank = { redMain: boolean; weight: number; startedAt: string };

export const compareQueueRank = (a: { rank: QueueRank; number: number }, b: { rank: QueueRank; number: number }): number =>
  Number(b.rank.redMain) - Number(a.rank.redMain) || b.rank.weight - a.rank.weight || a.rank.startedAt.localeCompare(b.rank.startedAt) || a.number - b.number;
