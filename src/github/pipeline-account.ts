// The pipeline's own account: the box account's user, which AutoCraft assigns items to when it claims work and whose login
// marks its past comments. It is always asked of GitHub as the box account (`gh api user` with this process's own
// environment). A GraphQL `viewer` or a read or write lane answers as the app's bot under `github_identity = app`, and an
// app has no user and cannot be assigned. What AutoCraft's own commits, branches and pull requests are made as is
// `pipelineActor`: the app's bot under `github_identity = app`, the box account otherwise.
import { exec, type Exec } from "./git.ts";
import type { Db } from "../db/index.ts";
import * as control from "../data/control/index.ts";
import { commitIdentity } from "./identity.ts";
import { outsideJob } from "../runner/job-scope.ts";

export type Who = { login: string; nodeId: string; email: string };
export type Me = { id: string; login: string };

let cached: Promise<Who> | undefined;

async function lookup(run: Exec): Promise<Who> {
  const r = await run("gh", ["api", "user"], { inherit: true });
  if (r.code !== 0) throw new Error("could not read the pipeline's GitHub account");
  const u = JSON.parse(r.stdout) as { login?: string; id?: number; node_id?: string };
  if (!u.login || !u.id || !u.node_id) throw new Error("could not read the pipeline's GitHub account");
  if (isBotLogin(u.login)) throw new Error("the pipeline's GitHub account is a bot, not the box account");
  return { login: u.login, nodeId: u.node_id, email: `${u.id}+${u.login}@users.noreply.github.com` };
}

export const isBotLogin = (login: string): boolean => login.endsWith("[bot]");

/** Login, node id and commit email of the box account. Cached per process when asked through the real runner; a failure is not cached. */
export function pipelineAccount(run: Exec = exec): Promise<Who> {
  if (run !== exec) return lookup(run);
  const p = (cached ??= outsideJob(() => lookup(exec)));
  p.catch(() => { if (cached === p) cached = undefined; });
  return p;
}

/** How the app's bot is read (commitIdentity's seams): the app's slug and its bot user's id. */
export type BotDeps = NonNullable<Parameters<typeof commitIdentity>[3]>;

/**
 * Who AutoCraft's own batch merges, implementation branches and red-main PRs are made as. Under `github_identity = app` that is
 * the app's bot (`<slug>[bot]`, its noreply email), read with no `gh api user`: an installation token cannot answer it, and the
 * app has no account to own a fork (forkOf gives the base repo) or to be assigned (`bot`). Otherwise it is the box account.
 */
export type Actor = { name: string; login: string; email: string } & ({ bot: true } | { bot: false; nodeId: string });

export async function pipelineActor(db: Db, repo: string, run: Exec = exec, deps: BotDeps = {}): Promise<Actor> {
  let box: Who | null = null;
  const id = await commitIdentity(db, repo, async () => (box = await pipelineAccount(run)), deps);
  const account = box as Who | null;
  return account ? { ...id, bot: false, nodeId: account.nodeId } : { ...id, bot: true };
}

/** The account as a claim target, or null (and a log line) when the box has no usable gh login. */
export async function pipelineMe(log: (line: string) => void = () => {}, run: Exec = exec): Promise<Me | null> {
  try {
    const w = await pipelineAccount(run);
    return { id: w.nodeId, login: w.login };
  } catch (e) {
    log(`  pipeline account unavailable (no box gh login): claims and unassigns skipped (${String((e as Error).message ?? e).slice(0, 120)})`);
    return null;
  }
}

/** Records the pipeline login; a bot login is refused so the stored value is always the box account's. */
export async function setPipelineLogin(db: Db, login: string, overwrite = true): Promise<boolean> {
  if (!login || isBotLogin(login)) return false;
  if (overwrite || !await control.hasSetting(db, "pipeline_login")) await control.writeSetting(db, "pipeline_login", login);
  return true;
}

/** Test hook: forgets the cached account. */
export function resetPipelineAccount(): void { cached = undefined; }

/** The recorded pipeline login, or "" when none is stored. */
export async function pipelineLogin(db: Db): Promise<string> {
  return await control.setting(db, "pipeline_login") ?? "";
}
