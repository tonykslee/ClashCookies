import {
  ApplicationCommandOptionType,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  PermissionFlagsBits,
} from "discord.js";
import { Command } from "../Command";
import { CoCService } from "../services/CoCService";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import {
  BASE_CONTEST_DEFAULT_ENTRIES_PER_MEMBER,
  BASE_CONTEST_MAX_CONFIGURABLE_ENTRIES,
  BASE_CONTEST_MIN_TOWN_HALL,
  BaseContestError,
  BaseContestService,
  ContestImage,
  parseContestDeadline,
} from "../services/BaseContestService";
import { createDiscordBaseContestGateway } from "../services/BaseContestDiscordGateway";
import {
  MAX_LAYOUT_ATTACHMENT_BYTES,
  isLayoutAttachmentSizeSupported,
} from "../services/LayoutPostPublicationService";
import { validateImageAttachment } from "./Layout";

const FETCH_TIMEOUT_MS = 15_000;

type ContestFetch = (
  input: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }>;

export type BaseContestCommandDeps = {
  service?: Pick<BaseContestService, "configureEvent" | "resolveEvent" | "listEntries" | "submit" | "edit">;
  fetchImage?: (attachment: AttachmentLike) => Promise<ContestImage>;
};

type AttachmentLike = { url?: string | null; name?: string | null; contentType?: string | null; size?: number | null };

const CONTEST_OPTION = {
  name: "contest",
  description: "Contest name (optional when the server has one open contest)",
  type: ApplicationCommandOptionType.String,
  required: false,
} as const;

/** Purpose: identify real image bytes so a mislabelled file never becomes a durable entry image. */
export function sniffImageType(data: Buffer): string | null {
  if (data.length >= 8 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp" && /avi[fs]/.test(data.subarray(8, 12).toString("latin1"))) return "image/avif";
  return null;
}

const EXTENSION: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif",
};

/** Purpose: download one Discord attachment once, enforce size/type, and name it for re-upload. */
export async function downloadContestImage(attachment: AttachmentLike, fetchImpl: ContestFetch = (globalThis as unknown as { fetch: ContestFetch }).fetch): Promise<ContestImage> {
  const valid = validateImageAttachment(attachment);
  if (!valid) throw new BaseContestError("INVALID_LINK", "The `image` attachment must be an image file.");
  if (!isLayoutAttachmentSizeSupported(valid.size)) throw new BaseContestError("INVALID_LINK", "The `image` attachment is too large.");
  if (!/^https?:\/\//i.test(String(valid.url))) throw new BaseContestError("INVALID_LINK", "The image attachment URL is invalid.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(valid.url, { signal: controller.signal });
    if (!response.ok) throw new Error("fetch failed");
    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength > MAX_LAYOUT_ATTACHMENT_BYTES) throw new BaseContestError("INVALID_LINK", "The `image` attachment is too large.");
    const contentType = sniffImageType(data);
    if (!contentType) throw new BaseContestError("INVALID_LINK", "The `image` attachment is not a supported image.");
    return { data, filename: `entry-${Date.now().toString(36)}${EXTENSION[contentType]}`, contentType };
  } catch (error) {
    if (error instanceof BaseContestError) throw error;
    throw new BaseContestError("DISCORD_FAILED", "The image attachment could not be fetched. Try again.");
  } finally {
    clearTimeout(timer);
  }
}

async function replyPrivate(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  const payload = { content, ephemeral: true, allowedMentions: { parse: [] as never[] } };
  if (interaction.deferred || interaction.replied) await interaction.editReply({ content, allowedMentions: payload.allowedMentions });
  else await interaction.reply(payload);
}

/** Purpose: read the caller's roles for this interaction's guild; never trusts option input. */
export function memberRoleIds(interaction: ChatInputCommandInteraction): string[] {
  const roles = (interaction.member as { roles?: unknown } | null)?.roles;
  if (Array.isArray(roles)) return roles.map(String);
  const cache = (roles as { cache?: { keys: () => Iterable<string> } } | undefined)?.cache;
  return cache ? [...cache.keys()] : [];
}

function discordTime(date: Date): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:F>`;
}

/** Purpose: route /base-contest subcommands; every reply is private. */
export async function runBaseContestCommand(
  interaction: ChatInputCommandInteraction,
  deps: BaseContestCommandDeps = {},
): Promise<void> {
  if (!interaction.guildId) {
    await replyPrivate(interaction, "Base contests are only available in a server.");
    return;
  }
  // Operator-controlled rollout: no wildcard, and no administrator bypass.
  const testGuildId = process.env.BASE_CONTEST_TEST_GUILD_ID?.trim();
  if (!testGuildId || !/^[1-9]\d{16,19}$/.test(testGuildId) || interaction.guildId !== testGuildId) {
    await replyPrivate(interaction, "Base contests are not enabled in this server.");
    return;
  }
  const sub = interaction.options.getSubcommand(true);
  // Administrator is required for setup before anything else is read or written.
  if (sub === "setup" && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await replyPrivate(interaction, "Only administrators can configure a base contest.");
    return;
  }
  await interaction.deferReply({ ephemeral: true });
  const service = deps.service ?? new BaseContestService({
    prisma,
    gateway: createDiscordBaseContestGateway(interaction.client),
  });
  const contest = interaction.options.getString("contest", false);
  try {
    if (sub === "setup") {
      const forum = interaction.options.getChannel("forum", true);
      const deadline = parseContestDeadline(interaction.options.getString("deadline", true));
      const role = interaction.options.getRole("eligible-role", false);
      const { event, created } = await service.configureEvent({
        maxEntriesPerMember: interaction.options.getInteger("max-entries", false),
        eligibleRoleId: role?.id ?? null,
        guildId: interaction.guildId,
        name: interaction.options.getString("name", true),
        forumChannelId: forum.id,
        deadline,
        actorUserId: interaction.user.id,
      });
      await replyPrivate(
        interaction,
        `${created ? "Created" : "Updated"} **${event.name}**: forum <#${event.forumChannelId}>, up to ${event.maxEntriesPerMember} per member, ${event.eligibleRoleId ? `eligible role <@&${event.eligibleRoleId}>` : "all members eligible"}, submissions and edits lock ${discordTime(event.submissionDeadline)}.`,
      );
      return;
    }
    if (sub === "mine") {
      const event = await service.resolveEvent(interaction.guildId, contest);
      const entries = await service.listEntries(event.id, interaction.user.id);
      const open = Date.now() < event.submissionDeadline.getTime();
      const lines = entries.map((e) =>
        `#${e.sequence} TH${e.townHall} ${e.title} - ${e.status === "PUBLISHED" && e.threadId ? `<#${e.threadId}>` : "not posted yet (submit it again to finish)"}${e.syncedVersion < e.version ? " (thread update pending)" : ""}`);
      await replyPrivate(
        interaction,
        `**${event.name}** - ${open ? `open until ${discordTime(event.submissionDeadline)}` : `locked since ${discordTime(event.submissionDeadline)}`}\n` +
          (lines.length ? lines.join("\n") : "You have no entries.") +
          `\n(${entries.length}/${event.maxEntriesPerMember} entries)`,
      );
      return;
    }
    const attachment = interaction.options.getAttachment("image", sub === "submit");
    const fetchImage = deps.fetchImage ?? ((a: AttachmentLike) => downloadContestImage(a));
    const image = attachment ? await fetchImage(attachment) : null;
    if (sub === "submit") {
      const result = await service.submit({
        guildId: interaction.guildId,
        contestName: contest,
        ownerUserId: interaction.user.id,
        memberRoleIds: memberRoleIds(interaction),
        title: interaction.options.getString("title", true),
        layoutLink: interaction.options.getString("link", true),
        image: image!,
      });
      const where = result.entry.threadId ? `<#${result.entry.threadId}>` : "the contest forum";
      const verb = result.outcome === "existing" ? "Already entered" : "Entered";
      await replyPrivate(
        interaction,
        `${verb} as entry #${result.entry.sequence} in ${where}. You can edit it until ${discordTime(result.event.submissionDeadline)}.`,
      );
      return;
    }
    if (sub === "edit") {
      const result = await service.edit({
        guildId: interaction.guildId,
        contestName: contest,
        ownerUserId: interaction.user.id,
        memberRoleIds: memberRoleIds(interaction),
        sequence: interaction.options.getInteger("entry", true),
        title: interaction.options.getString("title", false),
        layoutLink: interaction.options.getString("link", false),
        image,
      });
      await replyPrivate(
        interaction,
        `${result.resynced ? "Re-synced" : "Updated"} entry #${result.entry.sequence}${result.entry.threadId ? ` in <#${result.entry.threadId}>` : ""}.`,
      );
      return;
    }
    await replyPrivate(interaction, "Unknown subcommand.");
  } catch (error) {
    if (error instanceof BaseContestError) {
      await replyPrivate(interaction, error.message);
      return;
    }
    console.error(`[base-contest] event=command_failed sub=${sub} guild_id=${interaction.guildId} error=${formatError(error)}`);
    await replyPrivate(interaction, "Failed to process `/base-contest`. Please try again shortly.");
  }
}

export const BaseContest: Command = {
  name: "base-contest",
  description: "FWA base-building contest submissions",
  options: [
    {
      name: "setup",
      description: "Create or update a contest (administrators)",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "name", description: "Contest name", type: ApplicationCommandOptionType.String, required: true },
        { name: "forum", description: "Forum channel for entries", type: ApplicationCommandOptionType.Channel, required: true, channel_types: [ChannelType.GuildForum] },
        { name: "deadline", description: "ISO time with offset (2027-01-31T23:59:00Z) or Discord timestamp <t:...>", type: ApplicationCommandOptionType.String, required: true },
        { name: "max-entries", description: `Entries per member (default ${BASE_CONTEST_DEFAULT_ENTRIES_PER_MEMBER})`, type: ApplicationCommandOptionType.Integer, required: false, min_value: 1, max_value: BASE_CONTEST_MAX_CONFIGURABLE_ENTRIES },
        { name: "eligible-role", description: "Only members with this role may enter (default: everyone)", type: ApplicationCommandOptionType.Role, required: false },
      ],
    },
    {
      name: "submit",
      description: `Enter an original TH${BASE_CONTEST_MIN_TOWN_HALL}+ base (per-member cap set by the organizer)`,
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "title", description: "Entry title", type: ApplicationCommandOptionType.String, required: true },
        { name: "link", description: "Clash layout link", type: ApplicationCommandOptionType.String, required: true },
        { name: "image", description: "Screenshot of the base", type: ApplicationCommandOptionType.Attachment, required: true },
        CONTEST_OPTION,
      ],
    },
    {
      name: "edit",
      description: "Edit your entry until the deadline",
      type: ApplicationCommandOptionType.Subcommand,
      options: [
        { name: "entry", description: "Entry number", type: ApplicationCommandOptionType.Integer, required: true, min_value: 1 },
        { name: "title", description: "New title", type: ApplicationCommandOptionType.String, required: false },
        { name: "link", description: "New Clash layout link", type: ApplicationCommandOptionType.String, required: false },
        { name: "image", description: "New screenshot", type: ApplicationCommandOptionType.Attachment, required: false },
        CONTEST_OPTION,
      ],
    },
    {
      name: "mine",
      description: "List your entries",
      type: ApplicationCommandOptionType.Subcommand,
      options: [CONTEST_OPTION],
    },
  ],
  suppressVisibilityOption: true,
  run: async (_client: Client, interaction: ChatInputCommandInteraction, _cocService: CoCService) =>
    runBaseContestCommand(interaction),
};
