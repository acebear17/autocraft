// Links between a Discord account and a dashboard login. The Discord user id is never stored: a link holds its keyed hash.
// A signed-in dashboard user asks for a short single-use code and types it into the bot in Discord (`/autocraft account action:link`), so
// the link is always made by the person who controls both accounts. Codes are stored as keyed hashes and expire.
import { randomInt } from "node:crypto";
import type { DiscordKeys } from "./keys.ts";
import type { Db } from "../db/index.ts";
import * as access from "../data/access/index.ts";
import { removeUnlinked } from "../remote/restricted.ts";

export const CODE_TTL_MS = 10 * 60_000;
const CODE_LENGTH = 8;
/** No 0/O, 1/I/L: a code is read off one screen and typed into another. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const userHash = (keys: DiscordKeys, discordUserId: string): string => keys.hash("author", discordUserId);
const codeHash = (keys: DiscordKeys, code: string): string => keys.sign("link-code", code.toUpperCase().replace(/[^A-Z0-9]/g, ""));

/** A new code for `login`; an earlier unused code of the login stops working. */
export async function createLinkCode(db: Db, keys: DiscordKeys, login: string, now = Date.now()): Promise<{ code: string; expiresAt: string }> {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  const expiresAt = new Date(now + CODE_TTL_MS).toISOString();
  await access.makeLinkCode(db, { codeHash: codeHash(keys, code), login, expiresAt }, new Date(now).toISOString());
  return { code, expiresAt };
}

/** Spends a code and links `discordUserId` to the login the code was made for. Returns the login, or null for a wrong, used or expired code. A Discord account has one login, so an earlier link of it is replaced. */
export const redeemLinkCode = async (db: Db, keys: DiscordKeys, code: string, discordUserId: string, now = Date.now()): Promise<string | null> =>
  await access.redeemLinkCode(db, codeHash(keys, code), userHash(keys, discordUserId), new Date(now).toISOString());

/** The dashboard login linked to a Discord user, or null. */
export const loginOf = async (db: Db, keys: DiscordKeys, discordUserId: string): Promise<string | null> =>
  (await access.loginsOfLinks(db, [userHash(keys, discordUserId)])).get(userHash(keys, discordUserId)) ?? null;

/**
 * GitHub actors need an AutoCraft login as well as write access to run commands: the Discord account's link must have been made
 * with a dashboard code (a link from the /verify pages proves only the GitHub account), and the login must have an access row.
 */
export async function mayCommand(db: Db, keys: DiscordKeys, discordUserId: string, login: string): Promise<boolean> {
  const [code, rows] = await Promise.all([access.hasCodeLink(db, userHash(keys, discordUserId)), access.loadAccess(db, [login])]);
  return code && rows.has(login.toLowerCase());
}

/**
 * Whether the sender's commands can run: mayCommand, and the access row's role is operator or maintainer (a viewer's commands are
 * refused, as request()'s act rule does).
 */
export async function mayRunCommands(db: Db, keys: DiscordKeys, discordUserId: string, login: string): Promise<boolean> {
  const [code, rows] = await Promise.all([access.hasCodeLink(db, userHash(keys, discordUserId)), access.loadAccess(db, [login])]);
  const role = rows.get(login.toLowerCase())?.role;
  return code && (role === "operator" || role === "maintainer");
}

// A restricted Task Runner holds only while the Discord account that connected it stays linked to its login: each removal of a link
// ends the runners it leaves unlinked, with their posting authorization (src/remote/restricted.ts removeUnlinked), in its write.

/** Removes every link of a login; returns how many, and the logins whose restricted Task Runners ended with them. */
export async function unlinkLogin(db: Db, login: string): Promise<{ links: number; runners: string[] }> {
  return await db.write(async () => {
    const users = await access.unlinkLogins(db, [login]);
    return { links: users.length, runners: await unlinked(db, users) };
  });
}

/** Removes one link by its row id (the keyed hash); returns the login it belonged to (or null), and the runners that ended with it. */
export async function unlinkRow(db: Db, id: string): Promise<{ login: string | null; runners: string[] }> {
  return await db.write(async () => {
    const login = await access.unlinkRow(db, id);
    return { login, runners: login === null ? [] : await unlinked(db, [id]) };
  });
}

/** Part of a deletion request by Discord user id: its links, and the runners that ended with them. */
export async function forgetLink(db: Db, keys: DiscordKeys, discordUserId: string): Promise<{ links: number; runners: string[] }> {
  const user = userHash(keys, discordUserId);
  return await db.write(async () => {
    const links = await access.forgetLinks(db, [user]);
    return { links, runners: links ? await unlinked(db, [user]) : [] };
  });
}

const unlinked = async (db: Db, users: readonly string[]): Promise<string[]> => {
  const out: string[] = [];
  for (const u of new Set(users)) out.push(...await removeUnlinked(db, u));
  return out;
};

export type LinkRow = { id: string; login: string; linkedAt: string };
export const listLinks = async (db: Db): Promise<LinkRow[]> =>
  (await access.listLinks(db)).map((r) => ({ id: r.user_hash, login: r.login, linkedAt: r.linked_at }));

export const linkedSince = async (db: Db, login: string): Promise<string | null> =>
  (await access.linkedSince(db, [login])).get(login.toLowerCase()) ?? null;
