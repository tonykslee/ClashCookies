/** Purpose: an opened ticket with a fake Discord guild behind it, for closure and shortcut tests. */
import { gunzipSync } from "node:zlib";
import {
  ChannelType,
  Collection,
  PermissionFlagsBits,
  PermissionsBitField,
  SnowflakeUtil,
} from "discord.js";
import { vi } from "vitest";
import { TicketConfigService } from "../../src/services/tickets/TicketConfigService";
import { TicketLifecycleService } from "../../src/services/tickets/TicketLifecycleService";
import {
  BOT_ID,
  CATEGORY_ID,
  GUILD_ID,
  PANEL_CHANNEL_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeGuild,
  fakeTicketDb,
} from "./ticketFakes";

export const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;
export const OPENER = "500000000000000001";
export const STRANGER = "500000000000000002";
export const STAFF = "500000000000000010";
export const ADMIN = "500000000000000012";
export const MINUTE = 60_000;
export const ATTACHMENT_URL = "https://cdn.discordapp.com/attachments/111/222/war-base.png";

/** Purpose: an error shaped like a Discord REST refusal. */
export function refused(code: number, status = 400) {
  return Object.assign(new Error("Discord refused"), { code, status });
}

let lastId = 0n;
/** Purpose: mint increasing ids that sort by creation time, like Discord's. */
function snowflake(): string {
  const next = BigInt(SnowflakeUtil.generate({ timestamp: Date.now() }).toString());
  lastId = next > lastId ? next : lastId + 1n;
  return lastId.toString();
}

/** Purpose: serve message history the way Discord pages it. */
function history(messages: any[]) {
  return vi.fn(async (options: any) => {
    if (options.message) {
      const found = messages.find((message) => message.id === options.message);
      if (!found) throw refused(10008, 404);
      return found;
    }
    const page = messages
      .filter((message) => BigInt(message.id) > BigInt(options.after))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .slice(0, options.limit);
    return new Collection(page.reverse().map((message) => [message.id, message]));
  });
}

/** Purpose: shape a stored message like a discord.js message. */
export function chatMessage(content: string, extra: Record<string, unknown> = {}) {
  return {
    id: snowflake(),
    content,
    createdTimestamp: Date.now(),
    author: { id: OPENER, username: "alice" },
    embeds: [],
    attachments: new Collection(),
    stickers: new Collection(),
    ...extra,
  };
}

/** Purpose: open one real ticket through the service, ready to be closed. */
export async function arrange() {
  const db = fakeTicketDb();
  const config = new TicketConfigService(db);
  const guild = fakeGuild();
  await config.saveGuildSetup(guild, { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] });
  const panel = await config.savePanel(guild, {
    key: "main",
    channelId: PANEL_CHANNEL_ID,
    title: "Support",
    description: "Pick one",
    imageUrl: null,
  });
  const type = await config.createType(guild, {
    key: "support",
    label: "General Support",
    categoryId: CATEGORY_ID,
    staffRoleIds: [STAFF_ROLE_ID],
    panelKey: "main",
  });
  await config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Hello" });
  await config.setTypeEnabled(guild, "support", true);
  Object.assign(db.tables.panel[0], { messageId: "400000000000000001", messageChannelId: PANEL_CHANNEL_ID });

  const members = new Map<string, { roleIds: string[]; admin?: boolean }>([
    [OPENER, { roleIds: [] }],
    [STRANGER, { roleIds: [] }],
    [STAFF, { roleIds: [STAFF_ROLE_ID] }],
    [ADMIN, { roleIds: [], admin: true }],
  ]);
  guild.members.fetch = vi.fn(async ({ user }: { user: string }) => {
    const member = members.get(user);
    if (!member) throw refused(10007, 404);
    return {
      id: user,
      roles: { cache: new Collection(member.roleIds.map((id) => [id, { id }])) },
      permissions: new PermissionsBitField(member.admin ? PermissionFlagsBits.Administrator : 0n),
    };
  });

  const transcripts: any[] = [];
  const log = guild.channelMap[TRANSCRIPT_ID];
  log.isTextBased = () => true;
  log.messages.fetch = history(transcripts);
  /** Purpose: store an upload as a successful send would. */
  const upload = async (payload: any) => {
    const message = chatMessage(payload.content, {
      author: { id: BOT_ID },
      attachments: new Collection(payload.files.map((file: any) => [file.name, { name: file.name }])),
      payload,
    });
    transcripts.push(message);
    return message;
  };
  log.send = vi.fn(upload);

  const messages: any[] = [];
  let channel: any;
  guild.channels.create = vi.fn(async (options: any) => {
    const overwrites = new Collection<string, any>();
    const put = (entry: any) =>
      overwrites.set(entry.id, {
        id: entry.id,
        type: entry.type,
        allow: new PermissionsBitField(entry.allow ?? 0n),
        deny: new PermissionsBitField(entry.deny ?? 0n),
      });
    options.permissionOverwrites.forEach(put);
    const none = async () => ({ threads: new Collection() });
    channel = {
      id: snowflake(),
      type: ChannelType.GuildText,
      guildId: GUILD_ID,
      topic: options.topic,
      permissionsFor: vi.fn(() => new PermissionsBitField(PermissionsBitField.All)),
      permissionOverwrites: {
        cache: overwrites,
        set: vi.fn(async (entries: any[]) => {
          overwrites.clear();
          entries.forEach(put);
        }),
        // As Discord merges an edit into the existing overwrite: true allows, false denies, null clears.
        edit: vi.fn(async (id: string, options: Record<string, boolean | null>, extra: { type: number }) => {
          const existing = overwrites.get(id);
          let allow = existing?.allow.bitfield ?? 0n;
          let deny = existing?.deny.bitfield ?? 0n;
          for (const [name, value] of Object.entries(options)) {
            const bit = (PermissionFlagsBits as Record<string, bigint>)[name]!;
            allow &= ~bit;
            deny &= ~bit;
            if (value === true) allow |= bit;
            if (value === false) deny |= bit;
          }
          put({ id, type: extra.type, allow, deny });
        }),
        delete: vi.fn(async (id: string) => {
          if (!overwrites.delete(id)) throw refused(10009, 404);
        }),
      },
      threads: { fetchActive: vi.fn(none), fetchArchived: vi.fn(none) },
      messages: { fetch: history(messages) },
      send: vi.fn(async (payload: any) => {
        // Components are kept as discord.js rows (with toJSON) so edits and later reads behave like a real message.
        const rows = (list: any[] = []) =>
          list.map((row: any) => {
            const json = typeof row.toJSON === "function" ? row.toJSON() : row;
            return { toJSON: () => json };
          });
        const message: any = chatMessage(payload.content ?? "", {
          author: { id: BOT_ID, username: "Dusk" },
          embeds: (payload.embeds ?? []).map((embed: any) => embed.toJSON()),
          components: rows(payload.components),
        });
        message.pinned = false;
        message.pin = vi.fn(async () => {
          message.pinned = true;
          return message;
        });
        message.edit = vi.fn(async (data: any) => {
          if (data.components) message.components = rows(data.components);
          if (typeof data.content === "string") message.content = data.content;
          return message;
        });
        message.delete = vi.fn(async () => {
          messages.splice(messages.indexOf(message), 1);
        });
        messages.push(message);
        return message;
      }),
      delete: vi.fn(async () => {
        delete guild.channelMap[channel.id];
      }),
    };
    guild.channelMap[channel.id] = channel;
    return channel;
  });
  guild.channels.fetch = vi.fn(async (id?: string) => {
    if (id === undefined) return new Collection(Object.entries(guild.channelMap));
    const found = guild.channelMap[id];
    if (!found) throw refused(10003, 404);
    return found;
  });

  let time = Date.now();
  const service = (env = DEV) => new TicketLifecycleService(db, env, () => new Date(time));
  const lifecycle = service();
  const openRequest = {
    guild,
    panelId: panel.id,
    typeId: type.id,
    messageId: "400000000000000001",
    channelId: PANEL_CHANNEL_ID,
    opener: { id: OPENER, username: "alice", displayName: "Alice", bot: false },
  };
  await lifecycle.open(openRequest);
  const ticket = (db.tables.ticket as any[])[0];
  const request = (userId = OPENER) => ({ guild, ticketId: ticket.id, userId, channelId: channel.id });
  const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } } as any;
  const ticketChannel = channel;
  return {
    db,
    guild,
    log,
    upload,
    transcripts,
    messages,
    channel: ticketChannel,
    members,
    ticket,
    lifecycle,
    service,
    request,
    openRequest,
    client,
    say: (content: string, extra?: Record<string, unknown>) => messages.push(chatMessage(content, extra)),
    /** Purpose: move the clock without running the sweep. */
    advance: (ms: number) => {
      time += ms;
    },
    /** Purpose: let time pass and run the sweep, as a restarted bot would. */
    restart: async (ms = MINUTE) => {
      time += ms;
      await service().recoverPending(client);
    },
  };
}

/** Purpose: read the uploaded transcript back as text. */
export function uploadedHtml(message: any): string {
  const file = message.payload.files[0];
  return (file.name.endsWith(".gz") ? gunzipSync(file.attachment) : file.attachment).toString("utf8");
}

