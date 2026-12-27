import { GUILD_REWARD_FIELDS } from "./guildRewardFields";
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
      description: "See or change the Duskits this server pays for clan activity",
      type: ApplicationCommandOptionType.Subcommand,
      options: GUILD_REWARD_FIELDS.map((field) => ({
        name: field.option,
        description: `${field.label} (${field.recommended ? `recommended ${field.recommended}, 0 is off` : "off unless set"})`,
        type: ApplicationCommandOptionType.Integer,
        required: false,
        min_value: 0,
        max_value: 30,
      })),
    },
    { name: "list", description: "List this server's clans", type: ApplicationCommandOptionType.Subcommand },
    {
      name: "points",
      description: "FWA points for your FWA clans and their current opponents",
      type: ApplicationCommandOptionType.Subcommand,
      options: [{ ...tagOption, description: "One of your FWA clans (default: all of them)", required: false }],
    },
    { name: "cwl", description: "This season's CWL attacks for one of your clans", type: ApplicationCommandOptionType.Subcommand, options: [tagOption] },
    { name: "raids", description: "The latest raid weekend for one of your clans", type: ApplicationCommandOptionType.Subcommand, options: [tagOption] },
    {
      name: "health",
      description: "See activity, donations and missed war attacks for one of your clans",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        tagOption,
        {
          name: "weeks",
          description: "How many weeks to look back (default 4)",
          type: ApplicationCommandOptionType.Integer,
          required: false,
          min_value: 1,
          max_value: 8,
        },
      ],
    },
  ],
};
