// `/autocraft runner setup`, `connect <code>` and `remove`: a Discord member whom an operator allows connects their own restricted
// Task Runner (src/remote/restricted.ts) from Discord, with no maintainer and no dashboard involved. Replies are visible to the
// caller only.
//
// Who qualifies (qualify): the command runs in an allowed channel (`discord_channels.runner`; a thread or forum post counts under
// its parent), the interaction's member roles hold at least one allowed role of the guild (`discord_runner_roles`), and the Discord
// account has a verified link to a GitHub login (the public /verify pages, or a dashboard code). With no channel or no role set,
// nobody qualifies. Anyone else gets one line naming what is missing, and `setup` gives them no steps.
//
// `connect <code>` approves the runner login waiting under the code that `autocraft setup` (or `autocraft login`) showed as the
// login's one restricted Task Runner, bound to the caller's keyed hash (src/remote/device-login.ts approveRestrictedLogin); tries
// are limited per user like link codes. `remove` ends the caller's restricted Task Runner and the posting authorization kept for it,
// wherever it is sent. Every approval and removal is audited (`discord-runner-connect`, `discord-runner-remove`).
import type { Db } from "../db/index.ts";
import { loadRunnerChannels, loadRunnerRoles } from "../data/discord/index.ts";
import { approveRestrictedLogin, normalizeCode, showCode } from "../remote/device-login.ts";
import { removeRestricted } from "../remote/restricted.ts";
import { ROUTES } from "../remote/protocol.ts";
import { t } from "../i18n/index.ts";
import { audit } from "./audit.ts";
import type { Call, Interactions } from "./interactions.ts";
import type { DiscordKeys } from "./keys.ts";
import { loginOf } from "./links.ts";
import { plain } from "./reply.ts";

/** Code entries per Discord user within a minute, so a waiting login's code cannot be guessed by repeating the command. */
const TRIES = { n: 5, ms: 60_000 };
const VERIFY_PATH = "/verify";
const AUTHORIZE_PATH = "/verify/runner";

export type RunnerConnectDeps = { db: Db; keys: DiscordKeys; baseUrl: string | null; now?: () => number };

const baseOf = (url: string | null): string | null => url?.replace(/\/+$/, "") || null;

/**
 * Whether the caller may connect a restricted Task Runner here: the login of their verified link, or one line naming everything
 * that is missing (an allowed channel, an allowed role, a verified link).
 */
export async function qualify(d: RunnerConnectDeps, call: Pick<Call, "interaction" | "userId">): Promise<{ ok: true; login: string; userHash: string } | { ok: false; line: string }> {
  const { db, keys } = d;
  if (!call.userId) return { ok: false, line: t("This command needs a Discord user.") };
  const i = call.interaction;
  const guildId = i.guild_id ?? null;
  const [channel, roles, login] = await Promise.all([
    i.channel_id ? loadRunnerChannels(db, [i.channel_id]).then((m) => m.get(i.channel_id!) ?? null) : Promise.resolve(null),
    guildId ? loadRunnerRoles(db, guildId) : Promise.resolve([]),
    loginOf(db, keys, call.userId),
  ]);
  const held = new Set(i.member?.roles ?? []);
  const missing: string[] = [];
  if (!channel || (guildId !== null && channel.guildId !== guildId)) missing.push(t("this channel does not allow Task Runners"));
  if (!roles.length) missing.push(t("no role allows connecting a Task Runner on this server"));
  else if (!roles.some((r) => held.has(r.roleId))) {
    const names = roles.flatMap((r) => (r.name ? [plain(r.name)] : []));
    missing.push(names.length ? t("you have none of the roles that allow it ({roles})", { roles: names.join(", ") }) : t("you have none of the roles that allow it"));
  }
  if (!login) {
    const base = baseOf(d.baseUrl);
    missing.push(base ? t("your GitHub account is not verified (verify at {url})", { url: `${base}${VERIFY_PATH}` }) : t("your GitHub account is not verified (verify on AutoCraft's /verify page)"));
  }
  if (missing.length) return { ok: false, line: t("Not allowed: {what}.", { what: missing.join("; ") }) };
  return { ok: true, login: login!, userHash: keys.hash("author", call.userId) };
}

/** The steps of `setup` for a qualifying caller on `platform` (linux or macos), with the dashboard's address filled in. */
export function setupSteps(baseUrl: string | null, platform: string | undefined): string {
  const base = baseOf(baseUrl) ?? "<AutoCraft address>";
  const mac = platform === "macos";
  const dir = mac ? "~/Library/Application Support/autocraft" : "~/.local/share/autocraft";
  return [
    t("**Connect your own Task Runner** ({platform})", { platform: mac ? "macOS" : "Linux" }),
    t("It reviews only the pull requests and issues you post in a review channel, with AutoCraft's prompts and steps, on your own Claude subscription."),
    t("1. Download it: `mkdir -p \"{dir}\" && curl -fsSL -o \"{dir}/autocraft.mjs\" {url}`", { dir, url: `${base}${ROUTES.helperMcp}` }),
    t("2. Set it up (it installs what is missing, asking first, and shows a code): `node \"{dir}/autocraft.mjs\" setup {base}`", { dir, base }),
    t("3. Send the code it shows here: `/autocraft runner connect code:<code>`"),
    t("4. Let AutoCraft post its reviews as you: {url}", { url: `${base}${AUTHORIZE_PATH}` }),
    t("Updates download from {url}; `autocraft doctor` says which update path applies. `/autocraft runner remove` disconnects it.", { url: `${base}${ROUTES.helperMcp}` }),
  ].join("\n");
}

export function installRunnerCommands(ix: Interactions, d: RunnerConnectDeps): void {
  const { db } = d;
  const tries = new Map<string, number[]>();
  const allow = (key: string): boolean => {
    const now = (d.now ?? Date.now)();
    for (const [k, v] of tries) if (now - v[v.length - 1]! >= TRIES.ms) tries.delete(k);
    const live = (tries.get(key) ?? []).filter((x) => now - x < TRIES.ms);
    if (live.length >= TRIES.n) return false;
    tries.set(key, [...live, now]);
    return true;
  };
  const def = {
    name: "autocraft", type: 1 as const, description: "AutoCraft", dm_permission: false,
    options: [
      { type: 2, name: "runner", description: "Your own Task Runner, which reviews your own pull requests and issues", options: [
        { type: 1, name: "setup", description: "How to set up your own Task Runner", options: [
          { type: 3, name: "platform", description: "Your computer", choices: [{ name: "linux", value: "linux" }, { name: "macos", value: "macos" }] },
        ] },
        { type: 1, name: "connect", description: "Connect your Task Runner with the code its setup shows", options: [
          { type: 3, name: "code", description: "The code autocraft setup shows, like BCDF-GHJK", required: true, max_length: 20 },
        ] },
        { type: 1, name: "remove", description: "Disconnect your Task Runner and remove AutoCraft's authorization to post as you" },
      ] },
    ],
  };
  ix.command("autocraft runner setup", def, async (call) => {
    const q = await qualify(d, call);
    if (!q.ok) return void (await call.edit({ content: q.line }));
    await call.edit({ content: setupSteps(d.baseUrl, call.option("platform")).slice(0, 1990) });
  });
  ix.command("autocraft runner connect", null, async (call) => {
    if (call.userId && !allow(d.keys.hash("author", call.userId))) return void (await call.edit({ content: t("Too many tries. Wait a minute.") }));
    const q = await qualify(d, call);
    if (!q.ok) return void (await call.edit({ content: q.line }));
    const code = normalizeCode(call.option("code") ?? "");
    if (!code) return void (await call.edit({ content: t("That is not a Task Runner code: it looks like BCDF-GHJK.") }));
    const r = await approveRestrictedLogin(db, q.login, q.userHash, code, (d.now ?? Date.now)());
    if (r === "taken") return void (await call.edit({ content: t("You already have a Task Runner connected. Remove it first with /autocraft runner remove.") }));
    if (!r) return void (await call.edit({ content: t("That code is not valid, was already used, or has expired.") }));
    await audit(db, q.login, "discord-runner-connect", q.login, { token: Number(r.row.id), code: showCode(code), user: q.userHash, channel: call.interaction.channel_id ?? null });
    const base = baseOf(d.baseUrl);
    await call.edit({ content: [
      t("Connected: your Task Runner reviews the pull requests and issues you post in a review channel, and nothing else."),
      base ? t("To have its reviews posted as you, authorize AutoCraft: {url}", { url: `${base}${AUTHORIZE_PATH}` }) : t("To have its reviews posted as you, authorize AutoCraft on its /verify/runner page."),
    ].join("\n") });
  });
  ix.command("autocraft runner remove", null, async (call) => {
    if (!call.userId) return void (await call.edit({ content: t("This command needs a Discord user.") }));
    const user = d.keys.hash("author", call.userId);
    const gone = await removeRestricted(db, user);
    if (gone.length) await audit(db, gone[0]!, "discord-runner-remove", gone[0]!, { by: "discord", user });
    await call.edit({ content: gone.length ? t("Removed your Task Runner and AutoCraft's authorization to post as you.") : t("You have no Task Runner connected.") });
  });
}
