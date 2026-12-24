import { prisma } from "../prisma";
import {
  BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT,
  DASHBOARD_UNAVAILABLE_EMOJI,
  hasSyncPassedSinceDashboardOpened,
  normalizeBattleClanTag,
  readActiveDashboardClaimStatus,
} from "../services/SyncClaimEpochService";
import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  EmbedBuilder,
  GuildMember,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  MessageMentionOptions,
  TextInputBuilder,
  TextInputStyle,
  type Guild,
  type ButtonInteraction,
} from "discord.js";
import { Command } from "../Command";
import { formatError } from "../helper/formatError";
import { safeReply } from "../helper/safeReply";
import { CoCService } from "../services/CoCService";
import { normalizeClanTag } from "../services/PlayerLinkService";
import {
  lookupClanLeadershipForPairs,
  type ClanLeadershipLookupResult,
} from "../services/ClanLeadershipLookupService";
import {
  CommandPermissionService,
  getCommandTargetsFromInteraction,
  FWA_LEADER_ROLE_SETTING_KEY,
} from "../services/CommandPermissionService";
import { SettingsService } from "../services/SettingsService";
import {
  buildSyncReadinessMessagePayload,
  buildSyncReadinessMessageContent,
  refreshTrackedClanReadinessState,
} from "../services/SyncTimeFwaClanListViewService";
import {
  buildSyncSpinStatusEmbed,
  parseSyncTimeMetadata,
  trackedMessageService,
  type SyncReadinessTrackedMetadata,
} from "../services/TrackedMessageService";
import {
  activeSyncPostKey,
  getSyncBadgesWithTrackedClanFallback,
  syncTimePostPublisherService,
} from "../services/SyncTimePostPublisherService";
import { scheduledSyncPostService } from "../services/ScheduledSyncPostService";
import { BotLogChannelService } from "../services/BotLogChannelService";
import {
  autocompleteSyncTimeZones,
  normalizeSyncTimeZone,
} from "../services/syncTimeZone";
import {
  SyncRetrospectiveService,
} from "../services/SyncRetrospectiveService";
import {
  buildSyncRetrospectiveComponents,
  buildSyncRetrospectiveEmbeds,
  hasSyncRetrospectiveData,
} from "../services/SyncRetrospectiveViewService";
import { buildSyncLeaderAccountsButtonComponents } from "../services/SyncLeaderAccountsViewService";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{1,2}:\d{2}$/;
const POST_SYNC_TIME_MODAL_PREFIX = "post-sync-time";
const DATE_INPUT_ID = "date";
const TIME_INPUT_ID = "time";
const TIMEZONE_INPUT_ID = "timezone";
const ROLE_INPUT_ID = "role";
const IANA_TIMEZONE_HELP_URL =
  "https://en.wikipedia.org/wiki/List_of_tz_database_time_zones";
const SYNC_TIME_POST_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
] as const;

type SyncBadge = {
  clanTag: string;
  code: string;
  label: string;
  reactionIdentifier: string;
  emojiInline: string;
  id: string | null;
  name: string | null;
  matchEmojiIds: string[];
  matchEmojiNames: string[];
};

type SyncClaimClanSnapshot = {
  badge: SyncBadge;
  claimedUserIds: string[];
  nonLeaderUserIds: string[];
};

type SyncClaimStatusSnapshot = {
  guildId: string;
  messageId: string;
  messageChannelId: string;
  syncEpochSeconds: number | null;
  readinessDashboard?: boolean;
  badges: SyncBadge[];
  claimedClans: SyncClaimClanSnapshot[];
  unclaimedClans: SyncClaimClanSnapshot[];
  unavailableUserIds: string[];
  unavailableIncomplete: boolean;
  previousCycle: boolean;
  leaderRoleIds: string[];
};

const SYNC_CLAIM_LEADERS_CUSTOM_ID_PREFIX = "sync-claim-leaders";
const SYNC_CLAIM_LEADERS_DESCRIPTION_LIMIT = 3900;
const SYNC_CLAIM_PREVIOUS_CYCLE_WARNING =
  "⚠️ **Previous cycle.** A sync has passed since this dashboard opened. These claims are not confirmed availability for the next spin.";

/** Purpose: use one stable key for a claimed clan/user pair across raw badge and normalized DB tags. */
function syncClaimLeadershipPairKey(clanTag: string, discordUserId: string): string {
  return `${normalizeClanTag(clanTag) || clanTag.trim().toUpperCase()}:${discordUserId}`;
}

type ReusableSyncTimeAnnouncement = {
  messageId: string;
  channelId: string;
  channel: SyncTimePostChannelLike;
  link: string;
};

type AutomaticSyncMessageFetchOutcome =
  | "available"
  | "missing"
  | "unavailable"
  | "format_mismatch";

type AutomaticSyncLookupReason =
  | "active"
  | "expired"
  | "deleted"
  | "missing"
  | "unavailable"
  | "format_mismatch"
  | "no_active_tracked_announcement"
  | "stale_saved_pointer";

type SyncStatusMessageResolution = {
  message: any | null;
  automaticReason: AutomaticSyncLookupReason | null;
};

function parseActiveSyncPost(
  raw: string | null
): { channelId: string; messageId: string } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { channelId?: unknown; messageId?: unknown };
    const channelId = String(parsed.channelId ?? "").trim();
    const messageId = String(parsed.messageId ?? "").trim();
    if (!/^\d{17,22}$/.test(channelId) || !/^\d{17,22}$/.test(messageId)) {
      return null;
    }
    return { channelId, messageId };
  } catch {
    return null;
  }
}

function isDefinitelyMissingDiscordError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
  };
  const code = String(candidate.code ?? "").trim();
  return code === "10008";
}

function automaticLookupFailureMessage(reason: AutomaticSyncLookupReason): string {
  switch (reason) {
    case "unavailable":
      return "An active sync-time announcement is tracked, but Discord could not make it available right now. Check the bot's channel permissions, try again, or provide its `message-id`.";
    case "format_mismatch":
      return "The tracked sync-time announcement was found, but its message format is not recognized. Try again or provide its `message-id`.";
    case "missing":
    case "deleted":
      return "The active sync-time announcement is tracked as missing or deleted in Discord. Try again or provide its `message-id`.";
    case "expired":
      return "No active sync-time announcement is available because the tracked announcement has expired. Post a new one, or provide a message ID for an older post.";
    case "stale_saved_pointer":
    case "no_active_tracked_announcement":
    default:
      return "No active tracked sync-time announcement could be resolved. Post one with `/sync time post`, or provide its `message-id`.";
  }
}

function automaticLookupReasonFromFetchOutcome(
  outcome: AutomaticSyncMessageFetchOutcome,
): Exclude<AutomaticSyncLookupReason, "active" | "expired" | "deleted" | "no_active_tracked_announcement" | "stale_saved_pointer"> {
  return outcome === "available" ? "unavailable" : outcome;
}

function logAutomaticSyncLookup(input: {
  guildId: string;
  reason: AutomaticSyncLookupReason;
  rootMessageId?: string | null;
  rootStatus?: string | null;
  savedMessageId?: string | null;
  savedPointerMatchesRoot?: boolean | null;
}): void {
  console.info(
    `[sync-status] automatic_lookup guild_id=${input.guildId} result=${input.reason} root_message_id=${input.rootMessageId ?? "none"} root_status=${input.rootStatus ?? "none"} saved_message_id=${input.savedMessageId ?? "none"} saved_pointer_matches_root=${input.savedPointerMatchesRoot === null || input.savedPointerMatchesRoot === undefined ? "unknown" : input.savedPointerMatchesRoot}`,
  );
}

async function resolveStoredActiveSyncMessage(
  context: { guild: Guild | null },
  settings: SettingsService
): Promise<SyncStatusMessageResolution> {
  const guild = context.guild;
  if (!guild) {
    return { message: null, automaticReason: "no_active_tracked_announcement" };
  }
  const guildId = guild.id;

  const fetchTrackedMessage = async (
    channelId: string,
    messageId: string,
  ): Promise<{ message: any | null; outcome: AutomaticSyncMessageFetchOutcome }> => {
    let channel: any | null;
    try {
      channel = await guild.channels.fetch(channelId);
    } catch {
      return { message: null, outcome: "unavailable" };
    }
    if (!channel?.isTextBased?.() || !("messages" in channel)) {
      return { message: null, outcome: "unavailable" };
    }

    let message: any | null;
    try {
      message = await channel.messages.fetch(messageId);
    } catch (error) {
      return {
        message: null,
        outcome: isDefinitelyMissingDiscordError(error) ? "missing" : "unavailable",
      };
    }
    if (!message) {
      return { message: null, outcome: "unavailable" };
    }
    if (!message || !message.author.bot || !isBotSyncTimeMessage(message.content)) {
      return { message: null, outcome: "format_mismatch" };
    }
    return { message, outcome: "available" };
  };

  const latestTracked = await trackedMessageService.resolveLatestActiveSyncPost(guildId);
  let stored: { channelId: string; messageId: string } | null = null;
  try {
    stored = parseActiveSyncPost(await settings.get(activeSyncPostKey(guildId)));
  } catch {
    stored = null;
  }
  const savedPointerMatchesRoot =
    latestTracked && stored
      ? latestTracked.channelId === stored.channelId && latestTracked.messageId === stored.messageId
      : latestTracked
        ? false
        : null;

  if (latestTracked) {
    if (
      latestTracked.guildId !== guildId ||
      latestTracked.featureType !== "SYNC_TIME_POST" ||
      latestTracked.referenceId !== null ||
      latestTracked.status !== "ACTIVE"
    ) {
      const reason: AutomaticSyncLookupReason =
        latestTracked.status === "EXPIRED"
          ? "expired"
          : latestTracked.status === "DELETED"
            ? "deleted"
            : "no_active_tracked_announcement";
      logAutomaticSyncLookup({
        guildId,
        reason,
        rootMessageId: latestTracked.messageId,
        rootStatus: latestTracked.status,
        savedMessageId: stored?.messageId,
        savedPointerMatchesRoot,
      });
      return { message: null, automaticReason: reason };
    }

    const expiresAtMs = latestTracked.expiresAt?.getTime?.() ?? NaN;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      logAutomaticSyncLookup({
        guildId,
        reason: "expired",
        rootMessageId: latestTracked.messageId,
        rootStatus: latestTracked.status,
        savedMessageId: stored?.messageId,
        savedPointerMatchesRoot,
      });
      return { message: null, automaticReason: "expired" };
    }

    const fetched = await fetchTrackedMessage(latestTracked.channelId, latestTracked.messageId);
    if (fetched.message) {
      logAutomaticSyncLookup({
        guildId,
        reason: "active",
        rootMessageId: latestTracked.messageId,
        rootStatus: latestTracked.status,
        savedMessageId: stored?.messageId,
        savedPointerMatchesRoot,
      });
      return { message: fetched.message, automaticReason: "active" };
    }

    if (fetched.outcome === "missing") {
      await trackedMessageService.markMessageDeleted(latestTracked.messageId).catch((error) => {
        console.error(
          `[sync-status] automatic_lookup_delete_mark_failed guild_id=${guildId} message_id=${latestTracked.messageId} error=${formatError(error)}`,
        );
      });
    }
    const reason = automaticLookupReasonFromFetchOutcome(fetched.outcome);
    logAutomaticSyncLookup({
      guildId,
      reason,
      rootMessageId: latestTracked.messageId,
      rootStatus: latestTracked.status,
      savedMessageId: stored?.messageId,
      savedPointerMatchesRoot,
    });
    return { message: null, automaticReason: reason };
  }

  if (!stored) {
    logAutomaticSyncLookup({ guildId, reason: "no_active_tracked_announcement" });
    return { message: null, automaticReason: "no_active_tracked_announcement" };
  }

  let storedTracked: any | null | undefined;
  try {
    storedTracked = await trackedMessageService.fetchSyncTrackedMessageWithClaims(stored.messageId);
  } catch (error) {
    console.error(
      `[sync-status] automatic_lookup_tracking_read_failed guild_id=${guildId} message_id=${stored.messageId} error=${formatError(error)}`,
    );
    logAutomaticSyncLookup({
      guildId,
      reason: "unavailable",
      savedMessageId: stored.messageId,
    });
    return { message: null, automaticReason: "unavailable" };
  }

  if (
    storedTracked &&
    (storedTracked.guildId !== guildId ||
      storedTracked.featureType !== "SYNC_TIME_POST" ||
      storedTracked.referenceId !== null ||
      storedTracked.channelId !== stored.channelId ||
      storedTracked.status !== "ACTIVE")
  ) {
    const reason: AutomaticSyncLookupReason =
      storedTracked.status === "EXPIRED"
        ? "expired"
        : storedTracked.status === "DELETED"
          ? "deleted"
          : "stale_saved_pointer";
    logAutomaticSyncLookup({
      guildId,
      reason,
      rootMessageId: storedTracked.messageId,
      rootStatus: storedTracked.status,
      savedMessageId: stored.messageId,
    });
    return { message: null, automaticReason: reason };
  }

  if (storedTracked) {
    const expiresAtMs = storedTracked.expiresAt?.getTime?.() ?? NaN;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      logAutomaticSyncLookup({
        guildId,
        reason: "expired",
        rootMessageId: storedTracked.messageId,
        rootStatus: storedTracked.status,
        savedMessageId: stored.messageId,
      });
      return { message: null, automaticReason: "expired" };
    }
  }

  const storedMessage = await fetchTrackedMessage(stored.channelId, stored.messageId);
  if (storedMessage.message) {
    logAutomaticSyncLookup({
      guildId,
      reason: "active",
      rootMessageId: storedTracked?.messageId ?? null,
      rootStatus: storedTracked?.status ?? null,
      savedMessageId: stored.messageId,
    });
    return { message: storedMessage.message, automaticReason: "active" };
  }

  if (storedMessage.outcome === "missing") {
    if (storedTracked?.status === "ACTIVE") {
      await trackedMessageService.markMessageDeleted(stored.messageId).catch((error) => {
        console.error(
          `[sync-status] automatic_lookup_delete_mark_failed guild_id=${guildId} message_id=${stored.messageId} error=${formatError(error)}`,
        );
      });
    }
    await settings.delete(activeSyncPostKey(guildId)).catch(() => undefined);
  }

  const reason = automaticLookupReasonFromFetchOutcome(storedMessage.outcome);
  logAutomaticSyncLookup({
    guildId,
    reason,
    rootMessageId: storedTracked?.messageId ?? null,
    rootStatus: storedTracked?.status ?? null,
    savedMessageId: stored.messageId,
  });
  return { message: null, automaticReason: reason };
}

async function resolveReusableSameEpochSyncAnnouncement(input: {
  guild: Guild;
  epochSeconds: number;
}): Promise<ReusableSyncTimeAnnouncement | null> {
  const tracked = await trackedMessageService.resolveLatestActiveSyncPost(input.guild.id);
  if (
    !tracked ||
    tracked.status !== "ACTIVE" ||
    tracked.featureType !== "SYNC_TIME_POST" ||
    tracked.referenceId !== null
  ) {
    return null;
  }

  const metadata = parseSyncTimeMetadata(tracked.metadata);
  if (!metadata || metadata.syncEpochSeconds !== input.epochSeconds) {
    return null;
  }

  const channel = await input.guild.channels.fetch(tracked.channelId).catch(() => null);
  if (!channel?.isTextBased() || !("messages" in channel)) {
    return null;
  }

  const message = await channel.messages.fetch(tracked.messageId).catch(() => null);
  if (!message || !message.author.bot || !isBotSyncTimeMessage(message.content)) {
    return null;
  }

  const messageEpoch = extractSyncEpochSeconds(message.content);
  if (messageEpoch !== input.epochSeconds) {
    return null;
  }

  return {
    messageId: message.id,
    channelId: message.channelId,
    channel: channel as unknown as SyncTimePostChannelLike,
    link: `https://discord.com/channels/${input.guild.id}/${message.channelId}/${message.id}`,
  };
}

/** Retain the exact schedule for internal consumers, without dispatching a timed readiness post. */
async function retainSyncSchedule(input: {
  guild: Guild;
  channel: SyncTimePostChannelLike;
  createdByUserId: string;
  roleId: string;
  syncTime: Date;
  timezone: string;
}): Promise<Awaited<ReturnType<typeof scheduledSyncPostService.scheduleSyncTimePost>> | null> {
  try {
    return await scheduledSyncPostService.scheduleSyncTimePost({
      guildId: input.guild.id,
      channelId: input.channel.id,
      createdByUserId: input.createdByUserId,
      roleId: input.roleId,
      syncTime: input.syncTime,
      // Keep the historical publishAt convention in storage without making it a dispatch trigger.
      publishAt: new Date(input.syncTime.getTime() - 2 * 60 * 60 * 1000),
      timezone: input.timezone,
    });
  } catch (err) {
    console.error(`[sync-time-announcement] schedule_retention_failed guild=${input.guild.id} error=${formatError(err)}`);
    return null;
  }
}

async function resolveSyncStatusMessage(
  interaction: ChatInputCommandInteraction,
  settings: SettingsService,
  explicitMessageId: string | null
): Promise<SyncStatusMessageResolution> {
  if (explicitMessageId) {
    const guild = interaction.guild;
    if (!guild) return { message: null, automaticReason: null };
    const channels = guild.channels.cache.filter(
      (c) => c.isTextBased() && "messages" in c
    );
    for (const [, guildChannel] of channels) {
      const found = await (guildChannel as any).messages
        ?.fetch(explicitMessageId)
        .catch(() => null);
      if (found) return { message: found, automaticReason: null };
    }
    return { message: null, automaticReason: null };
  }

  return resolveStoredActiveSyncMessage(interaction, settings);
}

async function handleSyncSpinStatusSubcommand(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  await interaction.deferReply({ ephemeral: true });

  const settings = new SettingsService();
  const explicitMessageIdRaw = interaction.options.getString("message-id", false)?.trim() ?? null;
  const explicitMessageId =
    explicitMessageIdRaw && /^\d{17,22}$/.test(explicitMessageIdRaw) ? explicitMessageIdRaw : null;
  if (explicitMessageIdRaw && !explicitMessageId) {
    await interaction.editReply("Invalid `message-id`. Use a Discord message ID.");
    return;
  }

  const resolution = await resolveSyncStatusMessage(interaction, settings, explicitMessageId);
  if (!resolution.message) {
    await interaction.editReply(
      explicitMessageId
        ? "Could not find that message ID in this channel."
        : automaticLookupFailureMessage(
            resolution.automaticReason ?? "no_active_tracked_announcement",
          )
    );
    return;
  }
  const message = resolution.message;

  const guild = interaction.guild;
  if (!guild) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }

  const aggregation = await trackedMessageService.getValidatedSyncClaimAggregation(
    message.id,
    new Date(),
    { checkSyncTime: false },
  );
  if (!aggregation) {
    await interaction.editReply("Could not find tracked sync status for that message.");
    return;
  }

  const embed = buildSyncSpinStatusEmbed({
    guildId: guild.id,
    sourceChannelId: aggregation.root.channelId,
    sourceMessageId: aggregation.root.messageId,
    metadata: aggregation.metadata,
    claimedClanTags: aggregation.claimedClanTags,
    title: "Sync Spin Status",
  });

  await interaction.editReply({
    embeds: [embed],
    components: buildSyncLeaderAccountsButtonComponents(message.id),
    allowedMentions: { parse: [] },
  });
}

function buildStandaloneReadinessTrackedMetadata(now: Date): SyncReadinessTrackedMetadata {
  return {
    readinessEnabled: true,
    createdAtIso: now.toISOString(),
  };
}

async function handleSyncReadinessSubcommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const visibility = interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  const shouldRefresh = interaction.options.getBoolean("refresh", false) ?? false;

  await interaction.deferReply({ ephemeral: !isPublic });

  const now = new Date();
  let refreshSummary:
    | Awaited<ReturnType<typeof refreshTrackedClanReadinessState>>
    | null = null;
  if (shouldRefresh && interaction.guildId) {
    try {
      refreshSummary = await refreshTrackedClanReadinessState({
        guildId: interaction.guildId,
      });
    } catch (err) {
      console.error(
        `[sync-readiness] refresh_failed guild_id=${interaction.guildId} error=${formatError(err)}`,
      );
      await interaction.editReply(
        "Failed to refresh the readiness dashboard. Try again after the clan refresh completes.",
        );
      return;
    }
  }

  if (
    refreshSummary &&
    (refreshSummary.syncAllFailedClanTags.length > 0 ||
      refreshSummary.currentMemberFailedClanTags.length > 0)
  ) {
    console.info(
      `[sync-readiness] refresh_partial_upstream guild_id=${interaction.guildId ?? "unknown"} tracked_clan_count=${refreshSummary.trackedClanCount} sync_failed_clan_count=${refreshSummary.syncAllFailedClanTags.length} member_failed_clan_count=${refreshSummary.currentMemberFailedClanTags.length}`,
    );
  }

  const baseMetadata = buildStandaloneReadinessTrackedMetadata(now);
  let payload: Awaited<ReturnType<typeof buildSyncReadinessMessagePayload>>;
  try {
    payload = await buildSyncReadinessMessagePayload({
      guildId: interaction.guildId,
      baseMetadata,
      now,
      includeRefreshButton: isPublic,
    });
  } catch (err) {
    console.error(
      `[sync-readiness] render_failed guild_id=${interaction.guildId} error=${formatError(err)}`,
    );
    payload = {
      content: buildSyncReadinessMessageContent(),
      embeds: [],
      components: [],
      metadata: baseMetadata,
      trackedClanCount: 0,
    };
  }

  const failedClanCount =
    (refreshSummary?.syncAllFailedClanTags.length ?? 0) +
    (refreshSummary?.currentMemberFailedClanTags.length ?? 0);
  if (failedClanCount > 0) {
    payload = {
      ...payload,
      content: `${payload.content}\n\n⚠️ Refresh completed with ${failedClanCount} clan refresh failure${
        failedClanCount === 1 ? "" : "s"
      }.`,
    };
  }

  await interaction.editReply({
    content: payload.content,
    embeds: payload.embeds,
    components: payload.components,
  });

  if (isPublic) {
    const message = await interaction.fetchReply();
    await trackedMessageService.replacePriorSyncReadinessTrackedMessagesForGuildAndCreate({
      guildId: interaction.guildId!,
      channelId: message.channelId,
      messageId: message.id,
      referenceId: message.id,
      metadata: payload.metadata as SyncReadinessTrackedMetadata,
    });
  }
}

/** Purpose: render the unchanged reaction-scan status view from its persisted-in-session snapshot. */
function buildSyncClaimStatusEmbed(snapshot: SyncClaimStatusSnapshot): EmbedBuilder {
  const claimedLines = snapshot.claimedClans.map((claim) => {
    const claimedBy = claim.claimedUserIds.map((userId) => `<@${userId}>`);
    const nonLeader = claim.nonLeaderUserIds.map((userId) => `<@${userId}>`);
    const extra = nonLeader.length > 0 ? ` | non-leader: ${nonLeader.join(", ")}` : "";
    return `- ${claim.badge.emojiInline} **${claim.badge.code}** (${claim.badge.label}) - ${claimedBy.join(", ")}${extra}`;
  });
  const unclaimedLines = snapshot.unclaimedClans.map((claim) => {
    const nonLeader = claim.nonLeaderUserIds.map((userId) => `<@${userId}>`);
    const extra = nonLeader.length > 0 ? ` (only non-leader: ${nonLeader.join(", ")})` : "";
    return `- ${claim.badge.emojiInline} **${claim.badge.code}** (${claim.badge.label})${extra}`;
  });
  const unavailableUsers = snapshot.unavailableUserIds.map((userId) => `<@${userId}>`);
  const unavailableCount = snapshot.unavailableIncomplete
    ? unavailableUsers.length > 0 ? `${unavailableUsers.length}+` : "unknown"
    : String(unavailableUsers.length);
  const previous = snapshot.previousCycle;

  return new EmbedBuilder()
    .setTitle("Sync Claim Status")
    .setDescription(
      [
        snapshot.readinessDashboard
          ? "Source: active Battle Day dashboard"
          : `Message: https://discord.com/channels/${snapshot.guildId}/${snapshot.messageChannelId}/${snapshot.messageId}`,
        snapshot.readinessDashboard ? null : snapshot.syncEpochSeconds
          ? `Sync time: <t:${snapshot.syncEpochSeconds}:F> (<t:${snapshot.syncEpochSeconds}:R>)`
          : "Sync time: not detected from message content",
        "",
        ...(previous ? [SYNC_CLAIM_PREVIOUS_CYCLE_WARNING, ""] : []),
        `${previous ? "Previous-cycle claims" : "Claimed"}: **${claimedLines.length}/${snapshot.badges.length}**`,
        `${previous ? "Previous-cycle unavailable" : "Unavailable"} (${DASHBOARD_UNAVAILABLE_EMOJI}): **${unavailableCount}**`,
        ...(snapshot.unavailableIncomplete ? ["Some reactions could not be read."] : []),
        ...(unavailableUsers.length > 0 ? [`${DASHBOARD_UNAVAILABLE_EMOJI} ${unavailableUsers.join(", ")}`] : []),
        "",
        previous ? "**Previous-Cycle Claimed Clans**" : "**Claimed Clans**",
        ...(claimedLines.length > 0 ? claimedLines : ["- None"]),
        "",
        "**Unclaimed Clans**",
        ...(unclaimedLines.length > 0 ? unclaimedLines : ["- None"]),
      ].filter((line) => line !== null).join("\n"),
    )
    .setFooter({
      text:
        snapshot.leaderRoleIds.length > 0
          ? "Leader eligibility: Administrator or role allowed for /sync time post"
          : "Leader eligibility: Administrator only (no /sync time post role whitelist configured)",
    });
}

/** Purpose: escape player-controlled text before placing it in Discord Markdown. */
function escapeSyncClaimPlayerName(input: string): string {
  const unsafeCharacters = new Set("\\`*_{}[]()#+-.!|>~".split(""));
  return [...input].map((character) =>
    unsafeCharacters.has(character) ? `\\${character}` : character,
  ).join("");
}

/** Purpose: render bounded pages of claimed clans with linked current leader accounts. */
export function buildSyncClaimLeadersPages(
  snapshot: SyncClaimStatusSnapshot,
  lookup: ClanLeadershipLookupResult,
): string[] {
  const entryByPair = new Map(
    lookup.entries.map((entry) => [syncClaimLeadershipPairKey(entry.clanTag, entry.discordUserId), entry]),
  );
  const header = snapshot.previousCycle
    ? [SYNC_CLAIM_PREVIOUS_CYCLE_WARNING, "", "**Previous-Cycle Claimed Clans**"]
    : ["**Claimed Clans**"];
  const headerText = header.join("\n");
  const blocks: { heading: string; lines: string[] }[] = [];

  for (const claim of snapshot.claimedClans) {
    const heading = `${claim.badge.emojiInline} **${claim.badge.code}** (${claim.badge.label})`;
    const lines: string[] = [];
    for (const userId of claim.claimedUserIds) {
      const entry = entryByPair.get(syncClaimLeadershipPairKey(claim.badge.clanTag, userId));
      if (!entry || !entry.rosterAvailable) {
        lines.push(`  <@${userId}> — (leadership roster unavailable)`);
        continue;
      }
      if (entry.accounts.length === 0) {
        lines.push(`  <@${userId}> — (no linked leader/co-leader found)`);
        continue;
      }
      const names = entry.accounts.map(
        (account) => `${account.role === "leader" ? "👑 " : ""}${escapeSyncClaimPlayerName(account.playerName)}`,
      );
      lines.push(`  <@${userId}> — ${names.join(", ")}`);
    }
    blocks.push({ heading, lines: lines.length > 0 ? lines : ["  - No claimed users recorded"] });
  }

  if (blocks.length === 0) return [`${headerText}\n\n- None`];

  const renderClanPage = (heading: string, lines: string[]): string =>
    `${headerText}\n\n${heading}\n${lines.join("\n")}`;

  const splitClanIntoPages = (heading: string, lines: string[]): string[] => {
    const prefix = `${headerText}\n\n${heading}`;
    const chunks: string[][] = [];
    let currentLines: string[] = [];

    const flush = () => {
      if (currentLines.length > 0) {
        chunks.push([...currentLines]);
        currentLines = [];
      }
    };
    const availableCharacters = (linePrefixLength: number): number => {
      const currentLength = currentLines.length > 0
        ? currentLines.join("\n").length + 1
        : 0;
      return SYNC_CLAIM_LEADERS_DESCRIPTION_LIMIT - prefix.length - 1 - currentLength - linePrefixLength;
    };

    for (const line of lines) {
      let remaining = line;
      let firstFragment = true;
      while (remaining.length > 0) {
        const continuationPrefix = firstFragment ? "" : "  ↳ ";
        let available = availableCharacters(continuationPrefix.length);
        if (available <= 0) {
          flush();
          available = availableCharacters(continuationPrefix.length);
        }

        if (remaining.length <= available) {
          currentLines.push(`${continuationPrefix}${remaining}`);
          break;
        }

        if (currentLines.length > 0) {
          flush();
          continue;
        }

        // An individual claimant entry is larger than a page. Preserve its full
        // text in bounded fragments, with the clan heading repeated on each page.
        const fragmentLength = Math.max(1, available);
        currentLines.push(`${continuationPrefix}${remaining.slice(0, fragmentLength)}`);
        remaining = remaining.slice(fragmentLength);
        firstFragment = false;
        flush();
      }
    }
    flush();
    return chunks.map((chunk) => renderClanPage(heading, chunk));
  };

  const pages: string[] = [];
  let current = headerText;
  let currentHasClan = false;
  for (const block of blocks) {
    const blockText = `${block.heading}\n${block.lines.join("\n")}`;
    const candidate = `${current}\n\n${blockText}`;
    if (candidate.length <= SYNC_CLAIM_LEADERS_DESCRIPTION_LIMIT) {
      current = candidate;
      currentHasClan = true;
      continue;
    }

    // Do not emit a generic-header-only page. If a clan does not fit, begin it
    // on a fresh page and repeat its heading for any continuation pages.
    if (currentHasClan) pages.push(current);
    const clanPages = splitClanIntoPages(block.heading, block.lines);
    pages.push(...clanPages.slice(0, -1));
    current = clanPages.at(-1) ?? headerText;
    currentHasClan = true;
  }
  if (currentHasClan) {
    pages.push(current);
  } else {
    pages.push(`${headerText}\n\n- None`);
  }
  return pages;
}

/** Purpose: build the owner-only status/leadership toggle controls for one ephemeral session. */
function buildSyncClaimStatusComponents(input: {
  prefix: string;
  mode: "status" | "leaders";
  page: number;
  totalPages: number;
}): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (input.mode === "leaders" && input.totalPages > 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${input.prefix}:prev`)
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(input.page <= 0),
      new ButtonBuilder()
        .setCustomId(`${input.prefix}:next`)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(input.page >= input.totalPages - 1),
    );
  }
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`${input.prefix}:toggle`)
      .setLabel(input.mode === "leaders" ? "Back to Status" : "Leaders")
      .setStyle(ButtonStyle.Secondary),
  );
  return [row];
}

/** Purpose: lazily load and cache the claimed-clan leadership lookup pairs for one status interaction. */
async function loadSyncClaimLeadership(
  snapshot: SyncClaimStatusSnapshot,
): Promise<ClanLeadershipLookupResult> {
  const pairs = snapshot.claimedClans.flatMap((claim) =>
    claim.claimedUserIds.map((discordUserId) => ({ clanTag: claim.badge.clanTag, discordUserId })),
  );
  const uniquePairs = [...new Map(
    pairs.map((pair) => [syncClaimLeadershipPairKey(pair.clanTag, pair.discordUserId), pair]),
  ).values()];
  console.info(
    `[sync-status] leadership_lookup status=STARTED claimed_clan_count=${snapshot.claimedClans.length} pair_count=${uniquePairs.length}`,
  );
  try {
    const result = await lookupClanLeadershipForPairs(uniquePairs);
    console.info(
      `[sync-status] leadership_lookup status=SUCCESS pair_count=${uniquePairs.length} available_count=${result.entries.filter((entry) => entry.rosterAvailable).length}`,
    );
    return result;
  } catch (error) {
    console.error(
      `[sync-status] leadership_lookup status=FAILURE pair_count=${uniquePairs.length} error=${formatError(error)}`,
    );
    throw error;
  }
}

async function handleSyncClaimStatusSubcommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  await interaction.deferReply({ ephemeral: true });

  const settings = new SettingsService();
  const explicitMessageIdRaw = interaction.options.getString("message-id", false)?.trim() ?? null;
  const explicitMessageId =
    explicitMessageIdRaw && /^\d{17,22}$/.test(explicitMessageIdRaw) ? explicitMessageIdRaw : null;
  if (explicitMessageIdRaw && !explicitMessageId) {
    await interaction.editReply("Invalid `message-id`. Use a Discord message ID.");
    return;
  }

  const guild = interaction.guild;
  if (!guild) {
    await interaction.editReply("This command can only be used in a server.");
    return;
  }
  const dashboard = await readActiveDashboardClaimStatus(guild.id, explicitMessageId);
  const resolution = await resolveSyncStatusMessage(interaction, settings, dashboard ? null : explicitMessageId);
  const message = resolution.message;
  if (!message && !dashboard) {
    await interaction.editReply(
      explicitMessageId
        ? "Could not find that message ID in this channel."
        : automaticLookupFailureMessage(
            resolution.automaticReason ?? "no_active_tracked_announcement",
          )
    );
    return;
  }
  if (!dashboard && message?.content === BATTLE_DAY_DASHBOARD_ARCHIVED_CONTENT) {
    await interaction.editReply("That Battle Day dashboard is archived. Run this command without a message ID for current claims.");
    return;
  }
  await presentSyncClaimStatus(interaction, guild, settings, dashboard, message);
}

/** Purpose: open the /sync post status view from the button on the current Battle Day dashboard. */
export async function handleDashboardStatusButton(interaction: ButtonInteraction): Promise<void> {
  await interaction.deferReply({ ephemeral: true });
  const guild = interaction.guild;
  if (!guild) {
    await interaction.editReply("This button can only be used in a server.");
    return;
  }
  const settings = new SettingsService();
  // Same targets as the slash command, so a grant on the parent `/sync` also covers the button.
  const targets = getCommandTargetsFromInteraction({
    commandName: "sync",
    options: { getSubcommandGroup: () => "post", getSubcommand: () => "status" },
  } as unknown as ChatInputCommandInteraction);
  const allowed = await new CommandPermissionService(settings).canUseAnyTarget(targets, interaction);
  if (!allowed) {
    await interaction.editReply("You do not have permission to view sync claim status.");
    return;
  }
  // Only the dashboard carrying the button: never fall back to the sync post, which shows its time.
  const dashboard = await readActiveDashboardClaimStatus(guild.id, interaction.message.id);
  if (!dashboard || dashboard.channelId !== interaction.channelId) {
    await interaction.editReply(
      "This dashboard is no longer current. Use the button on the newest Battle Day dashboard.",
    );
    return;
  }
  const message = dashboard.epoch.unavailableOnDashboard
    ? null
    : (await resolveStoredActiveSyncMessage(interaction, settings)).message;
  await presentSyncClaimStatus(interaction, guild, settings, dashboard, message);
}

/** Purpose: list 💤 reactors, or null when Discord would not return them. */
async function readUnavailableReactors(message: any): Promise<string[] | null> {
  const reaction = [...message.reactions.cache.values()].find(
    (row: any) => !row.emoji.id && row.emoji.name === DASHBOARD_UNAVAILABLE_EMOJI,
  ) as any;
  if (!reaction) return [];
  const users = await reaction.users.fetch().catch(() => null);
  return users ? [...users.values()].filter((user: any) => !user.bot).map((user: any) => user.id) : null;
}

/**
 * Purpose: resolve who is unavailable. The active dashboard owns 💤; the sync post is the source only
 * without a dashboard, or in addition to one opened before 💤 moved there.
 */
async function readSyncUnavailable(
  guild: Guild,
  dashboard: Awaited<ReturnType<typeof readActiveDashboardClaimStatus>>,
  message: any | null,
): Promise<{ userIds: string[]; incomplete: boolean }> {
  const sources: any[] = [];
  if (!dashboard) {
    if (message) sources.push(message);
  } else {
    const channel: any = await guild.channels.fetch(dashboard.channelId).catch(() => null);
    sources.push(await channel?.messages?.fetch({ message: dashboard.messageId, force: true }).catch(() => null) ?? null);
    const syncEpochSeconds = message ? extractSyncEpochSeconds(message.content) : null;
    if (!dashboard.epoch.unavailableOnDashboard && syncEpochSeconds &&
        syncEpochSeconds * 1000 > Date.parse(dashboard.epoch.openedAtIso)) {
      sources.push(message);
    }
  }
  const reads = await Promise.all(sources.map((source) => source ? readUnavailableReactors(source) : null));
  return {
    userIds: [...new Set(reads.flatMap((ids) => ids ?? []))],
    incomplete: reads.some((ids) => ids === null),
  };
}

/** Purpose: render the claim status view shared by the slash command and the dashboard button. */
async function presentSyncClaimStatus(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  guild: Guild,
  settings: SettingsService,
  dashboard: Awaited<ReturnType<typeof readActiveDashboardClaimStatus>>,
  message: any | null,
): Promise<void> {
  const timedTracked = !dashboard && message && isBotSyncTimeMessage(message.content)
    ? await prisma.trackedMessage.findUnique({
        where: { messageId: message.id }, select: { guildId: true, metadata: true },
      })
    : null;
  const timedDashboardOnly = timedTracked?.guildId === guild.id &&
    parseSyncTimeMetadata(timedTracked.metadata)?.dashboardClaimsOnly;

  const badges: SyncBadge[] = dashboard
    ? dashboard.epoch.clans.map((badge) => ({
        clanTag: badge.clanTag, code: badge.code ?? badge.clanTag, label: badge.label ?? badge.clanTag,
        reactionIdentifier: badge.emojiInline, emojiInline: badge.emojiInline,
        id: badge.emojiId, name: badge.emojiName, matchEmojiIds: [], matchEmojiNames: [],
      }))
    : await getSyncBadgesWithTrackedClanFallback(interaction.client.user?.id, guild);
  if (badges.length === 0) {
    await interaction.editReply("No badge emoji configuration found for this bot ID.");
    return;
  }

  const leaderRoleIds = await getLeaderRoleIds(settings, guild.id);
  const memberCache = new Map<string, GuildMember | null>();
  const getMember = async (userId: string): Promise<GuildMember | null> => {
    if (memberCache.has(userId)) return memberCache.get(userId) ?? null;
    const member = await guild.members.fetch(userId).catch(() => null);
    memberCache.set(userId, member);
    return member;
  };

  const claimedClans: SyncClaimClanSnapshot[] = [];
  const unclaimedClans: SyncClaimClanSnapshot[] = [];

  for (const badge of badges) {
    const reaction = dashboard || timedDashboardOnly || !message
      ? undefined
      : [...message.reactions.cache.values()].find((row) => reactionMatchesBadge(row, badge));
    const claimedBy: string[] = [];
    const nonLeader: string[] = [];

    const candidateUserIds = dashboard
      ? dashboard.claims.filter((claim) => normalizeBattleClanTag(claim.clanTag) === normalizeBattleClanTag(badge.clanTag))
          .map((claim) => claim.userId)
      : reaction
        ? await reaction.users.fetch().then((users: Iterable<{ id: string; bot: boolean }> & { values(): IterableIterator<{ id: string; bot: boolean }> }) =>
            [...users.values()].filter((user) => !user.bot).map((user) => user.id)
          ).catch(() => [])
        : [];
    for (const userId of candidateUserIds) {
      const member = await getMember(userId);
      if (!member || member.user?.bot) continue;
      const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
      const hasLeaderRole = leaderRoleIds.some((roleId) => member.roles.cache.has(roleId));
      (isAdmin || hasLeaderRole ? claimedBy : nonLeader).push(userId);
    }

    if (claimedBy.length > 0) {
      claimedClans.push({
        badge,
        claimedUserIds: [...new Set(claimedBy)],
        nonLeaderUserIds: [...new Set(nonLeader)],
      });
    } else {
      unclaimedClans.push({
        badge,
        claimedUserIds: [],
        nonLeaderUserIds: [...new Set(nonLeader)],
      });
    }
  }

  const unavailable = await readSyncUnavailable(guild, dashboard, message);
  const previousCycle = dashboard
    ? await hasSyncPassedSinceDashboardOpened(guild.id, dashboard.epoch)
    : false;

  const snapshot: SyncClaimStatusSnapshot = {
    guildId: guild.id,
    messageId: dashboard?.messageId ?? message!.id,
    messageChannelId: dashboard?.channelId ?? message!.channelId,
    syncEpochSeconds: !dashboard && message ? extractSyncEpochSeconds(message.content) : null,
    readinessDashboard: Boolean(dashboard),
    badges,
    claimedClans,
    unclaimedClans,
    unavailableUserIds: unavailable.userIds,
    unavailableIncomplete: unavailable.incomplete,
    previousCycle,
    leaderRoleIds,
  };
  const statusEmbed = buildSyncClaimStatusEmbed(snapshot);
  const prefix = `${SYNC_CLAIM_LEADERS_CUSTOM_ID_PREFIX}:${interaction.user.id}`;
  let mode: "status" | "leaders" = "status";
  let page = 0;
  let leadershipLookup: ClanLeadershipLookupResult | null = null;
  let leadershipPages: string[] = [];

  const reply = await interaction.editReply({
    embeds: [statusEmbed],
    components: buildSyncClaimStatusComponents({ prefix, mode, page, totalPages: 1 }),
    allowedMentions: { parse: [] },
  });
  if (!reply || typeof (reply as any).createMessageComponentCollector !== "function") return;

  const collector = (reply as any).createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: 10 * 60 * 1000,
    filter: (button: ButtonInteraction) =>
      button.user.id === interaction.user.id && button.customId.startsWith(`${prefix}:`),
  });

  collector.on("collect", async (button: ButtonInteraction) => {
    try {
      await button.deferUpdate();
      if (button.customId.endsWith(":toggle")) {
        if (mode === "status") {
          leadershipLookup ??= await loadSyncClaimLeadership(snapshot);
          leadershipPages = buildSyncClaimLeadersPages(snapshot, leadershipLookup);
          mode = "leaders";
          page = 0;
        } else {
          mode = "status";
          page = 0;
        }
      } else if (mode === "leaders") {
        if (button.customId.endsWith(":prev")) page = Math.max(0, page - 1);
        if (button.customId.endsWith(":next")) page = Math.min(leadershipPages.length - 1, page + 1);
      }

      await interaction.editReply({
        embeds:
          mode === "leaders"
            ? [new EmbedBuilder().setTitle("Sync Claim Status").setDescription(leadershipPages[page] ?? "- None")]
            : [statusEmbed],
        components: buildSyncClaimStatusComponents({
          prefix,
          mode,
          page,
          totalPages: Math.max(1, leadershipPages.length),
        }),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error(
        `[sync-status] leadership_toggle status=FAILURE mode=${mode} error=${formatError(error)}`,
      );
      await button
        .followUp({
          ephemeral: true,
          content: "Could not load leadership status from persisted roster data.",
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);
    }
  });

  collector.on("end", async () => {
    await interaction.editReply({ components: [] }).catch(() => undefined);
  });
}

function parseDate(input: string): { year: number; month: number; day: number } | null {
  if (!DATE_PATTERN.test(input)) return null;
  const [year, month, day] = input.split("-").map(Number);

  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

function parseTime(input: string): { hour: number; minute: number } | null {
  if (!TIME_PATTERN.test(input)) return null;
  const [hour, minute] = input.split(":").map(Number);

  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  return { hour, minute };
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));

  const year = Number(map.get("year"));
  const month = Number(map.get("month"));
  const day = Number(map.get("day"));
  const hour = Number(map.get("hour"));
  const minute = Number(map.get("minute"));
  const second = Number(map.get("second"));

  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return asUtc - date.getTime();
}

function toEpochSeconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const firstOffset = getTimeZoneOffsetMs(new Date(utcGuess), timeZone);
  let result = utcGuess - firstOffset;

  // Re-apply using the first pass result to stabilize around DST boundaries.
  // This preserves the existing deterministic choice for ambiguous fall-back
  // times and the existing mapping for nonexistent spring-forward times.
  const secondOffset = getTimeZoneOffsetMs(new Date(result), timeZone);
  result = utcGuess - secondOffset;

  return Math.floor(result / 1000);
}

function getDateTimeInTimeZone(
  date: Date,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number } {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));

  return {
    year: Number(map.get("year")),
    month: Number(map.get("month")),
    day: Number(map.get("day")),
    hour: Number(map.get("hour")),
    minute: Number(map.get("minute")),
  };
}

function userTimeZoneKey(userId: string): string {
  return `user_timezone:${userId}`;
}

function guildSyncRoleKey(guildId: string): string {
  return `guild_sync_role:${guildId}`;
}

function guildSyncPostChannelKey(guildId: string): string {
  return `guild_sync_post_channel:${guildId}`;
}

type SyncTimePostChannelLike = {
  id: string;
  guildId?: string | null;
  type?: number;
  isTextBased?: () => boolean;
  permissionsFor: (member: { id: string }) => { has: (flag: bigint) => boolean } | null;
  messages: {
    fetch: (messageId: string) => Promise<SyncTimePostMessageLike | null>;
    fetchPinned: () => Promise<Map<string, SyncTimePostMessageLike>>;
  };
  send: (payload: {
    content: string;
    embeds?: unknown[];
    components?: unknown[];
    allowedMentions?: MessageMentionOptions;
  }) => Promise<SyncTimePostMessageLike>;
};

type SyncTimePostMessageLike = {
  id: string;
  channelId: string;
  author: { bot: boolean };
  content: string;
  react: (emoji: string) => Promise<void>;
  pin: () => Promise<void>;
  unpin: () => Promise<void>;
};

function isSupportedSyncTimePostChannel(
  channel: SyncTimePostChannelLike | null | undefined
): channel is SyncTimePostChannelLike {
  if (!channel) return false;
  if (typeof channel.type !== "number") return false;
  if (
    !SYNC_TIME_POST_CHANNEL_TYPES.includes(
      channel.type as (typeof SYNC_TIME_POST_CHANNEL_TYPES)[number]
    )
  ) {
    return false;
  }
  if (typeof channel.isTextBased !== "function" || !channel.isTextBased()) return false;
  if (typeof channel.permissionsFor !== "function") return false;
  if (!("messages" in channel) || !("send" in channel)) return false;
  return true;
}

async function resolveConfiguredSyncTimePostChannel(
  guild: Guild,
  channelId: string
): Promise<SyncTimePostChannelLike | null> {
  const cached = guild.channels.cache.get(channelId) as SyncTimePostChannelLike | null | undefined;
  if (isSupportedSyncTimePostChannel(cached)) return cached;

  const fetched = (await guild.channels.fetch(channelId).catch(() => null)) as
    | SyncTimePostChannelLike
    | null;
  if (isSupportedSyncTimePostChannel(fetched)) return fetched;

  return null;
}

async function resolveSyncTimePostDestination(input: {
  guild: Guild;
  guildId: string;
  invocationChannel: SyncTimePostChannelLike | null;
  settings: SettingsService;
  botLogChannelService?: BotLogChannelService;
}): Promise<{
  channel: SyncTimePostChannelLike | null;
  fallbackNotice: string | null;
}> {
  const botLogChannelService =
    input.botLogChannelService ?? new BotLogChannelService(input.settings);
  const typedChannelId = await botLogChannelService.getChannelIdForType(
    input.guildId,
    "sync",
  );
  if (typedChannelId) {
    const typedChannel = await resolveConfiguredSyncTimePostChannel(
      input.guild,
      typedChannelId,
    );
    if (typedChannel) {
      return { channel: typedChannel, fallbackNotice: null };
    }
    await botLogChannelService.clearChannelIdForType(input.guildId, "sync");
    return {
      channel: input.invocationChannel,
      fallbackNotice: `Configured sync bot-log channel <#${typedChannelId}> is unavailable; the sync announcement will use this channel instead.`,
    };
  }

  const legacyChannelId = await input.settings.get(
    guildSyncPostChannelKey(input.guildId),
  );
  if (legacyChannelId) {
    const legacyChannel = await resolveConfiguredSyncTimePostChannel(
      input.guild,
      legacyChannelId,
    );
    if (legacyChannel) {
      return { channel: legacyChannel, fallbackNotice: null };
    }
    await input.settings.delete(guildSyncPostChannelKey(input.guildId));
    return {
      channel: input.invocationChannel,
      fallbackNotice: `Configured sync-time post channel <#${legacyChannelId}> is unavailable; the sync announcement will use this channel instead.`,
    };
  }

  return { channel: input.invocationChannel, fallbackNotice: null };
}

function isBotSyncTimeMessage(content: string): boolean {
  return content.startsWith("# Sync time :gem:");
}

function extractSyncEpochSeconds(content: string): number | null {
  const match = content.match(/<t:(\d{8,12}):F>/);
  if (!match?.[1]) return null;
  const epoch = Number(match[1]);
  if (!Number.isFinite(epoch) || epoch <= 0) return null;
  return epoch;
}

function reactionMatchesBadge(
  reaction: { emoji: { id: string | null; name: string | null } },
  badge: SyncBadge
): boolean {
  if (reaction.emoji.id && badge.matchEmojiIds.includes(reaction.emoji.id)) return true;
  return Boolean(reaction.emoji.name && badge.matchEmojiNames.includes(reaction.emoji.name));
}

async function getLeaderRoleIds(settings: SettingsService, guildId: string): Promise<string[]> {
  const preferredRole = await settings.get(`${FWA_LEADER_ROLE_SETTING_KEY}:${guildId}`);
  if (preferredRole && /^\d+$/.test(preferredRole.trim())) {
    return [preferredRole.trim()];
  }
  const permissions = new CommandPermissionService(settings);
  const syncRoles = await permissions.getAllowedRoleIds("post:sync:time", guildId);
  if (syncRoles.length > 0) return syncRoles;
  return permissions.getAllowedRoleIds("post", guildId);
}

function buildModalCustomId(userId: string): string {
  return `${POST_SYNC_TIME_MODAL_PREFIX}:${userId}`;
}

function parseModalCustomId(
  customId: string
): { userId: string } | null {
  const parts = customId.split(":");
  if (parts.length !== 2 || parts[0] !== POST_SYNC_TIME_MODAL_PREFIX) {
    return null;
  }

  const [, userId] = parts;
  if (!userId) return null;
  return { userId };
}

function parseRoleId(input: string): string | null {
  const trimmed = input.trim();
  const mentionMatch = trimmed.match(/^<@&(\d+)>$/);
  if (mentionMatch?.[1]) return mentionMatch[1];
  if (/^\d+$/.test(trimmed)) return trimmed;
  return null;
}

function getEffectiveDefaults(timeZone: string): {
  date: string;
  time: string;
} {
  const plus12Hours = new Date(Date.now() + 12 * 60 * 60 * 1000);
  const defaultParts = getDateTimeInTimeZone(plus12Hours, timeZone);
  return {
    date: `${defaultParts.year}-${String(defaultParts.month).padStart(2, "0")}-${String(
      defaultParts.day
    ).padStart(2, "0")}`,
    time: `${String(defaultParts.hour).padStart(2, "0")}:${String(
      defaultParts.minute
    ).padStart(2, "0")}`,
  };
}

export function isPostModalCustomId(customId: string): boolean {
  return customId.startsWith(`${POST_SYNC_TIME_MODAL_PREFIX}:`);
}

export async function handlePostModalSubmit(
  interaction: ModalSubmitInteraction
): Promise<void> {
  const parsed = parseModalCustomId(interaction.customId);
  if (!parsed) return;

  if (parsed.userId !== interaction.user.id) {
    await interaction.reply({
      ephemeral: true,
      content: "Only the user who opened this modal can submit it.",
    });
    return;
  }

  if (!interaction.inGuild()) {
    await interaction.reply({
      ephemeral: true,
      content: "This command can only be used in a server.",
    });
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  const settings = new SettingsService();

  const dateInput = interaction.fields.getTextInputValue(DATE_INPUT_ID).trim();
  const timeInput = interaction.fields.getTextInputValue(TIME_INPUT_ID).trim();
  const timezoneRawInput = interaction.fields.getTextInputValue(TIMEZONE_INPUT_ID);
  const timezoneInput = normalizeSyncTimeZone(timezoneRawInput);
  const roleInput = interaction.fields.getTextInputValue(ROLE_INPUT_ID).trim();
  const permissionService = new CommandPermissionService(settings);
  const defaultLeaderRoleId = await permissionService.getFwaLeaderRoleId(interaction.guildId);

  if (!timezoneInput) {
    await interaction.editReply(
      `Invalid timezone. Use a valid IANA timezone like America/New_York, or a supported US alias like EST, EDT, PST, or PDT.\nReference: ${IANA_TIMEZONE_HELP_URL}`
    );
    return;
  }

  const date = parseDate(dateInput);
  if (!date) {
    await interaction.editReply(
      "Invalid date. Use YYYY-MM-DD, for example 2026-02-22."
    );
    return;
  }

  const time = parseTime(timeInput);
  if (!time) {
    await interaction.editReply(
      "Invalid time. Use 24-hour HH:mm, for example 20:30."
    );
    return;
  }

  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      ephemeral: true,
      content: "This command can only be used in a server.",
    });
    return;
  }

  const roleId = parseRoleId(roleInput) ?? defaultLeaderRoleId;
  if (!roleId) {
    await interaction.editReply(
      "Invalid role. Provide a role mention/ID, or set `/fwa leader-role` first."
    );
    return;
  }

  const role = await guild.roles.fetch(roleId).catch(() => null);
  if (!role) {
    await interaction.editReply("Role not found in this server. Use a valid server role mention or role ID.");
    return;
  }

  await settings.set(userTimeZoneKey(interaction.user.id), timezoneInput);
  await settings.set(guildSyncRoleKey(interaction.guildId), role.id);

  const epochSeconds = toEpochSeconds(
    date.year,
    date.month,
    date.day,
    time.hour,
    time.minute,
    timezoneInput
  );

  const invocationChannel = interaction.channel as SyncTimePostChannelLike | null;
  const { channel, fallbackNotice: configuredChannelFallbackNotice } =
    await resolveSyncTimePostDestination({
      guild,
      guildId: interaction.guildId,
      invocationChannel,
      settings,
    });

  if (!isSupportedSyncTimePostChannel(channel)) {
    await interaction.editReply("This command can only post to text channels.");
    return;
  }

  if (typeof channel.permissionsFor !== "function") {
    await interaction.editReply("This command can only post in guild text channels.");
    return;
  }

  const reusableAnnouncement = await resolveReusableSameEpochSyncAnnouncement({
    guild,
    epochSeconds,
  });
  const scheduleChannel = reusableAnnouncement?.channel ?? channel;
  if (!reusableAnnouncement) {
    try {
      const pinned = await channel.messages.fetchPinned();
      const duplicatePinned = [...pinned.values()].find((msg) => {
        if (!msg.author.bot) return false;
        if (!isBotSyncTimeMessage(msg.content)) return false;
        const msgEpoch = extractSyncEpochSeconds(msg.content);
        return msgEpoch === epochSeconds;
      });
      if (duplicatePinned) {
        const existingLink = `https://discord.com/channels/${guild.id}/${duplicatePinned.channelId}/${duplicatePinned.id}`;
        await interaction.editReply(
          `A sync time post for <t:${epochSeconds}:F> is already pinned: ${existingLink}`
        );
        return;
      }
    } catch (err) {
      console.error(
        `[post sync time] duplicate-check pinned fetch failed guild=${interaction.guildId} invocation_channel=${interaction.channelId} destination_channel=${channel.id} user=${interaction.user.id} error=${formatError(
          err
        )}`
      );
    }
  }

  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) {
    await interaction.editReply(
      reusableAnnouncement
        ? "Could not verify bot permissions in the reused sync announcement channel."
        : "Could not verify bot permissions in this channel.",
    );
    return;
  }

  const permissions = scheduleChannel.permissionsFor(me);
  if (!permissions?.has(PermissionFlagsBits.SendMessages)) {
    await interaction.editReply(
      reusableAnnouncement
        ? "Could not post the readiness dashboard in the reused sync announcement channel: bot is missing `Send Messages` there."
        : "Could not post sync time: bot is missing `Send Messages` in this channel."
    );
    return;
  }

  const canMentionEveryone = permissions?.has(PermissionFlagsBits.MentionEveryone) ?? false;
  const mentionWillNotify = role.mentionable || canMentionEveryone;
  const scheduledSyncTime = new Date(epochSeconds * 1000);
  if (scheduledSyncTime.getTime() <= Date.now()) {
    await interaction.editReply("The sync time must be in the future.");
    return;
  }

  let announcementResult:
    | Awaited<ReturnType<typeof syncTimePostPublisherService.publishImmediateSyncTimePost>>
    | null = null;
  let announcementLink = reusableAnnouncement?.link ?? "";
  const announcementReused = Boolean(reusableAnnouncement);
  if (!reusableAnnouncement) {
    try {
      announcementResult = await syncTimePostPublisherService.publishImmediateSyncTimePost({
        guild,
        channel,
        role,
        syncTime: scheduledSyncTime,
        createdByUserId: interaction.user.id,
        settings,
        clientUserId: interaction.client.user?.id ?? null,
        now: new Date(),
      });
    } catch (err) {
      console.error(
        `[sync-time-announcement] command_failed guild_id=${interaction.guildId} channel_id=${channel.id} role_id=${role.id} user_id=${interaction.user.id} error=${formatError(err)}`,
      );
      await interaction.editReply(
        "Could not post the sync-time announcement. Check the logs and try again.",
      );
      return;
    }

    if (announcementResult.status !== "success") {
      await interaction.editReply(
        `Sync announcement tracking failed.\n${
          announcementResult.partialFailureMessage ??
          "Please check the logs and try again."
        }`,
      );
      return;
    }

    announcementLink = announcementResult.messageLink;
  }

  const retainedSchedule = await retainSyncSchedule({
    guild,
    channel: scheduleChannel,
    createdByUserId: interaction.user.id,
    roleId: role.id,
    syncTime: scheduledSyncTime,
    timezone: timezoneInput,
  });

  const announcementLabel = announcementReused
    ? "Sync announcement already exists and was reused."
    : `Sync announcement posted now: ${announcementLink}`;
  const announcementLinkLine = announcementReused
    ? `Announcement message: ${announcementLink}`
    : null;
  const scheduleLine = retainedSchedule
    ? "Sync time saved. Readiness and claims stay on the Battle Day dashboard."
    : "The announcement is live, but the schedule could not be saved. Try again to retain it without reposting.";

  const notices: string[] = [];
  if (!mentionWillNotify) {
    notices.push(
      `Role mention may not notify members because \`${role.name}\` is not mentionable and the bot lacks \`Mention Everyone\`.`,
    );
  }
  if (configuredChannelFallbackNotice) {
    notices.push(configuredChannelFallbackNotice);
  }
  if (announcementResult && !announcementResult.unavailableReactionSucceeded) {
    notices.push("The unavailable / \u{1F4A4} reaction failed.");
  }
  if (announcementResult && !announcementResult.pinSucceeded) {
    notices.push("Pinning the sync announcement failed.");
  }
  if (announcementResult && !announcementResult.activeSettingsPointerSucceeded) {
    notices.push(
      "The compatibility active sync pointer could not be saved, but the tracked announcement itself succeeded.",
    );
  }
  const noticeBlock =
    notices.length > 0 ? `\n${notices.map((n) => `- ${n}`).join("\n")}` : "";
  const destinationLine =
    !reusableAnnouncement && channel.id !== interaction.channelId
      ? `\nWill post in <#${channel.id}>.`
      : "";

  await interaction.editReply(
    `${announcementLabel}${announcementLinkLine ? `\n${announcementLinkLine}` : ""}\n${scheduleLine}${destinationLine}${noticeBlock}`,
  );
}

async function handleSyncRetrospectiveSubcommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ ephemeral: true, content: "This command can only be used in a server." });
    return;
  }
  const requestedSyncNumber = interaction.options.getInteger("sync-number", false);
  const visibility = interaction.options.getString("visibility", false) ?? "private";
  const isPublic = visibility === "public";
  await interaction.deferReply({ ephemeral: !isPublic });

  if (
    requestedSyncNumber !== null &&
    (!Number.isInteger(requestedSyncNumber) || requestedSyncNumber <= 0)
  ) {
    await interaction.editReply("`sync-number` must be a positive integer.");
    return;
  }

  const service = new SyncRetrospectiveService();
  const syncNumber = requestedSyncNumber ?? await service.getLatestAvailableSyncNumber({
    guildId,
  });
  if (syncNumber === null) {
    await interaction.editReply("No sync retrospective data is available yet.");
    return;
  }

  const result = await service.getBySyncNumber({
    guildId,
    syncNumber,
  });
  if (!hasSyncRetrospectiveData(result)) {
    await interaction.editReply(
      requestedSyncNumber !== null
        ? `No retrospective data was found for Sync #${requestedSyncNumber}.`
        : "No sync retrospective data is available yet.",
    );
    return;
  }

  await interaction.editReply({
    embeds: buildSyncRetrospectiveEmbeds(result),
    components: buildSyncRetrospectiveComponents(result),
  });
}

export const Post: Command = {
  name: "sync",
  description: "Sync posting and status commands",
  options: [
    {
      name: "readiness",
      description: "Post the FWA readiness dashboard",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "refresh",
          description: "Force-refresh tracked clan ACTUAL member data before posting",
          type: ApplicationCommandOptionType.Boolean,
          required: false,
        },
        {
          name: "visibility",
          description: "Choose whether the readiness post is private or public",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "private", value: "private" },
            { name: "public", value: "public" },
          ],
        },
      ],
    },
    {
      name: "retrospective",
      description: "Show the persisted alliance retrospective for a sync",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        {
          name: "sync-number",
          description: "Positive sync number (defaults to the latest available)",
          type: ApplicationCommandOptionType.Integer,
          required: false,
          minValue: 1,
        },
        {
          name: "visibility",
          description: "Choose whether the retrospective is private or public",
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: "private", value: "private" },
            { name: "public", value: "public" },
          ],
        },
      ],
    },
    {
      name: "time",
      description: "Sync time related commands",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "post",
          description: "Post the sync announcement now and save the sync time",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "role",
              description: "Role to ping",
              type: ApplicationCommandOptionType.Role,
              required: false,
            },
            {
              name: "timezone",
              description: "IANA timezone to prefill the modal",
              type: ApplicationCommandOptionType.String,
              required: false,
              autocomplete: true,
            },
          ],
        },
      ],
    },
    {
      name: "post",
      description: "Sync post related commands",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "status",
          description: "Show claimed/unclaimed clan badges for a sync-time post",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "message-id",
              description:
                "Sync-time message ID (optional; defaults to active sync post)",
              type: ApplicationCommandOptionType.String,
              required: false,
            },
          ],
        },
      ],
    },
    {
      name: "spin",
      description: "Sync spin status commands",
      type: ApplicationCommandOptionType.SubcommandGroup,
      options: [
        {
          name: "status",
          description: "Show the tracked sync spin status",
          type: ApplicationCommandOptionType.Subcommand,
          options: [
            {
              name: "message-id",
              description:
                "Sync-time message ID (optional; defaults to active sync post)",
              type: ApplicationCommandOptionType.String,
              required: false,
            },
          ],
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

    const subcommandGroup = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(true);
    if (!subcommandGroup && subcommand === "readiness") {
      await handleSyncReadinessSubcommand(interaction);
      return;
    }

    if (!subcommandGroup && subcommand === "retrospective") {
      await handleSyncRetrospectiveSubcommand(interaction);
      return;
    }

    if (!subcommandGroup) {
      await safeReply(interaction, {
        ephemeral: true,
        content: "Unknown subcommand.",
      });
      return;
    }

    if (subcommandGroup === "post" && subcommand === "status") {
      await handleSyncClaimStatusSubcommand(interaction);
      return;
    }

    if (subcommandGroup === "spin" && subcommand === "status") {
      await handleSyncSpinStatusSubcommand(interaction);
      return;
    }

    if (!(subcommandGroup === "time" && subcommand === "post")) {
      await safeReply(interaction, {
        ephemeral: true,
        content: "Unknown subcommand.",
      });
      return;
    }

    const settings = new SettingsService();
    const role = interaction.options.getRole("role", false);
    const timezoneSeedRaw = interaction.options.getString("timezone", false)?.trim() ?? null;

    const rememberedTimeZoneRaw = await settings.get(userTimeZoneKey(interaction.user.id));
    const rememberedTimeZone = normalizeSyncTimeZone(rememberedTimeZoneRaw);
    if (
      rememberedTimeZone &&
      rememberedTimeZoneRaw?.trim() &&
      rememberedTimeZoneRaw.trim() !== rememberedTimeZone
    ) {
      await settings.set(userTimeZoneKey(interaction.user.id), rememberedTimeZone);
    }
    const rememberedRoleId = await settings.get(guildSyncRoleKey(interaction.guildId));
    const defaultLeaderRoleId =
      (await settings.get(`${FWA_LEADER_ROLE_SETTING_KEY}:${interaction.guildId}`)) ?? "";
    const providedTimeZone = normalizeSyncTimeZone(timezoneSeedRaw);
    const initialTimeZone = providedTimeZone ?? rememberedTimeZone ?? "UTC";
    const defaults = getEffectiveDefaults(initialTimeZone);
    const initialRoleId = role?.id ?? rememberedRoleId ?? defaultLeaderRoleId ?? "";

    const modal = new ModalBuilder()
      .setCustomId(buildModalCustomId(interaction.user.id))
      .setTitle("Schedule Sync Time");

    const dateInput = new TextInputBuilder()
      .setCustomId(DATE_INPUT_ID)
      .setLabel("Date (YYYY-MM-DD)")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(defaults.date);
    const timeInput = new TextInputBuilder()
      .setCustomId(TIME_INPUT_ID)
      .setLabel("Time (24h HH:mm)")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(defaults.time);
    const timeZoneInput = new TextInputBuilder()
      .setCustomId(TIMEZONE_INPUT_ID)
      .setLabel("Timezone (IANA or US alias)")
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(initialTimeZone);
    const roleInput = new TextInputBuilder()
      .setCustomId(ROLE_INPUT_ID)
      .setLabel("Role (mention or ID)")
      .setStyle(TextInputStyle.Short)
      .setRequired(false);

    if (initialRoleId) {
      roleInput.setValue(`<@&${initialRoleId}>`);
    }

    modal.addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(dateInput),
      new ActionRowBuilder<TextInputBuilder>().addComponents(timeInput),
      new ActionRowBuilder<TextInputBuilder>().addComponents(timeZoneInput),
      new ActionRowBuilder<TextInputBuilder>().addComponents(roleInput)
    );

    await interaction.showModal(modal);
  },
  autocomplete: async (interaction: AutocompleteInteraction) => {
    const subcommandGroup = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(false);
    const focused = interaction.options.getFocused(true);

    if (!(subcommandGroup === "time" && subcommand === "post" && focused.name === "timezone")) {
      await interaction.respond([]);
      return;
    }

    await interaction.respond(autocompleteSyncTimeZones(String(focused.value ?? "")));
  },
};

