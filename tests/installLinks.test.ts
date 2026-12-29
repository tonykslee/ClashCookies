import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(__dirname, "..", file), "utf8");
const links = (file: string) =>
  [...read(file).matchAll(/https:\/\/discord\.com\/oauth2\/authorize\?[^\s"')>`]+/g)].map((match) => new URL(match[0]));

/** Everything the bot's features use; docs/deployment.md states why for each. */
const BOT_PERMISSIONS = [
  "ViewChannel", "SendMessages", "SendMessagesInThreads", "EmbedLinks", "AttachFiles", "ReadMessageHistory",
  "AddReactions", "UseExternalEmojis", "MentionEveryone", "PinMessages", "ManageMessages", "ManageRoles",
  "ManageNicknames", "ManageChannels", "ManageThreads", "CreatePublicThreads", "CreatePrivateThreads",
] as const;

describe("published install links", () => {
  const all = [...links("docs/deployment.md"), ...links("ops/legal-pages/site-config.js")];
  const guildLinks = all.filter((url) => url.searchParams.get("integration_type") === "0");
  const userLinks = all.filter((url) => url.searchParams.get("integration_type") === "1");

  it("never asks for Administrator", () => {
    expect(all.length).toBeGreaterThanOrEqual(5);
    for (const url of all) {
      const asked = BigInt(url.searchParams.get("permissions") ?? "0");
      expect(asked & PermissionFlagsBits.Administrator, url.href).toBe(0n);
    }
  });

  it("asks a server for exactly the documented bot permissions", () => {
    expect(guildLinks).toHaveLength(3);
    for (const url of guildLinks) {
      expect(new PermissionsBitField(BigInt(url.searchParams.get("permissions")!)).toArray().sort(), url.href)
        .toEqual([...BOT_PERMISSIONS].sort());
    }
  });

  it("adds no bot and asks for no permissions on a personal install", () => {
    expect(userLinks).toHaveLength(2);
    for (const url of userLinks) {
      expect(url.searchParams.get("scope"), url.href).toBe("applications.commands");
      expect(url.searchParams.has("permissions"), url.href).toBe(false);
    }
  });
});
