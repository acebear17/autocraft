import { useEffect, useState } from "react";
import type { DiscordSetup } from "../../api/types";
import { t } from "../../../../src/i18n/index.ts";
import { Badge } from "../../ui/atoms/Badge";
import { Button } from "../../ui/atoms/Button";
import { ErrorLine } from "../../ui/atoms/ErrorLine";
import { Block } from "../../ui/molecules/Block";
import { useWrite } from "../../lib/hooks";

/**
 * Restricted Task Runners: per server, the roles whose members may connect their own Task Runner with `/autocraft runner connect`
 * in a channel whose Task Runner switch is on. With no such channel or no allowed role, nobody can connect one.
 */
export function DiscordRunnerBlock({ guilds, channels, onSave }: { guilds: DiscordSetup["runnerRoles"]; channels: DiscordSetup["channels"]; onSave: (guildId: string, roleIds: string[]) => Promise<unknown> }) {
  const open = channels.filter((c) => c.runner);
  // Connecting checks the roles of the server the command is used in: a channel and an allowed role count together only in one server.
  const configured = open.some((c) => guilds.some((g) => g.guildId === c.guildId && g.allowed.length > 0));
  return (
    <Block className="mt-4" title={t("Own Task Runners")} aside={<Badge tone={configured ? "ok" : "neutral"}>{configured ? t("On") : t("Nobody can connect")}</Badge>}>
      <p className="text-sm text-ink/70">
        {t("Members with an allowed role and a verified GitHub account connect their own Task Runner with /autocraft runner connect in a channel whose Task Runner switch is on. It reviews only the pull requests and issues they post in a review channel, and its reviews are posted as them and never used for a decision.")}
      </p>
      <p className="mt-2 text-sm text-ink/70" role="status">
        {open.length
          ? t("Allowed in: {channels}", { channels: open.map((c) => `#${c.name ?? c.channelId}`).join(", ") })
          : t("No channel allows it: turn on Task Runner for a channel above.")}
      </p>
      {guilds.length === 0 && <p className="mt-2 text-sm text-ink/55">{t("The bot has reported no server roles yet.")}</p>}
      {guilds.map((g) => (
        <GuildRoles key={g.guildId} guild={g} name={channels.find((c) => c.guildId === g.guildId)?.guildName ?? g.guildId} onSave={(ids) => onSave(g.guildId, ids)} />
      ))}
    </Block>
  );
}

function GuildRoles({ guild, name, onSave }: { guild: DiscordSetup["runnerRoles"][number]; name: string; onSave: (roleIds: string[]) => Promise<unknown> }) {
  const key = [...guild.allowed].sort().join(",");
  const [picked, setPicked] = useState<Set<string>>(new Set(guild.allowed));
  useEffect(() => setPicked(new Set(key ? key.split(",") : [])), [key]);
  const write = useWrite();
  const ids = [...picked].sort();
  const unchanged = ids.join(",") === key;
  // An allowed role the bot no longer lists (deleted, or not reported yet) still shows, by id, so it can be removed.
  const known = new Set(guild.roles.map((r) => r.id));
  const roles = [...guild.roles, ...guild.allowed.filter((id) => !known.has(id)).map((id) => ({ id, name: id }))];
  const groupId = `runner-roles-${guild.guildId}`;
  return (
    <form className="mt-3 border-t border-line pt-3" onSubmit={(e) => { e.preventDefault(); void write.run("save", () => onSave(ids)); }}>
      <fieldset aria-describedby={`${groupId}-hint`}>
        <legend className="text-sm font-medium">{t("Allowed roles in {server}", { server: name })}</legend>
        <p id={`${groupId}-hint`} className="text-2xs text-ink/55">{guild.allowed.length ? t("{n} allowed", { n: guild.allowed.length }) : t("None: nobody in this server can connect one.")}</p>
        {roles.length === 0 && <p className="mt-1 text-sm text-ink/55">{t("The bot has reported no roles for this server.")}</p>}
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {roles.map((r) => (
            <label key={r.id} className="inline-flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={picked.has(r.id)}
                onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })}
              />
              {r.name}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mt-2 flex items-center gap-2">
        <Button type="submit" variant="primary" disabled={write.busy !== null || unchanged} className="max-sm:h-11">
          {t("Save")}
        </Button>
        <ErrorLine error={write.error} />
      </div>
    </form>
  );
}
