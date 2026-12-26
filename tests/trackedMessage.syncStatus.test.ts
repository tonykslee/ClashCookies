import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRACKED_MESSAGE_FEATURE_TYPE,
  TRACKED_MESSAGE_STATUS,
  trackedMessageService,
} from "../src/services/TrackedMessageService";
import { BotLogChannelService } from "../src/services/BotLogChannelService";

const leadershipLookupMock = vi.hoisted(() => vi.fn());

const prismaMock = vi.hoisted(() => ({
  trackedMessage: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(),
  syncCycle: { findFirst: vi.fn() },
  scheduledSyncPost: { findFirst: vi.fn() },
  trackedMessageClaim: {
    findFirst: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    upsert: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/ClanLeadershipLookupService", () => ({
  lookupClanLeadershipForPairs: leadershipLookupMock,
}));

function makeMetadata() {
  return {
    syncTimeIso: "2026-03-19T15:30:00.000Z",
    syncEpochSeconds: Math.floor(new Date("2026-03-19T15:30:00.000Z").getTime() / 1000),
    roleId: "456",
    reminderSentAt: null,
    clans: [
      {
      code: "RR",
        clanTag: "#PYLQ",
        clanName: "Rocky Road",
        emojiId: "111",
        emojiName: "rr",
        emojiInline: "<:rr:111>",
      },
      {
        code: "TWC",
        clanTag: "#PYLG",
        clanName: "TheWiseCowboys",
        emojiId: "222",
        emojiName: "twc",
        emojiInline: "<:twc:222>",
      },
    ],
  };
}

function makeTrackedRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "tracked-1",
    guildId: "guild-1",
    channelId: "channel-1",
    messageId: "sync-message-1",
    featureType: TRACKED_MESSAGE_FEATURE_TYPE.SYNC_TIME_POST,
    status: TRACKED_MESSAGE_STATUS.ACTIVE,
    referenceId: null,
    remindAt: new Date("2026-03-19T15:25:00.000Z"),
    expiresAt: new Date("2027-03-19T17:30:00.000Z"),
    metadata: makeMetadata(),
    claims: [],
    ...overrides,
  };
}

function makeClient(params?: {
  guildChannel?: { send: ReturnType<typeof vi.fn> };
  userById?: Record<string, { send: ReturnType<typeof vi.fn> }>;
}) {
  const guildChannel = params?.guildChannel ?? { send: vi.fn().mockResolvedValue({ id: "status-message-1", react: vi.fn() }) };
  const userById = params?.userById ?? {};
  return {
    guilds: {
      fetch: vi.fn().mockResolvedValue({
        channels: {
          fetch: vi.fn().mockResolvedValue({
            isTextBased: () => true,
            send: guildChannel.send,
          }),
        },
      }),
    },
    users: {
      fetch: vi.fn(async (userId: string) => userById[userId] ?? null),
    },
  } as any;
}

function bindTrackedRowPersistence(trackedRow: ReturnType<typeof makeTrackedRow>): void {
  prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
    where?.messageId === trackedRow.messageId ? trackedRow : null,
  );
  prismaMock.trackedMessage.update.mockImplementation(async ({ where, data }: any) => {
    if (where?.id === trackedRow.id && data?.metadata) {
      trackedRow.metadata = {
        ...(trackedRow.metadata as Record<string, unknown>),
        ...(data.metadata as Record<string, unknown>),
      };
    }
    if (where?.id === trackedRow.id && data?.status) {
      trackedRow.status = data.status;
    }
    return trackedRow;
  });
}

function bindLatestRootLookup(existingStatus: { id: string } | null = null): void {
  prismaMock.trackedMessage.findFirst.mockImplementation(async ({ where }: any) =>
    where?.referenceId === null ? { messageId: "sync-message-1" } : existingStatus,
  );
}

function makeLeadershipEntry(input: {
  clanTag: string;
  discordUserId: string;
  rosterAvailable?: boolean;
  accounts?: Array<{ playerTag: string; playerName: string; role: "leader" | "coLeader" }>;
}) {
  return {
    clanTag: input.clanTag,
    discordUserId: input.discordUserId,
    rosterAvailable: input.rosterAvailable ?? true,
    observedAt: new Date("2026-03-19T15:20:00.000Z"),
    accounts: (input.accounts ?? []).map((account) => ({
      ...account,
      clanTag: input.clanTag,
      discordUserId: input.discordUserId,
    })),
  };
}

function getDmContent(send: ReturnType<typeof vi.fn>): string {
  return send.mock.calls[0]?.[0]?.content ?? "";
}

describe("TrackedMessageService sync spin status", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prismaMock.trackedMessage.findMany.mockResolvedValue([]);
    bindLatestRootLookup();
    prismaMock.trackedMessage.findUnique.mockResolvedValue(null);
    prismaMock.trackedMessage.upsert.mockResolvedValue(undefined);
    prismaMock.trackedMessage.update.mockResolvedValue(undefined);
    prismaMock.trackedMessage.updateMany.mockResolvedValue({ count: 0 });
    leadershipLookupMock.mockResolvedValue({ entries: [] });
    vi.spyOn(BotLogChannelService.prototype, "getChannelIdForType").mockResolvedValue(null);
  });

  it("enriches one aggregated reminder DM with linked leader and co-leader names", async () => {
    const userId = "111111111111111111";
    const otherUserId = "222222222222222222";
    const trackedRow = makeTrackedRow({
      claims: [
        { clanTag: "#PYLQ", userId },
        { clanTag: "#PYLQ", userId },
        { clanTag: "#PYLG", userId },
        { clanTag: "#PYLG", userId: otherUserId },
      ],
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const otherUserSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      userById: {
        [userId]: { send: userSend },
        [otherUserId]: { send: otherUserSend },
      },
    });
    leadershipLookupMock.mockResolvedValue({
      entries: [
        makeLeadershipEntry({
          clanTag: "#PYLQ",
          discordUserId: userId,
          accounts: [
            { playerTag: "#P1", playerName: "Lead*One", role: "leader" },
            { playerTag: "#P2", playerName: "Co <@everyone>", role: "coLeader" },
          ],
        }),
        makeLeadershipEntry({
          clanTag: "#PYLG",
          discordUserId: userId,
          accounts: [{ playerTag: "#P3", playerName: "Second Clan Co", role: "coLeader" }],
        }),
        makeLeadershipEntry({
          clanTag: "#PYLG",
          discordUserId: otherUserId,
          accounts: [{ playerTag: "#P4", playerName: "Other User", role: "leader" }],
        }),
      ],
    });

    await trackedMessageService.processDueSyncReminders(client);

    const content = getDmContent(userSend);
    expect(content).toContain("<@111111111111111111> sync reminder for <t:1773934200:F> (<t:1773934200:R>).");
    expect(content).toContain("- Rocky Road (👑 Lead\\*One, Co \\<\\@everyone\\>)");
    expect(content).toContain("- TheWiseCowboys (Second Clan Co)");
    expect(content).not.toContain("#P1");
    expect(content).not.toContain("Other User");
    expect(content).not.toContain("co-leader");
    expect(content).not.toContain("<@everyone>");
    expect(content).toContain("\\@everyone");
    expect(otherUserSend).toHaveBeenCalledTimes(1);
    expect(leadershipLookupMock).toHaveBeenCalledTimes(1);
    expect(leadershipLookupMock.mock.calls[0][0]).toHaveLength(3);
  });

  it("uses active epoch opt-ins for the following timed reminder, not old announcement claims or spin state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-19T15:25:00.000Z"));
    try {
      const rep = "111111111111111111";
      const legacy = "222222222222222222";
      const tracked = makeTrackedRow({
        metadata: { ...makeMetadata(), dashboardClaimsOnly: true },
        claims: [{ clanTag: "#PYLQ", userId: legacy }],
      });
      const dashboard = {
        guildId: "guild-1", status: "ACTIVE", featureType: "FWA_BATTLE_DAY_DASHBOARD",
        referenceId: "opening-cycle", metadata: {
          openingCycleId: "opening-cycle", openingSyncNumber: 5, openedAtIso: "2026-03-18T14:00:00.000Z",
          clans: [{ clanTag: "#PYLQ", emojiInline: "<:rr:111>", emojiId: "111", emojiName: "rr" }],
        },
        claims: [{ clanTag: "PYLQ", userId: rep }],
      };
      prismaMock.trackedMessage.findMany.mockImplementation(async ({ where }) =>
        where.featureType === "FWA_BATTLE_DAY_DASHBOARD" ? [dashboard] : [tracked]);
      bindLatestRootLookup({ id: "existing-status" });
      prismaMock.$transaction.mockImplementation((fn) => fn(prismaMock));
      prismaMock.syncCycle.findFirst.mockResolvedValue({
        id: "opening-cycle", syncNumber: 5, syncTime: new Date("2026-03-17T14:00:00.000Z"),
      });
      prismaMock.scheduledSyncPost.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ syncTime: new Date("2026-03-19T15:30:00.000Z") });
      const repSend = vi.fn().mockResolvedValue(undefined);
      const legacySend = vi.fn().mockResolvedValue(undefined);
      const client = makeClient({ userById: { [rep]: { send: repSend }, [legacy]: { send: legacySend } } });
      await trackedMessageService.processDueSyncReminders(client);
      expect(repSend).not.toHaveBeenCalled();
      expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { metadata: expect.objectContaining({ statusPostedAt: expect.any(String) }) },
      }));
      expect(prismaMock.trackedMessage.update.mock.calls[0][0].data.metadata.reminderSentAt).toBeUndefined();
      await trackedMessageService.processDueSyncReminders(client);
      expect(repSend).toHaveBeenCalledTimes(1);
      expect(getDmContent(repSend)).toContain("1773934200");
      expect(legacySend).not.toHaveBeenCalled();
      expect(leadershipLookupMock).toHaveBeenCalledWith([{ clanTag: "#PYLQ", discordUserId: rep }]);
      expect(prismaMock.trackedMessageClaim.createMany).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes an empty matching roster from an unavailable roster", async () => {
    const userId = "333333333333333333";
    const trackedRow = makeTrackedRow({
      claims: [
        { clanTag: "#PYLQ", userId },
        { clanTag: "#PYLG", userId },
      ],
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({ userById: { [userId]: { send: userSend } } });
    leadershipLookupMock.mockResolvedValue({
      entries: [
        makeLeadershipEntry({ clanTag: "#PYLQ", discordUserId: userId }),
        makeLeadershipEntry({ clanTag: "#PYLG", discordUserId: userId, rosterAvailable: false }),
      ],
    });

    await trackedMessageService.processDueSyncReminders(client);

    const content = getDmContent(userSend);
    expect(content).toContain("- Rocky Road (no linked leader/co-leader found)");
    expect(content).toContain("- TheWiseCowboys (roster unavailable)");
  });

  it("falls back to claim counts when leadership enrichment fails", async () => {
    const userId = "444444444444444444";
    const trackedRow = makeTrackedRow({ claims: [{ clanTag: "#PYLQ", userId }] });
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({ userById: { [userId]: { send: userSend } } });
    leadershipLookupMock.mockRejectedValueOnce(new Error("lookup unavailable"));

    await trackedMessageService.processDueSyncReminders(client);

    expect(getDmContent(userSend)).toContain("- Rocky Road (1)");
    expect(getDmContent(userSend)).not.toContain("roster unavailable");
    expect(userSend).toHaveBeenCalledTimes(1);
  });

  it("bounds excessive linked account names without sending duplicate reminders", async () => {
    const userId = "555555555555555555";
    const trackedRow = makeTrackedRow({ claims: [{ clanTag: "#PYLQ", userId }] });
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({ userById: { [userId]: { send: userSend } } });
    leadershipLookupMock.mockResolvedValue({
      entries: [makeLeadershipEntry({
        clanTag: "#PYLQ",
        discordUserId: userId,
        accounts: Array.from({ length: 120 }, (_, index) => ({
          playerTag: `#P${index}`,
          playerName: `Very Long Linked Account Name ${index} with extra text`,
          role: "coLeader" as const,
        })),
      })],
    });

    await trackedMessageService.processDueSyncReminders(client);

    const content = getDmContent(userSend);
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain("Rocky Road");
    expect(content).toContain("more");
    expect(userSend).toHaveBeenCalledTimes(1);
  });

  it("does not add a leading comma when later clans receive zero account-name budget", async () => {
    const userId = "666666666666666666";
    const baseMetadata = makeMetadata();
    const trackedRow = makeTrackedRow({
      metadata: {
        ...baseMetadata,
        clans: [
          ...baseMetadata.clans,
          {
            code: "ZG",
            clanTag: "#PYLU",
            clanName: "Zero Gravity",
            emojiId: "333",
            emojiName: "zg",
            emojiInline: "<:zg:333>",
          },
        ],
      },
      claims: [
        { clanTag: "#PYLQ", userId },
        { clanTag: "#PYLG", userId },
        { clanTag: "#PYLU", userId },
      ],
    });
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({ userById: { [userId]: { send: userSend } } });
    leadershipLookupMock.mockResolvedValue({
      entries: [
        makeLeadershipEntry({
          clanTag: "#PYLQ",
          discordUserId: userId,
          accounts: Array.from({ length: 80 }, (_, index) => ({
            playerTag: `#Q${index}`,
            playerName: `Rocky Account ${index} with a deliberately long name`,
            role: "coLeader" as const,
          })),
        }),
        makeLeadershipEntry({
          clanTag: "#PYLG",
          discordUserId: userId,
          accounts: [
            { playerTag: "#T1", playerName: "Tilonius", role: "coLeader" },
            { playerTag: "#T2", playerName: "Zoey", role: "coLeader" },
            { playerTag: "#T3", playerName: "Joka", role: "coLeader" },
          ],
        }),
        makeLeadershipEntry({
          clanTag: "#PYLU",
          discordUserId: userId,
          accounts: [
            { playerTag: "#Z1", playerName: "Zero One", role: "coLeader" },
            { playerTag: "#Z2", playerName: "Zero Two", role: "coLeader" },
            { playerTag: "#Z3", playerName: "Zero Three", role: "coLeader" },
          ],
        }),
      ],
    });

    await trackedMessageService.processDueSyncReminders(client);

    const content = getDmContent(userSend);
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain("- TheWiseCowboys (… +3 more)");
    expect(content).toContain("- Zero Gravity (… +3 more)");
    expect(content).not.toContain("- TheWiseCowboys (, …");
    expect(content).not.toContain("- Zero Gravity (, …");
    expect(userSend).toHaveBeenCalledTimes(1);
  });

  it("posts the scheduled status embed unclaimed when only root reminder opt-ins exist", async () => {
    const trackedRow = makeTrackedRow({
      claims: [
        { clanTag: "#PYLQ", userId: "user-1" },
        { clanTag: "#PYLG", userId: "user-2" },
      ],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);

    const react = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react });
    const user1Send = vi.fn().mockResolvedValue(undefined);
    const user2Send = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      guildChannel: { send },
      userById: {
        "user-1": { send: user1Send },
        "user-2": { send: user2Send },
      },
    });

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0]?.[0] as any;
    const embed = payload.embeds[0].toJSON() as any;
    expect(embed.title).toBe("Sync Spin Status");
    expect(embed.description).toContain("Claimed: **0/2**");
    expect(embed.description).not.toContain("Sync time:");
    expect(embed.description).not.toContain("Message: https://discord.com/channels/");
    expect(embed.description).toContain("- <:rr:111> **RR** (Rocky Road)");
    expect(embed.description).toContain("- <:twc:222> **TWC** (TheWiseCowboys)");
    expect(payload.components[0].components[0].data.label).toBe("My Leader Accounts");
    expect(payload.components[0].components[0].data.custom_id).toBe(
      "sync-leaders:v1:sync-message-1:0",
    );
    expect(user1Send).toHaveBeenCalledTimes(1);
    expect(user2Send).toHaveBeenCalledTimes(1);
    expect(react).toHaveBeenCalledWith("<:rr:111>");
    expect(react).toHaveBeenCalledWith("<:twc:222>");
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "status-message-1" },
        create: expect.objectContaining({
          referenceId: "sync-message-1",
          remindAt: null,
        }),
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "tracked-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            reminderSentAt: expect.any(String),
          }),
        }),
      }),
    );
    expect(prismaMock.trackedMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "tracked-1" },
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            statusPostedAt: expect.any(String),
          }),
        }),
      }),
    );
  });

  it("does not generate a status for a root replaced by a newer active sync", async () => {
    const trackedRow = makeTrackedRow({
      metadata: {
        ...makeMetadata(),
        reminderSentAt: "2026-03-19T15:25:00.000Z",
      },
      claims: [
        { clanTag: "#PYLQ", userId: "user-1" },
        { clanTag: "#PYLG", userId: "user-2" },
      ],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    prismaMock.trackedMessage.findFirst.mockImplementation(async ({ where }: any) =>
      where?.referenceId === null ? { messageId: "newer-root-message" } : null,
    );

    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react: vi.fn() });
    const result = await trackedMessageService.processDueSyncReminders(
      makeClient({ guildChannel: { send } }),
    );

    expect(result).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("posts the scheduled status embed to the typed sync channel when configured", async () => {
    const trackedRow = makeTrackedRow({
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "typed-sync-channel",
    );

    const sourceSend = vi.fn().mockResolvedValue({ id: "source-status", react: vi.fn() });
    const typedReact = vi.fn().mockResolvedValue(undefined);
    const typedSend = vi.fn().mockResolvedValue({
      id: "typed-status-message",
      react: typedReact,
    });
    const client = {
      guilds: {
        fetch: vi.fn().mockResolvedValue({
          channels: {
            fetch: vi.fn(async (channelId: string) => ({
              isTextBased: () => true,
              send: channelId === "typed-sync-channel" ? typedSend : sourceSend,
            })),
          },
        }),
      },
      users: {
        fetch: vi.fn(async () => null),
      },
    } as any;

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(typedSend).toHaveBeenCalledTimes(1);
    expect(sourceSend).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "typed-status-message" },
        create: expect.objectContaining({
          channelId: "typed-sync-channel",
          referenceId: "sync-message-1",
        }),
      }),
    );
  });

  it("falls back to the source sync post channel when the typed sync channel is unavailable", async () => {
    const trackedRow = makeTrackedRow({
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    vi.mocked(BotLogChannelService.prototype.getChannelIdForType).mockResolvedValue(
      "typed-sync-channel",
    );

    const sourceSend = vi.fn().mockResolvedValue({
      id: "fallback-status-message",
      react: vi.fn().mockResolvedValue(undefined),
    });
    const fetch = vi.fn(async (channelId: string) => {
      if (channelId === "typed-sync-channel") return null;
      if (channelId === "channel-1") {
        return {
          isTextBased: () => true,
          send: sourceSend,
        };
      }
      return null;
    });
    const client = {
      guilds: {
        fetch: vi.fn().mockResolvedValue({
          channels: { fetch },
        }),
      },
      users: {
        fetch: vi.fn(async () => null),
      },
    } as any;

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(fetch).toHaveBeenCalledWith("typed-sync-channel");
    expect(fetch).toHaveBeenCalledWith("channel-1");
    expect(sourceSend).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { messageId: "fallback-status-message" },
        create: expect.objectContaining({
          channelId: "channel-1",
          referenceId: "sync-message-1",
        }),
      }),
    );
  });

  it("keeps sending DMs when the public status post already exists", async () => {
    const trackedRow = makeTrackedRow({
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockImplementation(() => [trackedRow]);
    prismaMock.trackedMessage.findFirst.mockImplementation(async () => ({ id: "status-message-1" }));

    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react: vi.fn() });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      guildChannel: { send },
      userById: {
        "user-1": { send: userSend },
      },
    });

    await trackedMessageService.processDueSyncReminders(client);
    await trackedMessageService.processDueSyncReminders(client);

    expect(send).not.toHaveBeenCalled();
    expect(userSend).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledTimes(0);
    expect(trackedRow.metadata.reminderSentAt).toEqual(expect.any(String));
    expect(trackedRow.metadata.statusPostedAt).toEqual(expect.any(String));
  });

  it("sends DMs and the public status post together on the first due sweep", async () => {
    const trackedRow = makeTrackedRow({
      claims: [
        { clanTag: "#PYLQ", userId: "user-1" },
        { clanTag: "#PYLG", userId: "user-1" },
        { clanTag: "#PYLG", userId: "user-2" },
      ],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup();

    const react = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react });
    const user1Send = vi.fn().mockResolvedValue(undefined);
    const user2Send = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      guildChannel: { send },
      userById: {
        "user-1": { send: user1Send },
        "user-2": { send: user2Send },
      },
    });

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(user1Send).toHaveBeenCalledTimes(1);
    expect(user2Send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledTimes(1);
    expect(trackedRow.metadata.reminderSentAt).toEqual(expect.any(String));
    expect(trackedRow.metadata.statusPostedAt).toEqual(expect.any(String));
  });

  it("sends DMs even when the public status post already exists", async () => {
    const trackedRow = makeTrackedRow({
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup({ id: "status-message-1" });

    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react: vi.fn() });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      guildChannel: { send },
      userById: {
        "user-1": { send: userSend },
      },
    });

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(userSend).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(prismaMock.trackedMessage.upsert).not.toHaveBeenCalled();
    expect(trackedRow.metadata.reminderSentAt).toEqual(expect.any(String));
    expect(trackedRow.metadata.statusPostedAt).toEqual(expect.any(String));
  });

  it("retries the public status post when DMs were already sent", async () => {
    const trackedRow = makeTrackedRow({
      metadata: {
        ...makeMetadata(),
        reminderSentAt: "2026-03-19T15:25:00.000Z",
      },
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    bindTrackedRowPersistence(trackedRow);
    prismaMock.trackedMessage.findMany.mockResolvedValue([trackedRow]);
    bindLatestRootLookup();

    const react = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({ id: "status-message-1", react });
    const userSend = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      guildChannel: { send },
      userById: {
        "user-1": { send: userSend },
      },
    });

    const result = await trackedMessageService.processDueSyncReminders(client);

    expect(result).toBe(1);
    expect(userSend).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(prismaMock.trackedMessage.upsert).toHaveBeenCalledTimes(1);
    expect(trackedRow.metadata.reminderSentAt).toBe("2026-03-19T15:25:00.000Z");
    expect(trackedRow.metadata.statusPostedAt).toEqual(expect.any(String));
  });

  it("re-renders the status message line to claimed and back to unclaimed", async () => {
    prismaMock.trackedMessage.findUnique
      .mockResolvedValueOnce({
        ...makeTrackedRow({
          messageId: "status-message-1",
          channelId: "typed-sync-channel",
          referenceId: "sync-message-1",
          claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
        }),
      })
      .mockResolvedValueOnce(makeTrackedRow({ messageId: "sync-message-1", channelId: "source-channel" }))
      .mockResolvedValueOnce({
        ...makeTrackedRow({
          messageId: "status-message-1",
          channelId: "typed-sync-channel",
          referenceId: "sync-message-1",
          claims: [],
        }),
      })
      .mockResolvedValueOnce(makeTrackedRow({ messageId: "sync-message-1", channelId: "source-channel" }));
    prismaMock.trackedMessage.findFirst.mockResolvedValue({ messageId: "sync-message-1" });
    prismaMock.trackedMessage.findMany
      .mockResolvedValueOnce([
        makeTrackedRow({
          messageId: "sync-message-1",
          channelId: "source-channel",
          claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
        }),
        makeTrackedRow({
          id: "status-tracked-1",
          messageId: "status-message-1",
          channelId: "typed-sync-channel",
          referenceId: "sync-message-1",
          claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
        }),
      ])
      .mockResolvedValueOnce([
        makeTrackedRow({
          messageId: "sync-message-1",
          channelId: "source-channel",
          claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
        }),
        makeTrackedRow({
          id: "status-tracked-1",
          messageId: "status-message-1",
          channelId: "typed-sync-channel",
          referenceId: "sync-message-1",
          claims: [],
        }),
      ]);

    const edit = vi.fn().mockResolvedValue(undefined);
    const message = {
      id: "status-message-1",
      edit,
    };

    await expect(trackedMessageService.refreshSyncSpinStatusMessage(message as any)).resolves.toBe(
      true,
    );
    expect(edit).toHaveBeenCalledTimes(1);
    const firstRefreshDescription = (edit.mock.calls[0]?.[0] as any).embeds[0].toJSON().description;
    expect(firstRefreshDescription).toContain("Claimed: **1/2**");
    expect(firstRefreshDescription).toContain("✅ <:rr:111> **RR** (Rocky Road)");
    expect(firstRefreshDescription).toContain("- <:twc:222> **TWC** (TheWiseCowboys)");
    expect((edit.mock.calls[0]?.[0] as any).components[0].components[0].data.label).toBe(
      "My Leader Accounts",
    );

    const claimedDescription = (edit.mock.calls[0]?.[0] as any).embeds[0].toJSON().description;
    expect(claimedDescription).not.toContain("Sync time:");
    expect(claimedDescription).not.toContain("Message: https://discord.com/channels/");

    edit.mockClear();
    await expect(trackedMessageService.refreshSyncSpinStatusMessage(message as any)).resolves.toBe(
      true,
    );
    expect(edit).toHaveBeenCalledTimes(1);
    const secondRefreshDescription = (edit.mock.calls[0]?.[0] as any).embeds[0].toJSON().description;
    expect(secondRefreshDescription).toContain("Claimed: **0/2**");
    expect(secondRefreshDescription).toContain("- <:rr:111> **RR** (Rocky Road)");
    expect(secondRefreshDescription).toContain("- <:twc:222> **TWC** (TheWiseCowboys)");
    expect((edit.mock.calls[0]?.[0] as any).components[0].components[0].data.label).toBe(
      "My Leader Accounts",
    );
  });

  it("refreshes every eligible status child from one validated confirmation snapshot", async () => {
    const root = makeTrackedRow({
      claims: [{ clanTag: "#PYLQ", userId: "user-1" }],
    });
    const statusOne = makeTrackedRow({
      id: "status-1",
      messageId: "status-message-1",
      channelId: "status-channel-1",
      referenceId: root.messageId,
      claims: [{ clanTag: "#PYLG", userId: "user-2" }],
    });
    const statusTwo = makeTrackedRow({
      id: "status-2",
      messageId: "status-message-2",
      channelId: "status-channel-2",
      referenceId: root.messageId,
      claims: [],
    });
    const rows = [root, statusOne, statusTwo];
    const edits = [vi.fn().mockResolvedValue(undefined), vi.fn().mockResolvedValue(undefined)];
    prismaMock.trackedMessage.findUnique.mockImplementation(async ({ where }: any) =>
      rows.find((row) => row.messageId === where.messageId) ?? null,
    );
    prismaMock.trackedMessage.findFirst.mockResolvedValue({ messageId: root.messageId });
    prismaMock.trackedMessage.findMany.mockResolvedValue(rows);

    const client = {
      guilds: {
        fetch: vi.fn().mockResolvedValue({
          channels: {
            fetch: vi.fn(async (channelId: string) => ({
              messages: {
                fetch: vi.fn().mockResolvedValue({
                  edit: channelId === "status-channel-1" ? edits[0] : edits[1],
                }),
              },
            })),
          },
        }),
      },
    } as any;

    await expect(
      trackedMessageService.refreshSyncSpinStatusMessages(client, root.messageId),
    ).resolves.toBe(2);
    expect(edits[0]).toHaveBeenCalledTimes(1);
    expect(edits[1]).toHaveBeenCalledTimes(1);
    expect(
      (edits[0].mock.calls[0]?.[0] as any).embeds[0].toJSON().description,
    ).toContain("Claimed: **1/2**");
    expect(
      (edits[1].mock.calls[0]?.[0] as any).embeds[0].toJSON().description,
    ).toContain("Claimed: **1/2**");

    statusOne.claims = [];
    edits.forEach((edit) => edit.mockClear());
    await expect(
      trackedMessageService.refreshSyncSpinStatusMessages(client, root.messageId),
    ).resolves.toBe(2);
    expect(
      (edits[0].mock.calls[0]?.[0] as any).embeds[0].toJSON().description,
    ).toContain("Claimed: **0/2**");
    expect(
      (edits[1].mock.calls[0]?.[0] as any).embeds[0].toJSON().description,
    ).toContain("Claimed: **0/2**");
  });
});
