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

const APP_EMOJI = { id: "423456789012345678", name: "a_cheer", shortcode: ":a_cheer:", rendered: "<a:a_cheer:423456789012345678>", animated: true };

/** Purpose: a stand-in for the shared emoji resolver holding the bot's application emojis. */
function fakeResolver(entries: Array<typeof APP_EMOJI> = [APP_EMOJI], failing = false) {
  const check = () => {
    if (failing) throw new Error("fetch failed");
  };
  return {
    resolveByName: vi.fn(async (_client: unknown, name: string) => {
      check();
      return entries.find((entry) => entry.name.toLowerCase() === name.replace(/^:|:$/g, "").toLowerCase()) ?? null;
    }),
    listApplicationEmojis: vi.fn(async () => {
      check();
      return entries;
    }),
  };
}

/** Purpose: prepare a configured guild with one enabled type on one panel. */
async function arrange(resolver: ReturnType<typeof fakeResolver> = fakeResolver()) {
  const db = fakeTicketDb();
  const config = new TicketConfigService(db, resolver as any);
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
  const service = new TicketPanelService(db, config, PROD, resolver as any);
  return { resolver, db, config, guild, channel, posted, panel, service, post, chatter, failNextRecord, stealClaim };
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

describe("ticket panel emoji handling", () => {
  const CUSTOM = "<:crown:123456789012345678>";
  const ANIMATED = "<a:party:223456789012345678>";
  const DELETED = "<:gone:323456789012345678>";

  /** Purpose: make these custom emojis exist for the bot. */
  function knowEmojis(guild: any, ids: Array<[string, boolean]>) {
    guild.client.emojis = { cache: new Collection(ids.map(([id, available]) => [id, { id, available }])) };
  }

  /** Purpose: add enabled types to the main panel. */
  async function addTypes(world: Awaited<ReturnType<typeof arrange>>, specs: Array<[string, number, string | null]>) {
    for (const [key, order, emoji] of specs) {
      await world.config.createType(world.guild, {
        key,
        label: key.toUpperCase(),
        categoryId: CATEGORY_ID,
        staffRoleIds: [STAFF_ROLE_ID],
        panelKey: "main",
      });
      const row = world.db.tables.type.find((type: any) => type.key === key);
      Object.assign(row, { openingBody: "Hi", enabled: true, sortOrder: order, emoji });
    }
  }

  it("accepts Unicode, static and animated custom emoji that exist, and rejects ones that do not", async () => {
    const { config, guild } = await arrange();
    knowEmojis(guild, [["123456789012345678", true], ["223456789012345678", true]]);
    for (const emoji of ["🎫", CUSTOM, ANIMATED]) {
      await expect(config.updateType(guild, "support", { emoji })).resolves.toMatchObject({ emoji });
    }
    await expect(config.updateType(guild, "support", { emoji: DELETED })).rejects.toThrow(/not available to the bot/);
    knowEmojis(guild, [["123456789012345678", false]]);
    await expect(config.updateType(guild, "support", { emoji: CUSTOM })).rejects.toThrow(/not available/);
    // Clearing never needs the emoji to exist.
    await expect(config.updateType(guild, "support", { emoji: null })).resolves.toMatchObject({ emoji: null });
  });

  it("accepts application emoji by name, :shortcode:, or full animated token, and stores the canonical token", async () => {
    const { config, guild } = await arrange();
    for (const input of ["a_cheer", ":a_cheer:", "A_Cheer", APP_EMOJI.rendered]) {
      await expect(config.updateType(guild, "support", { emoji: input })).resolves.toMatchObject({ emoji: APP_EMOJI.rendered });
    }
  });

  it("rejects unknown application emoji names and malformed input without changing the type", async () => {
    const { config, guild, db } = await arrange();
    await expect(config.updateType(guild, "support", { emoji: "nope" })).rejects.toThrow(/No bot application emoji named `nope`.*`\/emoji`/);
    await expect(config.updateType(guild, "support", { emoji: "nope" })).rejects.not.toThrow(/emoji list/);
    await expect(config.updateType(guild, "support", { emoji: "not an emoji!" })).rejects.toThrow(/application emojis/);
    await expect(config.updateType(guild, "support", { emoji: "<a:gone:523456789012345678>" })).rejects.toThrow(/not available/);
    expect(db.tables.type[0].emoji ?? null).toBeNull();
  });

  it("reports a failed emoji lookup distinctly from an unavailable emoji", async () => {
    const { config, guild } = await arrange(fakeResolver([APP_EMOJI], true));
    await expect(config.updateType(guild, "support", { emoji: "a_cheer" })).rejects.toThrow(/Could not look up/);
    await expect(config.updateType(guild, "support", { emoji: APP_EMOJI.rendered })).rejects.toThrow(/Could not look up/);
    // Unicode and clearing never need the lookup.
    await expect(config.updateType(guild, "support", { emoji: "🎫" })).resolves.toMatchObject({ emoji: "🎫" });
    await expect(config.updateType(guild, "support", { emoji: null })).resolves.toMatchObject({ emoji: null });
  });

  it("publishes the animated application emoji in the dropdown", async () => {
    const world = await arrange();
    const { service, guild, channel, config } = world;
    await config.updateType(guild, "support", { emoji: "a_cheer" });
    const result = await service.publish(guild, "main");
    const options = channel.send.mock.calls[0][0].components[0].toJSON().components[0].options;
    expect(options[0].emoji).toMatchObject({ id: APP_EMOJI.id, name: "a_cheer", animated: true });
    expect(result.warnings).toEqual([]);
  });

  it("omits a confirmed deleted application emoji at publish with a warning", async () => {
    const world = await arrange();
    const { service, guild, channel, db, resolver } = world;
    Object.assign(db.tables.type[0], { emoji: APP_EMOJI.rendered });
    resolver.listApplicationEmojis.mockResolvedValueOnce([]);
    const result = await service.publish(guild, "main");
    expect(channel.send.mock.calls[0][0].components[0].toJSON().components[0].options[0].emoji).toBeUndefined();
    expect(result.warnings[0]).toContain("emoji:none");
  });

  it("reads the emoji inventory once per publication", async () => {
    const world = await arrange();
    const { service, guild, resolver } = world;
    await addTypes(world, [["alpha", 1, APP_EMOJI.rendered], ["beta", 2, APP_EMOJI.rendered], ["gamma", 3, "<:gone:323456789012345678>"]]);
    await service.publish(guild, "main");
    expect(resolver.listApplicationEmojis).toHaveBeenCalledTimes(1);
  });

  it("aborts publication on a failed inventory lookup, reading once, and changes nothing", async () => {
    const world = await arrange();
    const { service, guild, channel, db, resolver } = world;
    await addTypes(world, [["alpha", 1, APP_EMOJI.rendered], ["beta", 2, APP_EMOJI.rendered]]);
    const before = JSON.stringify(db.tables);
    resolver.listApplicationEmojis.mockRejectedValue(new Error("down"));
    await expect(service.publish(guild, "main")).rejects.toThrow(/was not published and nothing was changed.*run `\/ticket panel publish` again/);
    expect(resolver.listApplicationEmojis).toHaveBeenCalledTimes(1);
    expect(channel.send).not.toHaveBeenCalled();
    expect(JSON.stringify(db.tables.type)).toBe(JSON.stringify(JSON.parse(before).type));
    // The claim is released, so a retry after recovery publishes.
    resolver.listApplicationEmojis.mockResolvedValue([APP_EMOJI]);
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ warnings: [] });
  });

  it("publishes a type without its deleted emoji, keeps every enabled type in order, and warns", async () => {
    const world = await arrange();
    const { service, guild, channel, db } = world;
    knowEmojis(guild, [["123456789012345678", true], ["223456789012345678", true]]);
    Object.assign(db.tables.type[0], { sortOrder: 5, emoji: ANIMATED });
    await addTypes(world, [["alpha", 1, CUSTOM], ["beta", 3, DELETED], ["gamma", 9, "🛡️"]]);

    const result = await service.publish(guild, "main");

    const options = channel.send.mock.calls[0][0].components[0].toJSON().components[0].options;
    expect(options.map((option: any) => option.label)).toEqual(["ALPHA", "BETA", "General Support", "GAMMA"]);
    expect(options.map((option: any) => option.emoji?.name ?? null)).toEqual(["crown", null, "party", "🛡️"]);
    expect(options[2].emoji).toMatchObject({ animated: true });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("`beta`");
    expect(result.warnings[0]).toContain("emoji:none");
    // The stored setting is untouched, so the administrator decides what to do.
    expect(db.tables.type.find((type: any) => type.key === "beta").emoji).toBe(DELETED);
  });

  it("reports no warnings when every emoji is usable", async () => {
    const { service, guild } = await arrange();
    await expect(service.publish(guild, "main")).resolves.toMatchObject({ warnings: [] });
  });

  it("names the affected type and field when Discord still rejects the panel", async () => {
    const world = await arrange();
    const { service, guild, channel } = world;
    await addTypes(world, [["alpha", 1, null]]);
    channel.send.mockRejectedValue(
      Object.assign(new Error("Invalid Form Body"), {
        status: 400,
        rawError: {
          code: 50035,
          message: "Invalid Form Body",
          errors: { components: { 0: { components: { 0: { options: { 1: { emoji: { id: { _errors: [{ message: "Invalid emoji" }] } } } } } } } } },
        },
      }),
    );
    // Options are alpha (order 1) then support (order 0 sorts first), so index 1 is alpha.
    const error = await service.publish(guild, "main").catch((caught) => caught);
    expect(error.message).toContain("ticket type `alpha`");
    expect(error.message).toContain("Invalid emoji");
    expect(error.message).toContain("/ticket type edit key:alpha emoji:none");
    expect(error.message).toContain("50035");
  });

  it("keeps Discord's own code for failures it cannot attribute", async () => {
    const { service, guild, channel } = await arrange();
    channel.send.mockRejectedValue(Object.assign(new Error("Missing Permissions"), { status: 403, rawError: { code: 50013, message: "Missing Permissions" } }));
    const error = await service.publish(guild, "main").catch((caught) => caught);
    expect(error.message).toContain("50013");
    expect(error.message).toContain("Missing Permissions");
  });
});
