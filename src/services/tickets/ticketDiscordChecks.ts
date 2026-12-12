/** Purpose: verify that configured Discord objects belong to the guild and are safe for the bot to use. */
import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type GuildMember,
  type Role,
  type TextChannel,
} from "discord.js";
import {
  emojiResolverService,
  isValidEmojiShortcodeName,
  normalizeEmojiLookupName,
  type EmojiResolverService,
} from "../emoji/EmojiResolverService";
import { TicketConfigError, validateEmoji } from "./ticketValidation";

type NamedPermission = readonly [bigint, string];

const POST_PERMISSIONS: readonly NamedPermission[] = [
  [PermissionFlagsBits.ViewChannel, "View Channel"],
  [PermissionFlagsBits.SendMessages, "Send Messages"],
  [PermissionFlagsBits.EmbedLinks, "Embed Links"],
  [PermissionFlagsBits.ReadMessageHistory, "Read Message History"],
];

const TRANSCRIPT_PERMISSIONS: readonly NamedPermission[] = [
  ...POST_PERMISSIONS,
  [PermissionFlagsBits.AttachFiles, "Attach Files"],
];

const CATEGORY_PERMISSIONS: readonly NamedPermission[] = [
  ...TRANSCRIPT_PERMISSIONS,
  [PermissionFlagsBits.ManageChannels, "Manage Channels"],
  [PermissionFlagsBits.ManageRoles, "Manage Roles"],
];

/** Server-wide permissions needed to create a channel whose overwrites grant or deny them. */
const PROVISIONING_PERMISSIONS: readonly NamedPermission[] = [
  ...CATEGORY_PERMISSIONS,
  [PermissionFlagsBits.CreatePublicThreads, "Create Public Threads"],
  [PermissionFlagsBits.CreatePrivateThreads, "Create Private Threads"],
  // Closing must be able to see private threads before it deletes a channel.
  [PermissionFlagsBits.ManageThreads, "Manage Threads"],
];

/** Purpose: resolve the bot's own guild member for permission checks. */
async function fetchBotMember(guild: Guild): Promise<GuildMember> {
  const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) throw new TicketConfigError("Could not verify the bot's permissions. Try again.");
  return me;
}

/** Purpose: fetch a channel and confirm it belongs to this guild. */
async function fetchGuildChannel(guild: Guild, channelId: string, label: string) {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || channel.guildId !== guild.id) {
    throw new TicketConfigError(`${label} was not found in this server, or the bot cannot see it.`);
  }
  return channel;
}

/** Purpose: report every missing bot permission in one actionable message. */
async function assertBotPermissions(
  guild: Guild,
  channel: TextChannel | CategoryChannel,
  required: readonly NamedPermission[],
  label: string,
): Promise<void> {
  const permissions = channel.permissionsFor(await fetchBotMember(guild));
  const missing = required.filter(([flag]) => !permissions?.has(flag)).map(([, name]) => name);
  if (missing.length > 0) {
    throw new TicketConfigError(`The bot is missing ${missing.join(", ")} in ${label}.`);
  }
}

/** Purpose: require a guild text channel the bot can post a panel into. */
export async function requirePanelChannel(guild: Guild, channelId: string): Promise<TextChannel> {
  const channel = await fetchGuildChannel(guild, channelId, "Panel channel");
  if (channel.type !== ChannelType.GuildText) {
    throw new TicketConfigError("Panel channel must be a server text channel.");
  }
  await assertBotPermissions(guild, channel, POST_PERMISSIONS, "the panel channel");
  return channel;
}

/** Purpose: load roles by id, rejecting foreign, deleted, managed and everyone roles. */
export async function requireGuildRoles(guild: Guild, roleIds: string[], label: string): Promise<Role[]> {
  const roles = await guild.roles.fetch();
  return roleIds.map((roleId) => {
    const role = roles.get(roleId);
    if (!role) throw new TicketConfigError(`${label} includes a role that does not exist in this server.`);
    if (role.id === guild.id) throw new TicketConfigError(`${label} cannot include @everyone.`);
    if (role.managed) {
      throw new TicketConfigError(`${label} cannot include the integration-managed role ${role.name}.`);
    }
    return role;
  });
}

/**
 * Purpose: require a transcript channel that only authorized staff, administrators and the bot can read.
 * Every role is checked on its own, which also covers members holding several roles: a combination can
 * only view a channel when at least one of its roles can.
 */
export async function requireRestrictedTranscriptChannel(
  guild: Guild,
  channelId: string,
  viewerRoleIds: string[],
): Promise<TextChannel> {
  const channel = await fetchGuildChannel(guild, channelId, "Transcript channel");
  if (channel.type !== ChannelType.GuildText) {
    throw new TicketConfigError("Transcript channel must be a server text channel.");
  }
  await requireGuildRoles(guild, viewerRoleIds, "Transcript staff roles");
  await assertBotPermissions(guild, channel, TRANSCRIPT_PERMISSIONS, "the transcript channel");

  const me = await fetchBotMember(guild);
  const roles = await guild.roles.fetch();
  const allowedRoleIds = new Set(viewerRoleIds);
  const exposed: string[] = [];
  for (const role of roles.values()) {
    if (allowedRoleIds.has(role.id)) continue;
    if (role.tags?.botId === me.id) continue;
    if (role.permissions.has(PermissionFlagsBits.Administrator)) continue;
    if (channel.permissionsFor(role).has(PermissionFlagsBits.ViewChannel)) {
      exposed.push(role.id === guild.id ? "@everyone" : `@${role.name}`);
    }
  }
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.type !== OverwriteType.Member || overwrite.id === me.id) continue;
    if (overwrite.allow.has(PermissionFlagsBits.ViewChannel)) exposed.push(`member ${overwrite.id}`);
  }
  if (exposed.length > 0) {
    const shown = exposed.slice(0, 10).join(", ");
    const more = exposed.length > 10 ? ` and ${exposed.length - 10} more` : "";
    throw new TicketConfigError(
      `Transcript channel is visible beyond the authorized staff roles: ${shown}${more}. Remove View Channel for them, or list those roles as transcript staff.`,
    );
  }
  return channel;
}

/** Purpose: verify a ticket type's category, roles and mention settings are usable by the bot. */
export async function requireTicketTypeTargets(
  guild: Guild,
  input: { categoryId: string; staffRoleIds: string[]; mentionRoleIds: string[]; mentionHere: boolean },
): Promise<void> {
  const category = await fetchGuildChannel(guild, input.categoryId, "Ticket category");
  if (category.type !== ChannelType.GuildCategory) {
    throw new TicketConfigError("Ticket category must be a channel category.");
  }
  await assertBotPermissions(guild, category, CATEGORY_PERMISSIONS, "the ticket category");
  await requireGuildRoles(guild, input.staffRoleIds, "Staff roles");
  const mentionRoles = await requireGuildRoles(guild, input.mentionRoleIds, "Mention roles");

  const needsMentionEveryone = input.mentionHere || mentionRoles.some((role) => !role.mentionable);
  if (!needsMentionEveryone) return;
  const permissions = category.permissionsFor(await fetchBotMember(guild));
  if (!permissions?.has(PermissionFlagsBits.MentionEveryone)) {
    throw new TicketConfigError(
      "The bot needs Mention @everyone, @here, and All Roles in the ticket category for these mention settings.",
    );
  }
}

/**
 * Purpose: re-read the bot's server-wide permissions before creating a ticket channel. Discord only
 * lets a bot grant permissions in channel overwrites that it holds itself.
 */
export async function requireTicketBotPermissions(
  guild: Guild,
  input: { mentionsEveryone: boolean },
): Promise<void> {
  const me = await guild.members.fetchMe({ force: true }).catch(() => null);
  if (!me) throw new TicketConfigError("Could not verify the bot's permissions. Try again.");
  const required: readonly NamedPermission[] = input.mentionsEveryone
    ? [...PROVISIONING_PERMISSIONS, [PermissionFlagsBits.MentionEveryone, "Mention @everyone, @here, and All Roles"]]
    : PROVISIONING_PERMISSIONS;
  const missing = required.filter(([flag]) => !me.permissions.has(flag)).map(([, name]) => name);
  if (missing.length > 0) {
    throw new TicketConfigError(`The bot is missing ${missing.join(", ")} in this server.`);
  }
}

export type TicketEmojiLookup = Pick<EmojiResolverService, "resolveByName" | "listApplicationEmojis">;

export type TicketEmojiAvailability =
  | { status: "usable"; token: string }
  | { status: "unavailable" }
  | { status: "lookup_failed" };

const CUSTOM_EMOJI_TOKEN = /^<a?:\w{2,32}:(\d{15,22})>$/;
const EMOJI_LOOKUP_FAILED =
  "Could not look up the bot's application emojis right now, so the emoji was not changed. Wait a moment and run the command again.";
export const PUBLISH_EMOJI_LOOKUP_FAILED =
  "Could not look up the bot's application emojis, so the panel was not published and nothing was changed. Wait a moment and run `/ticket panel publish` again.";

/** Purpose: one lazily read, memoized view of the bot's application emojis; null when the read failed. */
export type ApplicationEmojiInventory = () => Promise<Array<{ id: string; rendered: string }> | null>;

/** Purpose: read the shared resolver's inventory at most once per operation, remembering a failure too. */
export function createApplicationEmojiInventory(guild: Guild, resolver: TicketEmojiLookup): ApplicationEmojiInventory {
  let pending: Promise<Array<{ id: string; rendered: string }> | null> | null = null;
  return () => {
    pending ??= resolver.listApplicationEmojis(guild.client).catch(() => null);
    return pending;
  };
}

/**
 * Purpose: whether the bot can currently show this stored emoji. Unicode always can. A custom one must
 * be an available guild emoji the bot can see, or one of the bot's own application emojis (read through
 * the shared inventory). A failed inventory read is reported separately from an emoji that is gone, and
 * a usable result carries the canonical token to publish.
 */
export async function checkTicketEmoji(
  guild: Guild,
  emoji: string,
  inventory: ApplicationEmojiInventory,
): Promise<TicketEmojiAvailability> {
  const custom = CUSTOM_EMOJI_TOKEN.exec(emoji);
  if (!custom) return { status: "usable", token: emoji };
  const id = custom[1]!;
  const guildEmoji = guild.client.emojis?.cache.get(id);
  if (guildEmoji) {
    return guildEmoji.available !== false ? { status: "usable", token: emoji } : { status: "unavailable" };
  }
  const entries = await inventory();
  if (!entries) return { status: "lookup_failed" };
  const found = entries.find((entry) => entry.id === id);
  return found ? { status: "usable", token: found.rendered } : { status: "unavailable" };
}

/**
 * Purpose: turn administrator input into the canonical emoji to store: a Unicode emoji, a custom emoji
 * token, or an application emoji given by name or `:shortcode:`. Throws a specific error when the emoji
 * is invalid, unknown or unavailable, or when the lookup itself failed.
 */
export async function resolveTicketEmoji(
  guild: Guild,
  input: string | null | undefined,
  resolver: TicketEmojiLookup = emojiResolverService,
): Promise<string | null> {
  const text = String(input ?? "").trim();
  if (!text) return null;
  let direct: string | null = null;
  let invalid: unknown = null;
  try {
    direct = validateEmoji(text);
  } catch (error) {
    invalid = error;
  }
  if (direct !== null) {
    const checked = await checkTicketEmoji(guild, direct, createApplicationEmojiInventory(guild, resolver));
    if (checked.status === "usable") return checked.token;
    if (checked.status === "lookup_failed") throw new TicketConfigError(EMOJI_LOOKUP_FAILED);
    throw new TicketConfigError(
      "That custom emoji is not available to the bot. Use a Unicode emoji, an emoji from a server the bot is in, or one of the bot's application emojis by name (for example `a_cheer`).",
    );
  }
  const name = normalizeEmojiLookupName(text);
  if (!isValidEmojiShortcodeName(name)) throw invalid;
  let resolved;
  try {
    resolved = await resolver.resolveByName(guild.client, name);
  } catch {
    throw new TicketConfigError(EMOJI_LOOKUP_FAILED);
  }
  if (!resolved) {
    throw new TicketConfigError(
      `No bot application emoji named \`${name}\` exists. Check the name with \`/emoji list\`, or use a Unicode emoji or a full custom emoji.`,
    );
  }
  return resolved.rendered;
}
