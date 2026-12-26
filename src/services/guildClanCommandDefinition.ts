import { ApplicationCommandOptionType } from "discord.js";

/**
 * `/clan` as a server other than `GUILD_ID` sees it: its own clan list only. The FWA `/clan` command
 * keeps the name in `GUILD_ID`. No imports from the command or permission layers, so registration can use it.
 */
const tagOption = {
  name: "tag",
  description: "Clan tag, for example #2QG2C08UP",
  type: ApplicationCommandOptionType.String,
  required: true,
};

export const GUILD_CLAN_COMMAND_DEFINITION = {
  name: "clan",
  description: "Add, remove and list this server's clans",
  options: [
    { name: "add", description: "Add a clan to this server", type: ApplicationCommandOptionType.Subcommand, options: [tagOption] },
    { name: "remove", description: "Remove a clan from this server", type: ApplicationCommandOptionType.Subcommand, options: [tagOption] },
    { name: "list", description: "List this server's clans", type: ApplicationCommandOptionType.Subcommand },
  ],
};
