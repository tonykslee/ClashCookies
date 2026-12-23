/**
 * A synthetic Discord for the base contest lifecycle: one forum, one results channel and the interactions members
 * send. It stands in only for Discord itself; commands, services, gateways and the listener stay real. Every id is
 * made up and nothing here opens a connection.
 */
import {
  ChannelFlags,
  ChannelFlagsBitField,
  ChannelType,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";

export const GUILD = "123456789012345678";
export const PRIMARY_GUILD = "999999999999999999";
export const FORUM = "222222222222222222";
export const RESULTS_CHANNEL = "333333333333333333";
export const ENTRANT_ROLE = "555555555555555555";
export const VOTER_ROLE = "666666666666666666";
export const JUDGE_ROLE = "777777777777777777";
const BOT = "111111111111111111";
const DISCORD_EPOCH_MS = 1_420_070_400_000;

export type Member = { name: string; id: string; admin?: boolean; roles: string[] };
export type Listener = (interaction: unknown) => Promise<void>;
export type CommandOption = { name: string; required?: boolean; options?: CommandOption[] };

export function createFakeContestDiscord() {
  let snowflake = 700_000_000_000_000_000n;
  const nextId = () => String(++snowflake);
  const listeners = new Map<string, Listener>();
  const files = new Map<string, Buffer>();
  const threads = new Map<string, any>();
  const messages: Array<{ id: string; content: string; author: { id: string }; allowedMentions: unknown }> = [];
  const forumFlags = new ChannelFlagsBitField();
  const botPermissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.SendMessagesInThreads,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.ReadMessageHistory,
  ]);
  const faults = { createThread: false, renameThread: false, send: "none" as "none" | "lost" | "delivered-unconfirmed" };

  const store = (url: string, data: Buffer) => {
    files.set(url, data);
    return url;
  };
  const attachments = (uploads: Array<{ attachment: Buffer; name: string }> = []) => {
    const list = uploads.map(({ attachment, name }) => ({
      url: store(`https://cdn.invalid/${nextId()}`, Buffer.from(attachment)),
      size: attachment.length,
      name,
    }));
    return { first: () => list[0] };
  };

  function createThread(name: string, message: any) {
    const id = nextId();
    const starter: any = {
      id,
      author: { id: BOT },
      content: message.content,
      attachments: attachments(message.files),
      edit: async (patch: any) => {
        starter.content = patch.content;
        if (patch.files) starter.attachments = attachments(patch.files);
      },
    };
    const thread: any = {
      id,
      name,
      archived: false,
      guildId: GUILD,
      starter,
      isThread: () => true,
      fetchStarterMessage: async () => starter,
      setArchived: async (archived: boolean) => { thread.archived = archived; },
      setName: async (next: string) => {
        if (faults.renameThread) throw new Error("rename failed");
        thread.name = next;
      },
      delete: async () => { threads.delete(id); },
      messages: { fetch: async () => starter },
    };
    threads.set(id, thread);
    return thread;
  }

  const guild = {
    id: GUILD,
    members: { me: { id: BOT } },
    roles: { fetch: async (id: string) => ({ id, guild: { id: GUILD } }) },
  };
  const threadsWhere = (archived: boolean) => new Map([...threads].filter(([, t]) => t.archived === archived));
  const forum = {
    id: FORUM,
    type: ChannelType.GuildForum,
    guildId: GUILD,
    guild,
    flags: forumFlags,
    permissionsFor: () => botPermissions,
    threads: {
      create: async ({ name, message }: any) => {
        if (faults.createThread) throw new Error("forum create failed");
        return createThread(name, message);
      },
      fetchActive: async () => ({ threads: threadsWhere(false) }),
      fetchArchived: async () => ({ threads: threadsWhere(true), hasMore: false }),
    },
  };
  const results = {
    id: RESULTS_CHANNEL,
    type: ChannelType.GuildText,
    guildId: GUILD,
    guild,
    permissionsFor: () => botPermissions,
    send: async ({ content, allowedMentions }: any) => {
      if (faults.send === "lost") throw new Error("socket hang up");
      const id = String((BigInt(Date.now() - DISCORD_EPOCH_MS) << 22n) + BigInt(messages.length + 1));
      const message = { id, content, author: { id: BOT }, allowedMentions };
      messages.push(message);
      if (faults.send === "delivered-unconfirmed") throw new Error("socket hang up");
      return message;
    },
    messages: {
      fetch: async (query: { message?: string; after?: string }) =>
        query.message
          ? messages.find((m) => m.id === query.message)
          : new Map(messages.filter((m) => BigInt(m.id) > BigInt(query.after!)).map((m) => [m.id, m])),
      delete: async (id: string) => { messages.splice(messages.findIndex((m) => m.id === id), 1); },
    },
  };

  const client: any = {
    user: { id: BOT },
    on: (event: string, listener: Listener) => listeners.set(event, listener),
    channels: {
      fetch: async (id: string) => (id === FORUM ? forum : id === RESULTS_CHANNEL ? results : threads.get(id) ?? null),
    },
    guilds: { fetch: async () => guild },
  };

  /** Records everything the bot answers, in order. */
  function interaction(member: Member, guildId: string) {
    const replies: any[] = [];
    const answer = async (payload: any) => {
      replies.push(typeof payload === "string" ? { content: payload } : payload);
    };
    const i: any = {
      id: nextId(),
      guildId,
      client,
      replies,
      replied: false,
      deferred: false,
      ephemeral: undefined as boolean | undefined,
      user: { id: member.id },
      member: { roles: member.roles },
      memberPermissions: { has: (flag: bigint) => Boolean(member.admin) && flag === PermissionFlagsBits.Administrator },
      inGuild: () => true,
      isAutocomplete: () => false,
      isButton: () => false,
      isUserSelectMenu: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      reply: async (payload: any) => { i.replied = true; await answer(payload); },
      deferReply: async (options?: { ephemeral?: boolean }) => { i.deferred = true; i.ephemeral = options?.ephemeral; },
      deferUpdate: async () => { i.deferred = true; },
      editReply: answer,
      followUp: answer,
    };
    return i;
  }

  const dispatch = async (i: any) => {
    await listeners.get("interactionCreate")!(i);
    return i;
  };

  return {
    client,
    faults,
    forumFlags,
    botPermissions,
    threads,
    messages,
    requireTags: (on: boolean) => (on ? forumFlags.add(ChannelFlags.RequireTag) : forumFlags.remove(ChannelFlags.RequireTag)),
    /** A member's screenshot upload: a valid PNG signature followed by the seed. */
    upload(seed: string) {
      const data = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(seed)]);
      return { url: store(`https://cdn.invalid/upload-${seed}`, data), name: `${seed}.png`, contentType: "image/png", size: data.length };
    },
    /** Stands in for Discord's CDN. */
    fetch: async (url: string) => {
      const data = files.get(url);
      return {
        ok: Boolean(data),
        arrayBuffer: async () => data!.buffer.slice(data!.byteOffset, data!.byteOffset + data!.length),
      };
    },
    /** Sends a slash command, refusing options Discord itself would not offer or a missing required one. */
    async slash(
      member: Member,
      command: { name: string; options?: CommandOption[] },
      subcommand: string,
      values: Record<string, unknown> = {},
      guildId: string = GUILD,
    ) {
      const declared = command.options!.find((o) => o.name === subcommand)!.options ?? [];
      for (const name of Object.keys(values)) {
        if (!declared.some((o) => o.name === name)) throw new Error(`undeclared option ${subcommand}.${name}`);
      }
      for (const option of declared) {
        if (option.required && values[option.name] === undefined) throw new Error(`missing ${subcommand}.${option.name}`);
      }
      const get = (name: string) => values[name] ?? null;
      const i = interaction(member, guildId);
      i.commandName = command.name;
      i.isChatInputCommand = () => true;
      i.options = {
        getSubcommand: () => subcommand,
        getSubcommandGroup: () => null,
        getString: get,
        getInteger: get,
        getBoolean: get,
        getChannel: get,
        getRole: get,
        getAttachment: get,
      };
      return dispatch(i);
    },
    /** Clicks a button or submits a select menu the bot showed. */
    component(member: Member, control: { custom_id: string; options?: unknown[] }, values?: string[], guildId: string = GUILD) {
      const i = interaction(member, guildId);
      i.customId = control.custom_id;
      if (values) {
        Object.assign(i, { values, component: { options: control.options } });
        i.isStringSelectMenu = () => true;
      } else {
        i.isButton = () => true;
      }
      return dispatch(i);
    },
  };
}
