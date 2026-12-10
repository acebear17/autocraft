// `autocraft-server web-errors`: the browser errors dashboard pages reported, grouped by message (operators, on the server).
import { loadWebErrorGroups } from "../data/control/index.ts";
import { openDb } from "../db/open.ts";

const USAGE = "usage: autocraft-server web-errors [--since 24h|7d|90m] [--limit N]";
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "24h", "7d", "90m" in milliseconds; null when it is none of those. */
export function parseSpan(s: string): number | null {
  const m = /^(\d+)([mhd])$/.exec(s.trim());
  return m ? Number(m[1]) * UNIT_MS[m[2]!]! : null;
}

const when = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
const indent = (s: string): string => s.split("\n").map((l) => `    ${l}`).join("\n");

export const commands = {
  "web-errors": {
    summary: "web-errors [--since 24h] [--limit N]: browser errors from dashboard pages, grouped by message",
    async run(args: string[]): Promise<void> {
      let span = 86_400_000;
      let limit = 20;
      for (let i = 0; i < args.length; i++) {
        const v = args[i + 1];
        if (args[i] === "--since" && v && parseSpan(v) !== null) { span = parseSpan(v)!; i++; }
        else if (args[i] === "--limit" && v && /^\d+$/.test(v) && Number(v) > 0) { limit = Number(v); i++; }
        else { console.error(USAGE); process.exit(2); }
      }
      const since = new Date(Date.now() - span).toISOString();
      const groups = await loadWebErrorGroups(await openDb(), since, limit);
      if (!groups.length) return void console.log(`No browser errors since ${when(since)}.`);
      const total = groups.reduce((n, g) => n + g.count, 0);
      console.log(`Browser errors since ${when(since)}: ${total} reports in the ${groups.length} most frequent messages\n`);
      for (const g of groups) {
        console.log(`${g.count}x by ${g.logins} ${g.logins === 1 ? "login" : "logins"}, latest ${when(g.latest)}${g.build ? `, build ${g.build}` : ""}${g.path ? `, on ${g.path}` : ""}`);
        console.log(indent(g.message));
        if (g.stack && g.stack !== g.message) console.log(indent(g.stack));
        if (g.userAgent) console.log(`    (${g.userAgent})`);
        console.log("");
      }
    },
  },
};
