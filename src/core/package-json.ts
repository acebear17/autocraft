// What a change to one package.json does to the settings that decide how the repository is checked and installed: the
// `scripts` (the gate and CI run them), `engines` and `packageManager`. Dependencies are not among them: the gate's dependency
// step checks those. Pure, no Node imports: the automatic merge rule (src/core/sensitive.ts) reads it too.

/** A guarded setting the change adds, removes or changes: `key` is `scripts.<name>`, `engines` or `packageManager`. */
export type PackageJsonChange = { key: string };

const read = (t: string | null): Record<string, unknown> | null => {
  if (t === null) return {};
  try {
    const v: unknown = JSON.parse(t.replace(/^\uFEFF/, ""));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * The guarded settings that differ between the two sides (null: no such file); null when a side is not a JSON object. A
 * new package.json counts for the scripts, engines and packageManager it sets; with `newScripts: false` not for its scripts,
 * which weaken no check that was there (the gate's view; the automatic merge rule counts them, as CI would run them).
 */
export function packageJsonChanges(before: string | null, after: string | null, o: { newScripts?: boolean } = {}): PackageJsonChange[] | null {
  const was = read(before), now = read(after);
  if (!was || !now) return null;
  const out: PackageJsonChange[] = [];
  const ws = obj(was["scripts"]), ns = obj(now["scripts"]);
  for (const k of new Set([...Object.keys(ws), ...Object.keys(ns)]))
    if ((before !== null || o.newScripts !== false) && JSON.stringify(ws[k]) !== JSON.stringify(ns[k])) out.push({ key: `scripts.${k}` });
  for (const k of ["engines", "packageManager"])
    if (JSON.stringify(was[k]) !== JSON.stringify(now[k])) out.push({ key: k });
  return out;
}
