import { ChannelType, GatewayIntentBits, type Message } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  DiscordActivityService,
  evaluateDiscordLevelMessageEnvelope,
  isDiscordLevelCooldownElapsed,
  isFreshDiscordLevelMessage,
  normalizeDiscordLevelCooldownSeconds,
} from "../src/services/discordLeveling/DiscordActivityService";
import type { DiscordLevelMessageCandidate } from "../src/services/discordLeveling/contracts";

const instant = new Date("2027-01-02T12:00:00.000Z");

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    guildId: "guild",
    discordUserId: "member",
    messageId: "message-id",
    messageAt: instant,
    receivedAt: instant,
    bot: false,
    webhook: false,
    system: false,
    interaction: false,
    channelType: ChannelType.GuildText,
    commandText: "hello",
    contentIntentAvailable: true,
    ...overrides,
  } as Parameters<typeof evaluateDiscordLevelMessageEnvelope>[0];
}

function candidate(overrides: Partial<DiscordLevelMessageCandidate> = {}): DiscordLevelMessageCandidate {
  return {
    guildId: "guild",
    identityId: "00000000-0000-4000-8000-000000000001",
    messageDigest: "a".repeat(64),
    messageAt: instant,
    receivedAt: instant,
    channelAllowed: true,
    humanAuthored: true,
    nonCommand: true,
    repeatFilterPassed: true,
    ...overrides,
  };
}

describe("Discord activity intake", () => {
  it("hashes only the Discord message ID after every required filter is available", () => {
    const result = evaluateDiscordLevelMessageEnvelope(envelope(), true);
    expect(result).toEqual({
      accepted: true,
      messageDigest: "2be2aacf934db91ca9eb61c84a08eee4d29ad2444833b4e9ca2366e73ee7a67c",
    });
  });

  it.each([
    ["bot", { bot: true }],
    ["webhook", { webhook: true }],
    ["system", { system: true }],
    ["interaction", { interaction: true }],
    ["direct message", { guildId: null }],
    ["unsupported thread", { channelType: ChannelType.PublicThread }],
    ["category", { channelType: ChannelType.GuildCategory }],
    ["prefix command", { commandText: "  !help" }],
    ["missing message content intent", { contentIntentAvailable: false }],
  ])("rejects %s before activity admission", (_label, overrides) => {
    expect(evaluateDiscordLevelMessageEnvelope(envelope(overrides), true)).toEqual({ accepted: false });
  });

  it("fails closed when the guild channel exclusion policy is unavailable", () => {
    expect(evaluateDiscordLevelMessageEnvelope(envelope(), false)).toEqual({ accepted: false });
  });

  it("accepts only the live event window boundaries", () => {
    expect(isFreshDiscordLevelMessage(new Date(instant.getTime() - 86_400_000), instant)).toBe(true);
    expect(isFreshDiscordLevelMessage(new Date(instant.getTime() - 86_400_001), instant)).toBe(false);
    expect(isFreshDiscordLevelMessage(new Date(instant.getTime() + 5_000), instant)).toBe(true);
    expect(isFreshDiscordLevelMessage(new Date(instant.getTime() + 5_001), instant)).toBe(false);
  });

  it("clamps guild cooldowns to the approved range and defaults invalid values", () => {
    expect(normalizeDiscordLevelCooldownSeconds(10)).toBe(60);
    expect(normalizeDiscordLevelCooldownSeconds(120)).toBe(120);
    expect(normalizeDiscordLevelCooldownSeconds(900)).toBe(600);
    expect(normalizeDiscordLevelCooldownSeconds(Number.NaN)).toBe(120);
  });

  it("applies the global member cooldown at the inclusive boundary and rejects out-of-order messages", () => {
    const previous = new Date(instant.getTime());
    expect(isDiscordLevelCooldownElapsed(previous, new Date(previous.getTime() + 119_999), 120)).toBe(false);
    expect(isDiscordLevelCooldownElapsed(previous, new Date(previous.getTime() + 120_000), 120)).toBe(true);
    expect(isDiscordLevelCooldownElapsed(previous, new Date(previous.getTime() - 1), 120)).toBe(false);
    expect(isDiscordLevelCooldownElapsed(previous, previous, 120)).toBe(false);
  });

  it("does not resolve an identity or touch activity storage while the L1 privacy gate is false", async () => {
    const ensureIdentity = vi.fn(async () => "identity");
    const transaction = vi.fn(async () => {
      throw new Error("activity storage must not be reached");
    });
    const service = new DiscordActivityService(
      { $transaction: transaction } as never,
      ensureIdentity,
      () => true,
      () => instant,
    );
    const message = {
      guildId: "guild",
      id: "message-id",
      createdAt: instant,
      author: { id: "member", bot: false },
      webhookId: null,
      system: false,
      interactionMetadata: null,
      channel: { type: ChannelType.GuildText },
      content: "hello",
      client: { options: { intents: { has: (intent: GatewayIntentBits) => intent === GatewayIntentBits.MessageContent } } },
    } as unknown as Message;

    await expect(service.receiveMessage(message)).resolves.toBeNull();
    expect(ensureIdentity).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    await expect(service.commit(candidate(), { allowed: true })).resolves.toBeNull();
    expect(transaction).not.toHaveBeenCalled();
  });
});
