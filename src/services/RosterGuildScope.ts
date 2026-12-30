/**
 * Purpose: what a server other than `GUILD_ID` may reach through `/roster`: only its own rosters, only the
 * account holders it can already see, only Discord roles the administrator could give out, and no Sheet
 * export unless it is a pilot server. In `GUILD_ID` every function here allows everything.
 */
import type { BaseInteraction } from "discord.js";
import { formatError } from "../helper/formatError";
import { isPublicGuild } from "./GuildCollectionAccess";
import { isHomeRosterGuild, type VisibleRosterHolders } from "./RosterHomeGuild";
import { referencesForeignRoster } from "./RosterService";

const MEMBER_FETCH_LIMIT = 100;

/** The caller and the current members of the asking server. Undefined in `GUILD_ID`, which needs no limit. */
export function rosterHoldersFor(
  interaction: Pick<BaseInteraction, "guildId" | "guild" | "user">,
): VisibleRosterHolders | undefined {
  if (isHomeRosterGuild(interaction.guildId)) return undefined;
  return async (discordUserIds) => {
    const callerId = interaction.user.id;
    const visible = new Set(discordUserIds.filter((id) => id === callerId));
    const others = [...new Set(discordUserIds.filter((id) => id !== callerId))];
    try {
      for (let start = 0; start < others.length; start += MEMBER_FETCH_LIMIT) {
        const members = await interaction.guild?.members.fetch({ user: others.slice(start, start + MEMBER_FETCH_LIMIT) });
        for (const id of members?.keys() ?? []) visible.add(id);
      }
    } catch (error) {
      // Unknown membership reveals nobody else.
      console.warn(`[roster] member_lookup_failed guildId=${interaction.guildId} error=${formatError(error)}`);
    }
    return visible;
  };
}

/** Whether this server may look up one Discord user's accounts. */
export async function canSeeRosterUser(
  interaction: Pick<BaseInteraction, "guildId" | "guild" | "user">,
  discordUserId: string,
): Promise<boolean> {
  const holders = rosterHoldersFor(interaction);
  return !holders || (await holders([discordUserId])).has(discordUserId);
}

/** Whether a roster button, menu or modal reaches a roster this server does not own. */
export async function isForeignRosterInteraction(interaction: {
  guildId: string | null;
  customId: string;
  values?: string[];
}): Promise<boolean> {
  const { guildId, customId } = interaction;
  if (isHomeRosterGuild(guildId)) return false;
  // Season planning is not offered outside `GUILD_ID`.
  if (!guildId || customId.startsWith("cwl-season:")) return true;
  try {
    return await referencesForeignRoster(guildId, [...customId.split(":"), ...(interaction.values ?? [])]);
  } catch (error) {
    console.error(`[roster] scope_check_failed guildId=${guildId} error=${formatError(error)}`);
    return true;
  }
}

/**
 * The roster export is an anyone-with-the-link Google Sheet on the platform's account, so only the
 * configured and pilot servers may create one.
 */
export function canExportRoster(guildId: string | null): boolean {
  return isHomeRosterGuild(guildId) || Boolean(guildId && !isPublicGuild(guildId));
}

/** Why this administrator may not attach a role that Dusk would then assign to signed-up members. */
export async function rosterRoleRefusal(
  interaction: Pick<BaseInteraction, "guildId" | "guild" | "user">,
  roleId: string,
): Promise<string | null> {
  const { guild, user } = interaction;
  if (isHomeRosterGuild(interaction.guildId)) return null;
  const role = await guild?.roles.fetch(roleId).catch(() => null);
  if (!guild || !role) return "Choose a role from this server.";
  if (guild.ownerId === user.id) return null;
  const member = await guild.members.fetch(user.id).catch(() => null);
  return member && role.comparePositionTo(member.roles.highest) < 0
    ? null
    : "Choose a role below your highest role.";
}
