import { describe, expect, it } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketEmbedService } from "../src/services/tickets/TicketEmbedService";
import { buildIntroEmbeds, buildOpeningPayload, isOpeningMessage } from "../src/services/tickets/ticketChannel";
import { buildTicketPanelPayload } from "../src/services/tickets/TicketPanelService";
import {
  assertEmbedTextBudget,
  resolveEmbedColor,
  validateEmbedColor,
  validateEmbedImageUrl,
} from "../src/services/tickets/ticketValidation";
import { CATEGORY_ID, GUILD_ID, STAFF_ROLE_ID, TRANSCRIPT_ID, fakeGuild, fakeTicketDb } from "./helpers/ticketFakes";

/** Purpose: a database with one ticket type, ready for intro embeds. */
async function arrange() {
  const db = fakeTicketDb();
  const config = new TicketConfigService(db);
  const type = await config.createType(fakeGuild(), {
    key: "support",
    label: "Support",
    categoryId: CATEGORY_ID,
    staffRoleIds: [STAFF_ROLE_ID],
  });
  await config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Hello {user}" });
  return { db, config, type, embeds: new TicketEmbedService(db) };
}

const positions = async (embeds: TicketEmbedService) =>
  (await embeds.list(GUILD_ID, "support")).embeds.map((embed) => [embed.position, embed.title ?? embed.imageUrl]);

describe("intro embed validation", () => {
  it("normalizes hex colors and explains bad ones", () => {
    expect(validateEmbedColor("#5865f2")).toBe("#5865F2");
    expect(validateEmbedColor("00ff00")).toBe("#00FF00");
    expect(validateEmbedColor("  ")).toBeNull();
    for (const bad of ["red", "#fff", "#12345G", "#1234567"]) {
      expect(() => validateEmbedColor(bad)).toThrow("hex code");
    }
  });

  it("names the field when an image link is not https", () => {
    expect(() => validateEmbedImageUrl("http://example.com/a.png", "Thumbnail URL")).toThrow("Thumbnail URL must");
    expect(validateEmbedImageUrl("https://example.com/a.png", "Image URL")).toBe("https://example.com/a.png");
  });

  it("rejects text that could push the message past Discord's limit", () => {
    const legacy = { openingTitle: null, openingBody: "x".repeat(3000) };
    const embed = (length: number) => [{ title: null, description: "y".repeat(length) }];
    expect(() => assertEmbedTextBudget(legacy, [...embed(3000), ...embed(3000)])).toThrow("Discord allows 6000");
    expect(() => assertEmbedTextBudget(legacy, [...embed(3000), ...embed(2900)])).not.toThrow();
    // With embeds configured the legacy opening text is not posted, so it is not counted.
    expect(() => assertEmbedTextBudget({ openingTitle: null, openingBody: "x".repeat(4000) }, embed(500))).not.toThrow();
  });
});

describe("TicketEmbedService", () => {
  it("adds embeds in a stable order, including image-only ones", async () => {
    const { embeds } = await arrange();
    await embeds.add(GUILD_ID, "support", { title: "Rules", description: "Be kind", colorHex: "#abcdef" });
    await embeds.add(GUILD_ID, "SUPPORT", { imageUrl: "https://example.com/banner.png" });
    await embeds.add(GUILD_ID, "support", { title: "Hi", thumbnailUrl: "https://example.com/logo.png" });

    expect(await positions(embeds)).toEqual([
      [1, "Rules"],
      [2, "https://example.com/banner.png"],
      [3, "Hi"],
    ]);
    const stored = (await embeds.list(GUILD_ID, "support")).embeds;
    expect(stored[0]).toMatchObject({ colorHex: "#ABCDEF" });
    expect(stored[1]).toMatchObject({ title: null, description: null, colorHex: null });
    expect(stored[2]).toMatchObject({ thumbnailUrl: "https://example.com/logo.png" });
  });

  it("rejects an embed that would show nothing, and a thumbnail alone", async () => {
    const { embeds } = await arrange();
    await expect(embeds.add(GUILD_ID, "support", { colorHex: "#ffffff" })).rejects.toThrow("needs a title");
    await expect(
      embeds.add(GUILD_ID, "support", { thumbnailUrl: "https://example.com/logo.png" }),
    ).rejects.toThrow("needs a title");
    await expect(embeds.add(GUILD_ID, "support", { title: "T", colorHex: "blue" })).rejects.toThrow("hex code");
    await expect(embeds.add(GUILD_ID, "support", { title: "{ticket}" })).rejects.toThrow("unknown placeholder");
    expect((await embeds.list(GUILD_ID, "support")).embeds).toHaveLength(0);
  });

  it("limits the number of embeds and says how to make room", async () => {
    const { embeds } = await arrange();
    for (let index = 1; index <= 5; index += 1) await embeds.add(GUILD_ID, "support", { title: `E${index}` });
    await expect(embeds.add(GUILD_ID, "support", { title: "E6" })).rejects.toThrow("at most 5");
  });

  it("edits fields without disturbing position, and clears optional ones", async () => {
    const { embeds } = await arrange();
    await embeds.add(GUILD_ID, "support", { title: "A", colorHex: "#111111" });
    await embeds.add(GUILD_ID, "support", { title: "B", imageUrl: "https://example.com/b.png" });

    const edited = await embeds.edit(GUILD_ID, "support", 2, { colorHex: "#222222", imageUrl: null });
    expect(edited).toMatchObject({ position: 2, title: "B", colorHex: "#222222", imageUrl: null });
    await expect(embeds.edit(GUILD_ID, "support", 2, { title: null })).rejects.toThrow("needs a title");
    expect((await embeds.list(GUILD_ID, "support")).embeds[1]).toMatchObject({ title: "B" });
    await expect(embeds.edit(GUILD_ID, "support", 3, { title: "C" })).rejects.toThrow("embeds 1 to 2");
  });

  it("saves the whole editor form, clearing blank fields, and refuses another server's embed", async () => {
    const { embeds } = await arrange();
    const added = await embeds.add(GUILD_ID, "support", {
      title: "A",
      colorHex: "#111111",
      imageUrl: "https://example.com/a.png",
      thumbnailUrl: "https://example.com/t.png",
    });

    const saved = await embeds.saveForm(GUILD_ID, added.id, added.updatedAt.getTime(), {
      title: "",
      description: "New text",
      colorHex: "",
      imageUrl: "https://example.com/a.png",
      thumbnailUrl: "",
    });
    expect(saved.embed).toMatchObject({ title: null, description: "New text", colorHex: null, thumbnailUrl: null });
    await expect(
      embeds.saveForm("999", added.id, null, { title: "x", description: null, colorHex: null, imageUrl: null, thumbnailUrl: null }),
    ).rejects.toThrow("no longer exists");
  });

  it("refuses a stale editor form instead of overwriting newer text", async () => {
    const { embeds } = await arrange();
    const added = await embeds.add(GUILD_ID, "support", { title: "A" });
    const opened = added.updatedAt.getTime();
    await embeds.edit(GUILD_ID, "support", 1, { title: "Newer" });

    await expect(
      embeds.saveForm(GUILD_ID, added.id, opened, { title: "Older", description: null, colorHex: null, imageUrl: null, thumbnailUrl: null }),
    ).rejects.toThrow("changed after you opened the editor");
    expect((await embeds.list(GUILD_ID, "support")).embeds[0]).toMatchObject({ title: "Newer" });
    await embeds.remove(GUILD_ID, "support", 1);
    await expect(
      embeds.saveForm(GUILD_ID, added.id, opened, { title: "x", description: null, colorHex: null, imageUrl: null, thumbnailUrl: null }),
    ).rejects.toThrow("no longer exists");
  });

  it("serializes concurrent mutations: the cap and positions hold, and each takes the type's row lock first", async () => {
    const { embeds, db } = await arrange();
    for (let index = 1; index <= 3; index += 1) await embeds.add(GUILD_ID, "support", { title: `E${index}` });
    db.ticketType.update.mockClear();

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_unused, index) => embeds.add(GUILD_ID, "support", { title: `N${index}` })),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    const stored = (await embeds.list(GUILD_ID, "support")).embeds;
    expect(stored.map((embed) => embed.position)).toEqual([1, 2, 3, 4, 5]);
    // Each transaction writes the type row before it reads the embeds it will count.
    expect(db.ticketType.update).toHaveBeenCalledTimes(6);
    expect(db.ticketType.update.mock.calls[0][0].data).toHaveProperty("updatedAt");
  });

  it("moves and removes embeds keeping positions contiguous", async () => {
    const { embeds } = await arrange();
    for (const title of ["A", "B", "C", "D"]) await embeds.add(GUILD_ID, "support", { title });

    await embeds.move(GUILD_ID, "support", 4, 2);
    expect(await positions(embeds)).toEqual([[1, "A"], [2, "D"], [3, "B"], [4, "C"]]);
    await expect(embeds.move(GUILD_ID, "support", 1, 5)).rejects.toThrow("1 to 4");
    await embeds.remove(GUILD_ID, "support", 2);
    expect(await positions(embeds)).toEqual([[1, "A"], [2, "B"], [3, "C"]]);
    await expect(embeds.remove(GUILD_ID, "support", 9)).rejects.toThrow("embeds 1 to 3");
  });

  it("reports unknown types and types without embeds clearly", async () => {
    const { embeds } = await arrange();
    await expect(embeds.add(GUILD_ID, "nope", { title: "A" })).rejects.toThrow("No ticket type `nope`");
    await expect(embeds.remove(GUILD_ID, "support", 1)).rejects.toThrow("has no intro embeds");
  });

  it("checks the combined text of the whole intro on add and edit", async () => {
    const { embeds } = await arrange();
    await embeds.add(GUILD_ID, "support", { description: "y".repeat(3900) });
    await expect(embeds.add(GUILD_ID, "support", { description: "z".repeat(2200) })).rejects.toThrow("Discord allows 6000");
    const second = await embeds.add(GUILD_ID, "support", { description: "z".repeat(1000) });
    await expect(embeds.edit(GUILD_ID, "support", 2, { description: "z".repeat(2200) })).rejects.toThrow(
      "Discord allows 6000",
    );
    expect((await embeds.list(GUILD_ID, "support")).embeds[1]?.description).toHaveLength(1000);
    expect(second.position).toBe(2);
  });

  it("does not let the last intro be removed from an enabled type with no opening message", async () => {
    const db = fakeTicketDb();
    const config = new TicketConfigService(db);
    const guild = fakeGuild();
    await config.saveGuildSetup(guild, { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] });
    await config.createType(guild, { key: "apply", label: "Apply", categoryId: CATEGORY_ID, staffRoleIds: [STAFF_ROLE_ID] });
    const embeds = new TicketEmbedService(db);
    await expect(config.setTypeEnabled(guild, "apply", true)).rejects.toThrow("Set the intro first");
    await embeds.add(GUILD_ID, "apply", { imageUrl: "https://example.com/apply.png" });
    await config.setTypeEnabled(guild, "apply", true);
    await expect(embeds.remove(GUILD_ID, "apply", 1)).rejects.toThrow("only intro");
  });
});

describe("configuration row lock", () => {
  /** Purpose: an enabled type whose only intro is one embed. */
  async function arrangeEnabled() {
    const db = fakeTicketDb();
    const config = new TicketConfigService(db);
    const guild = fakeGuild();
    await config.saveGuildSetup(guild, { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] });
    await config.createType(guild, { key: "apply", label: "Apply", categoryId: CATEGORY_ID, staffRoleIds: [STAFF_ROLE_ID] });
    const embeds = new TicketEmbedService(db);
    await embeds.add(GUILD_ID, "apply", { imageUrl: "https://example.com/apply.png" });
    return { db, config, guild, embeds };
  }

  it("decides from the type as it is after the lock, not as it was read before waiting", async () => {
    const { db, config, guild, embeds } = await arrangeEnabled();
    await config.setTypeEnabled(guild, "apply", true);
    // The read made before the lock is stale: it still shows the type as disabled.
    const read = db.ticketType.findUnique.getMockImplementation();
    db.ticketType.findUnique.mockImplementationOnce(async (args: any) => ({ ...(await read(args)), enabled: false }));

    await expect(embeds.remove(GUILD_ID, "apply", 1)).rejects.toThrow("only intro");
    expect((await embeds.list(GUILD_ID, "apply")).embeds).toHaveLength(1);
  });

  it("makes enabling a type and removing its last intro mutually safe, in either order", async () => {
    for (const removeFirst of [true, false]) {
      const { db, config, guild, embeds } = await arrangeEnabled();
      const enable = () => config.setTypeEnabled(guild, "apply", true);
      const remove = () => embeds.remove(GUILD_ID, "apply", 1);
      const results = await Promise.allSettled(removeFirst ? [remove(), enable()] : [enable(), remove()]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const type = db.tables.type[0];
      const intros = db.tables.embed.length;
      expect(type.enabled && !type.openingBody && intros === 0).toBe(false);
      expect(String((results.find((result) => result.status === "rejected") as any).reason.message)).toMatch(
        /only intro|no longer has an intro/,
      );
    }
  });

  it("rechecks the intro inside the enable transaction", async () => {
    const { db, config, guild } = await arrangeEnabled();
    // The embed disappears after the first readiness check but before the transaction.
    db.ticketEmbed.count.mockImplementationOnce(async () => 1);
    db.tables.embed.length = 0;

    await expect(config.setTypeEnabled(guild, "apply", true)).rejects.toThrow("no longer has an intro");
    expect(db.tables.type[0].enabled).toBe(false);
  });
});

describe("opening-message form version", () => {
  it("is part of the write, so a change landing between check and save is not overwritten", async () => {
    const { db, config, type } = await arrange();
    const opened = (await db.ticketType.findFirst({ where: { id: type.id } })).updatedAt.getTime();
    const write = db.ticketType.updateMany.getMockImplementation();
    // Someone saves a newer opening message just before this form's write runs.
    db.ticketType.updateMany.mockImplementationOnce(async (args: any) => {
      await config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Newer" });
      return write(args);
    });

    await expect(
      config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Older" }, opened),
    ).rejects.toThrow("changed after you opened the editor");
    expect(db.tables.type[0].openingBody).toBe("Newer");
  });

  it("saves when the version is current and reports a deleted type", async () => {
    const { db, config, type } = await arrange();
    const opened = (await db.ticketType.findFirst({ where: { id: type.id } })).updatedAt.getTime();
    const saved = await config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "Fresh" }, opened);
    expect(saved.openingBody).toBe("Fresh");
    await expect(
      config.setOpeningMessage(GUILD_ID, "gone", { title: null, body: "x" }, opened),
    ).rejects.toThrow("no longer exists");
  });
});

describe("guild default embed color", () => {
  it("is validated, persisted, replaced and cleared, and needs setup first", async () => {
    const db = fakeTicketDb();
    const config = new TicketConfigService(db);
    await expect(config.setDefaultEmbedColor(GUILD_ID, "#FF8800")).rejects.toThrow("/ticket setup");
    await config.saveGuildSetup(fakeGuild(), { transcriptChannelId: TRANSCRIPT_ID, viewerRoleIds: [STAFF_ROLE_ID] });
    expect((await config.setDefaultEmbedColor(GUILD_ID, "ff8800")).defaultEmbedColor).toBe("#FF8800");
    await expect(config.setDefaultEmbedColor(GUILD_ID, "orange")).rejects.toThrow("hex code");
    expect((await config.getGuildConfig(GUILD_ID))?.defaultEmbedColor).toBe("#FF8800");
    expect((await config.setDefaultEmbedColor(GUILD_ID, null)).defaultEmbedColor).toBeNull();
  });

  it("resolves own color, then default, then Discord's default", () => {
    expect(resolveEmbedColor("#112233", "#FF8800")).toBe(0x112233);
    expect(resolveEmbedColor(null, "#FF8800")).toBe(0xff8800);
    expect(resolveEmbedColor(null, null)).toBeUndefined();
  });

  it("clearing an embed's own color restores inheritance", async () => {
    const { embeds } = await arrange();
    await embeds.add(GUILD_ID, "support", { title: "A", colorHex: "#112233" });
    const cleared = await embeds.edit(GUILD_ID, "support", 1, { colorHex: null });
    expect(cleared.colorHex).toBeNull();
    expect(buildIntroEmbeds(ticket, type, [cleared], "#FF8800")[0]?.toJSON().color).toBe(0xff8800);
  });

  it("colors the legacy embed, the intro embeds and the panel the same way", () => {
    expect(buildIntroEmbeds(ticket, type, [], "#FF8800")[0]?.toJSON().color).toBe(0xff8800);
    expect(buildIntroEmbeds(ticket, type, [], null)[0]?.toJSON()).not.toHaveProperty("color");
    const panel = { id: "p", title: "T", description: "D", imageUrl: null };
    expect(buildTicketPanelPayload(panel, [], {}, "#FF8800").embeds[0]?.toJSON().color).toBe(0xff8800);
    expect(buildTicketPanelPayload(panel, [], {}, null).embeds[0]?.toJSON()).not.toHaveProperty("color");
  });
});

const ticket = { id: "t1", number: 7, typeLabel: "Support", openerUserId: "500000000000000001", openerUsername: "alice" };
const type = {
  openingTitle: null,
  openingBody: "Hello",
  openingImageUrl: null,
  claimEnabled: true,
  mentionOpener: true,
  mentionHere: false,
};

describe("opening payload", () => {
  const row = (over: Record<string, unknown>) => ({
    colorHex: null,
    title: null,
    description: null,
    imageUrl: null,
    thumbnailUrl: null,
    ...over,
  });

  it("renders the legacy single embed, with the reserved footer, when nothing is configured", () => {
    const embeds = buildOpeningPayload(ticket, { ...type, openingTitle: "Hi {username}" }, []).embeds;
    expect(embeds).toHaveLength(1);
    expect(embeds[0]?.toJSON()).toEqual({ title: "Hi alice", description: "Hello", footer: { text: "Ticket #7" } });
  });

  it("makes the configured sequence the whole intro: banner first, then instructions with a thumbnail", () => {
    const payload = buildOpeningPayload(
      ticket,
      type,
      [],
      [
        row({ imageUrl: "https://example.com/apply.png", colorHex: "#FF8800" }),
        row({ title: "Ticket {number}", description: "Hi {user}", thumbnailUrl: "https://example.com/t.png" }),
      ],
      "#00AA00",
    );
    const json = payload.embeds.map((embed) => embed.toJSON());
    expect(json).toEqual([
      { image: { url: "https://example.com/apply.png" }, color: 0xff8800 },
      {
        title: "Ticket 7",
        description: "Hi <@500000000000000001>",
        color: 0x00aa00,
        thumbnail: { url: "https://example.com/t.png" },
        footer: { text: "Ticket #7" },
      },
    ]);
  });

  it("recognizes both new (last-embed footer) and old (first-embed footer) opening messages", () => {
    const message = (embeds: any[]) => ({ author: { id: "bot" }, embeds }) as any;
    expect(isOpeningMessage(message([{}, { footer: { text: "Ticket #7" } }]), "bot", 7)).toBe(true);
    expect(isOpeningMessage(message([{ footer: { text: "Ticket #7" } }, {}]), "bot", 7)).toBe(true);
    expect(isOpeningMessage(message([{ footer: { text: "Ticket #8" } }]), "bot", 7)).toBe(false);
    expect(isOpeningMessage({ author: { id: "other" }, embeds: [{ footer: { text: "Ticket #7" } }] } as any, "bot", 7)).toBe(false);
  });
});
