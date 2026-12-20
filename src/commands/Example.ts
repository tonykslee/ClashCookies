import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  PermissionFlagsBits,
} from "discord.js";
import { Command } from "../Command";
import {
  buildDescriptionEmbeds,
  buildLinkListDescriptionLines,
  resolveLinkListStatusIcons,
} from "./link/LinkListRender";
import { LINK_LIST_EXAMPLE_FIXTURES } from "./exampleFixtures";

/** Purpose: expose only the authorized, private synthetic link-list previews. */
export const Example: Command = {
  name: "example",
  description: "Show an authorized synthetic command example",
  suppressVisibilityOption: true,
  enforcedAudience: { audience: "administrator" },
  default_member_permissions: String(PermissionFlagsBits.Administrator),
  options: [
    {
      name: "ref",
      description: "Stable synthetic example reference",
      type: ApplicationCommandOptionType.String,
      required: true,
      autocomplete: true,
    },
  ],
  run: async (_client: Client, interaction: ChatInputCommandInteraction): Promise<void> => {
    if (!isAdministrator(interaction)) {
      await interaction.reply({ content: "Only Discord administrators can use /example.", ephemeral: true });
      return;
    }

    const ref = interaction.options.getString("ref", true).trim().toLowerCase();
    const embeds = buildExampleEmbeds(ref);
    if (!embeds) {
      await interaction.reply({
        content: `Unknown reference. Choose one of: ${LINK_LIST_EXAMPLE_FIXTURES.map((entry) => `\`${entry.ref}\``).join(", ")}.`,
        ephemeral: true,
      });
      return;
    }

    await interaction.reply({ embeds, ephemeral: true });
  },
  autocomplete: async (interaction: AutocompleteInteraction): Promise<void> => {
    if (!isAdministrator(interaction)) {
      await interaction.respond([]);
      return;
    }
    const focused = interaction.options.getFocused().trim().toLowerCase();
    await interaction.respond(
      LINK_LIST_EXAMPLE_FIXTURES
        .filter((entry) => entry.ref.includes(focused))
        .map((entry) => ({ name: `${entry.ref} — ${entry.description}`, value: entry.ref })),
    );
  },
};

/** Purpose: fail closed unless Discord reports the invoking guild member as an administrator. */
function isAdministrator(interaction: ChatInputCommandInteraction | AutocompleteInteraction): boolean {
  return interaction.inGuild() && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) === true;
}

/** Purpose: construct a labeled payload for isolated command tests without invoking Discord. */
export function buildExampleEmbeds(ref: string): EmbedBuilder[] | null {
  const fixture = LINK_LIST_EXAMPLE_FIXTURES.find((entry) => entry.ref === ref);
  if (!fixture) return null;
  const lines = buildLinkListDescriptionLines({
    linkedRows: [...fixture.rows],
    unlinkedRows: [],
    statusIcons: resolveLinkListStatusIcons(),
    sortMode: "discord",
    columns: ["townhall", "player-name", "discord-display-name", "weight", "compo"],
    compoFreshnessLabel: fixture.compoFreshnessLabel,
  });
  return buildDescriptionEmbeds(`DEMO / SYNTHETIC · /link list · ${fixture.description}`, lines, "discord").embeds;
}
