// Several GraphQL fields in one query, each under its own alias: one request and one rate-limit cost for reads that would
// otherwise each be a query of their own.
import { Transient, type Querier } from "../mirror.ts";

/** One aliased field: its variables (renamed per alias), their declarations and the field, both naming the variables `$<name>`. */
export type Field = { vars: Record<string, string>; decl: string; body: string };

/** The query that asks each field under its own alias `a<j>`, with its variables renamed to match. */
export function aliasedQuery(fs: Field[]): { query: string; vars: Record<string, string> } {
  const vars: Record<string, string> = {};
  const decl: string[] = [], parts: string[] = [];
  fs.forEach((f, j) => {
    const rename = (t: string) => t.replace(/\$([a-z]+)\b/g, (_m, v: string) => `$${v}${j}`);
    for (const [k, v] of Object.entries(f.vars)) vars[`${k}${j}`] = v;
    decl.push(rename(f.decl));
    parts.push(`a${j}: ${rename(f.body)}`);
  });
  return { query: `query(${decl.join(", ")}) {\n  rateLimit { cost remaining resetAt }\n  ${parts.join("\n  ")}\n}`, vars };
}
/** A field's answer: its node (null when GitHub returned none), or why it could not be read. */
export type Answer = { node: Record<string, unknown> | null } | { error: string };

const message = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);

/**
 * Asks each field under its own alias in one query. GitHub fails the whole query when one alias cannot be read (a repo that
 * is gone or that AutoCraft may not read), so then each field is asked alone and one that still fails answers its error.
 * Rate limits and other transient failures are thrown.
 */
export async function perAlias(client: Querier, fields: Field[]): Promise<Answer[]> {
  const ask = async (fs: Field[]): Promise<Answer[]> => {
    const { query, vars } = aliasedQuery(fs);
    const data = await client.query(query, vars) as Record<string, Record<string, unknown> | null | undefined>;
    return fs.map((_, j) => ({ node: data[`a${j}`] ?? null }));
  };
  try {
    return await ask(fields);
  } catch (e) {
    if (e instanceof Transient) throw e;
    if (fields.length === 1) return [{ error: message(e) }];
  }
  const out: Answer[] = [];
  for (const f of fields) {
    try {
      out.push(...await ask([f]));
    } catch (e) {
      if (e instanceof Transient) throw e;
      out.push({ error: message(e) });
    }
  }
  return out;
}
