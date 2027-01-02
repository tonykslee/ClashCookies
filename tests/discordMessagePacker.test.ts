import { describe, expect, it, vi } from "vitest";
import { EmbedBuilder, type APIEmbed } from "discord.js";
import { deliverDiscordEmbedMessages, discordEmbedTextLength, packDiscordEmbeds, splitDiscordDescriptionLines } from "../src/helper/discordMessagePacker";

const json = (embed: any) => typeof embed.toJSON === "function" ? embed.toJSON() : embed;

describe("Discord message embed packing", () => {
  it.each([1999, 2000])("accepts %i characters of message content", (length) => {
    const result = packDiscordEmbeds([], "x".repeat(length));
    expect(result.ok).toBe(true);
  });

  it("reports plain content over the limit instead of truncating it", () => {
    expect(packDiscordEmbeds([], "x".repeat(2001))).toMatchObject({
      ok: false,
      reason: "content_limit",
      actual: 2001,
      limit: 2000,
    });
  });

  it.each([4095, 4096])("accepts a %i-character embed description", (length) => {
    const result = packDiscordEmbeds([new EmbedBuilder().setDescription("x".repeat(length))]);
    expect(result.ok).toBe(true);
  });

  it("reports an over-limit description without losing its original length", () => {
    expect(packDiscordEmbeds([{ description: "x".repeat(4097) } as APIEmbed])).toMatchObject({
      ok: false,
      reason: "embed_description_limit",
      actual: 4097,
      limit: 4096,
    });
  });

  it.each([1023, 1024])("accepts a %i-character field value", (length) => {
    const result = packDiscordEmbeds([new EmbedBuilder().addFields({ name: "Item", value: "x".repeat(length) })]);
    expect(result.ok).toBe(true);
  });

  it("reports an over-limit field value", () => {
    expect(packDiscordEmbeds([{ fields: [{ name: "Item", value: "x".repeat(1025) }] } as APIEmbed])).toMatchObject({
      ok: false,
      reason: "embed_field_value_limit",
      fieldIndex: 0,
      actual: 1025,
      limit: 1024,
    });
  });

  it("counts title, description, author, footer and field metadata together", () => {
    const embed = new EmbedBuilder()
      .setTitle("t".repeat(256))
      .setDescription("d".repeat(4096))
      .setAuthor({ name: "a".repeat(256) })
      .setFooter({ text: "f".repeat(1024) })
      .addFields({ name: "n".repeat(256), value: "v".repeat(112) });

    expect(discordEmbedTextLength(embed.toJSON())).toBe(6000);
    expect(packDiscordEmbeds([embed]).ok).toBe(true);
  });

  it("starts a new message when the aggregate embed budget would exceed 6000", () => {
    const embeds = [
      new EmbedBuilder().setTitle("first").setDescription("a".repeat(3000)),
      new EmbedBuilder().setFooter({ text: "second" }).setDescription("b".repeat(3001)),
    ];
    const result = packDiscordEmbeds(embeds, "intro");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]?.content).toBe("intro");
    expect(result.messages.map((message) => message.embeds.flatMap((embed) => {
      const value = json(embed);
      return [value.title, value.description, value.footer?.text];
    }).join(""))).toEqual([
      `first${"a".repeat(3000)}`,
      `${"b".repeat(3001)}second`,
    ]);
  });

  it.each([5999, 6000, 6001])("packs an aggregate total of %i characters exactly", (total) => {
    const result = packDiscordEmbeds([
      new EmbedBuilder().setDescription("a".repeat(3000)),
      new EmbedBuilder().setDescription("b".repeat(total - 3000)),
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(total > 6000 ? 2 : 1);
    expect(result.messages.reduce((sum, message) =>
      sum + message.embeds.reduce((embedSum, embed) => embedSum + discordEmbedTextLength(embed), 0), 0,
    )).toBe(total);
  });

  it("packs eleven embeds in order across two messages", () => {
    const result = packDiscordEmbeds(Array.from({ length: 11 }, (_, index) =>
      new EmbedBuilder().setTitle(`item-${index + 1}`),
    ));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages.map((message) => message.embeds.length)).toEqual([10, 1]);
    expect(result.messages.flatMap((message) => message.embeds.map((embed) => json(embed).title))).toEqual(
      Array.from({ length: 11 }, (_, index) => `item-${index + 1}`),
    );
  });

  it("delivers continuation followups with the same visibility and no mention parsing", async () => {
    const first = vi.fn().mockResolvedValue(undefined);
    const followup = vi.fn().mockResolvedValue(undefined);
    const result = await deliverDiscordEmbedMessages({
      packed: packDiscordEmbeds(Array.from({ length: 11 }, (_, index) => new EmbedBuilder().setTitle(`row-${index}`))),
      ephemeral: true,
      components: [{ id: "primary-controls" }],
      sendFirst: first,
      sendFollowup: followup,
    });

    expect(result).toEqual({ ok: true, sent: 2 });
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, components: [{ id: "primary-controls" }], allowedMentions: { parse: [] } }));
    expect(followup).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, allowedMentions: { parse: [] } }));
    expect(followup.mock.calls[0]?.[0]).not.toHaveProperty("components");
  });

  it("counts JavaScript string length for Unicode pending live API comparison", () => {
    const embed = new EmbedBuilder().setDescription("é😀👩‍👩‍👧‍👦");
    expect(discordEmbedTextLength(embed.toJSON())).toBe(14);
  });

  it("splits only between complete rendered lines and reports an unfit row", () => {
    expect(splitDiscordDescriptionLines(["a".repeat(4096), "row-2"]).descriptions).toEqual([
      "a".repeat(4096), "row-2",
    ]);
    expect(splitDiscordDescriptionLines(["a".repeat(4097)])).toMatchObject({
      ok: false, lineIndex: 0, actual: 4097, limit: 4096,
    });
  });
});
