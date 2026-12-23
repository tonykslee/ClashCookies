import { AnyThreadChannel, ChannelFlags, ChannelType, Client, DiscordAPIError, PermissionFlagsBits } from "discord.js";
import { BaseContestResultsGateway, ResultsNotSentError } from "./BaseContestResultsService";
import { MAX_LAYOUT_ATTACHMENT_BYTES } from "./LayoutPostPublicationService";
import type {
  BaseContestGateway,
  ContestImage,
  ContestThreadRef,
  ContestThreadRender,
} from "./BaseContestService";

const REQUIRED_FORUM_PERMISSIONS: Array<[bigint, string]> = [
  [PermissionFlagsBits.ViewChannel, "View Channel"],
  [PermissionFlagsBits.SendMessages, "Send Messages"],
  [PermissionFlagsBits.SendMessagesInThreads, "Send Messages in Posts"],
  [PermissionFlagsBits.AttachFiles, "Attach Files"],
  [PermissionFlagsBits.ReadMessageHistory, "Read Message History"],
];

/** Archived listing pages (100 each) searched before recovery declines to guess. */
export const MAX_ARCHIVED_PAGES = 10;

const NO_MENTIONS = { parse: [] as never[] };

/** Purpose: implement the contest's forum operations with discord.js; the screenshot becomes a bot-owned attachment. */
export function createDiscordBaseContestGateway(client: Client): BaseContestGateway {
  async function fetchForum(guildId: string, forumChannelId: string) {
    const channel = await client.channels.fetch(forumChannelId).catch(() => null);
    if (!channel || channel.type !== ChannelType.GuildForum || channel.guildId !== guildId) return null;
    return channel;
  }

  return {
    async checkForum(guildId, forumChannelId) {
      const forum = await fetchForum(guildId, forumChannelId);
      if (!forum) return "The configured contest forum is missing or is not a forum channel in this server.";
      const me = forum.guild.members.me ?? (await forum.guild.members.fetchMe().catch(() => null));
      const permissions = me ? forum.permissionsFor(me) : null;
      if (!permissions) return "The bot's permissions in the contest forum could not be read.";
      const missing = REQUIRED_FORUM_PERMISSIONS.filter(([flag]) => !permissions.has(flag)).map(([, label]) => label);
      if (missing.length) return `The bot needs these permissions in the contest forum: ${missing.join(", ")}.`;
      // Entries are posted without a tag, so Discord would refuse every one of them.
      return forum.flags.has(ChannelFlags.RequireTag)
        ? "The contest forum has \"Require people to select tags when posting\" enabled. Edit the forum and turn it off."
        : null;
    },

    async checkEligibleRole(guildId, roleId) {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      const role = guild ? await guild.roles.fetch(roleId).catch(() => null) : null;
      return role && role.guild.id === guildId ? null : "That role does not belong to this server.";
    },

    async findEntryThread({ forumChannelId, sequence, entryId }) {
      const forum = await client.channels.fetch(forumChannelId);
      if (!forum || forum.type !== ChannelType.GuildForum) throw new Error("forum unavailable");
      const botId = client.user?.id;
      const matches = async (thread: AnyThreadChannel): Promise<ContestThreadRef | null> => {
        if (!thread.name.startsWith(`#${sequence} `)) return null;
        const starter = await thread.fetchStarterMessage().catch(() => null);
        return starter && starter.author.id === botId && starter.content.includes(`Entry ID: ${entryId}`)
          ? { threadId: thread.id, starterMessageId: starter.id }
          : null;
      };
      const active = await forum.threads.fetchActive();
      for (const thread of active.threads.values()) {
        const found = await matches(thread);
        if (found) return found;
      }
      // A thread auto-archives after inactivity, so an earlier attempt's thread may already be archived. The
      // search is bounded; an incomplete search throws so the caller never creates a possible duplicate.
      let before: string | undefined;
      for (let page = 0; page < MAX_ARCHIVED_PAGES; page += 1) {
        const archived = await forum.threads.fetchArchived({ type: "public", limit: 100, ...(before ? { before } : {}) });
        for (const thread of archived.threads.values()) {
          const found = await matches(thread);
          if (found) return found;
        }
        if (!archived.hasMore || archived.threads.size === 0) return null;
        before = [...archived.threads.values()].at(-1)!.id;
      }
      throw new Error("archived thread search incomplete");
    },

    async createEntryThread({ forumChannelId, render, image }) {
      const forum = await client.channels.fetch(forumChannelId);
      if (!forum || forum.type !== ChannelType.GuildForum) throw new Error("forum unavailable");
      const thread = await forum.threads.create({
        name: render.name,
        message: {
          content: render.content,
          files: [{ attachment: image.data, name: image.filename }],
          allowedMentions: NO_MENTIONS,
        },
        reason: "Base-building contest entry",
      });
      const starter = await thread.fetchStarterMessage().catch(() => null);
      return { threadId: thread.id, starterMessageId: starter?.id ?? thread.id };
    },

    async updateEntryThread({ ref, render, image }: { ref: ContestThreadRef; render: ContestThreadRender; image?: ContestImage }) {
      const thread = await client.channels.fetch(ref.threadId);
      if (!thread || !thread.isThread()) throw new Error("thread unavailable");
      if (thread.archived) await thread.setArchived(false, "Base-building contest entry edited");
      if (thread.name !== render.name) await thread.setName(render.name, "Base-building contest entry edited");
      const starter = await thread.messages.fetch(ref.starterMessageId);
      await starter.edit({
        content: render.content,
        allowedMentions: NO_MENTIONS,
        ...(image ? { attachments: [], files: [{ attachment: image.data, name: image.filename }] } : {}),
      });
    },

    async deleteThread(threadId) {
      const thread = await client.channels.fetch(threadId);
      if (thread?.isThread()) await thread.delete("Duplicate base-building contest thread");
    },
  };
}

/** Pages (100 messages each) searched for an unconfirmed results post before declining to guess. */
export const MAX_RESULT_SEARCH_PAGES = 10;
const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** Allow for clock difference between this host and Discord when searching. */
const SEARCH_SKEW_MS = 5 * 60_000;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const RESULT_PERMISSIONS: Array<[bigint, string]> = [
  [PermissionFlagsBits.ViewChannel, "View Channel"],
  [PermissionFlagsBits.SendMessages, "Send Messages"],
  [PermissionFlagsBits.ReadMessageHistory, "Read Message History"],
];
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

const isUnknown = (error: unknown, ...codes: number[]): boolean =>
  error instanceof DiscordAPIError && codes.includes(Number(error.code));

type FetchBytes = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }>;

/** Purpose: implement the results message and screenshot reads with discord.js. */
export function createDiscordBaseContestResultsGateway(
  client: Client,
  fetchBytes: FetchBytes = (globalThis as unknown as { fetch: FetchBytes }).fetch,
): BaseContestResultsGateway {
  async function fetchTextChannel(channelId: string) {
    const channel = await client.channels.fetch(channelId);
    if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) return null;
    return channel;
  }

  return {
    async checkResultsChannel(guildId, channelId) {
      const channel = await fetchTextChannel(channelId).catch(() => null);
      if (!channel || channel.guildId !== guildId) {
        return "The results channel is missing or is not a text or announcement channel in this server.";
      }
      const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe().catch(() => null));
      const permissions = me ? channel.permissionsFor(me) : null;
      if (!permissions) return "The bot's permissions in the results channel could not be read.";
      const missing = RESULT_PERMISSIONS.filter(([flag]) => !permissions.has(flag)).map(([, label]) => label);
      return missing.length ? `The bot needs these permissions in the results channel: ${missing.join(", ")}.` : null;
    },

    async sendResults({ channelId, content, nonce }) {
      const channel = await fetchTextChannel(channelId).catch(() => null);
      if (!channel) throw new ResultsNotSentError("results channel unavailable");
      try {
        const message = await channel.send({ content, allowedMentions: NO_MENTIONS, nonce, enforceNonce: true });
        return { messageId: message.id };
      } catch (error) {
        // A client error is Discord refusing the request; anything else may still have been delivered.
        if (error instanceof DiscordAPIError && error.status >= 400 && error.status < 500 && error.status !== 429) {
          throw new ResultsNotSentError(error.message);
        }
        throw error;
      }
    },

    async findResults({ channelId, content, since }) {
      let channel;
      try {
        channel = await fetchTextChannel(channelId);
      } catch (error) {
        if (isUnknown(error, UNKNOWN_CHANNEL)) return null;
        throw error;
      }
      if (!channel) throw new Error("results channel unavailable");
      // Without history access Discord answers with an empty list, which must never read as "not posted".
      const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
      const access = channel.permissionsFor(me);
      if (!access?.has(PermissionFlagsBits.ViewChannel) || !access.has(PermissionFlagsBits.ReadMessageHistory)) {
        throw new Error("results channel history is not readable");
      }
      let after = String(BigInt(Math.max(0, since.getTime() - SEARCH_SKEW_MS - DISCORD_EPOCH_MS)) << BigInt(22));
      for (let page = 0; page < MAX_RESULT_SEARCH_PAGES; page += 1) {
        const messages = await channel.messages.fetch({ after, limit: 100, cache: false });
        for (const message of messages.values()) {
          if (message.author.id === client.user?.id && message.content === content) return { messageId: message.id };
          if (BigInt(message.id) > BigInt(after)) after = message.id;
        }
        if (messages.size < 100) return null;
      }
      throw new Error("results search incomplete");
    },

    async verifyResults({ channelId, messageId, content }) {
      const channel = await fetchTextChannel(channelId);
      if (!channel) throw new Error("results channel unavailable");
      try {
        const message = await channel.messages.fetch({ message: messageId, force: true });
        return message.author.id === client.user?.id && message.content === content;
      } catch (error) {
        if (isUnknown(error, UNKNOWN_MESSAGE)) return false;
        throw error;
      }
    },

    async deleteResults({ channelId, messageId }) {
      const channel = await fetchTextChannel(channelId);
      await channel?.messages.delete(messageId);
    },

    async readScreenshot({ threadId, starterMessageId }) {
      let url: string;
      try {
        const thread = await client.channels.fetch(threadId);
        if (!thread || !thread.isThread()) return null;
        // Reading an archived thread does not require unarchiving it.
        const starter = await thread.messages.fetch({ message: starterMessageId, force: true });
        const attachment = starter.attachments.first();
        if (!attachment || attachment.size > MAX_LAYOUT_ATTACHMENT_BYTES) return null;
        url = attachment.url;
      } catch (error) {
        if (isUnknown(error, UNKNOWN_CHANNEL, UNKNOWN_MESSAGE)) return null;
        throw error;
      }
      const response = await fetchBytes(url, { signal: AbortSignal.timeout(SCREENSHOT_TIMEOUT_MS) });
      if (!response.ok) throw new Error("screenshot fetch failed");
      return Buffer.from(await response.arrayBuffer());
    },
  };
}
