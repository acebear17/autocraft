// The channel a `notify` effect reaches a person through: a Discord direct message (src/discord/alerts.ts noticeSenderOf).
// The effects writers build it in the process that sends, from the bot's configured files (src/effects/writers.ts).
import type { Db } from "../db/index.ts";

/** Sends one notice to a login: `sent` false with the reason when the person cannot be reached (no linked account with alerts on). */
export type NoticeSender = (db: Db, login: string, text: string) => Promise<{ sent: true } | { sent: false; why: string }>;
