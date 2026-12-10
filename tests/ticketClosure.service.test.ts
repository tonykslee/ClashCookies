import { gunzipSync } from "node:zlib";
import {
  ChannelType,
  Collection,
  IntentsBitField,
  PermissionFlagsBits,
  PermissionsBitField,
  SnowflakeUtil,
} from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketLifecycleService } from "../src/services/tickets/TicketLifecycleService";
import { isMessageContentIntentRequested } from "../src/services/tickets/ticketAvailability";
import {
  BOT_ID,
  CATEGORY_ID,
  GUILD_ID,
  PANEL_CHANNEL_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeGuild,
  fakeTicketDb,
} from "./helpers/ticketFakes";

const DEV = { POLLING_ENV: "dev" } as NodeJS.ProcessEnv;
const OPENER = "500000000000000001";
const STRANGER = "500000000000000002";
const STAFF = "500000000000000010";
const ADMIN = "500000000000000012";
const MINUTE = 60_000;
const ATTACHMENT_URL = "https://cdn.discordapp.com/attachments/111/222/war-base.png";

/** Purpose: an error shaped like a Discord REST refusal. */
function refused(code: number, status = 400) {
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
function chatMessage(content: string, extra: Record<string, unknown> = {}) {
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
      },
      threads: { fetchActive: vi.fn(none), fetchArchived: vi.fn(none) },
      messages: { fetch: history(messages) },
      send: vi.fn(async (payload: any) => {
        const message = chatMessage("", {
          author: { id: BOT_ID, username: "Dusk" },
          embeds: payload.embeds.map((embed: any) => embed.toJSON()),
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
    /** Purpose: let time pass and run the sweep, as a restarted bot would. */
    restart: async (ms = MINUTE) => {
      time += ms;
      await service().recoverPending(client);
    },
  };
}

/** Purpose: read the uploaded transcript back as text. */
function uploadedHtml(message: any): string {
  const file = message.payload.files[0];
  return (file.name.endsWith(".gz") ? gunzipSync(file.attachment) : file.attachment).toString("utf8");
}

afterEach(() => vi.restoreAllMocks());

describe("closing a ticket", () => {
  it.each([
    ["the opener", OPENER],
    ["ticket staff", STAFF],
    ["an administrator", ADMIN],
  ])("lets %s close it: transcript first, then the channel", async (_name, userId) => {
    const { lifecycle, request, ticket, log, channel, transcripts, say } = await arrange();
    say("please help");
    channel.delete.mockImplementationOnce(async () => {
      // The archive must already be recorded when the channel is removed.
      expect(ticket.transcriptMessageId).toBe(transcripts[0].id);
    });

    await expect(lifecycle.close(request(userId))).resolves.toEqual({ outcome: "closed", number: 1 });

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket).toMatchObject({
      status: "CLOSED",
      openKey: null,
      closedByUserId: userId,
      transcriptChannelId: TRANSCRIPT_ID,
      workClaimToken: null,
    });
    expect(transcripts[0].payload.allowedMentions).toEqual({ parse: [] });
    expect(uploadedHtml(transcripts[0])).toContain("please help");
  });

  it("lets the member open another ticket afterwards", async () => {
    const { lifecycle, request, openRequest } = await arrange();
    await lifecycle.close(request());

    await expect(lifecycle.open(openRequest)).resolves.toMatchObject({ outcome: "opened", number: 2 });
  });

  it("keeps attachment and image links out of the transcript, the database and the logs", async () => {
    const output: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(" ")));
    }
    const { lifecycle, request, db, transcripts, say } = await arrange();
    say(`my base ${ATTACHMENT_URL} and imgur.com/secret`, {
      attachments: new Collection([["9", { name: "war-base.png", url: ATTACHMENT_URL }]]),
      embeds: [{ image: { url: ATTACHMENT_URL } }],
    });

    await lifecycle.close(request());

    const leaked = /discordapp|war-base|imgur/;
    expect(uploadedHtml(transcripts[0])).not.toMatch(leaked);
    expect(transcripts[0].payload.content).not.toMatch(leaked);
    expect(transcripts[0].payload.files).toHaveLength(1);
    expect(JSON.stringify(db.tables)).not.toMatch(leaked);
    expect(output.join("\n")).not.toMatch(leaked);
  });

  it("stops everyone but the bot from posting before reading the history", async () => {
    const { lifecycle, request, channel, guild } = await arrange();

    await lifecycle.close(request());

    const [overwrites] = channel.permissionOverwrites.set.mock.calls[0];
    const byId = new Map(overwrites.map((entry: any) => [entry.id, new PermissionsBitField(entry.deny)]));
    for (const id of [guild.id, OPENER, STAFF_ROLE_ID]) {
      expect((byId.get(id) as PermissionsBitField).has(PermissionFlagsBits.SendMessages)).toBe(true);
    }
    expect((byId.get(BOT_ID) as PermissionsBitField).has(PermissionFlagsBits.SendMessages)).toBe(false);
    const opener = overwrites.find((entry: any) => entry.id === OPENER);
    expect(new PermissionsBitField(opener.allow).has(PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(new PermissionsBitField(opener.allow).has(PermissionFlagsBits.SendMessages)).toBe(false);
    const lockedAt = channel.permissionOverwrites.set.mock.invocationCallOrder[0];
    expect(lockedAt).toBeLessThan(channel.messages.fetch.mock.invocationCallOrder.at(-1));
  });

  it("archives every page of a long ticket in order", async () => {
    const { lifecycle, request, transcripts, say } = await arrange();
    for (let index = 0; index < 250; index += 1) say(`line-${index}-end`);

    await lifecycle.close(request());

    const html = uploadedHtml(transcripts[0]);
    const found = [...html.matchAll(/line-(\d+)-end/g)].map((match) => Number(match[1]));
    expect(found).toEqual(Array.from({ length: 250 }, (_, index) => index));
  });

  it("compresses a transcript that is over the upload limit", async () => {
    const { lifecycle, request, transcripts, say } = await arrange();
    for (let index = 0; index < 2300; index += 1) say("a".repeat(4000));

    await lifecycle.close(request());

    const file = transcripts[0].payload.files[0];
    expect(file.name).toMatch(/\.html\.gz$/);
    expect(file.attachment.length).toBeLessThan(8 * 1024 * 1024);
  });

  it("keeps a ticket that is too large to archive", async () => {
    const { lifecycle, request, log, channel, say, ticket } = await arrange();
    for (let index = 0; index < 5000; index += 1) say("x");

    await expect(lifecycle.close(request())).rejects.toThrow("too large");

    expect(log.send).not.toHaveBeenCalled();
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket.status).toBe("CLOSING");
  });
});

describe("who and what may be closed", () => {
  /** Purpose: assert a refused close changed nothing. */
  function expectUntouched(setup: Awaited<ReturnType<typeof arrange>>) {
    expect(setup.ticket.status).toBe("OPEN");
    expect(setup.channel.permissionOverwrites.set).not.toHaveBeenCalled();
    expect(setup.log.send).not.toHaveBeenCalled();
    expect(setup.channel.delete).not.toHaveBeenCalled();
  }

  it.each([
    ["an unrelated member", STRANGER],
    ["someone who left the server", "500000000000000099"],
  ])("refuses %s", async (_name, userId) => {
    const setup = await arrange();

    await expect(setup.lifecycle.close(setup.request(userId))).rejects.toThrow();
    expectUntouched(setup);
  });

  it("refuses staff whose role was just removed", async () => {
    const setup = await arrange();
    setup.members.set(STAFF, { roleIds: [] });

    await expect(setup.lifecycle.close(setup.request(STAFF))).rejects.toThrow("Only the person who opened");
    expectUntouched(setup);
  });

  it.each([
    ["from another channel", { channelId: PANEL_CHANNEL_ID }],
    ["for an unknown ticket", { ticketId: "missing" }],
    ["from another message", { messageId: "400000000000000999" }],
  ])("refuses a button used %s", async (_name, overrides) => {
    const setup = await arrange();

    await expect(setup.lifecycle.authorizeClose({ ...setup.request(), ...overrides })).rejects.toThrow(
      "no longer valid",
    );
    expectUntouched(setup);
  });

  it.each([
    ["production", { POLLING_ENV: "prod" } as NodeJS.ProcessEnv],
    ["a mirror runtime", { POLLING_ENV: "dev", POLLING_MODE: "mirror" } as NodeJS.ProcessEnv],
  ])("refuses in %s", async (_name, env) => {
    const setup = await arrange();

    await expect(setup.service(env).close(setup.request())).rejects.toThrow("not available yet");
    expectUntouched(setup);
  });

  it("refuses without the Message Content intent, which would archive empty messages", async () => {
    const setup = await arrange();
    setup.guild.client.options = { intents: new IntentsBitField() };

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Message Content intent");
    expectUntouched(setup);
  });

  it("refuses while the transcript channel is visible beyond transcript staff", async () => {
    const setup = await arrange();
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("not set up safely");
    expectUntouched(setup);
  });

  it("refuses a channel that is no longer tagged as the ticket's", async () => {
    const setup = await arrange();
    setup.channel.topic = "general chat";

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("no longer tagged");
    expectUntouched(setup);
  });

  it("refuses while the ticket has threads that would not be archived", async () => {
    const setup = await arrange();
    setup.channel.threads.fetchArchived.mockResolvedValue({ threads: new Collection([["1", {}]]) });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("has threads");
    expectUntouched(setup);
  });

  it("refuses when the bot cannot read the history", async () => {
    const setup = await arrange();
    setup.channel.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionFlagsBits.ViewChannel));

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Read Message History");
    expectUntouched(setup);
  });

  it("does not upload if the transcript channel opens up while the history is read", async () => {
    const { lifecycle, request, log, channel, ticket } = await arrange();
    const fetch = channel.messages.fetch.getMockImplementation();
    channel.messages.fetch.mockImplementation(async (options: any) => {
      log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
      return fetch(options);
    });

    await expect(lifecycle.close(request())).rejects.toThrow("not set up safely");

    expect(log.send).not.toHaveBeenCalled();
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket.status).toBe("CLOSING");
  });
});

describe("concurrent and interrupted closure", () => {
  it("makes one archive when closed many times at once", async () => {
    const { lifecycle, request, log, channel, ticket } = await arrange();

    await Promise.all([OPENER, STAFF, ADMIN, OPENER, STAFF].map((userId) => lifecycle.close(request(userId))));

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not claim or reopen a ticket that is closing", async () => {
    const { lifecycle, request, openRequest, log, guild, ticket, channel } = await arrange();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request());

    await expect(
      lifecycle.claim({ guild, ticketId: ticket.id, userId: STAFF, channelId: channel.id, messageId: ticket.openingMessageId }),
    ).rejects.toThrow("not open");
    await expect(lifecycle.open(openRequest)).resolves.toMatchObject({ outcome: "existing", number: 1 });
  });

  it("adopts an upload that arrived without confirmation", async () => {
    const { lifecycle, request, log, upload, transcripts, channel, ticket, restart } = await arrange();
    log.send.mockImplementationOnce(async (payload: any) => {
      await upload(payload);
      throw new Error("connection reset");
    });

    await expect(lifecycle.close(request())).resolves.toMatchObject({ outcome: "pending" });
    expect(channel.delete).not.toHaveBeenCalled();
    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: transcripts[0].id });
  });

  it("waits before repeating an upload that may still arrive, then uploads once", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(new Error("timeout"));
    await lifecycle.close(request());

    await restart(MINUTE);
    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).not.toHaveBeenCalled();

    await restart(10 * MINUTE);
    expect(log.send).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("keeps the channel when the upload is refused, and finishes on retry", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(refused(40005, 413));

    await expect(lifecycle.close(request())).rejects.toThrow("refused the transcript upload");
    expect(channel.delete).not.toHaveBeenCalled();
    expect(ticket).toMatchObject({ status: "CLOSING", transcriptMessageId: null, attemptCount: 1 });

    await restart();
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not delete the channel until the upload is recorded, and does not upload twice", async () => {
    const { db, lifecycle, request, log, channel, ticket, restart } = await arrange();
    const write = db.ticket.updateMany.getMockImplementation();
    db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.transcriptMessageId) throw new Error("database went away");
      return write(args);
    });
    await expect(lifecycle.close(request())).rejects.toThrow("Closing did not finish");
    expect(channel.delete).not.toHaveBeenCalled();
    db.ticket.updateMany.mockImplementation(write);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("retries a failed channel deletion without archiving again", async () => {
    const { lifecycle, request, log, channel, ticket, restart } = await arrange();
    channel.delete.mockRejectedValueOnce(refused(50013, 403));

    await expect(lifecycle.close(request())).rejects.toThrow("could not be deleted");
    expect(ticket).toMatchObject({ status: "CLOSING" });
    expect(ticket.openKey).not.toBeNull();

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(channel.delete).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("uploads again if the recorded transcript was removed before the channel was deleted", async () => {
    const { lifecycle, request, log, channel, transcripts, ticket, restart } = await arrange();
    channel.delete.mockRejectedValueOnce(refused(50013, 403));
    await lifecycle.close(request()).catch(() => undefined);
    transcripts.splice(0);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(2);
    expect(ticket.status).toBe("CLOSED");
  });

  it("finishes after a restart that happened between deleting and recording", async () => {
    const { db, lifecycle, request, log, ticket, restart } = await arrange();
    const write = db.ticket.updateMany.getMockImplementation();
    db.ticket.updateMany.mockImplementation(async (args: any) => {
      if (args.data.status === "CLOSED") throw new Error("database went away");
      return write(args);
    });
    await lifecycle.close(request()).catch(() => undefined);
    db.ticket.updateMany.mockImplementation(write);

    await restart();

    expect(log.send).toHaveBeenCalledTimes(1);
    expect(ticket.status).toBe("CLOSED");
  });

  it("does not call a ticket closed if its channel vanished before it was archived", async () => {
    const { lifecycle, request, log, guild, channel, ticket, restart } = await arrange();
    log.send.mockRejectedValueOnce(refused(50013, 403));
    await lifecycle.close(request()).catch(() => undefined);
    delete guild.channelMap[channel.id];

    await restart();

    expect(ticket).toMatchObject({ status: "FAILED", openKey: null, lastErrorCode: "channel_deleted_before_archive" });
  });
});

/** Purpose: close a ticket whose channel refuses its first deletion, leaving an archive recorded. */
async function archivedButNotDeleted() {
  const setup = await arrange();
  setup.say("before capture");
  setup.channel.delete.mockRejectedValueOnce(refused(50013, 403));
  await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("could not be deleted");
  expect(setup.ticket.transcriptMessageId).not.toBeNull();
  return setup;
}

/** Purpose: assert the channel survived every attempt after the one that was refused. */
function expectKept(setup: Awaited<ReturnType<typeof arrange>>, attempts = 1) {
  expect(setup.channel.delete).toHaveBeenCalledTimes(attempts);
  expect(setup.ticket.status).toBe("CLOSING");
}

const SOME_THREAD = { threads: new Collection([["1", {}]]) };
const NO_THREADS = { threads: new Collection() };

describe("history posted after the transcript was captured", () => {
  it("is archived again before a retried deletion", async () => {
    const setup = await archivedButNotDeleted();
    setup.say("posted by an admin later");

    await setup.restart();

    expect(setup.transcripts).toHaveLength(2);
    expect(uploadedHtml(setup.transcripts[1])).toContain("posted by an admin later");
    expect(setup.ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: setup.transcripts[1].id });
  });

  it("is noticed even when it arrives during the upload itself", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      setup.say("slipped in during upload");
      return setup.upload(payload);
    });
    setup.channel.delete.mockImplementationOnce(async () => {
      expect(uploadedHtml(setup.transcripts.at(-1))).toContain("slipped in during upload");
    });

    await expect(setup.lifecycle.close(setup.request())).resolves.toMatchObject({ outcome: "closed" });

    expect(setup.transcripts).toHaveLength(2);
  });

  it("includes an edit to a message that was already captured", async () => {
    const setup = await archivedButNotDeleted();
    setup.messages.at(-1).content = "rewritten afterwards";

    await setup.restart();

    expect(uploadedHtml(setup.transcripts.at(-1))).toContain("rewritten afterwards");
    expect(setup.ticket.status).toBe("CLOSED");
  });

  it("keeps the channel while messages keep arriving", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementation(async (payload: any) => {
      setup.say("still talking");
      return setup.upload(payload);
    });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("still changing");

    expect(setup.log.send).toHaveBeenCalledTimes(2);
    expectKept(setup, 0);
  });
});

describe("the archive at the moment of deletion", () => {
  it("must still be restricted, even straight after the first upload", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));
      return setup.upload(payload);
    });

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("not set up safely");

    expectKept(setup, 0);
  });

  it("must still be restricted on a retry", async () => {
    const setup = await archivedButNotDeleted();
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await setup.restart();

    expectKept(setup);
    expect(setup.log.send).toHaveBeenCalledTimes(1);
  });

  it("must be restricted when an unconfirmed upload is recovered", async () => {
    const setup = await arrange();
    setup.log.send.mockImplementationOnce(async (payload: any) => {
      await setup.upload(payload);
      throw new Error("connection reset");
    });
    await setup.lifecycle.close(setup.request());
    setup.log.permissionsFor.mockReturnValue(new PermissionsBitField(PermissionsBitField.All));

    await setup.restart();

    expectKept(setup, 0);
  });

  it("must be in the transcript channel that is configured now", async () => {
    const setup = await archivedButNotDeleted();
    const other = "300000000000000099";
    setup.guild.channelMap[other] = { ...setup.log, id: other };
    setup.db.tables.config[0].transcriptChannelId = other;

    await setup.restart();

    expectKept(setup);
    expect(setup.log.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["lost its attachment", (message: any) => (message.attachments = new Collection())],
    ["carries a different file", (message: any) => (message.attachments = new Collection([["x", { name: "x.png" }]]))],
    ["was not posted by the bot", (message: any) => (message.author = { id: STRANGER })],
  ])("is uploaded again if its message %s", async (_name, damage) => {
    const setup = await archivedButNotDeleted();
    damage(setup.transcripts[0]);

    await setup.restart();

    expect(setup.log.send).toHaveBeenCalledTimes(2);
    expect(setup.ticket).toMatchObject({ status: "CLOSED", transcriptMessageId: setup.transcripts[1].id });
  });

  it("keeps the channel when the archive cannot be checked", async () => {
    const setup = await archivedButNotDeleted();
    setup.log.messages.fetch.mockRejectedValue(refused(50013, 403));

    await setup.restart();

    expectKept(setup);
  });

  it("is not reported closed if the channel and the archive are both gone", async () => {
    const setup = await archivedButNotDeleted();
    delete setup.guild.channelMap[setup.channel.id];
    setup.transcripts.splice(0);

    await setup.restart();

    expect(setup.ticket).toMatchObject({ status: "FAILED", lastErrorCode: "archive_missing" });
  });
});

describe("threads at the moment of deletion", () => {
  it.each([
    ["an active thread", "active"],
    ["an archived public thread", "public"],
    ["an archived private thread", "private"],
  ])("keeps the channel when %s appears before a retry", async (_name, kind) => {
    const setup = await archivedButNotDeleted();
    if (kind === "active") setup.channel.threads.fetchActive.mockResolvedValue(SOME_THREAD);
    else {
      setup.channel.threads.fetchArchived.mockImplementation(async (options: any) =>
        options.type === kind ? SOME_THREAD : NO_THREADS,
      );
    }

    await setup.restart();

    expectKept(setup);
  });

  it("asks for every private thread, not only joined ones", async () => {
    const setup = await arrange();

    await setup.lifecycle.close(setup.request());

    expect(setup.channel.threads.fetchArchived).toHaveBeenCalledWith({ type: "private", fetchAll: true }, false);
  });

  it("refuses without Manage Threads, since private threads would be hidden", async () => {
    const setup = await arrange();
    setup.channel.permissionsFor.mockReturnValue(
      new PermissionsBitField(PermissionsBitField.All).remove(
        PermissionFlagsBits.ManageThreads,
        PermissionFlagsBits.Administrator,
      ),
    );

    await expect(setup.lifecycle.close(setup.request())).rejects.toThrow("Manage Threads");
    expect(setup.ticket.status).toBe("OPEN");
    expect(setup.channel.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["listing fails", async () => Promise.reject(refused(50013, 403))],
    ["the list is incomplete", async () => ({ threads: new Collection(), hasMore: true })],
  ])("keeps the channel when %s", async (_name, answer) => {
    const setup = await archivedButNotDeleted();
    setup.channel.threads.fetchArchived.mockImplementation(answer);

    await setup.restart();

    expectKept(setup);
  });

  it("never tells staff to delete or export anything", async () => {
    const setup = await arrange();
    setup.channel.threads.fetchActive.mockResolvedValue(SOME_THREAD);

    const error = await setup.lifecycle.close(setup.request()).catch((caught) => caught);

    expect(error.message).toContain("has threads");
    expect(error.message).not.toMatch(/delete|export|save/i);
  });
});

describe("opening without the Message Content intent", () => {
  it("creates no ticket or channel", async () => {
    const setup = await arrange();
    await setup.lifecycle.close(setup.request());
    setup.guild.client.options = { intents: new IntentsBitField() };

    await expect(setup.lifecycle.open(setup.openRequest)).rejects.toThrow("No ticket was created");

    expect(setup.db.tables.ticket).toHaveLength(1);
    expect(setup.guild.channels.create).toHaveBeenCalledTimes(1);
  });

  it("does not let recovery finish an interrupted opening", async () => {
    const setup = await arrange();
    await setup.lifecycle.close(setup.request());
    setup.guild.channels.create.mockRejectedValueOnce(new Error("timeout"));
    await setup.lifecycle.open(setup.openRequest);
    setup.guild.client.options = { intents: new IntentsBitField() };

    await setup.restart(10 * MINUTE);

    expect(setup.guild.channels.create).toHaveBeenCalledTimes(2);
    expect(setup.db.tables.ticket[1]).toMatchObject({ status: "PROVISIONING", channelId: null });
  });
});

describe("Message Content intent opt-in", () => {
  it.each([
    [{}, false],
    [{ DISCORD_MESSAGE_CONTENT_INTENT: "false" }, false],
    [{ DISCORD_MESSAGE_CONTENT_INTENT: "true" }, true],
  ])("%o requests it: %s", (env, expected) => {
    expect(isMessageContentIntentRequested(env as NodeJS.ProcessEnv)).toBe(expected);
  });
});
