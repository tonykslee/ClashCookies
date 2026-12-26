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

const typeOption = {
  name: "type",
  description: "How this clan wars",
  type: ApplicationCommandOptionType.String,
  required: true,
  choices: [
    { name: "Competitive", value: "COMPETITIVE" },
    { name: "FWA", value: "FWA" },
  ],
};

export const GUILD_CLAN_COMMAND_DEFINITION = {
  name: "clan",
  description: "Add, remove and list this server's clans",
  options: [
    { name: "add", description: "Add a clan to this server", type: ApplicationCommandOptionType.Subcommand, options: [tagOption, typeOption] },
    { name: "remove", description: "Remove a clan from this server", type: ApplicationCommandOptionType.Subcommand, options: [tagOption] },
    {
      name: "rewards",
      description: "See or change the Duskits paid for wars of competitive clans",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "participation", description: "For using every attack (0 turns it off)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 0, max_value: 30 },
        { name: "six_pack_bonus", description: "Extra for two 3-star attacks (0 turns it off)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 0, max_value: 30 },
        { name: "speed_bonus", description: "Extra for attacking within 12 hours (0 turns it off)", type: ApplicationCommandOptionType.Integer, required: false, min_value: 0, max_value: 30 },
      ],
    },
    { name: "list", description: "List this server's clans", type: ApplicationCommandOptionType.Subcommand },
  ],
};
