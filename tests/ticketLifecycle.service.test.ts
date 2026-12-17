import { ChannelType, Collection, OverwriteType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketEmbedService } from "../src/services/tickets/TicketEmbedService";
import { TicketLifecycleService, type TicketOpenRequest } from "../src/services/tickets/TicketLifecycleService";
import {
  ADMIN_ROLE_ID,
  BOT_ID,
  CATEGORY_ID,
  GUILD_ID,
  OTHER_ROLE_ID,
  PANEL_CHANNEL_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeGuild,
  fakeTicketDb,
} from "./helpers/ticketFakes";

const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;
const PROD = { POLLING_ENV: "prod" } as NodeJS.ProcessEnv;
const PANEL_MESSAGE_ID = "400000000000000001";
const ALICE = "500000000000000001";
const BOB = "500000000000000002";
const STAFF_ONE = "500000000000000010";
const STAFF_TWO = "500000000000000011";
const ADMIN = "500000000000000012";
const MINUTE = 60_000;

/** Purpose: an error shaped like a Discord REST refusal. */
function refused(code: number, status = 400) {
  return Object.assign(new Error("Discord refused"), { code, status });
}

/** Purpose: shape one overwrite the way Discord's cache exposes it. */
function overwrite(id: string, type: OverwriteType, allow: bigint[] = [], deny: bigint[] = []) {
  return { id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) };
}

const VIEW = [PermissionFlagsBits.ViewChannel];

/** Purpose: prepare a configured guild with a published panel and one enabled ticket type. */
async function arrange() {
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
  await config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Hello {user}, ticket {number}" });
  await config.setTypeEnabled(guild, "support", true);
  Object.assign(db.tables.panel[0], { messageId: PANEL_MESSAGE_ID, messageChannelId: PANEL_CHANNEL_ID });

  const members = new Map<string, { roleIds: string[]; admin?: boolean }>([
    [ALICE, { roleIds: [] }],
    [BOB, { roleIds: [] }],
    [STAFF_ONE, { roleIds: [STAFF_ROLE_ID] }],
    [STAFF_TWO, { roleIds: [STAFF_ROLE_ID] }],
    [ADMIN, { roleIds: [], admin: true }],
  ]);
  guild.members.fetch = vi.fn(async ({ user }: { user: string }) => {
    const member = members.get(user);
    if (!member) throw refused(10007, 404);
    return {
      roles: { cache: new Collection(member.roleIds.map((id) => [id, { id }])) },
      permissions: new PermissionsBitField(member.admin ? PermissionFlagsBits.Administrator : 0n),
    };
  });

  const created: any[] = [];
  let channelSequence = 0;
  /** Purpose: add a ticket channel to the guild as a successful create would. */
  const addChannel = (options: any) => {
    const id = String(600000000000000000n + BigInt(++channelSequence));
    const messages: any[] = [];
    const channel: any = {
      id,
      type: ChannelType.GuildText,
      guildId: GUILD_ID,
      name: options.name,
      topic: options.topic,
      setName: vi.fn(async (name: string) => {
        channel.name = name;
        return channel;
      }),
      options,
      history: messages,
      permissionOverwrites: {
        cache: new Collection<string, any>(
          options.permissionOverwrites.map((entry: any) => [
            entry.id,
            overwrite(entry.id, entry.type, entry.allow, entry.deny),
          ]),
        ),
      },
      permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
      send: vi.fn(async (payload: any) => {
        const message: any = {
          id: String(BigInt(id) + BigInt(1000 + messages.length)),
          author: { id: BOT_ID },
          embeds: payload.embeds.map((embed: any) => embed.toJSON()),
          payload,
          pinned: false,
          pin: vi.fn(async () => {
            message.pinned = true;
            return message;
          }),
        };
        messages.push(message);
        return message;
      }),
      messages: { fetch: vi.fn(async () => new Collection(messages.map((message) => [message.id, message]))) },
    };
    guild.channelMap[id] = channel;
    created.push(channel);
    return channel;
  };
  guild.channels.create = vi.fn(async (options: any) => addChannel(options));
  guild.channels.fetch = vi.fn(async (id?: string) => {
    if (id === undefined) return new Collection(Object.entries(guild.channelMap));
    const channel = guild.channelMap[id];
    if (!channel) throw refused(10003, 404);
    return channel;
  });

  let time = Date.now();
  const service = (env = DEV) => new TicketLifecycleService(db, env, () => new Date(time));
  const lifecycle = service();
  const request = (userId = ALICE, overrides: Partial<TicketOpenRequest> = {}): TicketOpenRequest => ({
    guild,
    panelId: panel.id,
    typeId: type.id,
    messageId: PANEL_MESSAGE_ID,
    channelId: PANEL_CHANNEL_ID,
    opener: { id: userId, username: userId === ALICE ? "alice" : "bob", displayName: "Member", bot: false },
    ...overrides,
  });
  const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } } as any;
  const tickets = db.tables.ticket as any[];
  return {
    db,
    config,
    guild,
    type,
    members,
    created,
    addChannel,
    lifecycle,
    service,
    request,
    client,
    tickets,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

/** Purpose: open Alice's ticket and return what claiming it needs. */
async function openTicket() {
  const setup = await arrange();
  await setup.lifecycle.open(setup.request());
  const ticket = setup.tickets[0];
  const claim = (userId: string, overrides: Record<string, unknown> = {}) =>
    setup.lifecycle.claim({
      guild: setup.guild,
      ticketId: ticket.id,
      userId,
      messageId: ticket.openingMessageId,
      channelId: ticket.channelId,
      ...overrides,
    });
  return { ...setup, ticket, claim };
}

describe("ticket opening", () => {
  it("creates a channel that is private from the moment it exists", async () => {
    const { lifecycle, request, created, tickets, guild } = await arrange();

    const result = await lifecycle.open(request());

    expect(result).toEqual({ outcome: "opened", number: 1, channelId: created[0].id });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    const { options } = created[0];
    expect(options).toMatchObject({ name: "1-support-alice", parent: CATEGORY_ID, type: ChannelType.GuildText });
    expect(created[0].setName).not.toHaveBeenCalled();
    const overwrites = options.permissionOverwrites;
    expect(overwrites.map((entry: any) => entry.id)).toEqual([GUILD_ID, ALICE, STAFF_ROLE_ID, BOT_ID]);
    expect(overwrites[0]).toEqual({
      id: GUILD_ID,
      type: OverwriteType.Role,
      deny: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
      ],
    });
    expect(tickets[0]).toMatchObject({
      status: "OPEN",
      number: 1,
      openerUserId: ALICE,
      typeLabel: "General Support",
      staffRoleIds: [STAFF_ROLE_ID],
      openingMessageId: created[0].history[0].id,
      workClaimToken: null,
    });
    expect(
      options.permissionOverwrites.flatMap((entry: any) => entry.allow ?? []),
    ).not.toContain(PermissionFlagsBits.PinMessages);
    expect(created[0].history[0].pin).toHaveBeenCalledTimes(1);
    expect(created[0].history[0].id).toBe(tickets[0].openingMessageId);
  });

  it("posts the configured content, artwork, claim button and only the configured pings", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    await config.updateType(guild, "support", {
      mentionHere: true,
      mentionRoleIds: [STAFF_ROLE_ID],
      openingImageUrl: "https://example.com/apply.png",
      nameTemplate: "{number} | {type}-{username}",
    });

    await lifecycle.open(request());

    const payload = created[0].history[0].payload;
    expect(created[0].options.name).toBe("1-|-support-alice");
    expect(payload.content).toBe(`<@${ALICE}> @here <@&${STAFF_ROLE_ID}>`);
    expect(payload.allowedMentions).toEqual({ parse: ["everyone"], users: [ALICE], roles: [STAFF_ROLE_ID] });
    expect(payload.embeds[0].toJSON()).toMatchObject({
      title: "General Support",
      description: `Hello <@${ALICE}>, ticket 1`,
      image: { url: "https://example.com/apply.png" },
    });
    expect(payload.components[0].toJSON().components[0]).toMatchObject({
      custom_id: `ticket:claim:${tickets[0].id}`,
      label: "Claim",
    });
    expect(payload.components[0].toJSON().components[1]).toMatchObject({
      custom_id: `ticket:close:${tickets[0].id}`,
      label: "Close",
    });
  });

  it("renames a created channel once when Discord alters the configured Unicode separator", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    const template = "{number}︱{type}-{username}";
    const requestedName = "1︱support-alice";
    await config.updateType(guild, "support", { nameTemplate: template });
    const discordCreate = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await discordCreate(options);
      channel.name = options.name.replace("︱", "--");
      return channel;
    });

    const result = await lifecycle.open(request());

    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(created[0].options.name).toBe(requestedName);
    expect(created[0].setName).toHaveBeenCalledTimes(1);
    expect(created[0].setName).toHaveBeenCalledWith(requestedName, expect.any(String));
    expect(created[0].name).toBe(requestedName);
    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].options.permissionOverwrites.map((entry: any) => entry.id)).toEqual([
      GUILD_ID,
      ALICE,
      STAFF_ROLE_ID,
      BOT_ID,
    ]);
  });

  it("does not rename a created channel when Discord returns the exact configured Unicode name", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    const requestedName = "1︱support-alice";
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });

    const result = await lifecycle.open(request());

    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(created[0].options.name).toBe(requestedName);
    expect(created[0].name).toBe(requestedName);
    expect(created[0].setName).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(tickets[0].status).toBe("OPEN");
  });

  it("keeps the created ticket when its targeted rename fails and does not retry or duplicate it", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });
    const discordCreate = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await discordCreate(options);
      channel.name = options.name.replace("︱", "--");
      channel.setName.mockRejectedValueOnce(refused(50013, 403));
      return channel;
    });

    const result = await lifecycle.open(request());
    const repeated = await lifecycle.open(request());

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(repeated).toMatchObject({ outcome: "existing", channelId: created[0].id });
    expect(created[0].setName).toHaveBeenCalledTimes(1);
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].history).toHaveLength(1);
    expect(created[0].options.permissionOverwrites.map((entry: any) => entry.id)).toEqual([
      GUILD_ID,
      ALICE,
      STAFF_ROLE_ID,
      BOT_ID,
    ]);
  });

  it("keeps a usable private ticket when the targeted rename times out", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });
    const discordCreate = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await discordCreate(options);
      channel.name = options.name.replace("︱", "--");
      channel.setName.mockRejectedValueOnce(Object.assign(new Error("REST request timed out"), { name: "AbortError" }));
      return channel;
    });

    const result = await lifecycle.open(request());
    const repeated = await lifecycle.open(request());

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(repeated).toMatchObject({ outcome: "existing", channelId: created[0].id });
    expect(created[0].setName).toHaveBeenCalledTimes(1);
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(created[0].history).toHaveLength(1);
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].permissionOverwrites.cache.get(GUILD_ID).deny.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(ALICE).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(STAFF_ROLE_ID).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(BOT_ID).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
  });

  it("opens a safe ticket without waiting for a stalled targeted rename", async () => {
    const { config, guild, lifecycle, request, created, tickets } = await arrange();
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });
    const discordCreate = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await discordCreate(options);
      channel.name = options.name.replace("︱", "--");
      channel.setName.mockImplementation(() => new Promise(() => undefined));
      return channel;
    });

    const result = await Promise.race([
      lifecycle.open(request()),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(created[0].setName).toHaveBeenCalledTimes(1);
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(created[0].history).toHaveLength(1);
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].permissionOverwrites.cache.get(GUILD_ID).deny.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(ALICE).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(STAFF_ROLE_ID).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(created[0].permissionOverwrites.cache.get(BOT_ID).allow.has(PermissionFlagsBits.ViewChannel)).toBe(true);
  });

  it("does not attempt a rename when a newly created channel fails its privacy check", async () => {
    const { config, guild, lifecycle, request, created } = await arrange();
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });
    const discordCreate = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await discordCreate(options);
      channel.name = options.name.replace("︱", "--");
      channel.permissionOverwrites.cache.set(BOB, overwrite(BOB, OverwriteType.Member, VIEW));
      return channel;
    });

    await expect(lifecycle.open(request())).rejects.toThrow("ask a server admin");

    expect(created[0].setName).not.toHaveBeenCalled();
  });

  it("posts the configured intro embeds, in order, as the whole intro in one message", async () => {
    const { db, lifecycle, request, created, tickets } = await arrange();
    const embeds = new TicketEmbedService(db);
    await embeds.add(GUILD_ID, "support", { title: "Rules", description: "Be kind, {username}", colorHex: "#5865f2" });
    await embeds.add(GUILD_ID, "support", { imageUrl: "https://example.com/banner.png" });
    await embeds.add(GUILD_ID, "support", { title: "Hi", thumbnailUrl: "https://example.com/logo.png", colorHex: "00ff00" });
    await embeds.move(GUILD_ID, "support", 3, 1);

    await lifecycle.open(request());

    const posted = created[0].history;
    expect(posted).toHaveLength(1);
    const json = posted[0].payload.embeds.map((embed: any) => embed.toJSON());
    expect(json).toHaveLength(3);
    expect(json[0]).toMatchObject({ title: "Hi", thumbnail: { url: "https://example.com/logo.png" }, color: 0x00ff00 });
    expect(json[1]).toMatchObject({ title: "Rules", description: "Be kind, alice", color: 0x5865f2 });
    expect(json[2]).toEqual({ image: { url: "https://example.com/banner.png" }, footer: { text: "Ticket #1" } });
    expect(tickets[0].status).toBe("OPEN");
    expect(posted[0].pin).toHaveBeenCalledTimes(1);
  });

  it("opens a type that has only configured embeds, colored from the guild default, with legacy text unused", async () => {
    const { db, config, lifecycle, request, created, tickets } = await arrange();
    const embeds = new TicketEmbedService(db);
    await embeds.add(GUILD_ID, "support", { imageUrl: "https://example.com/apply.png" });
    await embeds.add(GUILD_ID, "support", { title: "Apply", description: "Read", colorHex: "#112233", thumbnailUrl: "https://example.com/t.png" });
    await config.setDefaultEmbedColor(GUILD_ID, "#ff8800");
    Object.assign(db.tables.type[0], { openingBody: null });

    await lifecycle.open(request());

    const json = created[0].history[0].payload.embeds.map((embed: any) => embed.toJSON());
    expect(json).toHaveLength(2);
    expect(json[0]).toEqual({ image: { url: "https://example.com/apply.png" }, color: 0xff8800 });
    expect(json[1]).toMatchObject({ title: "Apply", color: 0x112233, footer: { text: "Ticket #1" } });
    expect(tickets[0].status).toBe("OPEN");
  });

  it("still opens a legacy type with no configured embeds, and refuses one with neither", async () => {
    const { db, lifecycle, request, created } = await arrange();
    await lifecycle.open(request());
    expect(created[0].history[0].payload.embeds).toHaveLength(1);
    Object.assign(db.tables.type[0], { openingBody: null });
    await expect(lifecycle.open(request("500000000000000002"))).rejects.toThrow();
  });

  it("adopts an unconfirmed sequence whose reserved footer is on the last embed, and an old first-embed footer", async () => {
    const { db, service, advance, request, client, created, tickets } = await arrange();
    await new TicketEmbedService(db).add(GUILD_ID, "support", { imageUrl: "https://example.com/apply.png" });
    await new TicketEmbedService(db).add(GUILD_ID, "support", { title: "Apply" });
    await service().open(request());
    for (const message of [created[0].history[0]]) {
      // Old-style message: footer on the first embed only.
      message.embeds = [{ footer: { text: "Ticket #1" } }, {}];
    }
    Object.assign(tickets[0], { status: "PROVISIONING", openingMessageId: null, openingRequestedAt: new Date() });
    advance(10 * MINUTE);
    await service().recoverPending(client);
    expect(created[0].history).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ status: "OPEN", openingMessageId: created[0].history[0].id });

    created[0].history[0].embeds = [{}, { footer: { text: "Ticket #1" } }];
    Object.assign(tickets[0], { status: "PROVISIONING", openingMessageId: null, openingRequestedAt: new Date() });
    advance(10 * MINUTE);
    await service().recoverPending(client);
    expect(created[0].history).toHaveLength(1);
    expect(tickets[0].status).toBe("OPEN");
  });

  it("keeps the same opening message when a send is unconfirmed and retried after a restart", async () => {
    const { db, service, advance, request, client, created, tickets } = await arrange();
    await new TicketEmbedService(db).add(GUILD_ID, "support", { imageUrl: "https://example.com/banner.png" });
    await service().open(request());
    // Forget the recorded message, as if the process died after sending but before saving.
    Object.assign(tickets[0], { status: "PROVISIONING", openingMessageId: null, openingRequestedAt: new Date() });
    advance(10 * MINUTE);

    await service().recoverPending(client);

    expect(created[0].history).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ status: "OPEN", openingMessageId: created[0].history[0].id });
  });

  it("recovery records the same already-pinned opening message without requesting another pin", async () => {
    const { service, advance, request, client, created, tickets } = await arrange();
    await service().open(request());
    const opening = created[0].history[0];
    expect(opening.pinned).toBe(true);

    Object.assign(tickets[0], { status: "PROVISIONING", openingMessageId: null, openingRequestedAt: new Date() });
    advance(10 * MINUTE);
    await service().recoverPending(client);

    expect(created[0].history).toHaveLength(1);
    expect(opening.pin).toHaveBeenCalledTimes(1);
    expect(tickets[0]).toMatchObject({ status: "OPEN", openingMessageId: opening.id });
  });

  it("leaves the ticket open and does not retry or duplicate the intro when pinning is rejected", async () => {
    const { lifecycle, request, guild, created, tickets } = await arrange();
    const create = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await create(options);
      const send = channel.send;
      channel.send = vi.fn(async (payload: any) => {
        const message = await send(payload);
        message.pin.mockRejectedValue(refused(50013, 403));
        return message;
      });
      return channel;
    });

    const first = await lifecycle.open(request());
    await Promise.resolve();
    const repeated = await lifecycle.open(request());

    expect(first).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(repeated).toMatchObject({ outcome: "existing", channelId: created[0].id });
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].history).toHaveLength(1);
    expect(created[0].history[0].pin).toHaveBeenCalledTimes(1);
  });

  it("does not wait for a stalled pin request before opening the ticket", async () => {
    const { lifecycle, request, guild, created, tickets } = await arrange();
    const create = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await create(options);
      const send = channel.send;
      channel.send = vi.fn(async (payload: any) => {
        const message = await send(payload);
        message.pin.mockImplementation(() => new Promise(() => undefined));
        return message;
      });
      return channel;
    });

    const result = await Promise.race([
      lifecycle.open(request()),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].history).toHaveLength(1);
    expect(created[0].history[0].pin).toHaveBeenCalledTimes(1);
  });

  it("opens the ticket without pinning when the bot lacks effective pin permission", async () => {
    const { lifecycle, request, guild, created, tickets } = await arrange();
    const create = guild.channels.create;
    guild.channels.create = vi.fn(async (options: any) => {
      const channel = await create(options);
      channel.permissionsFor = () =>
        new PermissionsBitField([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.ReadMessageHistory,
        ]);
      return channel;
    });

    const result = await lifecycle.open(request());

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(tickets[0].status).toBe("OPEN");
    expect(created[0].history).toHaveLength(1);
    expect(created[0].history[0].pin).not.toHaveBeenCalled();
  });

  it("opens when Discord rejects create overwrites that grant unheld Pin Messages", async () => {
    const { lifecycle, request, guild, created, tickets } = await arrange();
    const create = guild.channels.create;
    const botPermissions = new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.ReadMessageHistory,
    ]);
    guild.channels.create = vi.fn(async (options: any) => {
      const grantsPinMessages = options.permissionOverwrites.some((entry: any) =>
        (entry.allow ?? []).includes(PermissionFlagsBits.PinMessages),
      );
      if (!botPermissions.has(PermissionFlagsBits.PinMessages) && grantsPinMessages) {
        throw refused(50013, 403);
      }
      const channel = await create(options);
      channel.permissionsFor = () => botPermissions;
      return channel;
    });

    const result = await lifecycle.open(request());

    expect(result).toMatchObject({ outcome: "opened", channelId: created[0].id });
    expect(tickets[0]).toMatchObject({ status: "OPEN", openingMessageId: created[0].history[0].id });
    expect(created[0].history).toHaveLength(1);
    expect(created[0].history[0].pin).not.toHaveBeenCalled();
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("grants itself Mention Everyone only when the configured pings need it", async () => {
    const { config, guild, lifecycle, request, created } = await arrange();
    await config.updateType(guild, "support", { mentionRoleIds: [STAFF_ROLE_ID] });
    const botAllow = (index: number) => created[index].options.permissionOverwrites.at(-1).allow;

    await lifecycle.open(request(ALICE));
    expect(botAllow(0)).not.toContain(PermissionFlagsBits.MentionEveryone);

    await config.updateType(guild, "support", { mentionHere: true });
    await lifecycle.open(request(BOB));
    expect(botAllow(1)).toContain(PermissionFlagsBits.MentionEveryone);
  });

  it("creates one ticket and one channel when one member submits many times at once", async () => {
    const { lifecycle, request, tickets, guild, db } = await arrange();

    const results = await Promise.all(Array.from({ length: 5 }, () => lifecycle.open(request())));

    expect(tickets).toHaveLength(1);
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.number)).toEqual([1, 1, 1, 1, 1]);
    // Rolled-back reservations do not burn numbers.
    expect(db.tables.config[0].nextNumber).toBe(2);
  });

  it("gives different members distinct numbers", async () => {
    const { lifecycle, request, tickets } = await arrange();

    await Promise.all([lifecycle.open(request(ALICE)), lifecycle.open(request(BOB))]);

    expect(tickets.map((ticket) => ticket.number).sort()).toEqual([1, 2]);
  });

  it("links a repeated request to the existing ticket", async () => {
    const { lifecycle, request, created, guild } = await arrange();
    await lifecycle.open(request());

    await expect(lifecycle.open(request())).resolves.toEqual({
      outcome: "existing",
      number: 1,
      channelId: created[0].id,
    });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a copy of the panel that is not the published message", { messageId: "400000000000000999" }],
    ["a selection from another channel", { channelId: "300000000000000999" }],
    ["an unknown panel", { panelId: "missing" }],
    ["an unknown type", { typeId: "missing" }],
    ["a bot", { opener: { id: ALICE, username: "alice", displayName: "A", bot: true } }],
  ])("rejects %s", async (_name, overrides) => {
    const { lifecycle, request, tickets, guild } = await arrange();

    await expect(lifecycle.open(request(ALICE, overrides))).rejects.toThrow();

    expect(tickets).toHaveLength(0);
    expect(guild.channels.create).not.toHaveBeenCalled();
  });

  it("rejects a panel that belongs to another server", async () => {
    const { lifecycle, request, guild, tickets } = await arrange();

    await expect(
      lifecycle.open(request(ALICE, { guild: { ...guild, id: "100000000000000099" } })),
    ).rejects.toThrow("out of date");
    expect(tickets).toHaveLength(0);
  });

  it.each([
    ["disabled", { enabled: false }],
    ["moved to another panel", { panelId: "other-panel" }],
  ])("rejects a type that has been %s since the panel was published", async (_name, change) => {
    const { lifecycle, request, db, tickets } = await arrange();
    Object.assign(db.tables.type[0], change);

    await expect(lifecycle.open(request())).rejects.toThrow("not available");
    expect(tickets).toHaveLength(0);
  });

  it("re-checks bot permissions and does not show members the admin detail", async () => {
    const { lifecycle, request, guild, tickets } = await arrange();
    guild.members.me.permissions = new PermissionsBitField(PermissionFlagsBits.ViewChannel);

    const failure = await lifecycle.open(request()).catch((error) => error);

    expect(failure.message).toContain("not set up correctly");
    expect(failure.message).not.toContain("Manage Roles");
    expect(tickets).toHaveLength(0);
    expect(guild.channels.create).not.toHaveBeenCalled();
  });

  it("refuses when the transcript channel has since become visible to other roles", async () => {
    const { lifecycle, request, guild, tickets } = await arrange();
    guild.channelMap[TRANSCRIPT_ID].permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await expect(lifecycle.open(request())).rejects.toThrow("not set up correctly");
    expect(tickets).toHaveLength(0);
  });

  it.each([
    ["production", PROD],
    ["staging", { POLLING_ENV: "staging" } as NodeJS.ProcessEnv],
    ["an unrecognized environment", {} as NodeJS.ProcessEnv],
  ])("stays disabled in %s", async (_name, env) => {
    const { service, request, tickets, guild } = await arrange();

    await expect(service(env).open(request())).rejects.toThrow("not available yet");

    expect(tickets).toHaveLength(0);
    expect(guild.channels.create).not.toHaveBeenCalled();
  });
});

describe("ticket provisioning recovery", () => {
  it("adopts a channel whose creation was never confirmed instead of creating another", async () => {
    const { lifecycle, request, guild, addChannel, created, tickets, advance } = await arrange();
    guild.channels.create.mockImplementationOnce(async (options: any) => {
      addChannel(options);
      throw new Error("connection reset");
    });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "pending", channelId: null });
    advance(MINUTE);
    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing", channelId: created[0].id });

    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(tickets[0].status).toBe("OPEN");
  });

  it("waits before retrying a create that may still arrive, then retries once", async () => {
    const { lifecycle, request, guild, tickets, advance } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));

    await lifecycle.open(request());
    advance(MINUTE);
    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "pending" });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);

    advance(5 * MINUTE);
    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing" });
    expect(guild.channels.create).toHaveBeenCalledTimes(2);
    expect(tickets).toHaveLength(1);
  });

  it("does not create blindly when the channel list cannot be read", async () => {
    const { lifecycle, request, guild, advance } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.open(request());
    advance(10 * MINUTE);
    const fetch = guild.channels.fetch.getMockImplementation();
    guild.channels.fetch.mockImplementation(async (id?: string) => {
      if (id === undefined) throw new Error("unavailable");
      return fetch(id);
    });

    await expect(lifecycle.open(request())).rejects.toThrow("could not be set up");
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("finishes a ticket after a restart that lost the channel id", async () => {
    const { db, lifecycle, service, request, client, guild, created, tickets, advance } = await arrange();
    const write = db.ticket.updateMany.getMockImplementation();
    db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.channelId) throw new Error("database went away");
      return write(args);
    });
    await expect(lifecycle.open(request())).rejects.toThrow("could not be set up");
    expect(tickets[0]).toMatchObject({ status: "PROVISIONING", channelId: null });
    db.ticket.updateMany.mockImplementation(write);

    advance(MINUTE);
    await service().recoverPending(client);

    expect(tickets[0]).toMatchObject({ status: "OPEN", channelId: created[0].id });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(created[0].send).toHaveBeenCalledTimes(1);
  });

  it("adopts an opening message that was sent but not confirmed", async () => {
    const { lifecycle, service, request, client, guild, addChannel, created, tickets } = await arrange();
    guild.channels.create.mockImplementationOnce(async (options: any) => {
      const channel = addChannel(options);
      const send = channel.send.getMockImplementation();
      channel.send.mockImplementationOnce(async (payload: any) => {
        await send(payload);
        throw new Error("connection reset");
      });
      return channel;
    });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "pending" });
    await service().recoverPending(client);

    expect(tickets[0]).toMatchObject({ status: "OPEN", openingMessageId: created[0].history[0].id });
    expect(created[0].send).toHaveBeenCalledTimes(1);
  });

  it("keeps the channel and retries when the opening message is refused", async () => {
    const { lifecycle, request, guild, addChannel, created, tickets } = await arrange();
    guild.channels.create.mockImplementationOnce(async (options: any) => {
      const channel = addChannel(options);
      channel.send.mockRejectedValueOnce(refused(50035));
      return channel;
    });

    await expect(lifecycle.open(request())).rejects.toThrow("welcome message was refused");
    expect(tickets[0]).toMatchObject({ status: "PROVISIONING", channelId: created[0].id, attemptCount: 1 });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing" });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
    expect(tickets[0].status).toBe("OPEN");
  });

  it("releases the member when Discord refuses to create the channel", async () => {
    const { lifecycle, request, guild, tickets } = await arrange();
    guild.channels.create.mockRejectedValueOnce(refused(50013, 403));

    await expect(lifecycle.open(request())).rejects.toThrow("refused to create");
    expect(tickets[0]).toMatchObject({ status: "FAILED", openKey: null, lastErrorCode: "discord_50013" });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "opened", number: 2 });
  });

  it("opens a new ticket after the old channel is deleted", async () => {
    const { lifecycle, request, guild, created, tickets } = await arrange();
    await lifecycle.open(request());
    delete guild.channelMap[created[0].id];

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "opened", number: 2 });

    expect(tickets[0]).toMatchObject({ status: "FAILED", openKey: null, lastErrorCode: "channel_deleted" });
  });

  it("keeps the existing ticket when its channel cannot be checked", async () => {
    const { lifecycle, request, guild, tickets } = await arrange();
    await lifecycle.open(request());
    guild.channels.fetch.mockRejectedValue(refused(50001, 403));

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing", number: 1 });
    expect(tickets).toHaveLength(1);
  });

  it("recovers with the staff roles saved on the ticket, not the type's new roles", async () => {
    const { lifecycle, service, request, client, guild, config, created, advance } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.open(request());
    await config.updateType(guild, "support", { staffRoleIds: [OTHER_ROLE_ID] });

    advance(10 * MINUTE);
    await service().recoverPending(client);

    const ids = created[0].options.permissionOverwrites.map((entry: any) => entry.id);
    expect(ids).toContain(STAFF_ROLE_ID);
    expect(ids).not.toContain(OTHER_ROLE_ID);
  });

  it("gives up on a ticket whose opener left before the channel existed", async () => {
    const { lifecycle, service, request, client, guild, members, tickets, advance } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.open(request());
    members.delete(ALICE);

    advance(10 * MINUTE);
    await service().recoverPending(client);

    expect(tickets[0]).toMatchObject({ status: "FAILED", openKey: null, lastErrorCode: "opener_left" });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("leaves a ticket another worker is still handling", async () => {
    const { lifecycle, request, guild, tickets, db } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.open(request());
    Object.assign(db.tables.ticket[0], { workClaimToken: "other", workClaimedAt: new Date() });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "pending" });
    expect(tickets[0].workClaimToken).toBe("other");
  });

  it("does nothing in production", async () => {
    const { lifecycle, service, request, client, guild, advance } = await arrange();
    guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.open(request());
    advance(10 * MINUTE);

    await service(PROD).recoverPending(client);

    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });
});

/** Purpose: reserve a ticket whose channel was created but never confirmed, then alter that channel. */
async function unconfirmedChannel(alter: (channel: any) => void = () => undefined) {
  const setup = await arrange();
  setup.guild.channels.create.mockImplementationOnce(async (options: any) => {
    alter(setup.addChannel(options));
    throw new Error("connection reset");
  });
  await setup.lifecycle.open(setup.request());
  setup.advance(MINUTE);
  return setup;
}

const UNSAFE_CHANGES: Array<[string, (channel: any) => void]> = [
  ["is visible to everyone", (c) => c.permissionOverwrites.cache.delete(GUILD_ID)],
  [
    "explicitly allows everyone",
    (c) => c.permissionOverwrites.cache.set(GUILD_ID, overwrite(GUILD_ID, OverwriteType.Role, VIEW)),
  ],
  [
    "grants an unrelated role",
    (c) => c.permissionOverwrites.cache.set(OTHER_ROLE_ID, overwrite(OTHER_ROLE_ID, OverwriteType.Role, VIEW)),
  ],
  ["grants an unrelated member", (c) => c.permissionOverwrites.cache.set(BOB, overwrite(BOB, OverwriteType.Member, VIEW))],
  ["no longer admits the opener", (c) => c.permissionOverwrites.cache.delete(ALICE)],
  ["no longer admits the ticket staff", (c) => c.permissionOverwrites.cache.delete(STAFF_ROLE_ID)],
  ["denies the bot what it needs", (c) => (c.permissionsFor = () => new PermissionsBitField(VIEW))],
  ["belongs to another server", (c) => (c.guildId = "100000000000000099")],
];

describe("ticket channel verification", () => {
  it("never renames an unsafe channel recovered after an unconfirmed create", async () => {
    const { config, lifecycle, request, guild, addChannel, created, advance } = await arrange();
    await config.updateType(guild, "support", { nameTemplate: "{number}︱{type}-{username}" });
    guild.channels.create.mockImplementationOnce(async (options: any) => {
      const channel = addChannel(options);
      channel.name = options.name.replace("︱", "--");
      channel.permissionOverwrites.cache.set(BOB, overwrite(BOB, OverwriteType.Member, VIEW));
      throw new Error("connection reset");
    });

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "pending" });
    advance(MINUTE);
    await expect(lifecycle.open(request())).rejects.toThrow("ask a server admin");

    expect(created[0].setName).not.toHaveBeenCalled();
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it.each(UNSAFE_CHANGES)("does not use a recovered channel that %s", async (_name, alter) => {
    const { lifecycle, request, guild, created, tickets } = await unconfirmedChannel(alter);

    await expect(lifecycle.open(request())).rejects.toThrow("ask a server admin");

    expect(created[0].send).not.toHaveBeenCalled();
    expect(tickets[0].status).toBe("PROVISIONING");
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...UNSAFE_CHANGES,
    ["has lost its ticket tag", (c: any) => (c.topic = "general chat")],
  ] as Array<[string, (channel: any) => void]>)(
    "does not post into a recorded channel that %s",
    async (_name, alter) => {
      const { lifecycle, request, guild, addChannel, created, tickets } = await arrange();
      guild.channels.create.mockImplementationOnce(async (options: any) => {
        const channel = addChannel(options);
        channel.send.mockRejectedValueOnce(refused(50035));
        return channel;
      });
      await expect(lifecycle.open(request())).rejects.toThrow("welcome message was refused");
      alter(created[0]);

      await expect(lifecycle.open(request())).rejects.toThrow("ask a server admin");

      expect(created[0].send).toHaveBeenCalledTimes(1);
      expect(tickets[0].status).toBe("PROVISIONING");
      expect(guild.channels.create).toHaveBeenCalledTimes(1);
    },
  );

  it("accepts administrator overwrites on a recovered channel", async () => {
    const { lifecycle, request, tickets } = await unconfirmedChannel((c) =>
      c.permissionOverwrites.cache.set(ADMIN_ROLE_ID, overwrite(ADMIN_ROLE_ID, OverwriteType.Role, VIEW)),
    );

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing" });
    expect(tickets[0].status).toBe("OPEN");
  });

  it("finishes the same channel once an admin repairs it", async () => {
    const { lifecycle, request, guild, created } = await unconfirmedChannel((c) =>
      c.permissionOverwrites.cache.set(BOB, overwrite(BOB, OverwriteType.Member, VIEW)),
    );
    await expect(lifecycle.open(request())).rejects.toThrow("ask a server admin");

    created[0].permissionOverwrites.cache.delete(BOB);

    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing", channelId: created[0].id });
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("chooses neither channel when two carry the ticket's tag", async () => {
    const { lifecycle, request, guild, addChannel, created, tickets, advance } = await unconfirmedChannel();
    const duplicate = addChannel(created[0].options);

    await expect(lifecycle.open(request())).rejects.toThrow("more than one channel");
    advance(10 * MINUTE);
    await expect(lifecycle.open(request())).rejects.toThrow("more than one channel");

    expect(tickets[0]).toMatchObject({ status: "PROVISIONING", channelId: null });
    expect(created.every((channel) => channel.send.mock.calls.length === 0)).toBe(true);
    expect(guild.channels.create).toHaveBeenCalledTimes(1);

    delete guild.channelMap[duplicate.id];
    await expect(lifecycle.open(request())).resolves.toMatchObject({ outcome: "existing", channelId: created[0].id });
  });
});

describe("retrying channel creation", () => {
  it.each([
    [
      "the type was disabled",
      (s: Awaited<ReturnType<typeof arrange>>) => {
        s.db.tables.type[0].enabled = false;
      },
    ],
    [
      "the transcript channel became visible to other roles",
      (s: Awaited<ReturnType<typeof arrange>>) => {
        s.guild.channelMap[TRANSCRIPT_ID].permissionsFor.mockReturnValue(
          new PermissionsBitField(PermissionsBitField.All),
        );
      },
    ],
    [
      "ticket setup is gone",
      (s: Awaited<ReturnType<typeof arrange>>) => {
        s.db.tables.config.splice(0);
      },
    ],
    [
      "the bot lost permissions",
      (s: Awaited<ReturnType<typeof arrange>>) => {
        s.guild.members.me.permissions = new PermissionsBitField(PermissionFlagsBits.ViewChannel);
      },
    ],
  ])("creates nothing when %s after the ticket was reserved", async (_name, change) => {
    const setup = await arrange();
    setup.guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await setup.lifecycle.open(setup.request());
    change(setup);

    setup.advance(10 * MINUTE);
    await setup.service().recoverPending(setup.client);

    expect(setup.guild.channels.create).toHaveBeenCalledTimes(1);
    expect(setup.tickets[0]).toMatchObject({ status: "PROVISIONING", channelId: null, attemptCount: 1 });
    expect(setup.tickets[0].openKey).not.toBeNull();
  });

  it("still finishes a channel that already exists after the type is disabled", async () => {
    const { service, client, db, guild, tickets } = await unconfirmedChannel();
    db.tables.type[0].enabled = false;

    await service().recoverPending(client);

    expect(tickets[0].status).toBe("OPEN");
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });
});

describe("mirror runtime", () => {
  const MIRROR = { POLLING_ENV: "dev", POLLING_MODE: "mirror" } as NodeJS.ProcessEnv;

  it("cannot open a ticket", async () => {
    const { service, request, tickets, guild } = await arrange();

    await expect(service(MIRROR).open(request())).rejects.toThrow("not available yet");

    expect(tickets).toHaveLength(0);
    expect(guild.channels.create).not.toHaveBeenCalled();
  });

  it("cannot claim a ticket", async () => {
    const { service, guild, ticket } = await openTicket();

    await expect(
      service(MIRROR).claim({
        guild,
        ticketId: ticket.id,
        userId: STAFF_ONE,
        messageId: ticket.openingMessageId,
        channelId: ticket.channelId,
      }),
    ).rejects.toThrow("not available yet");
    expect(ticket.claimedByUserId).toBeNull();
  });

  it("does not recover tickets", async () => {
    const { service, client, db, guild } = await unconfirmedChannel();
    db.ticket.updateMany.mockClear();

    await service(MIRROR).recoverPending(client);

    expect(db.ticket.updateMany).not.toHaveBeenCalled();
    expect(guild.channels.create).toHaveBeenCalledTimes(1);
  });
});

describe("ticket claiming", () => {
  it("gives the ticket to exactly one of two staff claiming at once", async () => {
    const { claim, ticket } = await openTicket();

    const results = await Promise.all([claim(STAFF_ONE), claim(STAFF_TWO)]);

    expect(results.map((result) => result.outcome).sort()).toEqual(["claimed", "taken"]);
    const winner = results.find((result) => result.outcome === "claimed")!.ticket.claimedByUserId;
    expect(ticket.claimedByUserId).toBe(winner);
  });

  it("reports a repeat claim by the holder without changing it", async () => {
    const { claim, ticket } = await openTicket();
    await claim(STAFF_ONE);
    const claimedAt = ticket.claimedAt;

    await expect(claim(STAFF_ONE)).resolves.toMatchObject({ outcome: "already_yours" });
    expect(ticket.claimedAt).toBe(claimedAt);
  });

  it("allows an administrator", async () => {
    const { claim } = await openTicket();
    await expect(claim(ADMIN)).resolves.toMatchObject({ outcome: "claimed" });
  });

  it.each([
    ["the opener", ALICE],
    ["an unrelated member", BOB],
    ["someone who left the server", "500000000000000099"],
  ])("rejects %s", async (_name, userId) => {
    const { claim, ticket } = await openTicket();

    await expect(claim(userId)).rejects.toThrow();
    expect(ticket.claimedByUserId).toBeNull();
  });

  it("rejects a staff member whose role was just removed", async () => {
    const { claim, members, ticket } = await openTicket();
    members.set(STAFF_ONE, { roleIds: [] });

    await expect(claim(STAFF_ONE)).rejects.toThrow("Only this ticket's staff");
    expect(ticket.claimedByUserId).toBeNull();
  });

  it("does not give a role added to the type later access to an existing ticket", async () => {
    const { claim, config, guild, members } = await openTicket();
    await config.updateType(guild, "support", { staffRoleIds: [OTHER_ROLE_ID] });
    members.set(BOB, { roleIds: [OTHER_ROLE_ID] });

    await expect(claim(BOB)).rejects.toThrow("Only this ticket's staff");
    await expect(claim(STAFF_ONE)).resolves.toMatchObject({ outcome: "claimed" });
  });

  it.each([
    ["another message", { messageId: "400000000000000999" }],
    ["another channel", { channelId: PANEL_CHANNEL_ID }],
    ["an unknown ticket", { ticketId: "missing" }],
  ])("rejects a button used from %s", async (_name, overrides) => {
    const { claim, ticket } = await openTicket();

    await expect(claim(STAFF_ONE, overrides)).rejects.toThrow("no longer valid");
    expect(ticket.claimedByUserId).toBeNull();
  });

  it("rejects a claim from another server or on a ticket that is not open", async () => {
    const { claim, guild, ticket } = await openTicket();

    await expect(claim(STAFF_ONE, { guild: { ...guild, id: "100000000000000099" } })).rejects.toThrow();
    ticket.status = "FAILED";
    await expect(claim(STAFF_ONE)).rejects.toThrow("not open");
    expect(ticket.claimedByUserId).toBeNull();
  });
});
