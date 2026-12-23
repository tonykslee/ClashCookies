import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
} from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { safeReply } from "../helper/safeReply";
import { isCurrentAdditionalGuildCommandAllowed } from "../services/AdditionalGuildCommandRegistration";
import { CoCService } from "../services/CoCService";
import {
  CommandPermissionService,
  getPermissionTargetsForGuild,
  formatPermissionTargetLabel,
  MANAGE_COMMAND_ROLES_COMMAND,
  type PermissionRoleMutation,
} from "../services/CommandPermissionService";
const LIST_PAGE_SIZE = 8;
const LIST_PREV_ID = "permission-list-prev";
const LIST_NEXT_ID = "permission-list-next";

/** Purpose: whether the target may be managed from this server (see `getPermissionTargetsForGuild`). */
function isPermissionTarget(value: string, guildId: string | null): boolean {
  return (getPermissionTargetsForGuild(guildId) as readonly string[]).includes(value);
}

/** Purpose: explain one additive permission mutation to the command user. */
function formatRoleMutation(
  mutation: PermissionRoleMutation,
  commandName: string,
  action: "add" | "remove",
): string {
  const role = `<@&${mutation.roleId}>`;
  if (action === "add") {
    if (mutation.outcome === "added") return `Added access for ${role} to \`${formatPermissionTargetLabel(commandName)}\`.`;
    if (mutation.outcome === "restored") return `Restored access for ${role} to \`${formatPermissionTargetLabel(commandName)}\`.`;
    return `No change: ${role} already has access to \`${formatPermissionTargetLabel(commandName)}\`.`;
  }

  if (mutation.outcome === "removed") return `Removed explicit access for ${role} from \`${formatPermissionTargetLabel(commandName)}\`.`;
  if (mutation.outcome === "excluded") return `Excluded ${role} from effective access to \`${formatPermissionTargetLabel(commandName)}\`.`;
  if (mutation.outcome === "already_excluded") return `No change: ${role} is already excluded from \`${formatPermissionTargetLabel(commandName)}\`.`;
  if (mutation.outcome === "administrator_bypass") {
    return `No change: Discord Administrator bypass cannot be revoked for \`${formatPermissionTargetLabel(commandName)}\`.`;
  }
  return `No change: ${role} has no removable access to \`${formatPermissionTargetLabel(commandName)}\`; Discord Administrator bypass remains unconditional.`;
}

function getRoleIdsForAdd(interaction: ChatInputCommandInteraction): string[] {
  const optionNames = ["role", "role2", "role3", "role4", "role5"];
  const roleIds: string[] = [];
  for (const name of optionNames) {
    const role = interaction.options.getRole(name, name === "role");
    if (role && "id" in role) {
      roleIds.push(role.id);
    }
  }
  return [...new Set(roleIds)];
}

function getListRow(page: number, pageCount: number) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(LIST_PREV_ID)
      .setLabel("Previous")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(LIST_NEXT_ID)
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pageCount - 1)
  );
}

function getListEmbed(
  interaction: ChatInputCommandInteraction,
  lines: string[],
  page: number,
  pageCount: number
) {
  const embed = new EmbedBuilder()
    .setTitle("Command Role Permissions")
    .setDescription(lines.join("\n"))
    .setColor(0x5865f2)
    .setFooter({ text: `Page ${page + 1}/${pageCount}` });

  const guildIcon = interaction.guild?.iconURL();
  if (guildIcon) {
    embed.setThumbnail(guildIcon);
  }

  return embed;
}

export const CommandRole: Command = {
  name: MANAGE_COMMAND_ROLES_COMMAND,
  description: "Add or remove role access for each command",
  options: [
    {
      name: "add",
      description: "Add role access without replacing defaults or existing roles",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "command",
          description: "Command to restrict",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "role",
          description: "Role to allow",
          type: ApplicationCommandOptionType.Role,
          required: true,
        },
        {
          name: "role2",
          description: "Second role to allow (optional)",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "role3",
          description: "Third role to allow (optional)",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "role4",
          description: "Fourth role to allow (optional)",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
        {
          name: "role5",
          description: "Fifth role to allow (optional)",
          type: ApplicationCommandOptionType.Role,
          required: false,
        },
      ],
    },
    {
      name: "remove",
      description: "Remove one role's access without changing other roles",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "command",
          description: "Command to update",
          type: ApplicationCommandOptionType.String,
          required: true,
          autocomplete: true,
        },
        {
          name: "role",
          description: "Role to remove",
          type: ApplicationCommandOptionType.Role,
          required: true,
        },
      ],
    },
    {
      name: "list",
      description: "List role policy for one or all commands",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "command",
          description: "Command or subcommand target (omit to list all)",
          type: ApplicationCommandOptionType.String,
          required: false,
          autocomplete: true,
        },
      ],
    },
  ],
  run: async (
    _client: Client,
    interaction: ChatInputCommandInteraction,
    _cocService: CoCService
  ) => {
    if (!interaction.inGuild()) {
      await safeReply(interaction, {
        ephemeral: true,
        content: "This command can only be used in a server.",
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    const permissionService = new CommandPermissionService();
    const subcommand = interaction.options.getSubcommand(true);

    if (subcommand === "list") {
      const commandInput = interaction.options.getString("command", false);
      if (commandInput && !isPermissionTarget(commandInput, interaction.guildId)) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "Unknown command target.",
        });
        return;
      }

      if (commandInput) {
        const summary = await permissionService.getPolicySummary(commandInput, interaction.guildId);
        await safeReply(interaction, {
          ephemeral: true,
          content: `\`${formatPermissionTargetLabel(commandInput)}\` roles:\n${summary}`,
        });
        return;
      }

      const allLines: string[] = [];
      const permissionTargets = getPermissionTargetsForGuild(interaction.guildId);
      const fwaLeaderRoleId = await permissionService.getFwaLeaderRoleId(interaction.guildId);
      if (!fwaLeaderRoleId && permissionTargets.some((target) => target.startsWith("fwa:"))) {
        allLines.push(
          "Warning: `fwa-leader-role` is not set. Leader-default commands currently require Administrator. Use `/fwa leader-role`."
        );
        allLines.push("");
      }
      for (const target of permissionTargets) {
        const summary = await permissionService.getPolicySummary(target, interaction.guildId);
        allLines.push(`- \`${formatPermissionTargetLabel(target)}\`: ${summary}`);
      }

      if (allLines.length === 0) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "No commands found.",
        });
        return;
      }

      const pages: string[][] = [];
      for (let i = 0; i < allLines.length; i += LIST_PAGE_SIZE) {
        pages.push(allLines.slice(i, i + LIST_PAGE_SIZE));
      }

      let page = 0;
      await interaction.editReply({
        embeds: [getListEmbed(interaction, pages[page], page, pages.length)],
        components: pages.length > 1 ? [getListRow(page, pages.length)] : [],
      });

      if (pages.length <= 1) return;

      const message = await interaction.fetchReply();
      const collector = message.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 10 * 60 * 1000,
      });

      // Pilot status or platform policy can change while the list is open; re-check before every response.
      const stillAllowed = () => isCurrentAdditionalGuildCommandAllowed(interaction.guildId, MANAGE_COMMAND_ROLES_COMMAND);
      collector.on("collect", async (button: ButtonInteraction) => {
        try {
          if (!stillAllowed()) {
            collector.stop("guild_not_allowed");
            return;
          }
          if (button.user.id !== interaction.user.id) {
            await button.reply({
              content: "Only the command user can control this paginator.",
              ephemeral: true,
            });
            return;
          }

          if (button.customId === LIST_PREV_ID && page > 0) {
            page -= 1;
          } else if (button.customId === LIST_NEXT_ID && page < pages.length - 1) {
            page += 1;
          }

          await button.update({
            embeds: [getListEmbed(interaction, pages[page], page, pages.length)],
            components: [getListRow(page, pages.length)],
          });
        } catch (err) {
          console.error(`permission list paginator failed: ${formatError(err)}`);
          try {
            if (!button.replied && !button.deferred) {
              await button.reply({
                content: "Failed to update paginator.",
                ephemeral: true,
              });
            }
          } catch {
            // no-op
          }
        }
      });

      collector.on("end", async () => {
        if (!stillAllowed()) return;
        try {
          await interaction.editReply({ components: [] });
        } catch {
          // no-op
        }
      });
      return;
    }

    const commandInput = interaction.options.getString("command", true);
    if (!isPermissionTarget(commandInput, interaction.guildId)) {
      await safeReply(interaction, {
        ephemeral: true,
        content: "Unknown command target.",
      });
      return;
    }

    if (subcommand === "add") {
      const roleIds = getRoleIdsForAdd(interaction);
      if (roleIds.length === 0) {
        await safeReply(interaction, {
          ephemeral: true,
          content: "Please provide at least one valid role.",
        });
        return;
      }

      for (const roleId of roleIds) {
        await permissionService.addRoleAccess(commandInput, roleId, interaction.guildId);
      }
      const allowed = await permissionService.getEffectiveAllowedRoleSummary(
        commandInput,
        interaction.guildId,
      );
      const allowedRoles = allowed.everyone
        ? "Everyone"
        : ["Administrator", ...allowed.roleIds.map((roleId) => `<@&${roleId}>`)].filter(
            (role, index, roles) => roles.indexOf(role) === index,
          ).join(", ");
      const excludedRoleIds = [...new Set(allowed.excludedRoleIds)];
      const excludedLine = excludedRoleIds.length > 0
        ? `\nExcluded: ${excludedRoleIds.map((roleId) => `<@&${roleId}>`).join(", ")}`
        : "";
      await safeReply(interaction, {
        ephemeral: true,
        content: `${formatPermissionTargetLabel(commandInput)}\nAllowed: ${allowedRoles}${excludedLine}`,
      });
      return;
    }

    const role = interaction.options.getRole("role", true);
    if (!("id" in role)) {
      await safeReply(interaction, {
        ephemeral: true,
        content: "Invalid role selected.",
      });
      return;
    }

    if (subcommand === "remove") {
      const mutation = await permissionService.removeRoleAccess(
        commandInput,
        role.id,
        interaction.guildId,
      );
      const summary = await permissionService.getPolicySummary(commandInput, interaction.guildId);
      await safeReply(interaction, {
        ephemeral: true,
        content: `${formatRoleMutation(mutation, commandInput, "remove")}\n${summary}`,
      });
      return;
    }

    await safeReply(interaction, {
      ephemeral: true,
      content: "Unknown subcommand.",
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "command") {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "").trim().toLowerCase();
    const targets = [...getPermissionTargetsForGuild(interaction.guildId)];
    const starts = targets.filter((t) => t.toLowerCase().startsWith(query));
    const contains = targets.filter(
      (t) =>
        !t.toLowerCase().startsWith(query) && t.toLowerCase().includes(query)
    );

    await interaction.respond(
      [...starts, ...contains].slice(0, 25).map((t) => ({ name: t, value: t }))
    );
  },
};

