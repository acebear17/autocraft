// Per-repo flake memory. A failing test or location that failed and then passed on a rerun of the same commit, with nothing
// changed, is a known flake of its repo (`ci_flakes`). A red car (src/merge/train/failure.ts) or PR whose failure is only known
// flakes is rerun at once, at most `flake_reruns` times at one commit; after that its failure counts as real. A known flake not seen
// for `flake_forget_days` is forgotten.
//
// Only named entries count: a check whose log names no test or location is never a flake, and a failure with such a check is
// never only known flakes. node:test failures do not count either: they are neither learned nor rerun as flakes.
import { isNodeTest } from "../core/failure-locations.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { loadFlakes, recordFlakes, type FlakeSeen } from "../data/merge/index.ts";
import type { Db } from "../db/index.ts";
import type { FailingTest } from "../item/contract.ts";
import type { HeadFailures } from "../mainci/no-new.ts";

const DAY_MS = 24 * 3600_000;

/** `reruns`: known-flake reruns allowed at one commit; `since`: known flakes last seen before this are forgotten. */
export type FlakeConfig = { reruns: number; since: string };

export async function flakeConfig(db: Db, now: number): Promise<FlakeConfig> {
  const cfg = await readConfig(db, [SETTINGS.flakeReruns.name, SETTINGS.flakeForgetDays.name]);
  return { reruns: cfg.flakeReruns, since: new Date(now - cfg.flakeForgetDays * DAY_MS).toISOString() };
}

/**
 * The failing tests and locations of the failed checks `names` (design 4.3), from a head's parsed logs; a check whose log was not
 * read or named nothing stands as itself.
 */
export function testsOf(per: HeadFailures, names: readonly string[]): FailingTest[] {
  return names.flatMap((check): FailingTest[] => {
    const f = per[check];
    const tests = f ? f.tests.map((id): FailingTest => ({ id, check })) : [];
    const places = f ? [...new Set(f.steps.flatMap((x) => x.keys.filter((k) => !k.startsWith("test "))))].map((l): FailingTest => ({ id: l, location: l, check })) : [];
    return tests.length || places.length ? [...tests, ...places] : [{ id: check, check }];
  });
}

/** Whether an entry names a test or location rather than a check standing as itself (`id === check` or `check:<name>`). */
export const namedFailure = (t: FailingTest): boolean => !!t.location || (t.id !== t.check && !t.id.startsWith("check:"));

/** An entry a log named (a location or a test, not a node:test one), not a check standing as itself. */
const named = (t: FailingTest): boolean => namedFailure(t) && !isNodeTest(t.id);

/** `tests` when there are some and every one is a named entry in `known`; else null. */
export function onlyKnown(tests: readonly FailingTest[], known: ReadonlySet<string>): FailingTest[] | null {
  return tests.length && tests.every((t) => named(t) && known.has(t.id)) ? [...tests] : null;
}

/** `tests` when they are only the repo's known flakes (onlyKnown); null otherwise. */
export async function knownFlakesIn(db: Db, repo: string, tests: readonly FailingTest[], cfg: FlakeConfig, load: typeof loadFlakes = loadFlakes): Promise<FailingTest[] | null> {
  if (!tests.length || !tests.every(named)) return null;
  return onlyKnown(tests, new Set((await load(db, repo, cfg.since)).map((f) => f.entry)));
}

/** The checks of a reading that passed: some run of the name succeeded and none failed. */
export function passedChecks(checks: readonly { name: string; state: string }[]): Set<string> {
  const failed = new Set(checks.filter((c) => c.state === "failure").map((c) => c.name));
  return new Set(checks.filter((c) => c.state === "success" && !failed.has(c.name)).map((c) => c.name));
}

/** The named entries of `before` whose check has passed since (`passed`): they failed and then passed at the same commit. */
export function passedSince(before: readonly FailingTest[], passed: ReadonlySet<string>): FlakeSeen[] {
  return before.filter((t) => named(t) && !!t.check && passed.has(t.check)).map((t) => ({ entry: t.id, check: t.check ?? null }));
}

/** Records `seen` as flakes of `repo` at commit `head` (one commit counts once per entry). */
export async function learnFlakes(db: Db, repo: string, head: string, seen: readonly FlakeSeen[], now: Date): Promise<void> {
  if (!seen.length) return;
  const cfg = await flakeConfig(db, now.getTime());
  await recordFlakes(db, repo, head, seen, now.toISOString(), cfg.since);
}
