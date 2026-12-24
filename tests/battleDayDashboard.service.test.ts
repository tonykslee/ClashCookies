import { beforeEach, describe, expect, it, vi } from "vitest";
import { DiscordAPIError, EmbedBuilder, type Client } from "discord.js";
import { reconcileBattleDayDashboard, refreshBattleDayDashboard } from "../src/services/BattleDayDashboardService";
import { changeDashboardClaim, hasSyncPassedSinceDashboardOpened, readDashboardReminderOptIns } from "../src/services/SyncClaimEpochService";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $executeRaw: vi.fn(),
  syncCycle: { findFirst: vi.fn() },
  scheduledSyncPost: { findFirst: vi.fn() },
  syncEvent: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  currentWar: { findMany: vi.fn() },
  clanPointsSync: { findMany: vi.fn() },
  clanWarHistory: { findMany: vi.fn() },
  trackedMessage: { create: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  trackedMessageClaim: { createMany: vi.fn(), deleteMany: vi.fn() },
  syncReactionHistory: { create: vi.fn() },
}));
const readiness = vi.hoisted(() => vi.fn());
vi.mock("../src/prisma", () => ({ prisma: db }));
vi.mock("../src/services/SyncTimeFwaClanListViewService", () => ({
  buildSyncReadinessMessagePayload: readiness,
}));
vi.mock("../src/services/SyncTimePostPublisherService", () => ({
  getSyncBadgesWithTrackedClanFallback: async () => [
    { clanTag: "#PYPY", id: "111", name: "rr", emojiInline: "<:rr:111>", reactionIdentifier: "rr:111" },
  ],
}));
vi.mock("../src/services/BotLogChannelService", () => ({
  BotLogChannelService: class { getChannelIdForType() { return Promise.resolve("sync-channel"); } },
}));

const NOW = new Date("2026-01-18T12:00:00Z");
const PRIOR = new Date("2026-01-17T10:00:00Z");
const PREP_START = new Date("2026-01-17T10:30:00Z");
const WAR_START = new Date("2026-01-18T10:00:00Z");
const WAR_END = new Date("2026-01-19T10:00:00Z");
const WAR = { clanTag: "#PYPY", warId: 42, opponentTag: "#Q2Y", prepStartTime: PREP_START, startTime: WAR_START,
  state: "inWar", inferredMatchType: false, matchType: "FWA" };
const POINTS = { clanTag: "#PYPY", opponentTag: "#Q2Y", warId: "42", warStartTime: WAR_START, syncNum: 8,
  isFwa: true, needsValidation: false };
const BADGE = { clanTag: "#PYPY", emojiId: "111", emojiName: "rr", emojiInline: "<:rr:111>" };
const openedAt = new Date(NOW.getTime() - 60 * 60_000);
const active = () => ({
  id: "active-row", guildId: "guild-1", channelId: "sync-channel", messageId: "active-message",
  featureType: "FWA_BATTLE_DAY_DASHBOARD", status: "ACTIVE", updatedAt: openedAt,
  referenceId: "cycle-7",
  metadata: { openingCycleId: "cycle-7", openingSyncNumber: 7, openedAtIso: openedAt.toISOString(), clans: [BADGE] },
  claims: [{ userId: "rep-2", clanTag: "PYPY" }],
});

function discord() {
  const old = { id: "active-message", edit: vi.fn().mockResolvedValue(undefined), pinned: true,
    unpin: vi.fn().mockResolvedValue(undefined),
    react: vi.fn().mockResolvedValue(undefined),
    reactions: { cache: new Map([["💤", { me: true }]]) },
    components: [{ components: [{ customId: "fwa-dashboard-status" }] }],
    embeds: [new EmbedBuilder().setTitle("FWA Readiness").setDescription("80% similar").setColor(0x57f287).toJSON()],
  };
  const posted = { id: "new-message", channelId: "sync-channel", edit: vi.fn().mockResolvedValue(undefined),
    pin: vi.fn().mockResolvedValue(undefined), react: vi.fn().mockResolvedValue(undefined) };
  const channel = { id: "sync-channel", guildId: "guild-1", isTextBased: () => true, permissionsFor: () => ({ has: () => true }),
    messages: { fetch: vi.fn().mockResolvedValue(old) }, send: vi.fn().mockResolvedValue(posted) };
  const client = { guilds: { fetch: vi.fn().mockResolvedValue({
    id: "guild-1", members: { me: { id: "bot" } }, client: { user: { id: "bot" } }, channels: { fetch: vi.fn().mockResolvedValue(channel) },
  }) } } as unknown as Client;
  return { client, channel, old, posted };
}

function observation(client: Client) {
  return { client, guildId: "guild-1", clanTags: ["#PYPY"],
    observed: [{ clanTag: "PYPY", opponentTag: "Q2Y", prepStartTime: PREP_START, startTime: WAR_START, endTime: WAR_END }], now: NOW };
}

describe("Battle Day readiness and claims", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((fn) => fn(db));
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-8", syncTime: PRIOR, syncNumber: 8 });
    db.syncEvent.findUnique.mockResolvedValue(null);
    db.syncEvent.create.mockImplementation(() => {
      db.syncEvent.findUnique.mockResolvedValue({ id: "sent-once" });
      return { id: "sent-once" };
    });
    db.currentWar.findMany.mockResolvedValue([WAR]);
    db.clanPointsSync.findMany.mockResolvedValue([POINTS]);
    db.clanWarHistory.findMany.mockResolvedValue([]);
    db.trackedMessage.findMany.mockResolvedValue([active()]);
    db.trackedMessage.findUnique.mockResolvedValue(active());
    db.trackedMessage.updateMany.mockResolvedValue({ count: 1 });
    readiness.mockResolvedValue({
      embeds: [new EmbedBuilder().setTitle("FWA Readiness").setDescription("Similar FWA lineups: n/a (not match odds)").setColor(0x57f287)],
      components: [], metadata: { readinessEnabled: true, createdAtIso: NOW.toISOString() },
    });
  });

  it("opens once on exact Battle Day without an upcoming schedule and freezes previous claims", async () => {
    const { client, channel, old, posted } = discord();
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(true);
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(false);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("React with your clan’s badge"),
      allowedMentions: { parse: [] },
    }));
    expect(JSON.stringify(channel.send.mock.calls)).not.toContain(PRIOR.toISOString());
    expect(db.trackedMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "REPLACED" },
    }));
    expect(old.edit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Archived") }));
    expect(posted.react).toHaveBeenCalledWith("rr:111");
    expect(db.trackedMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "ACTIVE", featureType: "FWA_BATTLE_DAY_DASHBOARD", referenceId: "cycle-8" }),
    }));
    expect(db.trackedMessageClaim.deleteMany).not.toHaveBeenCalled();
    expect(db.syncReactionHistory.create).not.toHaveBeenCalled();
  });

  it("retries an explicitly refused Discord send after a bounded delay but delivers only once", async () => {
    const { client, channel } = discord();
    db.syncEvent.update.mockImplementation(async ({ data }) => {
      const saved = { id: "sent-once", payload: data.payload };
      db.syncEvent.findUnique.mockResolvedValue(saved);
      return saved;
    });
    channel.send.mockRejectedValueOnce(new DiscordAPIError(
      { message: "Missing Permissions", code: 50013 }, 50013, 403, "POST", "https://discord.com/api", { files: [], json: {} },
    ));
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(false);
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(false);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(await reconcileBattleDayDashboard({ ...observation(client), now: new Date(NOW.getTime() + 5 * 60_000) })).toBe(true);
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(db.trackedMessage.create).toHaveBeenCalledOnce();
  });

  it("does not replay a send when Discord gives an ambiguous outcome", async () => {
    const { client, channel } = discord();
    channel.send.mockRejectedValueOnce(new Error("connection closed after send"));
    await expect(reconcileBattleDayDashboard(observation(client))).rejects.toThrow("connection closed");
    await expect(reconcileBattleDayDashboard(observation(client))).resolves.toBe(false);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing cycle", () => db.syncCycle.findFirst.mockResolvedValue(null)],
    ["different cycle", () => db.clanPointsSync.findMany.mockResolvedValue([{ ...POINTS, syncNum: 7 }])],
    ["duplicate/conflicting evidence", () => db.clanPointsSync.findMany.mockResolvedValue([POINTS, { ...POINTS, syncNum: 7 }])],
    ["unknown category", () => db.currentWar.findMany.mockResolvedValue([{ ...WAR, matchType: null }])],
    ["CWL war", () => db.currentWar.findMany.mockResolvedValue([{ ...WAR, matchType: "CWL" }])],
    ["stale opening cycle", () => db.syncCycle.findFirst.mockResolvedValue({ id: "old", syncTime: new Date("2026-01-15T10:00:00Z"), syncNumber: 8 })],
    ["unvalidated cycle evidence", () => db.clanPointsSync.findMany.mockResolvedValue([{ ...POINTS, needsValidation: true }])],
    ["non-matching preparation identity", () => db.currentWar.findMany.mockResolvedValue([{ ...WAR, prepStartTime: PRIOR }])],
    ["verified skip marker conflicts with the observed war", () => db.clanWarHistory.findMany.mockResolvedValue([{ clanTag: "#PYPY" }])],
    ["not in Battle Day", () => db.currentWar.findMany.mockResolvedValue([{ ...WAR, state: "preparation" }])],
  ])("does not archive or post for %s", async (_reason, setup) => {
    setup();
    const { client, channel } = discord();
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(false);
    expect(channel.send).not.toHaveBeenCalled();
    expect(db.trackedMessage.updateMany).not.toHaveBeenCalled();
  });

  it("keeps availability observations separate from any scheduled spin and rejects archived or foreign reactions", async () => {
    const click = { guildId: "guild-1", channelId: "sync-channel", messageId: "active-message",
      userId: "rep-2", emoji: { id: "111", name: "rr" }, observedAt: NOW, action: "ADD" as const };
    db.trackedMessageClaim.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await changeDashboardClaim(click)).toBe(true);
    expect(await changeDashboardClaim(click)).toBe(false);
    db.trackedMessageClaim.deleteMany.mockResolvedValueOnce({ count: 1 });
    expect(await changeDashboardClaim({ ...click, action: "REMOVE" })).toBe(true);
    expect(await changeDashboardClaim({ ...click, guildId: "other-guild" })).toBe(false);
    db.trackedMessage.findUnique.mockResolvedValue({ ...active(), status: "REPLACED" });
    expect(await changeDashboardClaim(click)).toBe(false);
    expect(db.syncReactionHistory.create).toHaveBeenCalledTimes(2);
    expect(db.syncReactionHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ syncTime: null, observationPhase: "CLAIM_EPOCH", action: "ADD" }),
    }));
  });

  it("reads only the immediate surviving schedule for the exact active root and never rebinds a missed cycle", async () => {
    const input = { guildId: "guild-1", rootMessageId: "next-root", now: NOW };
    const originalTime = new Date(NOW.getTime() + 10 * 60_000);
    const replacementTime = new Date(NOW.getTime() + 20 * 60_000);
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-7", syncNumber: 7, syncTime: PRIOR });
    db.trackedMessage.findFirst.mockResolvedValue({ messageId: "next-root" });
    db.scheduledSyncPost.findFirst.mockResolvedValue({ syncTime: originalTime });
    expect(await readDashboardReminderOptIns({ ...input, scheduledSyncTime: originalTime }))
      .toEqual([{ userId: "rep-2", clanTag: "PYPY" }]);
    expect(await readDashboardReminderOptIns({ ...input, scheduledSyncTime: replacementTime })).toBeNull();
    // A legitimate edit has explicitly retired the old schedule and publishes a new active root.
    db.scheduledSyncPost.findFirst.mockResolvedValue({ syncTime: replacementTime });
    db.trackedMessage.findFirst.mockResolvedValue({ messageId: "edited-root" });
    expect(await readDashboardReminderOptIns({ ...input, scheduledSyncTime: replacementTime })).toBeNull();
    expect(await readDashboardReminderOptIns({ ...input, rootMessageId: "edited-root", scheduledSyncTime: replacementTime }))
      .toEqual([{ userId: "rep-2", clanTag: "PYPY" }]);
    expect(db.scheduledSyncPost.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId: "guild-1", syncTime: { gt: PRIOR }, status: { notIn: ["REPLACED", "CANCELLED"] } },
      orderBy: { syncTime: "asc" },
    }));
    // Another canonical cycle appeared before this dashboard was rolled over; it cannot supply that later cycle.
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-8", syncNumber: 8, syncTime: NOW });
    expect(await readDashboardReminderOptIns({ ...input, rootMessageId: "edited-root", scheduledSyncTime: replacementTime })).toBeNull();
    expect(db.syncReactionHistory.create).not.toHaveBeenCalled();
    expect(db.trackedMessage.updateMany).not.toHaveBeenCalled();
  });

  it.each(["FWA", "BL", "MM"])("opens on the first validated %s war even before classification is confirmed", async (matchType) => {
    const { client, channel } = discord();
    db.currentWar.findMany.mockResolvedValue([{ ...WAR, matchType, inferredMatchType: true }]);
    db.clanPointsSync.findMany.mockResolvedValue([{ ...POINTS, isFwa: matchType === "FWA" }]);
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(true);
    expect(channel.send).toHaveBeenCalledOnce();
  });

  it("keeps native claim badges when the readiness renderer is temporarily unavailable", async () => {
    const { client, channel, posted } = discord();
    readiness.mockRejectedValueOnce(new Error("projection unavailable"));
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(true);
    expect(channel.send.mock.calls[0][0].embeds[0].toJSON().description).toContain("Similar FWA lineups: n/a");
    expect(posted.react).toHaveBeenCalledWith("rr:111");
  });

  it("closes the stale epoch without sending to a denied route and opens when the route is repaired", async () => {
    const { client, channel } = discord();
    channel.permissionsFor = () => ({ has: () => false });
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(false);
    expect(db.trackedMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "REPLACED" } }));
    expect(db.syncEvent.create).not.toHaveBeenCalled();
    expect(channel.send).not.toHaveBeenCalled();
    channel.permissionsFor = () => ({ has: () => true });
    db.trackedMessage.findMany.mockResolvedValue([]);
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(true);
    expect(channel.send).toHaveBeenCalledOnce();
  });

  it("refreshes latest eligible readiness in place including withdrawal to n/a, but not after archival", async () => {
    const { client, old, channel } = discord();
    db.trackedMessage.findUnique.mockResolvedValue({ ...active(), updatedAt: NOW });
    expect(await refreshBattleDayDashboard({ client, guildId: "guild-1", now: NOW })).toBe(true);
    expect(old.edit).toHaveBeenCalledWith({
      content: expect.stringContaining("React with 💤"),
      embeds: [expect.any(EmbedBuilder)], components: [expect.anything()], allowedMentions: { parse: [] },
    });
    expect(old.react).not.toHaveBeenCalled();
    expect(JSON.stringify(old.edit.mock.calls)).toContain("n/a (not match odds)");
    expect(channel.send).not.toHaveBeenCalled();
    db.trackedMessage.findMany.mockResolvedValue([]);
    expect(await refreshBattleDayDashboard({ client, guildId: "guild-1", now: NOW })).toBe(false);
    expect(old.edit).toHaveBeenCalledTimes(1);
  });

  it("opens with a 💤 reaction, a status button and dashboard-owned availability", async () => {
    const { client, channel, posted } = discord();
    expect(await reconcileBattleDayDashboard(observation(client))).toBe(true);
    expect(posted.react.mock.calls.map((call) => call[0])).toEqual(["rr:111", "💤"]);
    const sent = channel.send.mock.calls[0][0];
    expect(sent.content).toContain("💤");
    expect(JSON.stringify(sent.components)).toContain("View Availability & Claims");
    expect(db.trackedMessage.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.objectContaining({ unavailableOnDashboard: true }) }),
    }));
  });

  it("keeps the status button when the readiness renderer is unavailable", async () => {
    const { client, channel } = discord();
    readiness.mockRejectedValueOnce(new Error("projection unavailable"));
    await reconcileBattleDayDashboard(observation(client));
    expect(JSON.stringify(channel.send.mock.calls[0][0].components)).toContain("View Availability & Claims");
  });

  it("upgrades a live dashboard once with 💤 and the status button without claiming availability ownership", async () => {
    const { client, old } = discord();
    old.components = [];
    old.reactions.cache.clear();
    db.trackedMessage.findUnique.mockResolvedValue({ ...active(), updatedAt: NOW });
    readiness.mockResolvedValue({ embeds: [EmbedBuilder.from(old.embeds[0])], components: [], metadata: {} });
    expect(await refreshBattleDayDashboard({ client, guildId: "guild-1", now: NOW })).toBe(true);
    expect(old.react).toHaveBeenCalledWith("💤");
    expect(JSON.stringify(old.edit.mock.calls[0][0].components)).toContain("View Availability & Claims");
    expect(db.trackedMessage.create).not.toHaveBeenCalled();
    expect(db.trackedMessage.updateMany).toHaveBeenCalledTimes(1);
  });

  it("warns only after a sync has passed since the dashboard opened", async () => {
    const epoch = active().metadata;
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-7" });
    db.scheduledSyncPost.findFirst.mockResolvedValue(null);
    expect(await hasSyncPassedSinceDashboardOpened("guild-1", epoch, NOW)).toBe(false);
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-8" });
    expect(await hasSyncPassedSinceDashboardOpened("guild-1", epoch, NOW)).toBe(true);
    db.syncCycle.findFirst.mockResolvedValue({ id: "cycle-7" });
    db.scheduledSyncPost.findFirst.mockResolvedValue({ id: "elapsed" });
    expect(await hasSyncPassedSinceDashboardOpened("guild-1", epoch, NOW)).toBe(true);
    expect(db.scheduledSyncPost.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ guildId: "guild-1", syncTime: { gt: openedAt, lte: NOW } }),
    }));
  });

  it("never records a 💤 reaction as a claim or history", async () => {
    expect(await changeDashboardClaim({ guildId: "guild-1", channelId: "sync-channel", messageId: "active-message",
      userId: "rep-2", emoji: { id: null, name: "💤" }, action: "ADD", observedAt: NOW })).toBe(false);
    expect(db.trackedMessageClaim.createMany).not.toHaveBeenCalled();
    expect(db.syncReactionHistory.create).not.toHaveBeenCalled();
  });
});
