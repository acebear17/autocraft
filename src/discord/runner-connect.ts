// `/autocraft runner setup`, `connect <code>` and `remove`: a Discord member whom an operator allows connects their own restricted
// Task Runner (src/remote/restricted.ts) from Discord, with no maintainer and no dashboard involved. Replies are visible to the
// caller only.
//
// Who qualifies (qualify): the command runs in an allowed channel (`discord_channels.runner`; a thread or forum post counts under
// its parent), the interaction's member roles hold at least one allowed role of the guild (`discord_runner_roles`), and the Discord
// account has a verified link to a GitHub login (the public /verify pages, or a dashboard code). With no channel or no role set,
// nobody qualifies. Anyone else gets one line naming what is missing, and `setup` gives them no steps.
//
// `connect <code>` shows the runner login waiting under the code that `autocraft setup` (or `autocraft login`) showed: its name,
// computer, address and start time, with Approve and Deny buttons that only the caller can use (the button carries a signature of the
// caller and the code). Approve, while the login still waits and the caller still qualifies, approves it as the login's one restricted
// Task Runner, bound to the caller's keyed hash and the server and roles they hold (src/remote/device-login.ts approveRestrictedLogin):
// whoever types a code someone else sent them sees that the computer is not theirs before anything is approved. Code entries are
// limited per user like link codes. `remove` ends the caller's restricted Task Runner and the posting authorization kept for it,
// wherever it is sent. Every approval, denial and removal is audited (`discord-runner-connect`, `discord-runner-deny`,
// `discord-runner-remove`).
import type { Db } from "../db/index.ts";
import { loadRunnerChannels, loadRunnerRoles } from "../data/discord/index.ts";
import { approveRestrictedLogin, denyLogin, normalizeCode, pendingLogin, showCode } from "../remote/device-login.ts";
import type { RestrictedHeld } from "../data/access/index.ts";
import { removeRestricted, removeUnqualified } from "../remote/restricted.ts";
import { listRestrictedMembers, setRestrictedRoles } from "../data/access/index.ts";
import { exclusive } from "../async-seq.ts";
import { ROUTES } from "../remote/protocol.ts";
import { t } from "../i18n/index.ts";
import { audit } from "./audit.ts";
import type { Call, Interactions } from "./interactions.ts";
import type { DiscordKeys } from "./keys.ts";
import { loginOf } from "./links.ts";
import { plain } from "./reply.ts";

/** How often the member check (sweepRunnerMembers) reads each restricted Task Runner's member from Discord. */
const MEMBER_CHECK_MS = 15 * 60_000;

/** What a restricted Task Runner's sealed Discord user id is bound to: the keyed hash stored beside it. */
export const restrictedAad = (userHash: string): string => `mcp_tokens:restricted:${userHash}`;

/** Code entries per Discord user within a minute, so a waiting login's code cannot be guessed by repeating the command. */
const TRIES = { n: 5, ms: 60_000 };
const VERIFY_PATH = "/verify";
const AUTHORIZE_PATH = "/verify/runner";
/** The custom_id prefix of the Approve and Deny buttons: `rconn:<a|d>:<code>:<signature>`. */
export const RUNNER_BUTTON = "rconn";

export type RunnerConnectDeps = { db: Db; keys: DiscordKeys; baseUrl: string | null; now?: () => number };

const baseOf = (url: string | null): string | null => url?.replace(/\/+$/, "") || null;

/**
 * Whether the caller may connect a restricted Task Runner here: the login of their verified link, or one line naming everything
 * that is missing (an allowed channel, an allowed role, a verified link).
 */
export async function qualify(d: RunnerConnectDeps, call: Pick<Call, "interaction" | "userId">): Promise<{ ok: true; login: string; userHash: string; held: RestrictedHeld } | { ok: false; line: string }> {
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
  const userHash = keys.hash("author", call.userId);
  return { ok: true, login: login!, userHash, held: { guild: guildId!, roles: [...held], userSealed: keys.sealText(call.userId, restrictedAad(userHash)) } };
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
  const signOf = (userId: string, code: string): string => d.keys.sign("runner-connect", `${userId}:${code}`).slice(0, 32);
  ix.command("autocraft runner connect", null, async (call) => {
    if (call.userId && !allow(d.keys.hash("author", call.userId))) return void (await call.edit({ content: t("Too many tries. Wait a minute.") }));
    const q = await qualify(d, call);
    if (!q.ok) return void (await call.edit({ content: q.line }));
    const code = normalizeCode(call.option("code") ?? "");
    if (!code) return void (await call.edit({ content: t("That is not a Task Runner code: it looks like BCDF-GHJK.") }));
    const p = await pendingLogin(db, code, "", (d.now ?? Date.now)());
    if (!p) return void (await call.edit({ content: t("That code is not valid, was already used, or has expired.") }));
    const at = Math.floor(Date.parse(p.startedAt) / 1000);
    const sig = signOf(call.userId!, code);
    await call.edit({
      content: [
        t("A Task Runner waits to connect as yours:"),
        t("- Name: {label}", { label: plain(p.label) || "-" }),
        t("- Computer: {hostname} ({platform}, {arch})", { hostname: plain(p.machine.hostname) || "-", platform: plain(p.machine.platform) || "-", arch: plain(p.machine.arch) || "-" }),
        t("- Address: {ip}", { ip: p.ip || "-" }),
        t("- Started: <t:{at}:f> (<t:{at}:R>)", { at }),
        t("Approve only if you started it yourself, on your own computer, just now. Whoever runs it posts reviews as you."),
      ].join("\n"),
      components: [{ type: 1, components: [
        { type: 2, style: 3, label: t("Approve"), custom_id: `${RUNNER_BUTTON}:a:${code}:${sig}` },
        { type: 2, style: 4, label: t("Deny"), custom_id: `${RUNNER_BUTTON}:d:${code}:${sig}` },
      ] }],
    });
  });
  ix.component(RUNNER_BUTTON, async (call) => {
    const [, act, code, sig] = (call.interaction.data?.custom_id ?? "").split(":");
    if (!call.userId || !code || (act !== "a" && act !== "d") || sig !== signOf(call.userId, code)) return void (await call.reply({ content: t("Only the person who sent the code can answer it.") }));
    await call.ack();
    const done = async (content: string): Promise<void> => await call.edit({ content, components: [] });
    const now = (d.now ?? Date.now)();
    const user = d.keys.hash("author", call.userId);
    if (act === "d") {
      const by = await loginOf(db, d.keys, call.userId);
      const r = await denyLogin(db, by ?? "discord", code, now);
      if (r) await audit(db, by ?? "discord", "discord-runner-deny", by, { code: showCode(code), user });
      return void (await done(r ? t("Denied: that Task Runner was not connected.") : t("That code is not valid, was already used, or has expired.")));
    }
    const q = await qualify(d, call);
    if (!q.ok) return void (await done(q.line));
    const r = await approveRestrictedLogin(db, q.login, q.userHash, q.held, code, now);
    if (r === "taken") return void (await done(t("You already have a Task Runner connected. Remove it first with /autocraft runner remove.")));
    if (!r) return void (await done(t("That code is not valid, was already used, or has expired.")));
    await audit(db, q.login, "discord-runner-connect", q.login, { token: Number(r.row.id), code: showCode(code), user: q.userHash, channel: call.interaction.channel_id ?? null });
    const base = baseOf(d.baseUrl);
    await done([
      t("Connected: your Task Runner reviews the pull requests and issues you post in a review channel, and nothing else."),
      base ? t("To have its reviews posted as you, authorize AutoCraft: {url}", { url: `${base}${AUTHORIZE_PATH}` }) : t("To have its reviews posted as you, authorize AutoCraft on its /verify/runner page."),
    ].join("\n"));
  }, { immediate: true });
  ix.command("autocraft runner remove", null, async (call) => {
    if (!call.userId) return void (await call.edit({ content: t("This command needs a Discord user.") }));
    const user = d.keys.hash("author", call.userId);
    const gone = await removeRestricted(db, user);
    if (gone.length) await audit(db, gone[0]!, "discord-runner-remove", gone[0]!, { by: "discord", user });
    await call.edit({ content: gone.length ? t("Removed your Task Runner and AutoCraft's authorization to post as you.") : t("You have no Task Runner connected.") });
  });
}

/** The one Discord read of the member check: a member's role ids, null when they are not a member of the server (404). */
export type MemberRest = { memberRoles(guildId: string, userId: string): Promise<string[] | null> };

/**
 * The member check of the restricted Task Runners: reads each runner's member from Discord (one member at a time, which needs no
 * privileged intent), stores the roles they hold now (none when they left the server), and ends every runner that no longer qualifies
 * (src/remote/restricted.ts removeUnqualified: credential, helper row, posting authorization). A member Discord could not be asked
 * about (an error, a rate limit, no answer) keeps their runner and stored roles until the next check. A runner whose sealed Discord id
 * does not open with the Discord key (the key changed, or the row was altered) cannot be checked, and ends. One read and one write.
 */
export async function sweepRunnerMembers(db: Db, keys: DiscordKeys, rest: MemberRest, log: (l: string) => void): Promise<string[]> {
  const members = await listRestrictedMembers(db);
  if (!members.length) return [];
  const now: { id: number; roles: string[] }[] = [];
  const unreadable: string[] = [];
  for (const m of members) {
    const userId = keys.openText(m.userSealed, restrictedAad(m.discordUser));
    if (!userId) {
      unreadable.push(m.discordUser);
      continue;
    }
    try {
      const roles = await rest.memberRoles(m.guild, userId);
      const next = [...new Set(roles ?? [])].sort();
      if (next.join(" ") !== [...m.roles].sort().join(" ")) now.push({ id: m.id, roles: next });
    } catch (e) {
      log(`discord: the member check of a restricted Task Runner could not ask Discord: ${(e as Error).message}`);
    }
  }
  if (!now.length && !unreadable.length) return [];
  if (unreadable.length) log(`discord: ${unreadable.length} restricted Task Runner${unreadable.length === 1 ? "'s" : "s'"} Discord id could not be opened; ending ${unreadable.length === 1 ? "it" : "them"}`);
  return await db.write(async () => {
    const out: string[] = [];
    for (const user of unreadable) {
      for (const login of await removeRestricted(db, user)) {
        await audit(db, login, "discord-runner-remove", login, { by: "member-check", reason: "sealed-id-unreadable" });
        out.push(login);
      }
    }
    if (now.length) {
      await setRestrictedRoles(db, now);
      for (const login of await removeUnqualified(db)) {
        await audit(db, login, "discord-runner-remove", login, { by: "member-check" });
        out.push(login);
      }
    }
    return out;
  });
}

/** Runs sweepRunnerMembers now and every MEMBER_CHECK_MS until `signal` aborts. */
export function watchRunnerMembers(db: Db, keys: DiscordKeys, rest: MemberRest, log: (l: string) => void, signal: AbortSignal): void {
  const sweep = exclusive(async () => {
    try {
      const gone = await sweepRunnerMembers(db, keys, rest, log);
      if (gone.length) log(`discord: ended ${gone.length} restricted Task Runner${gone.length === 1 ? "" : "s"} whose member no longer qualifies`);
    } catch (e) {
      log(`discord: the member check of restricted Task Runners failed: ${(e as Error).message}`);
    }
  });
  void sweep.skip();
  const timer = setInterval(() => void sweep.skip(), MEMBER_CHECK_MS);
  timer.unref();
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
