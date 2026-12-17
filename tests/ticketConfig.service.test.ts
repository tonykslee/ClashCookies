import { ChannelType, PermissionFlagsBits } from "discord.js";
import { describe, expect, it } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { requireRestrictedTranscriptChannel } from "../src/services/tickets/ticketDiscordChecks";
import {
  parseRoleList,
  validateEmoji,
  validateImageUrl,
  validateNameTemplate,
  validateOpeningBody,
} from "../src/services/tickets/ticketValidation";
import {
  CATEGORY_ID,
  GUILD_ID,
  OTHER_ROLE_ID,
  PANEL_CHANNEL_ID,
  STAFF_ROLE_ID,
  TRANSCRIPT_ID,
  fakeChannel,
  fakeGuild,
  fakeTicketDb,
} from "./helpers/ticketFakes";

const setup = { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] };
const newType = { key: "support", label: "General Support", categoryId: CATEGORY_ID, staffRoleIds: [STAFF_ROLE_ID] };

describe("ticket input validation", () => {
  it("accepts supported name templates and rejects unsafe ones", () => {
    expect(validateNameTemplate("{number} | {type}-{username}")).toBe("{number} | {type}-{username}");
    expect(validateNameTemplate("{number}︱{type}-{username}")).toBe("{number}︱{type}-{username}");
    expect(() => validateNameTemplate("{type}-{username}")).toThrow("must include {number}");
    expect(() => validateNameTemplate("{number}-{opener}")).toThrow("unknown placeholder");
    expect(() => validateNameTemplate(`{number}-{type}-{username}-${"a".repeat(30)}`)).toThrow("channel name limit");
  });

  it("checks opening placeholders and their expanded length", () => {
    expect(validateOpeningBody("Hi {user}, ticket {number} <:crown:1334019919808954419>")).toContain("{user}");
    expect(() => validateOpeningBody("Hi {ticket.user}")).toThrow("{ticket.user}");
    expect(() => validateOpeningBody("{type}".repeat(60))).toThrow("exceed 4096");
  });

  it("validates artwork, emoji and role lists", () => {
    expect(validateImageUrl("https://example.com/apply.png")).toBe("https://example.com/apply.png");
    expect(() => validateImageUrl("http://example.com/apply.png")).toThrow("https://");
    expect(() => validateImageUrl("javascript:alert(1)")).toThrow("https://");
    for (const emoji of ["🎫", "🛡️", "👍🏽", "🇺🇸", "1️⃣", "<:crown:1334019919808954419>"]) {
      expect(validateEmoji(emoji)).toBe(emoji);
    }
    expect(() => validateEmoji("crown")).toThrow("Emoji");
    expect(parseRoleList(`<@&${STAFF_ROLE_ID}><@&${OTHER_ROLE_ID}> ${STAFF_ROLE_ID}`, "Roles", 5)).toEqual([
      STAFF_ROLE_ID,
      OTHER_ROLE_ID,
    ]);
    expect(() => parseRoleList("@everyone", "Roles", 5)).toThrow("only role mentions");
  });
});

describe("transcript channel restriction", () => {
  it("accepts a channel readable by staff, administrators and the bot only", async () => {
    await expect(requireRestrictedTranscriptChannel(fakeGuild(), TRANSCRIPT_ID, [STAFF_ROLE_ID])).resolves.toBeTruthy();
  });

  it.each([
    ["@everyone", { viewerRoleIds: [GUILD_ID] }, "@everyone"],
    ["an unauthorized role while @everyone is denied", { viewerRoleIds: [STAFF_ROLE_ID, OTHER_ROLE_ID] }, "@Members"],
    ["an individual member", { memberViewerIds: ["400000000000000001"] }, "member 400000000000000001"],
  ])("rejects a channel visible to %s", async (_name, visibility, expected) => {
    const guild = fakeGuild({
      [TRANSCRIPT_ID]: fakeChannel({ id: TRANSCRIPT_ID, type: ChannelType.GuildText, ...visibility }),
    });
    await expect(requireRestrictedTranscriptChannel(guild, TRANSCRIPT_ID, [STAFF_ROLE_ID])).rejects.toThrow(expected);
  });

  it("rejects foreign channels, @everyone as staff and missing bot permissions", async () => {
    const foreign = fakeGuild({
      [TRANSCRIPT_ID]: fakeChannel({ id: TRANSCRIPT_ID, type: ChannelType.GuildText, guildId: "999" }),
    });
    await expect(requireRestrictedTranscriptChannel(foreign, TRANSCRIPT_ID, [STAFF_ROLE_ID])).rejects.toThrow(
      "not found in this server",
    );
    await expect(requireRestrictedTranscriptChannel(fakeGuild(), TRANSCRIPT_ID, [GUILD_ID])).rejects.toThrow(
      "cannot include @everyone",
    );
    const noAttach = fakeGuild({
      [TRANSCRIPT_ID]: fakeChannel({
        id: TRANSCRIPT_ID,
        type: ChannelType.GuildText,
        botPermissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
      }),
    });
    await expect(requireRestrictedTranscriptChannel(noAttach, TRANSCRIPT_ID, [STAFF_ROLE_ID])).rejects.toThrow(
      "Attach Files",
    );
  });
});

describe("TicketConfigService", () => {
  it("creates, completes, enables, edits and disables a type without changing its identity", async () => {
    const db = fakeTicketDb();
    const service = new TicketConfigService(db);
    const guild = fakeGuild();

    const created = await service.createType(guild, newType);
    expect(created.enabled).toBe(false);
    await expect(service.setTypeEnabled(guild, "support", true)).rejects.toThrow("/ticket setup");
    await service.saveGuildSetup(guild, setup);
    await expect(service.setTypeEnabled(guild, "support", true)).rejects.toThrow("Set the intro first");
    await service.setOpeningMessage(GUILD_ID, created.id, { title: "", body: "Welcome {user}" });
    expect((await service.setTypeEnabled(guild, "support", true)).enabled).toBe(true);

    const nameTemplate = "{number}︱{type}-{username}";
    const edited = await service.updateType(guild, "SUPPORT", {
      label: "Help",
      sortOrder: 5,
      emoji: "🎫",
      nameTemplate,
    });
    expect(edited).toMatchObject({
      id: created.id,
      key: "support",
      label: "Help",
      sortOrder: 5,
      enabled: true,
      nameTemplate,
    });

    // A fresh service over the same storage sees the saved configuration, as after a restart.
    const [persisted] = await new TicketConfigService(db).listTypes(GUILD_ID);
    expect(persisted).toMatchObject({
      id: created.id,
      label: "Help",
      openingBody: "Welcome {user}",
      nameTemplate,
    });

    expect((await service.setTypeEnabled(guild, "support", false)).enabled).toBe(false);
    expect(db.tables.type).toHaveLength(1);
  });

  it("rejects duplicate keys, empty edits and roles from elsewhere without writing", async () => {
    const db = fakeTicketDb();
    const service = new TicketConfigService(db);
    const guild = fakeGuild();
    await service.createType(guild, newType);

    await expect(service.createType(guild, newType)).rejects.toThrow("already exists");
    await expect(service.updateType(guild, "support", {})).rejects.toThrow("Nothing to change");
    await expect(
      service.updateType(guild, "support", { staffRoleIds: ["200000000000000099"] }),
    ).rejects.toThrow("does not exist in this server");
    await expect(service.updateType(guild, "support", { categoryId: PANEL_CHANNEL_ID })).rejects.toThrow(
      "channel category",
    );
    expect(db.tables.type[0]).toMatchObject({ staffRoleIds: [STAFF_ROLE_ID], categoryId: CATEGORY_ID });
  });

  it("requires Mention Everyone for @here", async () => {
    const guild = fakeGuild({
      [CATEGORY_ID]: fakeChannel({
        id: CATEGORY_ID,
        type: ChannelType.GuildCategory,
        botPermissions: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.ManageRoles,
        ],
      }),
    });
    const service = new TicketConfigService(fakeTicketDb());
    await service.createType(guild, newType);
    await expect(service.updateType(guild, "support", { mentionHere: true })).rejects.toThrow("Mention @everyone");
  });

  it("never reads or changes another guild's configuration", async () => {
    const db = fakeTicketDb();
    const service = new TicketConfigService(db);
    const created = await service.createType(fakeGuild(), newType);

    await expect(service.requireType("999999999999999999", "support")).rejects.toThrow("No ticket type");
    await expect(
      service.setOpeningMessage("999999999999999999", created.id, { title: null, body: "hijack" }),
    ).rejects.toThrow("no longer exists");
    await expect(service.listTypes("999999999999999999")).resolves.toEqual([]);
    expect(db.tables.type[0].openingBody).toBeNull();
  });

  it("limits a panel to 25 enabled types", async () => {
    const db = fakeTicketDb();
    const service = new TicketConfigService(db);
    const guild = fakeGuild();
    await service.saveGuildSetup(guild, setup);
    const panel = await service.savePanel(guild, {
      key: "main",
      channelId: PANEL_CHANNEL_ID,
      title: "Support",
      description: "Pick one",
      imageUrl: null,
    });
    for (let index = 0; index <= 25; index += 1) {
      const type = await service.createType(guild, { ...newType, key: `type-${index}`, panelKey: "main" });
      await service.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Hello" });
    }
    for (let index = 0; index < 25; index += 1) await service.setTypeEnabled(guild, `type-${index}`, true);

    await expect(service.setTypeEnabled(guild, "type-25", true)).rejects.toThrow("at most 25");
    expect(db.tables.type.filter((type: any) => type.panelId === panel.id && type.enabled)).toHaveLength(25);
  });

  it("keeps the starting number above existing tickets and untouched when omitted", async () => {
    const db = fakeTicketDb();
    const service = new TicketConfigService(db);
    const guild = fakeGuild();
    expect((await service.saveGuildSetup(guild, { ...setup, startingNumber: 61 })).nextNumber).toBe(61);
    expect((await service.saveGuildSetup(guild, setup)).nextNumber).toBe(61);
    db.tables.ticket.push({ guildId: GUILD_ID, number: 70 });
    await expect(service.saveGuildSetup(guild, { ...setup, startingNumber: 70 })).rejects.toThrow("higher than");
  });
});
