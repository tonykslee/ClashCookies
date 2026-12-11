import { ChannelType, Collection, SnowflakeUtil } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketPanelService, buildTicketPanelPayload } from "../src/services/tickets/TicketPanelService";
import {
  BOT_ID,
  CATEGORY_ID,
  GUILD_ID,
  PANEL_CHANNEL_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeChannel,
  fakeGuild,
  fakeTicketDb,
} from "./helpers/ticketFakes";

const SECOND_CHANNEL_ID = "300000000000000009";
const PROD = { POLLING_ENV: "prod" } as NodeJS.ProcessEnv;

/** Purpose: build a fake bot message that remembers edits. */
function fakeMessage(id: string, components: unknown[] = []) {
  const message: any = { id, author: { id: BOT_ID }, components };
  message.edit = vi.fn(async () => message);
  return message;
}

/** Purpose: mint a message id that sorts by creation time, like Discord's. */
function nextMessageId(): string {
  return SnowflakeUtil.generate({ timestamp: Date.now() }).toString();
}

/** Purpose: build the component row Discord returns for a posted panel. */
function panelRows(panelId: string) {
  return [{ components: [{ customId: `ticket:open:${panelId}` }] }];
}

/** Purpose: a time safely after an interrupted send has had a chance to land. */
function later(): Date {
  return new Date(Date.now() + 10 * 60_000);
}

/** Purpose: prepare a configured guild with one enabled type on one panel. */
async function arrange() {
  const db = fakeTicketDb();
  const config = new TicketConfigService(db);
  const guild = fakeGuild({
    [SECOND_CHANNEL_ID]: fakeChannel({ id: SECOND_CHANNEL_ID, type: ChannelType.GuildText }),
  });
  await config.saveGuildSetup(guild, { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] });
  const panel = await config.savePanel(guild, {
    key: "main",
    channelId: PANEL_CHANNEL_ID,
    title: "Support",
    description: "Pick one",
    imageUrl: "https://example.com/art.png",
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

  const channel = guild.channelMap[PANEL_CHANNEL_ID];
  const posted = new Map<string, any>();
  /** Purpose: add a panel message to the channel as a successful send would. */
  const post = () => {
    const message = fakeMessage(nextMessageId(), panelRows(panel.id));
    posted.set(message.id, message);
    return message;
  };
  /** Purpose: bury earlier messages under unrelated traffic. */
  const chatter = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      const id = nextMessageId();
      posted.set(id, { id, author: { id: "someone" }, components: [] });
    }
  };
  channel.send.mockImplementation(async () => post());
  channel.messages.fetch.mockImplementation(async (input: any) => {
    if (input.message) {
      const found = posted.get(input.message);
      if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
      return found;
    }
    // Discord returns the oldest messages after the cursor, listed newest first.
    const ordered = [...posted.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const page = input.after
      ? ordered.filter((message) => BigInt(message.id) > BigInt(input.after)).slice(0, input.limit)
      : ordered.slice(-input.limit);
    return new Collection(page.reverse().map((message) => [message.id, message]));
  });

  /** Purpose: simulate a crash between a successful send and saving its message id. */
  const failNextRecord = () => {
    const original = db.ticketPanel.updateMany.getMockImplementation()!;
    let failed = false;
    db.ticketPanel.updateMany.mockImplementation(async (args: any) => {
      if (!failed && args.data.messageId) {
        failed = true;
        throw new Error("database unavailable");
      }
      return original(args);
    });
  };
  /** Purpose: simulate another worker taking over after this claim expired. */
  const stealClaim = () => {
    Object.assign(db.tables.panel[0], { publishClaimToken: "newer-worker", publishClaimedAt: new Date() });
  };
  const service = new TicketPanelService(db, config, PROD);
  return { db, config, guild, channel, posted, panel, service, post, chatter, failNextRecord, stealClaim };
}

describe("ticket panel rendering", () => {
  it("states that opening is unavailable and disables the menu outside development", () => {
    const panel = { id: "p1", title: "Support", description: "Pick one", imageUrl: null };
    const types = [{ id: "t1", label: "Help", description: "General", emoji: "🎫" }];
    for (const env of [PROD, { POLLING_ENV: "staging" }, {}] as NodeJS.ProcessEnv[]) {
      const payload = buildTicketPanelPayload(panel, types, env);
      expect(payload.components[0]?.toJSON().components[0]).toMatchObject({ disabled: true, custom_id: "ticket:open:p1" });
      expect(payload.embeds[0]?.toJSON().footer?.text).toContain("not available yet");
      expect(payload.allowedMentions).toEqual({ parse: [] });
    }
    const dev = buildTicketPanelPayload(panel, types, { POLLING_ENV: "dev" } as NodeJS.ProcessEnv);
    expect(dev.components[0]?.toJSON().components[0]).toMatchObject({ disabled: false });
  });
});

describe("ticket panel publishing", () => {
  it("posts once, then edits the same message", async () => {
    const { service, guild, channel, posted, db } = await arrange();
    const first = await service.publish(guild, "main");
    expect(first.outcome).toBe("created");
    await expect(service.publish(guild, "main")).resolves.toMatchObject({
      outcome: "updated",
      messageId: first.messageId,
    });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(posted.get(first.messageId).edit).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0]).toMatchObject({
      messageId: first.messageId,
      publishClaimToken: null,
      pendingSendAt: null,
    });
  });

  it("colors the panel with the guild default, and drops the color when the default is cleared", async () => {
    const { service, config, guild, channel, posted } = await arrange();
    await config.setDefaultEmbedColor(guild.id, "#ff8800");
    const first = await service.publish(guild, "main");
    expect(channel.send.mock.calls[0][0].embeds[0].toJSON().color).toBe(0xff8800);

    await config.setDefaultEmbedColor(guild.id, null);
    await service.publish(guild, "main");
    expect(posted.get(first.messageId).edit.mock.calls[0][0].embeds[0].toJSON()).not.toHaveProperty("color");
  });

  it("reposts a deleted panel message", async () => {
    const { service, guild, posted, db } = await arrange();
    const first = await service.publish(guild, "main");
    posted.delete(first.messageId);
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "created" });
    expect(db.tables.panel[0].messageId).not.toBeNull();
  });

  it("recovers a sent but unrecorded panel buried under more than 50 newer messages", async () => {
    const { service, guild, channel, chatter, failNextRecord, db } = await arrange();
    failNextRecord();
    await expect(service.publish(guild, "main")).rejects.toThrow("database unavailable");
    chatter(250);

    await expect(service.publish(guild, "main", later())).resolves.toMatchObject({ outcome: "recovered" });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0]).toMatchObject({ pendingSendAt: null, pendingSendChannelId: null });
    expect(db.tables.panel[0].messageId).not.toBeNull();
  });

  it("posts nothing when history is too long to rule out an earlier send", async () => {
    const { service, guild, channel, posted, chatter, failNextRecord, db } = await arrange();
    failNextRecord();
    await expect(service.publish(guild, "main")).rejects.toThrow("database unavailable");
    posted.clear();
    chatter(2001);

    await expect(service.publish(guild, "main", later())).rejects.toThrow("Nothing was posted");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0].pendingSendAt).not.toBeNull();
  });

  it("posts nothing when recovery history cannot be read", async () => {
    const { service, guild, channel, failNextRecord, db } = await arrange();
    failNextRecord();
    await expect(service.publish(guild, "main")).rejects.toThrow("database unavailable");
    channel.messages.fetch.mockRejectedValue(new Error("timeout"));

    await expect(service.publish(guild, "main", later())).rejects.toThrow("Nothing was posted");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0].pendingSendAt).not.toBeNull();
  });

  it("waits after an unconfirmed send, then reposts once history shows it never arrived", async () => {
    const { service, guild, channel, db } = await arrange();
    channel.send.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(service.publish(guild, "main")).rejects.toThrow("did not confirm");
    expect(db.tables.panel[0].pendingSendAt).not.toBeNull();

    await expect(service.publish(guild, "main")).rejects.toThrow("Nothing was posted");
    expect(channel.send).toHaveBeenCalledTimes(1);

    await expect(service.publish(guild, "main", later())).resolves.toMatchObject({ outcome: "created" });
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it("does not send after losing its claim", async () => {
    const { service, guild, channel, db, stealClaim } = await arrange();
    const findTypes = db.ticketType.findMany.getMockImplementation()!;
    db.ticketType.findMany.mockImplementationOnce(async (args: any) => {
      stealClaim();
      return findTypes(args);
    });

    await expect(service.publish(guild, "main")).rejects.toThrow("took over");
    expect(channel.send).not.toHaveBeenCalled();
    expect(db.tables.panel[0].publishClaimToken).toBe("newer-worker");
  });

  it("does not edit after losing its claim", async () => {
    const { service, guild, posted, db, stealClaim } = await arrange();
    const first = await service.publish(guild, "main");
    const findTypes = db.ticketType.findMany.getMockImplementation()!;
    db.ticketType.findMany.mockImplementationOnce(async (args: any) => {
      stealClaim();
      return findTypes(args);
    });

    await expect(service.publish(guild, "main")).rejects.toThrow("took over");
    expect(posted.get(first.messageId).edit).not.toHaveBeenCalled();
  });

  it("does not report success when the claim is lost while sending", async () => {
    const { service, guild, channel, db, post, stealClaim } = await arrange();
    channel.send.mockImplementationOnce(async () => {
      stealClaim();
      return post();
    });

    await expect(service.publish(guild, "main")).rejects.toThrow("took over");
    expect(db.tables.panel[0]).toMatchObject({ messageId: null, publishClaimToken: "newer-worker" });

    // The next owner adopts that message rather than posting another.
    await expect(service.publish(guild, "main", later())).resolves.toMatchObject({ outcome: "recovered" });
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it("posts nothing when the existing message cannot be checked", async () => {
    const { service, guild, channel, db } = await arrange();
    const first = await service.publish(guild, "main");
    channel.messages.fetch.mockRejectedValue(Object.assign(new Error("Missing Access"), { code: 50001 }));
    await expect(service.publish(guild, "main")).rejects.toThrow("Nothing was posted");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0]).toMatchObject({ messageId: first.messageId, publishClaimToken: null });
  });

  it("refuses a concurrent publish and takes over a stale claim", async () => {
    const { service, guild, channel, db } = await arrange();
    const now = new Date("2026-12-10T12:00:00Z");
    Object.assign(db.tables.panel[0], { publishClaimToken: "other", publishClaimedAt: now });
    await expect(service.publish(guild, "main", now)).rejects.toThrow("already being published");
    expect(channel.send).not.toHaveBeenCalled();
    await expect(service.publish(guild, "main", new Date(now.getTime() + 3 * 60_000))).resolves.toMatchObject({
      outcome: "created",
    });
  });

  it("releases the claim after Discord rejects the message", async () => {
    const { service, guild, channel, db } = await arrange();
    channel.send.mockRejectedValueOnce(Object.assign(new Error("Invalid Form Body"), { code: 50035, status: 400 }));
    await expect(service.publish(guild, "main")).rejects.toThrow("Discord rejected");
    expect(db.tables.panel[0]).toMatchObject({ messageId: null, publishClaimToken: null });
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "created" });
  });

  it("removes the old message before moving a panel", async () => {
    const { service, config, guild, channel } = await arrange();
    const first = await service.publish(guild, "main");
    await config.savePanel(guild, {
      key: "main",
      channelId: SECOND_CHANNEL_ID,
      title: "Support",
      description: "Pick one",
      imageUrl: null,
    });
    const second = guild.channelMap[SECOND_CHANNEL_ID];
    second.messages.fetch.mockResolvedValue(new Collection());
    second.send.mockResolvedValue(fakeMessage("moved"));

    channel.messages.delete.mockRejectedValueOnce(Object.assign(new Error("Missing Permissions"), { code: 50013 }));
    await expect(service.publish(guild, "main")).rejects.toThrow("Could not remove the previous panel");
    expect(second.send).not.toHaveBeenCalled();

    await expect(service.publish(guild, "main")).resolves.toMatchObject({ channelId: SECOND_CHANNEL_ID });
    expect(channel.messages.delete).toHaveBeenLastCalledWith(first.messageId);
  });

  it("requires an enabled type", async () => {
    const { service, config, guild, channel } = await arrange();
    await config.setTypeEnabled(guild, "support", false);
    await expect(service.publish(guild, "main")).rejects.toThrow("at least one ticket type");
    expect(channel.send).not.toHaveBeenCalled();
  });
});
