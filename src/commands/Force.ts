import {
  ApplicationCommandOptionType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
} from "discord.js";
import { Command } from "../Command";
import { prisma } from "../prisma";
import { CoCService } from "../services/CoCService";
import {
  runForceSyncWarIdCommand,
  runForceMailUpdateCommand,
  runForceSyncDataCommand,
  runForceSyncMailCommand,
  refreshAllTrackedWarMailPosts,
} from "./Fwa";
import { runFetchTelemetryBatch } from "../helper/fetchTelemetry";
import { WarEventLogService } from "../services/WarEventLogService";
import { formatError } from "../helper/formatError";
import { HeatMapRefRebuildService } from "../services/HeatMapRefRebuildService";
import { isMirrorPollingMode } from "../services/PollingModeService";

function normalizeTag(input: string): string {
  return input.trim().toUpperCase().replace(/^#/, "");
}

async function runForcePollWarEventsCommand(
  client: Client,
  interaction: ChatInputCommandInteraction,
  cocService: CoCService
): Promise<void> {
  await interaction.deferReply({ ephemeral: true });

  const warEventLogService = new WarEventLogService(client, cocService);
  try {
    await runFetchTelemetryBatch("war_event_poll_manual", async () => {
      await warEventLogService.poll({ sendBattleDaySwapReminders: false });
      await warEventLogService.refreshBattleDayPosts();
      await refreshAllTrackedWarMailPosts(client);
    });
    await interaction.editReply(
      "Manual war-event poll + refresh completed successfully."
    );
  } catch (err) {
    const message = formatError(err);
    await interaction.editReply(`Manual war-event poll failed: ${message}`);
  }
}

async function runForceBootstrapWarStateCommand(
  client: Client,
  interaction: ChatInputCommandInteraction,
  cocService: CoCService
): Promise<void> {
  await interaction.deferReply({ ephemeral: true });

  const trackedClans = await prisma.trackedClan.findMany({
    select: { tag: true },
  });
  const warEventLogService = new WarEventLogService(client, cocService);
  try {
    console.log(`[war-events] bootstrap requested tracked_clans=${trackedClans.length}`);
    await runFetchTelemetryBatch("war_event_bootstrap_manual", async () => {
      await warEventLogService.poll({ sendBattleDaySwapReminders: false });
    });
    await interaction.editReply(
      `War state bootstrap completed for ${trackedClans.length} tracked clan(s).`
    );
  } catch (err) {
    const message = formatError(err);
    await interaction.editReply(`War state bootstrap failed: ${message}`);
  }
}

function formatHeatMapRefRepairSummary(result: {
  status: "success" | "noop" | "skipped" | "failed";
  reason: string | null;
  trackedClanCount: number;
  sourceRosterCount: number;
  qualifyingRosterCount: number;
  excludedRosterCount: number;
  rowCount: number;
  writtenRowCount?: number;
  retainedRowCount?: number;
  alertSent: boolean;
}): string {
  const lines = [
    `HeatMapRef refresh ${result.status}.`,
    `Tracked clans: ${result.trackedClanCount}.`,
    `Source rosters: ${result.sourceRosterCount}.`,
    `Qualifying rosters: ${result.qualifyingRosterCount}.`,
    `Excluded rosters: ${result.excludedRosterCount}.`,
    `Rows written: ${result.writtenRowCount ?? (result.status === "skipped" ? 0 : result.rowCount)}.`,
    `Retained rows: ${result.retainedRowCount ?? (result.status === "skipped" ? result.rowCount : 0)}.`,
  ];
  if (result.reason) {
    lines.push(`Reason: ${result.reason}.`);
  }
  if (result.status === "failed") {
    lines.push(`Alert sent: ${result.alertSent ? "yes" : "no"}.`);
  }
  return lines.join(" ");
}

async function runForceRefreshHeatMapRefCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply({ ephemeral: true });

  if (isMirrorPollingMode(process.env)) {
    await interaction.editReply("HeatMapRef refresh is disabled in mirror mode.");
    return;
  }

  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }

  const service = new HeatMapRefRebuildService();
  const result = await service.runManualRepair({
    guildId,
    now: new Date(),
  });

  await interaction.editReply(formatHeatMapRefRepairSummary(result));
}

export const Force: Command = {
  name: "force",
  description: "Manual repair and refresh utilities",
  options: [
    {
      name: "sync",
      description: "Refresh points or repair message tracking data",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "data",
          description: "Force-refresh ClanPointsSync from points.fwafarm",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "tag",
              description: "Tracked clan tag (with or without #)",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "datapoint",
              description: "Choose which live points-site values to refresh",
              type: ApplicationCommandOptionType.String,
              required: false,
              choices: [
                { name: "points", value: "points" },
                { name: "syncNum", value: "syncNum" },
              ],
            },
          ],
        },
        {
          name: "warid",
          description: "Disabled: war identity repair is unsafe",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "table",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.String,
              required: true,
              choices: [
                { name: "CurrentWar", value: "currentwar" },
                { name: "ClanWarHistory", value: "clanwarhistory" },
              ],
            },
            {
              name: "tag",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.String,
              required: false,
              autocomplete: true,
            },
            {
              name: "confirm",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.Boolean,
              required: false,
            },
            {
              name: "overwrite",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.Boolean,
              required: false,
            },
            {
              name: "set_war_id",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.Integer,
              required: false,
            },
            {
              name: "filter_war_id",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.Integer,
              required: false,
            },
            {
              name: "war_start_time",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.String,
              required: false,
            },
            {
              name: "sync_number",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.Integer,
              required: false,
            },
            {
              name: "opponent_tag",
              description: "Legacy input ignored; command is disabled",
              type: ApplicationCommandOptionType.String,
              required: false,
            },
          ],
        },
        {
          name: "mail",
          description: "Repair tracked Discord message references for a clan",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "tag",
              description: "Tracked clan tag (with or without #)",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
            {
              name: "message_type",
              description: "Message type to record in ClanPostedMessage",
              type: ApplicationCommandOptionType.String,
              required: true,
              choices: [
                { name: "mail", value: "mail" },
                { name: "notify:war start", value: "notify:war_start" },
                { name: "notify:battle start", value: "notify:battle_start" },
                { name: "notify:war end", value: "notify:war_end" },
              ],
            },
            {
              name: "message_id",
              description: "Discord message ID to store as the tracked reference",
              type: ApplicationCommandOptionType.String,
              required: true,
            },
          ],
        },
      ],
    },
    {
      name: "poll",
      description: "Manually trigger poll loops",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "war-events",
          description: "Run war event poll + refresh now",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "refresh",
      description: "Repair refreshed runtime tables",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "heatmapref",
          description: "Rebuild HeatMapRef from persisted FWA WarMembers data",
          type: ApplicationCommandOptionType.Subcommand,
        },
      ],
    },
    {
      name: "bootstrap-war-state",
      description: "Rebuild CurrentWar state from tracked clans",
      type: ApplicationCommandOptionType.Subcommand,
    },
    {
      name: "mail",
      description: "Force operations for posted war mail",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "update",
          description: "Refresh existing sent mail embed in place and resume tracking",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "tag",
              description: "Tracked clan tag (with or without #)",
              type: ApplicationCommandOptionType.String,
              required: true,
              autocomplete: true,
            },
          ],
        },
      ],
    },
  ],
  run: async (
    client: Client,
    interaction: ChatInputCommandInteraction,
    cocService: CoCService
  ) => {
    const subcommand = interaction.options.getSubcommand(true);
    const subcommandGroup = interaction.options.getSubcommandGroup(false);

    if (subcommandGroup === "sync" && subcommand === "data") {
      await runForceSyncDataCommand(interaction, cocService);
      return;
    }
    if (subcommandGroup === "sync" && subcommand === "mail") {
      await runForceSyncMailCommand(interaction, cocService);
      return;
    }
    if (subcommandGroup === "sync" && subcommand === "warid") {
      await runForceSyncWarIdCommand(interaction);
      return;
    }
    if (subcommandGroup === "mail" && subcommand === "update") {
      await runForceMailUpdateCommand(interaction);
      return;
    }
    if (subcommandGroup === "poll" && subcommand === "war-events") {
      await runForcePollWarEventsCommand(client, interaction, cocService);
      return;
    }
    if (subcommandGroup === "refresh" && subcommand === "heatmapref") {
      await runForceRefreshHeatMapRefCommand(interaction);
      return;
    }
    if (subcommandGroup == null && subcommand === "bootstrap-war-state") {
      await runForceBootstrapWarStateCommand(client, interaction, cocService);
      return;
    }

    await interaction.reply({
      ephemeral: true,
      content: "Unsupported /force command usage.",
    });
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "tag") {
      await interaction.respond([]);
      return;
    }

    const query = String(focused.value ?? "").trim().toLowerCase();
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { name: true, tag: true },
    });

    const choices = tracked
      .map((c) => {
        const normalized = normalizeTag(c.tag);
        const label = c.name?.trim() ? `${c.name.trim()} (#${normalized})` : `#${normalized}`;
        return { name: label.slice(0, 100), value: normalized };
      })
      .filter(
        (c) =>
          c.name.toLowerCase().includes(query) ||
          c.value.toLowerCase().includes(query)
      )
      .slice(0, 25);

    await interaction.respond(choices);
  },
};

