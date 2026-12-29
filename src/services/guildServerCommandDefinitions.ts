import { ApplicationCommandOptionType } from "discord.js";
import { GUILD_CLAN_COMMAND_DEFINITION } from "./guildClanCommandDefinition";

const tagOption = {
  name: "player-tag",
  description: "Player tag (with or without #)",
  type: ApplicationCommandOptionType.String,
  required: true,
};

/**
 * In other servers a member links only their own account: `create` takes a tag alone and never replaces an
 * owner, and only the in-game API token (`verify`) can move a tag someone else holds.
 */
export const GUILD_LINK_COMMAND_DEFINITION = {
  name: "link",
  description: "Link your own Clash accounts",
  options: [
    {
      name: "create",
      description: "Link your own account by its player tag",
      type: ApplicationCommandOptionType.Subcommand,
      options: [tagOption],
    },
    {
      name: "verify",
      description: "Link an account with its in-game API token",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        tagOption,
        {
          name: "token",
          description: "Player API token from the in-game settings",
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    {
      name: "status",
      description: "Show your linked accounts",
      type: ApplicationCommandOptionType.Subcommand,
      options: [{ ...tagOption, required: false }],
    },
    {
      name: "delete",
      description: "Remove one of your own links",
      type: ApplicationCommandOptionType.Subcommand,
      options: [tagOption],
    },
  ],
};

export const GUILD_ACCOUNTS_COMMAND_DEFINITION = {
  name: "accounts",
  description: "List your linked accounts",
  options: [
    {
      name: "visibility",
      description: "Response visibility",
      type: ApplicationCommandOptionType.String,
      required: false,
      choices: [
        { name: "private", value: "private" },
        { name: "public", value: "public" },
      ],
    },
  ],
};

/** Commands whose payload and behavior outside the primary server differ from the command of the same name. */
export const GUILD_SERVER_COMMAND_DEFINITIONS = new Map<string, { name: string }>(
  [GUILD_CLAN_COMMAND_DEFINITION, GUILD_LINK_COMMAND_DEFINITION, GUILD_ACCOUNTS_COMMAND_DEFINITION].map(
    (definition) => [definition.name, definition],
  ),
);
