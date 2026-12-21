import { AnyThreadChannel, ChannelType, Client, PermissionFlagsBits } from "discord.js";
import type {
  BaseContestGateway,
  ContestImage,
  ContestThreadRef,
  ContestThreadRender,
} from "./BaseContestService";

const REQUIRED_FORUM_PERMISSIONS: Array<[bigint, string]> = [
  [PermissionFlagsBits.ViewChannel, "View Channel"],
  [PermissionFlagsBits.SendMessages, "Send Messages"],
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
      return missing.length ? `The bot needs these permissions in the contest forum: ${missing.join(", ")}.` : null;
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
