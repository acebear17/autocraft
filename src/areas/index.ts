// CLI: `autocraft-server areas list|propose|accept|edit|rescan|suggest --repo R`. list, accept and edit read and change the
// stored area lists; propose, suggest and rescan call models and refuse while areas are off, as their steps do.
import { OFF } from "../stages/registry.ts";
import { acceptProposal, decideSuggestion, editAreas, loadAreaOverview, loadProposals, type AreaEdit } from "../data/triage/index.ts";
import { openDb } from "../db/open.ts";

const USAGE = "areas list|propose|accept [--id N] [--names A,B]|edit add NAME DESCRIPTION|rename FROM TO|merge FROM INTO|remove NAME|describe NAME DESCRIPTION|rescan [--limit N]|suggest --repo R";
const BY = "cli";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The arguments without the flags and their values. */
function positional(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i]!.startsWith("--")) i++;
    else out.push(args[i]!);
  }
  return out;
}

function editOf(words: string[]): AreaEdit {
  const [op, a, b] = words;
  switch (op) {
    case "add": if (a && b) return { op, name: a, description: b }; break;
    case "rename": if (a && b) return { op, from: a, to: b }; break;
    case "merge": if (a && b) return { op, from: a, into: b }; break;
    case "remove": if (a) return { op, name: a }; break;
    case "describe": if (a && b) return { op, name: a, description: b }; break;
  }
  throw new Error(`usage: autocraft-server areas --repo R ${USAGE}`);
}

export const commands = {
  areas: {
    summary: `areas --repo R ${USAGE}`,
    async run(args: string[]): Promise<void> {
      const repo = flag(args, "--repo"), words = positional(args);
      const what = words.shift();
      if (!repo || !what) throw new Error(`usage: autocraft-server areas --repo R ${USAGE}`);
      const db = await openDb();
      switch (what) {
        case "list": {
          const { list: cur, counts: open, unassigned, proposals } = await loadAreaOverview(db, repo);
          if (!cur) console.log(`${repo} has no area list`);
          else {
            console.log(`${repo}: version ${cur.version}`);
            for (const a of cur.areas) console.log(`  ${a.name} (${open.get(a.name) ?? 0} open): ${a.description}`);
            console.log(`${unassigned} open items without an area`);
          }
          for (const p of proposals) console.log(`${p.kind} ${p.id}: ${p.areas.map((a) => `${a.name}${a.state === "open" ? "" : ` [${a.state}]`}`).join(", ")}`);
          break;
        }
        case "propose":
        case "suggest":
        case "rescan":
          throw new Error(OFF.areas);
        case "accept": {
          const open = await loadProposals(db, repo);
          const id = flag(args, "--id") ? Number(flag(args, "--id")) : open[0]?.id;
          const p = open.find((x) => x.id === id);
          if (!p) throw new Error("no open proposal; see `areas list`");
          const version = p.kind === "propose"
            ? await acceptProposal(db, p.id, BY)
            : await decideSuggestion(db, p.id, BY, (flag(args, "--names") ?? "").split(",").map((x) => x.trim()).filter(Boolean));
          console.log(version ? `saved version ${version}` : "nothing accepted");
          break;
        }
        case "edit": {
          const version = await editAreas(db, repo, editOf(words), BY);
          console.log(`saved version ${version}`);
          break;
        }
        default:
          throw new Error(`usage: autocraft-server areas --repo R ${USAGE}`);
      }
    },
  },
};
