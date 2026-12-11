import { describe, expect, it } from "vitest";
import { TicketConfigService } from "../src/services/tickets/TicketConfigService";
import { TicketEmbedService } from "../src/services/tickets/TicketEmbedService";
import { buildOpeningPayload } from "../src/services/tickets/ticketChannel";
import {
  assertEmbedTextBudget,
  validateEmbedColor,
  validateEmbedImageUrl,
} from "../src/services/tickets/ticketValidation";
import { CATEGORY_ID, GUILD_ID, STAFF_ROLE_ID, fakeGuild, fakeTicketDb } from "./helpers/ticketFakes";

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
    const opening = { openingTitle: null, openingBody: "x".repeat(3000) };
    expect(() => assertEmbedTextBudget(opening, [{ title: null, description: "y".repeat(3000) }])).toThrow(
      "Discord allows 6000",
    );
    expect(() => assertEmbedTextBudget(opening, [{ title: null, description: "y".repeat(2800) }])).not.toThrow();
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

  it("saves editor text by embed id and refuses another server's embed", async () => {
    const { embeds } = await arrange();
    const added = await embeds.add(GUILD_ID, "support", { title: "A", imageUrl: "https://example.com/a.png" });

    const saved = await embeds.setText(GUILD_ID, added.id, { title: "", description: "New text" });
    expect(saved.embed).toMatchObject({ title: null, description: "New text" });
    await expect(embeds.setText("999", added.id, { title: "x", description: null })).rejects.toThrow("no longer exists");
    await expect(embeds.setText(GUILD_ID, added.id, { title: null, description: null })).resolves.toBeTruthy();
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

  it("keeps the opening message editable only while it leaves the embeds room", async () => {
    const { embeds, config, type } = await arrange();
    await embeds.add(GUILD_ID, "support", { description: "y".repeat(3900) });
    await expect(
      config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "x".repeat(2400) }),
    ).rejects.toThrow("Discord allows 6000");
    await expect(
      config.setOpeningMessage(GUILD_ID, type.id, { title: null, body: "x".repeat(1900) }),
    ).resolves.toBeTruthy();
    await expect(embeds.add(GUILD_ID, "support", { description: "z".repeat(500) })).rejects.toThrow("Discord allows 6000");
  });
});

describe("opening payload with intro embeds", () => {
  const ticket = { id: "t1", number: 7, typeLabel: "Support", openerUserId: "500000000000000001", openerUsername: "alice" };
  const type = {
    openingTitle: null,
    openingBody: "Hello",
    openingImageUrl: null,
    claimEnabled: true,
    mentionOpener: true,
    mentionHere: false,
  };

  it("posts only the opening embed when none are configured", () => {
    expect(buildOpeningPayload(ticket, type, []).embeds).toHaveLength(1);
  });

  it("renders every optional part, with placeholders filled and a plain color number", () => {
    const payload = buildOpeningPayload(ticket, type, [], [
      { colorHex: "#FF0000", title: "Ticket {number}", description: "Hi {user}", imageUrl: null, thumbnailUrl: "https://example.com/t.png" },
      { colorHex: null, title: null, description: null, imageUrl: "https://example.com/i.png", thumbnailUrl: null },
    ]);
    const json = payload.embeds.map((embed) => embed.toJSON());
    expect(json[0]).toMatchObject({ footer: { text: "Ticket #7" } });
    expect(json[1]).toEqual({
      title: "Ticket 7",
      description: "Hi <@500000000000000001>",
      color: 0xff0000,
      thumbnail: { url: "https://example.com/t.png" },
    });
    expect(json[2]).toEqual({ image: { url: "https://example.com/i.png" } });
  });
});
