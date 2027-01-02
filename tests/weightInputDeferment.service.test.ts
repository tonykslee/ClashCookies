import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  clanNotifyConfig: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  currentWar: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  fwaFeedSyncState: {
    findFirst: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
  },
  weightInputDeferment: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(),
  },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

beforeEach(() => {
  vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
  vi.spyOn(SettingsService.prototype, "set").mockResolvedValue(undefined);
  vi.spyOn(SettingsService.prototype, "delete").mockResolvedValue(undefined);
  vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(
    "123456789012345678",
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

import {
  addWeightInputDefermentWithPlayerProfile,
  buildDeferScopeKey,
  clearDeferRoutingChannelOverride,
  checkOpenWeightInputDefermentsForClan,
  getDueDefermentStagesForTest,
  getDeferRoutingConfig,
  listOpenWeightInputDeferments,
  listOpenDeferredWeightRowsByClanAndPlayerTags,
  addWeightInputDeferment,
  normalizePlayerTag,
  parseDeferWeightInput,
  removeOpenWeightInputDeferment,
  processWeightInputDefermentStages,
  updateDeferRoutingConfig,
} from "../src/services/WeightInputDefermentService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";

type MutableRecord = {
  id: string;
  guildId: string;
  scopeKey: string;
  clanTag: string | null;
  playerTag: string;
  deferredWeight: number;
  status: string;
  createdAt: Date;
  reminded48At: Date | null;
  escalated5dAt: Date | null;
  summarized7dAt: Date | null;
  processingLockToken: string | null;
  processingLockExpiresAt: Date | null;
};

function setupStatefulDefermentMocks(record: MutableRecord) {
  prismaMock.weightInputDeferment.findMany.mockImplementation(async () => [record]);
  prismaMock.weightInputDeferment.findFirst.mockImplementation(async (input: any) => {
    if (input?.where?.processingLockToken && record.processingLockToken === input.where.processingLockToken) {
      return { ...record };
    }
    return null;
  });
  prismaMock.weightInputDeferment.updateMany.mockImplementation(async (input: any) => {
    const data = input?.data ?? {};
    const where = input?.where ?? {};
    if (Object.prototype.hasOwnProperty.call(data, "processingLockToken") &&
      Object.prototype.hasOwnProperty.call(data, "processingLockExpiresAt") &&
      data.processingLockToken) {
      if (record.status !== "open") return { count: 0 };
      const expired =
        !record.processingLockExpiresAt || record.processingLockExpiresAt.getTime() < new Date().getTime();
      if (!expired) return { count: 0 };
      record.processingLockToken = data.processingLockToken;
      record.processingLockExpiresAt = data.processingLockExpiresAt;
      return { count: 1 };
    }
    if (
      Object.prototype.hasOwnProperty.call(data, "processingLockToken") &&
      data.processingLockToken === null &&
      !Object.prototype.hasOwnProperty.call(data, "status") &&
      where?.processingLockToken &&
      where.processingLockToken === record.processingLockToken
    ) {
      record.processingLockToken = null;
      record.processingLockExpiresAt = null;
      return { count: 1 };
    }
    if (where?.processingLockToken && where.processingLockToken === record.processingLockToken) {
      if (data.status === "resolved" && record.status === "open") {
        record.status = "resolved";
        record.processingLockToken = null;
        record.processingLockExpiresAt = null;
        return { count: 1 };
      }
      if (Object.prototype.hasOwnProperty.call(data, "reminded48At") && !record.reminded48At) {
        record.reminded48At = data.reminded48At;
        return { count: 1 };
      }
      if (Object.prototype.hasOwnProperty.call(data, "escalated5dAt") && !record.escalated5dAt) {
        record.escalated5dAt = data.escalated5dAt;
        return { count: 1 };
      }
      if (Object.prototype.hasOwnProperty.call(data, "summarized7dAt") && !record.summarized7dAt) {
        record.summarized7dAt = data.summarized7dAt;
        return { count: 1 };
      }
    }
    return { count: 0 };
  });
}

describe("WeightInputDefermentService helpers", () => {
  it("normalizes valid tags and rejects invalid tags", () => {
    expect(normalizePlayerTag("pyl0289")).toBe("#PYL0289");
    expect(normalizePlayerTag("#pyl0289")).toBe("#PYL0289");
    expect(normalizePlayerTag(" #yoUQQGYP2 ")).toBe("#Y0UQQGYP2");
    expect(normalizePlayerTag("youqqgyp2")).toBe("#Y0UQQGYP2");
    expect(normalizePlayerTag("#Y0UQQGYP2")).toBe("#Y0UQQGYP2");
    expect(normalizePlayerTag("#Y0UQQGYP2,#PYLQ0289")).toBe("");
    expect(normalizePlayerTag("#Y0UQQGY!2")).toBe("");
    expect(normalizePlayerTag("")).toBe("");
    expect(normalizePlayerTag("ABCX123")).toBe("");
  });

  it("parses defer weights in numeric and k-form inputs", () => {
    expect(parseDeferWeightInput("145000")).toBe(145000);
    expect(parseDeferWeightInput("145,000")).toBe(145000);
    expect(parseDeferWeightInput("145k")).toBe(145000);
    expect(parseDeferWeightInput("0")).toBeNull();
    expect(parseDeferWeightInput("abc")).toBeNull();
  });

  it("returns deterministic catch-up stage ordering", () => {
    const now = new Date("2026-03-14T00:00:00.000Z");
    const createdAt = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
    const stages = getDueDefermentStagesForTest(
      {
        createdAt,
        reminded48At: null,
        escalated5dAt: null,
        summarized7dAt: null,
      },
      now
    );
    expect(stages).toEqual(["48h", "5d", "7d"]);
  });
});

describe("WeightInputDefermentService removal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
  });

  it("resolves a short canonical tag only in the channel-resolved clan scope", async () => {
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([{ clanTag: "#PYLQ028" }]);
    const rows = [
      { scopeKey: "guild:guild-1|clan:PYLQ028", playerTag: "#PYL", status: "open" },
      { scopeKey: "guild:guild-1", playerTag: "#PYL", status: "open" },
      { scopeKey: "guild:guild-1|clan:PQLQ028", playerTag: "#PYL", status: "open" },
      { scopeKey: "guild:guild-1|clan:PYLQ028", playerTag: "#PQL", status: "open" },
    ];
    prismaMock.weightInputDeferment.updateMany.mockImplementation(async ({ where, data }: any) => {
      const matched = rows.filter((row) => Object.entries(where).every(([key, value]) => row[key as keyof typeof row] === value));
      for (const row of matched) Object.assign(row, data);
      return { count: matched.length };
    });

    const result = await removeOpenWeightInputDeferment({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#PYL",
    });

    expect(result.removed).toBe(true);
    expect(rows.map(({ status }) => status)).toEqual(["resolved", "open", "open", "open"]);
    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        scopeKey: "guild:guild-1|clan:PYLQ028",
        playerTag: "#PYL",
        status: "open",
      },
    }));
  });
});

describe("WeightInputDefermentService entry date", () => {
  it("dates every entry on create and re-entry and leaves the original creation date alone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-20T00:00:00.000Z"));
    try {
      prismaMock.weightInputDeferment.upsert.mockResolvedValue({} as never);
      prismaMock.trackedClan.findMany.mockResolvedValue([]);
      await addWeightInputDeferment({ guildId: "guild-1", channelId: null, playerTag: "#PYL", deferredWeight: 145000 });

      const write = prismaMock.weightInputDeferment.upsert.mock.calls.at(-1)![0] as any;
      expect(write.create.weightEnteredAt).toEqual(new Date("2026-06-20T00:00:00.000Z"));
      expect(write.update.weightEnteredAt).toEqual(new Date("2026-06-20T00:00:00.000Z"));
      expect(write.update).not.toHaveProperty("createdAt");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WeightInputDefermentService list filtering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([]);
  });

  it("keeps no-arg list behavior unchanged", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-1",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: "guild:guild-1|clan:AAA111",
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      },
    ]);

    const result = await listOpenWeightInputDeferments({
      guildId: "guild-1",
      channelId: "channel-1",
    });

    expect(result.scope).toEqual({
      guildId: "guild-1",
      clanTag: "#AAA111",
      scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
    });
    expect(result.filterClanTag).toBeNull();
    expect(result.rows).toHaveLength(1);
  });

  it("filters the diagnostic time window before clan-over-guild precedence", async () => {
    const cutoff = new Date("2026-04-10T00:00:00.000Z");
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#PYLQ0289",
        deferredWeight: 181000,
        createdAt: new Date("2026-04-11T00:00:00.000Z"),
      },
      {
        scopeKey: buildDeferScopeKey("guild-1", null),
        playerTag: "#PYLQ0289",
        deferredWeight: 180000,
        createdAt: new Date("2026-04-09T00:00:00.000Z"),
      },
    ]);
    const result = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: "guild-1",
      clanPlayerTags: [{ clanTag: "#AAA111", playerTags: ["#PYLQ0289"] }],
      createdAtWindow: { through: cutoff },
    });
    expect(result.get("#AAA111")?.get("#PYLQ0289")).toEqual({
      deferredWeight: 180000,
      createdAt: new Date("2026-04-09T00:00:00.000Z"),
      scopeKey: buildDeferScopeKey("guild-1", null),
    });
    expect(prismaMock.weightInputDeferment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ createdAt: { lte: cutoff } }),
    }));
  });

  it("does not apply future-only, wrong-scope, or arbitrary guild rows", async () => {
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      { scopeKey: buildDeferScopeKey("guild-2", null), playerTag: "#PYLQ0289", deferredWeight: 181000, createdAt: new Date("2026-04-09T00:00:00.000Z") },
      { scopeKey: buildDeferScopeKey("guild-1", null), playerTag: "#OTHER", deferredWeight: 182000, createdAt: new Date("2026-04-09T00:00:00.000Z") },
      { scopeKey: buildDeferScopeKey("guild-1", "#BBB222"), playerTag: "#PYLQ0289", deferredWeight: 183000, createdAt: new Date("2026-04-09T00:00:00.000Z") },
    ]);
    const result = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: "guild-1",
      clanPlayerTags: [{ clanTag: null, playerTags: ["#PYLQ0289"] }],
      createdAtWindow: { through: new Date("2026-04-10T00:00:00.000Z") },
    });
    expect(result.get("")?.size ?? 0).toBe(0);
  });

  it("filters open deferments by current clan membership and includes guild-scoped rows", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
      },
      {
        clanTag: "#AAA111",
        playerTag: "#QGRJ2222",
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-1",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#PYLQ0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-2",
        guildId: "guild-1",
        clanTag: null,
        scopeKey: buildDeferScopeKey("guild-1", null),
        playerTag: "#QGRJ2222",
        deferredWeight: 150000,
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-3",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#ZZZZ9999",
        deferredWeight: 155000,
        createdAt: new Date("2026-04-03T00:00:00.000Z"),
        status: "open",
      },
    ]);

    const result = await listOpenWeightInputDeferments({
      guildId: "guild-1",
      channelId: "channel-1",
      clanTag: "#AAA111",
    });

    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { clanTag: { equals: "#AAA111", mode: "insensitive" } },
            { clanTag: { equals: "AAA111", mode: "insensitive" } },
          ],
        }),
      }),
    );
    expect(result.filterClanTag).toBe("#AAA111");
    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => row.playerTag)).toEqual(["#PYLQ0289", "#QGRJ2222"]);
    expect(result.rows[0].scopeKey).toBe(buildDeferScopeKey("guild-1", "#AAA111"));
    expect(result.rows[1].scopeKey).toBe(buildDeferScopeKey("guild-1", null));
  });

  it("prefers matching clan-scoped deferments over guild-scoped rows and ignores unrelated scopes", async () => {
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-guild",
        guildId: "guild-1",
        clanTag: null,
        scopeKey: buildDeferScopeKey("guild-1", null),
        playerTag: "#PQL0289",
        deferredWeight: 145000,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-clan",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#PQL0289",
        deferredWeight: 178000,
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-unrelated",
        guildId: "guild-1",
        clanTag: "#BBB222",
        scopeKey: buildDeferScopeKey("guild-1", "#BBB222"),
        playerTag: "#QGRJ2222",
        deferredWeight: 155000,
        createdAt: new Date("2026-04-03T00:00:00.000Z"),
        status: "open",
      },
    ]);

    const result = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: "guild-1",
      clanPlayerTags: [
        {
          clanTag: "#AAA111",
          playerTags: ["#PQL0289", "#QGRJ2222"],
        },
      ],
    });

    expect(result.get("#AAA111")?.get("#PQL0289")).toEqual({
      deferredWeight: 178000,
      createdAt: new Date("2026-04-02T00:00:00.000Z"),
      scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
    });
    expect(result.get("#AAA111")?.get("#QGRJ2222")).toBeUndefined();
  });

  it("uses the canonical zero spelling for a variant lookup key", async () => {
    const createdAt = new Date("2026-04-02T00:00:00.000Z");
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([{
      id: "row-canonical",
      guildId: "guild-1",
      clanTag: null,
      scopeKey: buildDeferScopeKey("guild-1", null),
      playerTag: "#Y0UQQGYP2",
      deferredWeight: 145000,
      createdAt,
      status: "open",
    }]);

    const result = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: "guild-1",
      clanPlayerTags: [{ clanTag: null, playerTags: [" #yoUQQGYP2 ", "#Y0UQQGYP2"] }],
    });

    expect(prismaMock.weightInputDeferment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ playerTag: { in: ["#Y0UQQGYP2"] } }),
    }));
    expect(result.get("")?.get("#Y0UQQGYP2")).toEqual({
      deferredWeight: 145000,
      createdAt,
      scopeKey: buildDeferScopeKey("guild-1", null),
    });
  });

  it("returns no deferment rows when the guild scope is missing", async () => {
    const result = await listOpenDeferredWeightRowsByClanAndPlayerTags({
      guildId: null,
      clanPlayerTags: [
        {
          clanTag: "#AAA111",
          playerTags: ["#PQL0289"],
        },
      ],
    });

    expect(result.size).toBe(0);
    expect(prismaMock.weightInputDeferment.findMany).not.toHaveBeenCalled();
  });
});

describe("WeightInputDefermentService routing config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi
      .spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId")
      .mockResolvedValue("123456789012345678");
  });

  it("reads effective defaults when no overrides are stored", async () => {
    const config = await getDeferRoutingConfig("guild-1");

    expect(config).toEqual(
      expect.objectContaining({
        guildId: "guild-1",
        channelOverrideId: null,
        pingRoleOverrideId: null,
        enablePing: true,
        enabled: true,
        enablePingOverride: null,
        enabledOverride: null,
        defaultPingRoleId: "123456789012345678",
      }),
    );
  });

  it("persists routing overrides and clears only the channel override", async () => {
    await updateDeferRoutingConfig("guild-1", {
      channelOverrideId: "123456789012345678",
      pingRoleOverrideId: "234567890123456789",
      enablePing: false,
      enabled: false,
    });

    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_channel:guild-1"),
      "123456789012345678",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_ping_role:guild-1"),
      "234567890123456789",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_enable_ping:guild-1"),
      "false",
    );
    expect(SettingsService.prototype.set).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_enable:guild-1"),
      "false",
    );

    await clearDeferRoutingChannelOverride("guild-1");

    expect(SettingsService.prototype.delete).toHaveBeenCalledWith(
      expect.stringContaining("defer_config_channel:guild-1"),
    );
  });
});

describe("WeightInputDefermentService clan check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 0 });
  });

  it("prefers the clan-scoped deferment and resolves it on a confirmed current weight", async () => {
    const syncedAt = new Date();
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", latestKnownWeight: 145000, lastSyncedAt: syncedAt },
      { playerTag: "#QGRJ2222", latestKnownWeight: 0, lastSyncedAt: syncedAt },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: syncedAt,
      },
      {
        clanTag: "#AAA111",
        playerTag: "#QGRJ2222",
        weight: 0,
        sourceSyncedAt: syncedAt,
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-1",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#PYLQ0289",
        deferredWeight: 140000,
        createdAt: new Date("2026-04-02T10:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-2",
        guildId: "guild-1",
        clanTag: null,
        scopeKey: buildDeferScopeKey("guild-1", null),
        playerTag: "#PYLQ0289",
        deferredWeight: 140000,
        createdAt: new Date("2026-04-02T09:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-3",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#QGRJ2222",
        deferredWeight: 140000,
        createdAt: new Date("2026-04-02T08:00:00.000Z"),
        status: "open",
      },
      {
        id: "row-4",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#ZZZ9999",
        deferredWeight: 140000,
        createdAt: new Date("2026-04-02T07:00:00.000Z"),
        status: "open",
      },
    ]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 1 });

    const result = await checkOpenWeightInputDefermentsForClan({
      guildId: "guild-1",
      clanTag: "#AAA111",
    });

    expect(result).toEqual({
      clanTag: "#AAA111",
      checkedCount: 2,
      resolvedCount: 1,
      keptOpen: { guild_ownership_unproven: 0, fwa_weight_not_confirmed: 1, fwa_weight_below_deferred: 0 },
    });
    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["row-1"] },
          status: "open",
        }),
      }),
    );
  });

  it("leaves matching deferments open when current weight is missing or zero", async () => {
    const syncedAt = new Date();
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", latestKnownWeight: null, lastSyncedAt: syncedAt },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
        weight: null,
        sourceSyncedAt: syncedAt,
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([
      {
        id: "row-1",
        guildId: "guild-1",
        clanTag: "#AAA111",
        scopeKey: buildDeferScopeKey("guild-1", "#AAA111"),
        playerTag: "#PYLQ0289",
        deferredWeight: 140000,
        createdAt: new Date("2026-04-02T10:00:00.000Z"),
        status: "open",
      },
    ]);

    const result = await checkOpenWeightInputDefermentsForClan({
      guildId: "guild-1",
      clanTag: "#AAA111",
    });

    expect(result).toEqual({
      clanTag: "#AAA111",
      checkedCount: 1,
      resolvedCount: 0,
      keptOpen: { guild_ownership_unproven: 0, fwa_weight_not_confirmed: 1, fwa_weight_below_deferred: 0 },
    });
    expect(prismaMock.weightInputDeferment.updateMany).not.toHaveBeenCalled();
  });

  it("matches current clan members by normalized or bare clan tag when checking", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "AAA111",
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: new Date("2026-04-02T11:00:00.000Z"),
      },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);

    await checkOpenWeightInputDefermentsForClan({
      guildId: "guild-1",
      clanTag: "#AAA111",
    });

    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            {
              clanTag: { equals: "#AAA111", mode: "insensitive" },
            },
            {
              clanTag: { equals: "AAA111", mode: "insensitive" },
            },
          ],
        },
      }),
    );
  });
});

describe("WeightInputDefermentService lifecycle processing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    vi
      .spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId")
      .mockResolvedValue("123456789012345678");
    prismaMock.clanNotifyConfig.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.clanNotifyConfig.findFirst.mockResolvedValue({
      guildId: "guild-1",
      clanTag: "#AAA111",
      channelId: "channel-1",
      roleId: "role-1",
      pingEnabled: true,
      embedEnabled: true,
    });
    prismaMock.trackedClan.findFirst.mockResolvedValue({
      tag: "#AAA111",
      name: "Alpha",
      notifyChannelId: "channel-1",
      notifyRole: "role-1",
      logChannelId: null,
      mailChannelId: null,
    });
  });

  it("logs and creates a deferment when the live profile and writes succeed", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await addWeightInputDefermentWithPlayerProfile({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#220PUR9JG",
      deferredWeight: 145000,
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue({
          tag: "#220PUR9JG",
          name: "Live Player",
          townHallLevel: 15,
          clan: {
            tag: "#AAA111",
            name: "Alpha",
          },
        }),
      },
    });

    expect(result.outcome).toBe("created");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledTimes(1);
    expect(
      infoSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=scope_resolve") &&
        String(call[0]).includes("status=started"),
      ),
    ).toBe(true);
    expect(
      infoSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=deferment_write") &&
        String(call[0]).includes("status=ok"),
      ),
    ).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("returns player_profile_not_found when the live profile is missing", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await addWeightInputDefermentWithPlayerProfile({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#220PUR9JG",
      deferredWeight: 145000,
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue(null),
      },
    });

    expect(result.outcome).toBe("player_profile_not_found");
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=profile_lookup") &&
        String(call[0]).includes("status=not_found"),
      ),
    ).toBe(true);
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("returns player_profile_lookup_failed when the live profile fetch throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await addWeightInputDefermentWithPlayerProfile({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#220PUR9JG",
      deferredWeight: 145000,
      cocService: {
        getPlayerRaw: vi.fn().mockRejectedValue(new Error("cooc timeout")),
      },
    });

    expect(result.outcome).toBe("player_profile_lookup_failed");
    expect(prismaMock.playerCurrent.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=profile_lookup") &&
        String(call[0]).includes("error_category=player_profile_lookup_failed"),
      ),
    ).toBe(true);
    errorSpy.mockRestore();
  });

  it("returns player_current_upsert_failed when playerCurrent upsert throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    prismaMock.playerCurrent.updateMany.mockRejectedValueOnce(new Error("player_current_failed"));
    const result = await addWeightInputDefermentWithPlayerProfile({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#220PUR9JG",
      deferredWeight: 145000,
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue({
          tag: "#220PUR9JG",
          name: "Live Player",
          townHallLevel: 15,
          clan: {
            tag: "#AAA111",
            name: "Alpha",
          },
        }),
      },
    });

    expect(result.outcome).toBe("player_current_upsert_failed");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=player_current_upsert") &&
        String(call[0]).includes("error_category=player_current_upsert_failed"),
      ),
    ).toBe(true);
    errorSpy.mockRestore();
  });

  it("returns deferment_write_failed when the deferment insert throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    prismaMock.weightInputDeferment.upsert.mockRejectedValueOnce(new Error("deferment_failed"));
    const result = await addWeightInputDefermentWithPlayerProfile({
      guildId: "guild-1",
      channelId: "channel-1",
      playerTag: "#220PUR9JG",
      deferredWeight: 145000,
      cocService: {
        getPlayerRaw: vi.fn().mockResolvedValue({
          tag: "#220PUR9JG",
          name: "Live Player",
          townHallLevel: 15,
          clan: {
            tag: "#AAA111",
            name: "Alpha",
          },
        }),
      },
    });

    expect(result.outcome).toBe("deferment_write_failed");
    expect(prismaMock.playerCurrent.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.weightInputDeferment.upsert).toHaveBeenCalledTimes(1);
    expect(
      errorSpy.mock.calls.some((call) =>
        String(call[0]).includes("stage=deferment_write") &&
        String(call[0]).includes("error_category=deferment_write_failed"),
      ),
    ).toBe(true);
    errorSpy.mockRestore();
  });

  it.each([
    ["guild-1", "local-a", "local-a"],
    ["guild-2", "local-b", "local-b"],
    ["guild-1", undefined, "legacy"],
    ["guild-2", undefined, null],
    ["guild-1", null, null],
    ["guild-2", "legacy", null],
    ["guild-2", "deleted", null],
    ["guild-2", "local-b", null, "123456789012345679"],
  ] as const)("routes shared clan reminders for %s (local %s, expected %s, override %s)", async (
    guildId, local, expected, override,
  ) => {
    const record: MutableRecord = {
      id: "row", guildId, scopeKey: `guild:${guildId}|clan:AAA111`, clanTag: "#AAA111",
      playerTag: "#ABC0289", deferredWeight: 145000, status: "open",
      createdAt: new Date(Date.now() - 49 * 60 * 60 * 1000),
      reminded48At: null, escalated5dAt: null, summarized7dAt: null,
      processingLockToken: null, processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      { clanTag: "#AAA111", weight: 144000, sourceSyncedAt: new Date() },
    ]);
    const configs = [
      { guildId: guildId === "guild-1" ? "guild-2" : "guild-1", logChannelId: "foreign" },
      ...(local === undefined ? [] : [{ guildId, logChannelId: local }]),
    ];
    prismaMock.trackedClan.findMany.mockImplementation(async ({ select }) => {
      const filter = select.guildConfigs?.where?.guildId;
      return [{
        tag: "#AAA111", name: "Alpha", logChannelId: "legacy",
        guildConfigs: configs.filter((row) => !filter || row.guildId === filter),
      }];
    });
    if (override) {
      vi.mocked(SettingsService.prototype.get).mockImplementation(async (key) =>
        key.startsWith("defer_config_channel:") ? override : null,
      );
    }
    const send = vi.fn();
    const fetch = vi.fn(async (id: string) => id === "deleted" ? null : {
      guildId: id === "local-b" ? "guild-2" : "guild-1", isTextBased: () => true, send,
    });
    await processWeightInputDefermentStages({ channels: { fetch } } as any, guildId);
    expect(send).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(Boolean(record.reminded48At)).toBe(Boolean(expected));
    expect(record.processingLockToken).toBeNull();
    if (expected) expect(fetch).toHaveBeenCalledWith(expected);
    if (!expected && !local) expect(fetch).not.toHaveBeenCalled();
    expect(SettingsService.prototype.set).not.toHaveBeenCalled();
  });

  it("reroutes reminders to the player's current tracked clan log channel and pings guild-wide fwa leader role", async () => {
    const record: MutableRecord = {
      id: "row-1",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#BBB222",
        weight: 144000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#BBB222",
        name: "Bravo",
        logChannelId: "channel-2",
        clanRoleId: "role-lead-2",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).toHaveBeenCalledWith("channel-2");
    expect(send).toHaveBeenCalledTimes(3);
    expect(String(send.mock.calls[0]?.[0]?.content)).toContain("48h");
    expect(String(send.mock.calls[0]?.[0]?.content)).toContain(
      "<@&123456789012345678>",
    );
    expect(String(send.mock.calls[0]?.[0]?.content)).toContain("Current clan: Bravo (#BBB222)");
    expect(String(send.mock.calls[0]?.[0]?.content)).toContain(
      "<https://fwastats.com/Clan/BBB222/Weight>",
    );
    expect(String(send.mock.calls[0]?.[0]?.content)).not.toContain("<@&role-1>");
    expect(String(send.mock.calls[0]?.[0]?.content)).not.toContain(
      "<@&role-lead-2>",
    );
    expect(String(send.mock.calls[1]?.[0]?.content)).toContain("5d");
    expect(String(send.mock.calls[2]?.[0]?.content)).toContain("7d");
    expect(record.reminded48At).toBeTruthy();
    expect(record.escalated5dAt).toBeTruthy();
    expect(record.summarized7dAt).toBeTruthy();
  });

  it("uses a configured defer channel override and respects ping disablement", async () => {
    const record: MutableRecord = {
      id: "row-channel-override",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: 144000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) => {
      if (key.startsWith("defer_config_channel:")) return "123456789012345679";
      if (key.startsWith("defer_config_enable_ping:")) return "false";
      if (key.startsWith("defer_config_enable:")) return "true";
      return null;
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).toHaveBeenCalledWith("123456789012345679");
    expect(send).toHaveBeenCalledTimes(3);
    const firstContent = String(send.mock.calls[0]?.[0]?.content ?? "");
    expect(firstContent).not.toContain("<@&123456789012345678>");
  });

  it("skips reminder delivery entirely when defer routing is disabled", async () => {
    const record: MutableRecord = {
      id: "row-routing-disabled",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: 144000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    vi.mocked(SettingsService.prototype.get).mockImplementation(async (key: string) => {
      if (key.startsWith("defer_config_enable:")) return "false";
      return null;
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(record.status).toBe("open");
  });

  it("auto-resolves open deferments when current weight already matches deferredWeight", async () => {
    const syncedAt = new Date();
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", latestKnownWeight: 145000, lastSyncedAt: syncedAt },
    ]);
    const record: MutableRecord = {
      id: "row-auto-resolve",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#PYLQ0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
        weight: 145000,
        sourceSyncedAt: syncedAt,
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(record.status).toBe("resolved");
    expect(record.reminded48At).toBeNull();
    expect(record.escalated5dAt).toBeNull();
    expect(record.summarized7dAt).toBeNull();
  });

  it("auto-resolves open deferments when current weight is higher than deferredWeight", async () => {
    const syncedAt = new Date();
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", latestKnownWeight: 146000, lastSyncedAt: syncedAt },
    ]);
    const record: MutableRecord = {
      id: "row-auto-resolve-high",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#PYLQ0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        playerTag: "#PYLQ0289",
        weight: 146000,
        sourceSyncedAt: syncedAt,
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(record.status).toBe("resolved");
  });

  it("keeps open deferments open when current weight is lower than deferredWeight", async () => {
    const record: MutableRecord = {
      id: "row-auto-resolve-low",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: 144000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).toHaveBeenCalled();
    expect(send).toHaveBeenCalled();
    expect(record.status).toBe("open");
  });

  it("keeps open deferments open when no current FWAStats weight exists", async () => {
    const record: MutableRecord = {
      id: "row-auto-resolve-missing",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: null,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).toHaveBeenCalled();
    expect(send).toHaveBeenCalled();
    expect(record.status).toBe("open");
  });

  it("skips pinging when player is not in current tracked/alliance membership", async () => {
    const record: MutableRecord = {
      id: "row-missing-member",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    const send = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      isTextBased: () => true,
      send,
    });
    const client = {
      channels: {
        fetch,
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(record.status).toBe("open");
    expect(record.reminded48At).toBeNull();
    expect(record.escalated5dAt).toBeNull();
    expect(record.summarized7dAt).toBeNull();
  });

  it("does not fall back to tracked clan role when fwa leader role is unset", async () => {
    vi
      .spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId")
      .mockResolvedValueOnce(null);

    const record: MutableRecord = {
      id: "row-no-leader-role",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: 140000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockResolvedValue(undefined);
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          guildId: "guild-1",
          isTextBased: () => true,
          send,
        }),
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(send).toHaveBeenCalledTimes(2);
    const firstContent = String(send.mock.calls[0]?.[0]?.content ?? "");
    expect(firstContent).not.toContain("<@&");
    expect(firstContent).not.toContain("<@&role-lead-1>");
  });

  it("keeps stage unset when delivery fails so later runs can retry", async () => {
    const record: MutableRecord = {
      id: "row-2",
      guildId: "guild-1",
      scopeKey: "guild:guild-1|clan:AAA111",
      clanTag: "#AAA111",
      playerTag: "#ABC0289",
      deferredWeight: 145000,
      status: "open",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      reminded48At: null,
      escalated5dAt: null,
      summarized7dAt: null,
      processingLockToken: null,
      processingLockExpiresAt: null,
    };
    setupStatefulDefermentMocks(record);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#AAA111",
        weight: 140000,
        sourceSyncedAt: new Date("2026-03-22T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#AAA111",
        name: "Alpha",
        logChannelId: "channel-1",
        clanRoleId: "role-lead-1",
      },
    ]);
    const send = vi.fn().mockRejectedValue(new Error("send failed"));
    const client = {
      channels: {
        fetch: vi.fn().mockResolvedValue({
          guildId: "guild-1",
          isTextBased: () => true,
          send,
        }),
      },
    } as any;

    await processWeightInputDefermentStages(client, "guild-1");

    expect(send).toHaveBeenCalledTimes(1);
    expect(record.reminded48At).toBeNull();
    expect(record.escalated5dAt).toBeNull();
    expect(record.summarized7dAt).toBeNull();
  });
});
