import { ChannelType, GatewayIntentBits, type Message } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  DiscordActivityService,
  isAdmittedDiscordLevelActivityPolicy,
  nonIssuableDiscordLevelPresentOutcome,
  resolveDiscordLevelActivityChannelContext,
  shouldRunExpiredDiscordLevelReceiptCleanup,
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
    const result = evaluateDiscordLevelMessageEnvelope(envelope());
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
    ["prefix command", { commandText: "  !help" }],
    ["missing message content intent", { contentIntentAvailable: false }],
  ])("rejects %s before activity admission", (_label, overrides) => {
    expect(evaluateDiscordLevelMessageEnvelope(envelope(overrides))).toEqual({ accepted: false });
  });

  it("resolves text channels and supported threads with inherited parent and category context", () => {
    const guildText = resolveDiscordLevelActivityChannelContext({
      guildId: "guild",
      channel: { id: "text", type: ChannelType.GuildText, parentId: "category" },
      resolveGuildChannel: () => null,
    });
    const publicThread = resolveDiscordLevelActivityChannelContext({
      guildId: "guild",
      channel: { id: "public-thread", type: ChannelType.PublicThread, parentId: "text" },
      resolveGuildChannel: (id) => id === "text"
        ? { id: "text", type: ChannelType.GuildText, parentId: "category" }
        : null,
    });
    const privateThread = resolveDiscordLevelActivityChannelContext({
      guildId: "guild",
      channel: { id: "private-thread", type: ChannelType.PrivateThread, parentId: "announcement" },
      resolveGuildChannel: (id) => id === "announcement"
        ? { id: "announcement", type: ChannelType.GuildAnnouncement, parentId: "news-category" }
        : null,
    });

    expect(guildText).toEqual({ guildId: "guild", channelId: "text", channelKind: "guild_text", parentChannelId: null, categoryId: "category" });
    expect(publicThread).toEqual({ guildId: "guild", channelId: "public-thread", channelKind: "public_thread", parentChannelId: "text", categoryId: "category" });
    expect(privateThread).toEqual({ guildId: "guild", channelId: "private-thread", channelKind: "private_thread", parentChannelId: "announcement", categoryId: "news-category" });
  });

  it.each([
    ["thread with unavailable parent", { channel: { id: "thread", type: ChannelType.PublicThread, parentId: "missing" }, resolveGuildChannel: () => null }],
    ["forum-backed thread", { channel: { id: "thread", type: ChannelType.PublicThread, parentId: "forum" }, resolveGuildChannel: () => ({ id: "forum", type: ChannelType.GuildForum, parentId: "category" }) }],
    ["system channel", { channel: { id: "system", type: ChannelType.GuildAnnouncement }, resolveGuildChannel: () => null }],
  ])("rejects %s when inherited channel policy cannot be established", (_label, overrides) => {
    expect(resolveDiscordLevelActivityChannelContext({ guildId: "guild", ...overrides } as never)).toBeNull();
  });

  it("requires an explicit current guild and channel decision plus matching revision and activation time", () => {
    const policy = {
      revision: 4,
      guildDecision: "allow",
      channelDecision: "allow",
      levelingEnabled: true,
      activatedAt: instant,
      messageCooldownSeconds: 120,
      presentsEnabled: false,
      weeklyPresentIssuanceCap: 3,
    } as const;
    expect(isAdmittedDiscordLevelActivityPolicy(policy, 4, instant)).toBe(true);
    expect(isAdmittedDiscordLevelActivityPolicy(policy, 3, instant)).toBe(false);
    expect(isAdmittedDiscordLevelActivityPolicy(policy, 4, new Date(instant.getTime() - 1))).toBe(false);
    expect(isAdmittedDiscordLevelActivityPolicy({ ...policy, channelDecision: "unavailable" }, 4, instant)).toBe(false);
    expect(isAdmittedDiscordLevelActivityPolicy({ ...policy, channelDecision: "deny" }, 4, instant)).toBe(false);
    expect(isAdmittedDiscordLevelActivityPolicy({ ...policy, guildDecision: "deny" }, 4, instant)).toBe(false);
    expect(isAdmittedDiscordLevelActivityPolicy({ ...policy, levelingEnabled: false }, 4, instant)).toBe(false);
  });

  it("records only final ineligible outcomes and delegates eligible crossings", () => {
    expect(nonIssuableDiscordLevelPresentOutcome({ enrolledAt: null, crossingAt: instant, presentsEnabled: true, earningHeld: false })).toBe("MEMBER_NOT_ENROLLED");
    expect(nonIssuableDiscordLevelPresentOutcome({ enrolledAt: null, crossingAt: instant, presentsEnabled: false, earningHeld: false })).toBe("MEMBER_NOT_ENROLLED");
    expect(nonIssuableDiscordLevelPresentOutcome({ enrolledAt: instant, crossingAt: instant, presentsEnabled: false, earningHeld: false })).toBe("PRESENTS_DISABLED");
    expect(nonIssuableDiscordLevelPresentOutcome({ enrolledAt: instant, crossingAt: instant, presentsEnabled: true, earningHeld: true })).toBe("EARNING_HELD");
    expect(nonIssuableDiscordLevelPresentOutcome({ enrolledAt: instant, crossingAt: instant, presentsEnabled: true, earningHeld: false })).toBeNull();
  });

  it("debounces the bounded expired-receipt sweep instead of probing on each message", () => {
    expect(shouldRunExpiredDiscordLevelReceiptCleanup(0, 10_000)).toBe(true);
    expect(shouldRunExpiredDiscordLevelReceiptCleanup(10_000, 309_999)).toBe(false);
    expect(shouldRunExpiredDiscordLevelReceiptCleanup(10_000, 310_000)).toBe(true);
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

  it("does not resolve policy/identity or enter a transaction while the L1 privacy gate is false", async () => {
    const ensureIdentity = vi.fn(async () => "identity");
    const transaction = vi.fn(async () => {
      throw new Error("activity storage must not be reached");
    });
    const resolvePolicy = vi.fn(async () => null);
    const revalidatePolicy = vi.fn(async () => null);
    const service = new DiscordActivityService(
      { $transaction: transaction } as never,
      ensureIdentity,
      {
        resolve: resolvePolicy,
        revalidateInTransaction: revalidatePolicy,
      },
      undefined,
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
    expect(resolvePolicy).not.toHaveBeenCalled();
    expect(ensureIdentity).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    await expect(service.commit(candidate(), {
      guildId: "guild",
      channelId: "text",
      channelKind: "guild_text",
      parentChannelId: null,
      categoryId: null,
    }, {
      revision: 1,
      guildDecision: "allow",
      channelDecision: "allow",
      levelingEnabled: true,
      activatedAt: instant,
      messageCooldownSeconds: 120,
      presentsEnabled: false,
      weeklyPresentIssuanceCap: 3,
    })).resolves.toBeNull();
    expect(transaction).not.toHaveBeenCalled();
    expect(revalidatePolicy).not.toHaveBeenCalled();
  });
});
