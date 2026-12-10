// The daily limit of first status comments (owner, 11-28: comments in repos that never had them ramp up). Its row in
// stage_limits is the `pr-status` step's; edits of a posted comment are not counted, since they notify nobody.
export const PR_STATUS_STEP = "pr-status";
/** The limit until an operator sets one (a migration set it lower where comments start: src/db/switch-off-unapproved.ts). */
export const PR_STATUS_PER_DAY = 2_000;
