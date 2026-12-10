import { ChannelType, Collection } from "discord.js";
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
  channel.send.mockImplementation(async () => {
    const message = fakeMessage(`message-${posted.size + 1}`);
    posted.set(message.id, message);
    return message;
  });
  channel.messages.fetch.mockImplementation(async (input: any) => {
    if (!input.message) return new Collection();
    const found = posted.get(input.message);
    if (!found) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
    return found;
  });
  return { db, config, guild, channel, posted, panel, service: new TicketPanelService(db, config, PROD) };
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
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "created", messageId: "message-1" });
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "updated", messageId: "message-1" });
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(posted.get("message-1").edit).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0]).toMatchObject({ messageId: "message-1", publishClaimToken: null });
  });

  it("reposts a deleted panel message", async () => {
    const { service, guild, posted, db } = await arrange();
    await service.publish(guild, "main");
    posted.delete("message-1");
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "created" });
    expect(db.tables.panel[0].messageId).not.toBeNull();
  });

  it("adopts a sent but unrecorded message instead of posting a duplicate", async () => {
    const { service, guild, channel, panel } = await arrange();
    const orphan = fakeMessage("orphan", [{ components: [{ customId: `ticket:open:${panel.id}` }] }]);
    channel.messages.fetch.mockResolvedValue(new Collection([["orphan", orphan]]));
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "recovered", messageId: "orphan" });
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("posts nothing when the existing message cannot be checked", async () => {
    const { service, guild, channel, db } = await arrange();
    await service.publish(guild, "main");
    channel.messages.fetch.mockRejectedValue(Object.assign(new Error("Missing Access"), { code: 50001 }));
    await expect(service.publish(guild, "main")).rejects.toThrow("Nothing was posted");
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(db.tables.panel[0]).toMatchObject({ messageId: "message-1", publishClaimToken: null });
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
    channel.send.mockRejectedValueOnce(Object.assign(new Error("Invalid Form Body"), { code: 50035 }));
    await expect(service.publish(guild, "main")).rejects.toThrow("Discord rejected");
    expect(db.tables.panel[0]).toMatchObject({ messageId: null, publishClaimToken: null });
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ outcome: "created" });
  });

  it("removes the old message before moving a panel", async () => {
    const { service, config, guild, channel } = await arrange();
    await service.publish(guild, "main");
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
    expect(channel.messages.delete).toHaveBeenLastCalledWith("message-1");
  });

  it("requires an enabled type", async () => {
    const { service, config, guild, channel } = await arrange();
    await config.setTypeEnabled(guild, "support", false);
    await expect(service.publish(guild, "main")).rejects.toThrow("at least one ticket type");
    expect(channel.send).not.toHaveBeenCalled();
  });
});
