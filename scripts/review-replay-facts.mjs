// The facts of one item that a review replay (scripts/review-replay.ts) cannot read from GitHub: what the instance's database
// holds for it, read with the same functions a production review uses. Read-only: it opens the configured database without
// migrating it and writes nothing.
//
//   node --no-warnings scripts/review-replay-facts.mjs <repo> <number> > facts.json
//
// Run it from an AutoCraft checkout or image whose database (AUTOCRAFT_DB_URL or AUTOCRAFT_DB) is the instance's. The file is
// plain JavaScript, so it also runs from stdin (`node --input-type=module - <repo> <number> < review-replay-facts.mjs`) in an
// image that does not have it yet; module paths resolve against the working directory, the AutoCraft root.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2).filter((a) => a !== "-");
const [repo, numText] = args;
const number = Number(numText);
if (!repo || !Number.isInteger(number) || number <= 0) {
  console.error("usage: review-replay-facts.mjs <repo> <number>");
  process.exit(2);
}
const mod = (p) => import(pathToFileURL(join(process.cwd(), p)).href);

const [{ connectDb, dbTarget }, { reloadRepoOwners }, session, { guidedUpstreams }, { ownLogins }, access, control, prompts, registry, { referenceDir }] = await Promise.all([
  mod("src/db/open.ts"), mod("src/repos.ts"), mod("src/task/session.ts"), mod("src/task/review/context.ts"), mod("src/github/identity.ts"),
  mod("src/data/access/index.ts"), mod("src/data/control/index.ts"), mod("src/data/prompts/index.ts"), mod("src/prompts/index.ts"), mod("src/reference.ts"),
]);

const db = await connectDb(dbTarget(), { role: "cli", migrate: false });
try {
  await reloadRepoOwners(db);
  const item = { repo, number };
  const d = session.inputDeps;
  const [standing, parts, question, ownerStatements, upstreams, own, staff, cfg] = await Promise.all([
    d.standing(db, item), d.parts(db, item), d.question(db, item), d.ownerStatements(db, item), guidedUpstreams(db, repo),
    ownLogins(db, repo), access.loginsWithRole(db, ["operator", "maintainer"]),
    control.readConfig(db, [control.SETTINGS.sessionIdleMinutes.name, control.SETTINGS.sessionCapMinutes.name]),
  ]);
  await prompts.ensurePrompts(db);
  const rows = [
    prompts.activeRow("item.session", registry.BASE_SCOPE), prompts.activeRow("task.review.full", registry.BASE_SCOPE), prompts.activeRow(registry.GUIDANCE_PROMPT_ID, repo),
  ].filter((r) => r !== null);
  const facts = {
    version: 1, repo, number, readAt: new Date().toISOString(),
    standing, parts, question, ownerStatements, upstreams,
    ownLogins: [...own].sort(), staff: [...staff].sort(),
    settings: { session_idle_minutes: cfg.sessionIdleMinutes, session_cap_minutes: cfg.sessionCapMinutes },
    promptRevisions: rows,
    reference: (await referenceDir(repo)) !== undefined,
  };
  process.stdout.write(`${JSON.stringify(facts, null, 1)}\n`);
} finally {
  // The prompt cache's notification listener can keep a Postgres close from settling; the facts are written by then.
  await Promise.race([db.close(), new Promise((r) => setTimeout(r, 3000))]);
}
process.exit(0);
