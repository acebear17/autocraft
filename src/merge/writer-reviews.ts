// Each writer's current opinion on a PR, as GitHub gives it (`latestOpinionatedReviews(writersOnly: true)`): the selection and
// its reading, shared by the mirror's sync and the landing's live read (src/merge/changes-requested.ts). No imports, so the
// mirror's query text can use it at load time.

/**
 * A writer's current opinion on a PR: their latest APPROVED or CHANGES_REQUESTED review; `at` is when it was submitted, `id` the
 * review's node id (absent on readings stored before it was kept), which a review takeover dismisses it by.
 */
export type WriterReview = { login: string; state: string; at: string | null; id?: string };

/** The selection of each writer's latest opinion; `n` of them, and how many there are. */
export const formalReviews = (n: number): string =>
  `latestOpinionatedReviews(first: ${n}, writersOnly: true) { totalCount nodes { id author { login } authorAssociation createdAt submittedAt state } }`;
/** The live read's selection. */
export const FORMAL_REVIEWS = formalReviews(100);

export type FormalNode = { id?: string | null; author?: { login?: string } | null; submittedAt?: string | null; createdAt?: string | null; state?: string | null } | null;

/** GitHub's nodes as writer reviews. A pending review's createdAt is when it was started: its submittedAt decides. */
export function writerReviews(nodes: readonly FormalNode[]): WriterReview[] {
  return nodes.flatMap((n) => (n?.author?.login && n.state ? [{ login: n.author.login, state: n.state, at: n.submittedAt ?? n.createdAt ?? null, ...(n.id ? { id: n.id } : {}) }] : []));
}

/** A reading as the row review_gates keeps: the writer reviews, and who among them requests changes. */
export function gateRow(repo: string, number: number, reviews: readonly WriterReview[], at: string) {
  const by = reviews.filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.login).sort();
  return { repo, number, blocked: by.length ? 1 : 0, by_login: by.join(","), reviews: JSON.stringify(reviews), read_at: new Date(at).toISOString() };
}

/** Failed live reads of one PR's reviews in a row after which its landing stops waiting for them: it leaves the car. */
export const REVIEW_READ_FAILURES = 3;

/** The `review-submitted` state of a successful read after failed ones (src/mirror-events.ts): no reviewer's opinion changed. */
export const REVIEWS_READ = "READ";
