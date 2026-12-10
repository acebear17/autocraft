// Owner statements as a model prompt shows them. No Node imports: the Prompts page renders prompts that hold them.

/** One retrieved statement: its id, where it was said (repo#number), its kind, the item's title, when, and the text. */
export type OwnerStatement = { id: number; where: string; kind: string; title: string; at: string; text: string };

export const STATEMENT_PROMPT_CHARS = 800;

/**
 * The statements as the prompt shows them: a JSON array with `<` escaped, since the item title is written by the item's
 * author and an operator's text can quote anyone, so neither can close the block or pose as prompt text.
 */
export const statementsList = (d: readonly OwnerStatement[] | undefined): string => (d?.length
  ? JSON.stringify(d.map((x) => ({ id: x.id, where: x.where, kind: x.kind, item_title: x.title, date: x.at.slice(0, 10), text: x.text.replace(/\s+/g, " ").trim().slice(0, STATEMENT_PROMPT_CHARS) })), null, 1).replace(/</g, "\\u003c")
  : "(none)");
