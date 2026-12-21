import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityService } from "../src/services/ActivityService";
import { emojiResolverService } from "../src/services/emoji/EmojiResolverService";
import { normalizePlayerTag } from "../src/services/PlayerLinkService";
import * as trackedClanListService from "../src/services/TrackedClanListService";

const prismaMock = vi.hoisted(() => {
  const trackedClan = {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    upsert: vi.fn(),
  };
  const trackedClanRep = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  };
  const trackedClanGuildConfig = { upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() };
  return {
    trackedClan,
    trackedClanGuildConfig: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    trackedClanRep,
    trackedClanGuildConfig,
    cwlTrackedClan: {
      findMany: vi.fn(),
      createMany: vi.fn(),
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),
    },
    cwlEventClan: {
      findMany: vi.fn(),
    },
    cwlRotationPlan: {
      updateMany: vi.fn(),
    },
    raidTrackedClan: {
      findMany: vi.fn(),
      createMany: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      findFirst: vi.fn(),
    },
    cwlPlayerClanSeason: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
      deleteMany: vi.fn(),
    },
    roster: {
      findMany: vi.fn(),
    },
    currentWar: {
      createMany: vi.fn(),
      deleteMany: vi.fn(),
      upsert: vi.fn(),
    },
    currentCwlRound: {
      findMany: vi.fn(),
    },
    currentCwlPrepSnapshot: {
      findMany: vi.fn(),
    },
    cwlRoundHistory: {
      findMany: vi.fn(),
    },
    fwaClanMemberCurrent: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    fwaFeedSyncState: {
      findMany: vi.fn(),
    },
    playerLink: {
      findMany: vi.fn(),
    },
    playerCurrent: {
      findMany: vi.fn(),
    },
    playerActivity: {
      findMany: vi.fn(),
    },
    weightInputDeferment: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    todoPlayerSnapshot: {
      findMany: vi.fn(),
    },
    fwaPlayerCatalog: {
      findMany: vi.fn(),
    },
    externalPlayerWeightCurrent: {
      findMany: vi.fn(),
    },
    trackedClanRepUserProfile: {
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    $transaction: vi.fn(async (arg: any) => {
      if (Array.isArray(arg)) return Promise.all(arg);
      if (typeof arg === "function") {
        return arg({
          trackedClan,
          trackedClanGuildConfig: prismaMock.trackedClanGuildConfig,
          trackedClanRep,
          cwlTrackedClan: prismaMock.cwlTrackedClan,
          cwlPlayerClanSeason: prismaMock.cwlPlayerClanSeason,
          cwlRotationPlan: prismaMock.cwlRotationPlan,
        });
      }
      return arg;
    }),
  };
});

const cocQueueMock = vi.hoisted(() => ({
  runWithCoCQueueContext: vi.fn(async (_context: unknown, run: () => Promise<unknown>) => run()),
}));

function buildMockCurrentCwlEventClanRows(tags: string[]) {
  const observedAt = new Date("2026-03-26T00:00:00.000Z");
  return tags.map((tag, index) => ({
    clanTag: tag,
    eventInstance: {
      id: `mock-cwl-event-${index + 1}`,
      season: "2026-03",
      anchorWarTag: `#MOCKWAR${index + 1}`,
      firstObservedAt: observedAt,
      lastObservedAt: observedAt,
    },
  }));
}

function mockCurrentCwlEventsForRequestedTags() {
  prismaMock.cwlEventClan.findMany.mockImplementation(async (args: any) =>
    buildMockCurrentCwlEventClanRows(args?.where?.clanTag?.in ?? []),
  );
}

function buildUniqueNormalizedPlayerTag(clanTag: string, index: number): string {
  const normalizedClanTag = normalizePlayerTag(clanTag);
  const seed = normalizedClanTag.replace(/^#/, "") || "PYLQ0289";
  const alphabet = "PYLQGRJCUV0289";
  const first = alphabet[index % alphabet.length] ?? "P";
  const second = alphabet[Math.floor(index / alphabet.length) % alphabet.length] ?? "Y";
  return normalizePlayerTag(`${seed}${first}${second}`);
}

const fwaClanMembersSyncMock = vi.hoisted(() => ({
  refreshCurrentClanMembersForClanTags: vi.fn(),
}));

const trackedClanAutocompleteServiceMock = vi.hoisted(() => ({
  getTrackedClanAutocompleteChoices: vi.fn(),
}));

const trackedClanRepServiceMock = vi.hoisted(() => ({
  listTrackedClanRepDisplayRowsForClanTags: vi.fn(),
  listTrackedClanRepTimeRowsForClanTags: vi.fn(),
  listTrackedClanRepPlayerTags: vi.fn(),
  hasTrackedClanRepAssignmentForDiscordUserId: vi.fn(),
  autocompleteTrackedClanRepTimezoneUserChoices: vi.fn(),
  upsertTrackedClanRepUserTimezone: vi.fn(),
}));

const repRoleSyncMock = vi.hoisted(() => ({
  findRepRoleConflict: vi.fn(),
  reconcileRepRoles: vi.fn(),
  reconcileRepRolesForUser: vi.fn(),
  releaseRepRole: vi.fn(),
  snapshotRepRoleForRelease: vi.fn(),
  listDiscordUserIdsForPlayerTags: vi.fn(),
  findClanUsingRoleAsRepRole: vi.fn(),
  runRepRoleTransition: vi.fn(),
}));

vi.mock("../src/services/TrackedClanRepRoleSyncService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/TrackedClanRepRoleSyncService")>(
    "../src/services/TrackedClanRepRoleSyncService",
  );
  return { ...actual, ...repRoleSyncMock };
});

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/CoCQueueContext", () => ({
  runWithCoCQueueContext: cocQueueMock.runWithCoCQueueContext,
}));

vi.mock("../src/services/fwa-feeds/FwaClanMembersSyncService", () => ({
  FwaClanMembersSyncService: vi.fn().mockImplementation(() => ({
    refreshCurrentClanMembersForClanTags: fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags,
  })),
}));

vi.mock("../src/services/TrackedClanAutocompleteService", () => ({
  getTrackedClanAutocompleteChoices:
    trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices,
}));

vi.mock("../src/services/TrackedClanRepService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/TrackedClanRepService")>(
    "../src/services/TrackedClanRepService",
  );
  return {
    ...actual,
    listTrackedClanRepDisplayRowsForClanTags:
      trackedClanRepServiceMock.listTrackedClanRepDisplayRowsForClanTags,
    listTrackedClanRepTimeRowsForClanTags:
      trackedClanRepServiceMock.listTrackedClanRepTimeRowsForClanTags,
    listTrackedClanRepPlayerTags: trackedClanRepServiceMock.listTrackedClanRepPlayerTags,
    hasTrackedClanRepAssignmentForDiscordUserId:
      trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId,
    autocompleteTrackedClanRepTimezoneUserChoices:
      trackedClanRepServiceMock.autocompleteTrackedClanRepTimezoneUserChoices,
    upsertTrackedClanRepUserTimezone:
      trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone,
  };
});

import {
  TrackedClan,
  buildTrackedClanLeadersPages,
  refreshRaidTrackedClanListWithQueueContext,
} from "../src/commands/TrackedClan";

type InteractionInput = {
  subcommand: string;
  subcommandGroup?: string | null;
  strings?: Record<string, string | null | undefined>;
  integers?: Record<string, number | null | undefined>;
  channels?: Record<string, { id: string; isTextBased?: () => boolean } | null | undefined>;
  roles?: Record<string, { id: string } | null | undefined>;
  booleans?: Record<string, boolean | null | undefined>;
  guildRoles?: Record<string, unknown>;
  guildId?: string | null;
};

/** Purpose: build a focused tracked-clan chat interaction mock for subcommand tests. */
function createInteraction(input: InteractionInput) {
  const strings = input.strings ?? {};
  const integers = input.integers ?? {};
  const channels = input.channels ?? {};
  const roles = input.roles ?? {};
  const collectorHandlers: Record<string, (button: any) => Promise<void>> = {};
  const collector = {
    on: vi.fn((event: string, handler: (button: any) => Promise<void>) => {
      collectorHandlers[event] = handler;
      return collector;
    }),
  };
  return {
    id: "tracked-clan-itx-1",
    commandName: "clan",
    deferred: true,
    replied: false,
    guildId: input.guildId ?? "guild-1",
    channelId: "channel-1",
    user: { id: "user-1" },
    options: {
      getSubcommandGroup: vi.fn().mockReturnValue(input.subcommandGroup ?? null),
      getSubcommand: vi.fn().mockReturnValue(input.subcommand),
      getString: vi.fn((name: string) => strings[name] ?? null),
      getInteger: vi.fn((name: string) => integers[name] ?? null),
      getChannel: vi.fn((name: string) => channels[name] ?? null),
      getRole: vi.fn((name: string) => roles[name] ?? null),
      getBoolean: vi.fn((name: string) => input.booleans?.[name] ?? null),
    },
    client: { __client: true },
    guild: {
      roles: {
        cache: { get: vi.fn((id: string) => input.guildRoles?.[id]) },
        fetch: vi.fn().mockResolvedValue(null),
      },
    },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue({
      createMessageComponentCollector: vi.fn(() => collector),
    }),
    __collectorHandlers: collectorHandlers,
  };
}

/** Purpose: extract command reply content from one tracked-clan interaction mock. */
function getReplyContent(interaction: any): string {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  return String(payload?.content ?? "");
}

/** Purpose: extract the first tracked-clan embed description from one interaction mock. */
function getFirstEmbedDescription(interaction: any): string {
  const payload = interaction.editReply.mock.calls[0]?.[0] as any;
  return String(payload?.embeds?.[0]?.toJSON?.().description ?? "");
}

function getEmbedDescriptions(interaction: any): string[] {
  const payload =
    (interaction.editReply.mock.calls.find((call) => Array.isArray((call[0] as any)?.embeds))?.[0] as any) ??
    (interaction.editReply.mock.calls[0]?.[0] as any);
  return (payload?.embeds ?? []).map((embed: any) => String(embed?.toJSON?.().description ?? ""));
}

function makeButtonInteraction(customId: string) {
  return {
    customId,
    user: { id: "user-1" },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("/clan command behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("GUILD_ID", "guild-1");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-26T00:00:00.000Z"));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(ActivityService.prototype, "observeClan").mockResolvedValue(undefined as any);
    vi.spyOn(emojiResolverService, "resolveByName").mockResolvedValue(null as any);
    trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices.mockResolvedValue([]);
    repRoleSyncMock.findRepRoleConflict.mockResolvedValue(null);
    repRoleSyncMock.reconcileRepRoles.mockResolvedValue([]);
    repRoleSyncMock.reconcileRepRolesForUser.mockResolvedValue({ added: [], removed: [], failed: [] });
    repRoleSyncMock.releaseRepRole.mockResolvedValue({ status: "synced", removed: [], failedUserIds: [] });
    repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValue(null);
    repRoleSyncMock.findClanUsingRoleAsRepRole.mockResolvedValue(null);
    repRoleSyncMock.runRepRoleTransition.mockImplementation((work: () => Promise<unknown>) => work());
    repRoleSyncMock.listDiscordUserIdsForPlayerTags.mockResolvedValue([]);

    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findUnique.mockResolvedValue(null);
    prismaMock.trackedClanGuildConfig.findUnique.mockResolvedValue(null);
    prismaMock.trackedClanGuildConfig.upsert.mockImplementation(async (args: any) => ({
      id: "guild-config",
      ...args.create,
      ...args.update,
    }) as never);
    prismaMock.trackedClan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.trackedClanRep.findMany.mockResolvedValue([]);
    prismaMock.trackedClanRep.findFirst.mockResolvedValue(null);
    prismaMock.trackedClanRep.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.trackedClanRep.createMany.mockResolvedValue({ count: 0 });
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerActivity.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([]);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    prismaMock.trackedClanRepUserProfile.findMany.mockResolvedValue([]);
    prismaMock.trackedClanRepUserProfile.upsert.mockResolvedValue({
      discordUserId: "111111111111111111",
      timeZone: "America/Los_Angeles",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-03-01T00:00:00.000Z"),
      updatedAt: new Date("2026-03-02T00:00:00.000Z"),
    });
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue(null);
    prismaMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlEventClan.findMany.mockReset();
    mockCurrentCwlEventsForRequestedTags();
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.createMany.mockResolvedValue({ count: 0 });
    prismaMock.raidTrackedClan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.raidTrackedClan.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.raidTrackedClan.findFirst.mockResolvedValue(null);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockImplementation(async (...args: any[]) => {
      const groupedRows = await prismaMock.cwlPlayerClanSeason.groupBy(...args);
      return (groupedRows as Array<{ cwlClanTag: string; _count: { cwlClanTag: number } }>).flatMap((row) => {
        const count = Math.max(0, Math.trunc(Number(row?._count?.cwlClanTag ?? 0)));
        return Array.from({ length: count }, (_, index) => ({
          cwlClanTag: row.cwlClanTag,
          playerTag: buildUniqueNormalizedPlayerTag(row.cwlClanTag, index),
        }));
      });
    });
    prismaMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.roster.findMany.mockResolvedValue([]);
    prismaMock.currentWar.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.currentCwlRound.findMany.mockResolvedValue([]);
    prismaMock.currentCwlPrepSnapshot.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundHistory.findMany.mockResolvedValue([]);
    trackedClanRepServiceMock.listTrackedClanRepDisplayRowsForClanTags.mockResolvedValue([]);
    trackedClanRepServiceMock.listTrackedClanRepTimeRowsForClanTags.mockResolvedValue([]);
    trackedClanRepServiceMock.listTrackedClanRepPlayerTags.mockResolvedValue([]);
    trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId.mockResolvedValue(false);
    trackedClanRepServiceMock.autocompleteTrackedClanRepTimezoneUserChoices.mockResolvedValue([]);
    trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone.mockResolvedValue({
      discordUserId: "111111111111111111",
      timeZone: "America/Los_Angeles",
      updatedByDiscordUserId: "111111111111111111",
      updatedAt: new Date("2026-03-02T00:00:00.000Z"),
    });
    fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags.mockResolvedValue({
      clanCount: 0,
      rowCount: 0,
      changedRowCount: 0,
      failedClans: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("adds CWL tags with partial success and reports added/existing/invalid/duplicates", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([{ tag: "#QGRJ2222" }])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }]);
    const interaction = createInteraction({
      subcommand: "cwl-tags",
      strings: {
        "cwl-tags": "[#PYLQ0289,QGRJ2222,BADTAG,#PYLQ0289]",
      },
    });
    const cocService = {
      getClan: vi.fn().mockRejectedValue(new Error("boom")),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.cwlTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: null,
          leagueLabel: null,
        },
      ],
      skipDuplicates: true,
    });
    const content = getReplyContent(interaction);
    expect(content).toContain("Updated CWL tracked clans for season 2026-03.");
    expect(content).toContain("added: #PYLQ0289");
    expect(content).toContain("already existed: #QGRJ2222");
    expect(content).toContain("invalid: BADTAG");
    expect(content).toContain("duplicates in request: #PYLQ0289");

    const infoLogs = (console.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
      (call) => String(call[0] ?? ""),
    );
    expect(infoLogs.some((line: string) => line.includes("stage=command_entered"))).toBe(true);
    expect(infoLogs.some((line: string) => line.includes("stage=interaction_deferred"))).toBe(true);
    expect(infoLogs.some((line: string) => line.includes("stage=cwl_tags_parsed"))).toBe(true);
    expect(
      infoLogs.some((line: string) => line.includes("stage=cwl_tags_registry_reconcile")),
    ).toBe(true);
    expect(
      infoLogs.some((line: string) => line.includes("stage=cwl_tags_existing_rows_loaded")),
    ).toBe(true);
    expect(infoLogs.some((line: string) => line.includes("stage=cwl_tags_final_reply_sent"))).toBe(true);
  });

  it("hydrates CWL metadata immediately after adding tracked clans when clan lookups succeed", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([{ tag: "#QGRJ2222" }])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }])
      .mockResolvedValueOnce([{ tag: "#PYLQ0289" }, { tag: "#QGRJ2222" }]);
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });
    const interaction = createInteraction({
      subcommand: "cwl-tags",
      strings: {
        "cwl-tags": "[#PYLQ0289,QGRJ2222]",
      },
    });
    const cocService = {
      getClan: vi.fn(async (tag: string) => ({
        name: tag === "#PYLQ0289" ? "CWL Alpha" : "CWL Beta",
        warLeague: { name: tag === "#PYLQ0289" ? "Champion League II" : "Champion League I" },
      })),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(cocService.getClan).toHaveBeenCalledWith("#QGRJ2222");
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#PYLQ0289",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League II",
      },
    });
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        tag: "#QGRJ2222",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Beta",
        leagueLabel: "Champion League I",
      },
    });
    expect(getReplyContent(interaction)).toContain("Updated CWL tracked clans for season 2026-03.");
  });

  it("adds raid tags with optional upgrades and refreshes joinType best-effort", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([]);
    const interaction = createInteraction({
      subcommand: "raid-tags",
      strings: {
        "raid-tags": "[#2RVGJYLC0]",
      },
      integers: {
        upgrades: 3331,
      },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Vanilla", type: "open" }),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.raidTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        {
          clanTag: "2RVGJYLC0",
          name: "Vanilla",
          upgrades: 3331,
          joinType: "open",
        },
      ],
      skipDuplicates: true,
    });
    expect(getReplyContent(interaction)).toContain("Updated RAIDS tracked clans.");
    expect(getReplyContent(interaction)).toContain("added: #2RVGJYLC0");
    expect(getReplyContent(interaction)).toContain("updated upgrades: none");
    expect(getReplyContent(interaction)).toContain("already-existing: none");
    expect(getReplyContent(interaction)).toContain("duplicates-ignored: none");
    expect(prismaMock.raidTrackedClan.updateMany).not.toHaveBeenCalled();
  });

  it("wraps RAID refresh metadata fetches in a CoC queue context", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: null,
        joinType: null,
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Vanilla", type: "open" }),
    };

    const result = await refreshRaidTrackedClanListWithQueueContext({
      cocService: cocService as any,
    });

    expect(cocQueueMock.runWithCoCQueueContext).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: "interactive",
        source: "tracked-clan:list:raids:refresh",
      }),
      expect.any(Function),
    );
    expect(prismaMock.raidTrackedClan.updateMany).toHaveBeenCalledWith({
      where: { clanTag: "2RVGJYLC0" },
      data: {
        name: "Vanilla",
        joinType: "open",
      },
    });
    expect(result.joinTypeRefreshFailures).toEqual([]);
  });

  it("rejects upgrades when multiple raid tags are provided", async () => {
    const interaction = createInteraction({
      subcommand: "raid-tags",
      strings: {
        "raid-tags": "#2RVGJYLC0,#2QG2C08UP",
      },
      integers: {
        upgrades: 3000,
      },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toContain(
      "upgrades can only be set when exactly one raid tag is provided.",
    );
  });

  it("rejects upgrades outside the allowed range", async () => {
    const interaction = createInteraction({
      subcommand: "raid-tags",
      strings: {
        "raid-tags": "#2RVGJYLC0",
      },
      integers: {
        upgrades: 1999,
      },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(prismaMock.raidTrackedClan.createMany).not.toHaveBeenCalled();
    expect(getReplyContent(interaction)).toContain(
      "upgrades must be a whole number between 2000 and 3331.",
    );
  });

  it("renders the RAIDS list with stored clan name, lock/unlock emoji, and a refresh button", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "RAIDS" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("**RAIDS**");
    expect(description).toContain("Vanilla | 3331");
    const buttonIds = payload?.components?.[0]?.toJSON?.().components.map((component: any) =>
      String(component.custom_id ?? ""),
    );
    expect(buttonIds).toContain("tracked-clan-list:raids-summary:tracked-clan-itx-1:refresh");
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("renders the default typed FWA minimal overview when type:FWA is provided", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: "leader-channel-1",
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(payload?.embeds?.[0]?.toJSON?.().title).toBe("Tracked Clans (FWA) (1)");
    expect(description).toContain("**FWA**");
    expect(description).toContain("Alpha Clan");
    expect(description).not.toContain("leadRole:");
    expect(payload?.components).toHaveLength(1);
    expect(payload?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:fwa-summary:tracked-clan-itx-1:refresh",
    );
    expect(prismaMock.cwlTrackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("renders linked FWA clan titles when type:FWA display:detailed is provided", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: "leader-channel-1",
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        repRoleId: "rep-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClanRep.findMany.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
      { clanTag: "#2QG2C08UP", playerTag: "#PYLQ0289" },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain(
      "**[Alpha Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>)** `#2QG2C08UP`",
    );
    expect(description).toContain("shortName: AC");
    expect(description).toContain("leaderChannel: <#leader-channel-1>");
    expect(description).toContain("leadRole: <@&lead-role-1>");
    expect(description).toContain("repRole: <@&rep-role-1>");
    expect(description).toContain("reps: `#2RVGJYLC0, #PYLQ0289`");
    expect(interaction.editReply.mock.calls[0]?.[0]?.components).toEqual([]);
    expect(prismaMock.cwlTrackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("renders the default typed CWL minimal overview when type:CWL is provided", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: "CWL Alpha",
          leagueLabel: "Champion League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
        {
          season: "2026-03",
          tag: "#QGRJ2222",
          name: "CWL Beta",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-02T00:00:00.000Z"),
        },
        {
          season: "2026-03",
          tag: "#G2R9RQLJQ",
          name: "CWL Charlie",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      ])
      .mockResolvedValueOnce([
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: "CWL Alpha",
          leagueLabel: "Champion League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
        {
          season: "2026-03",
          tag: "#QGRJ2222",
          name: "CWL Beta",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-02T00:00:00.000Z"),
        },
        {
          season: "2026-03",
          tag: "#G2R9RQLJQ",
          name: "CWL Charlie",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "CWL Beta",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "CWL Charlie",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
      { cwlClanTag: "#QGRJ2222", _count: { cwlClanTag: 31 } },
      { cwlClanTag: "#G2R9RQLJQ", _count: { cwlClanTag: 27 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
      { clanTag: "#QGRJ2222", _count: { clanTag: 50 } },
      { clanTag: "#G2R9RQLJQ", _count: { clanTag: 51 } },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
      { cwlClanTag: "#QGRJ2222", _count: { cwlClanTag: 31 } },
      { cwlClanTag: "#G2R9RQLJQ", _count: { cwlClanTag: 27 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(description).toContain("**CWL**");
    expect(description).toContain(
      "<:CWL_Champion_1:1511515166313939116> CH1 | [CWL Alpha](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PYLQ0289>) `#PYLQ0289` | ⚔️ | 49 👥",
    );
    expect(description).toContain(
      "<:CWL_Master_1:1511515179236593674> M1 | [CWL Charlie](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=G2R9RQLJQ>) `#G2R9RQLJQ` | ⚔️ | 51 👥",
    );
    expect(description).toContain(
      "<:CWL_Master_1:1511515179236593674> M1 | [CWL Beta](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=QGRJ2222>) `#QGRJ2222` | ⚔️ | 50 👥",
    );
    expect(description.indexOf("CWL Alpha")).toBeLessThan(description.indexOf("CWL Charlie"));
    expect(description.indexOf("CWL Beta")).toBeLessThan(description.indexOf("CWL Charlie"));
    expect(description).not.toContain("registry: CWL seasonal");
    expect(payload?.components).toHaveLength(1);
    expect(payload?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:cwl-summary:tracked-clan-itx-1:refresh",
    );
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("renders typed CWL minimal rows in planned roster order using roster titles first", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League II",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#2RVGJYLC0",
        name: "Delta Clan",
        leagueLabel: "Champion League III",
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-beta",
        title: "Masters 2 [A] | TH17 - 18",
        clanTag: "#QGRJ2222",
        lifecycleState: "ACTIVE",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-05T00:00:00.000Z"),
      },
      {
        id: "roster-charlie",
        title: "Masters 1 [B] | TH18 175k+",
        clanTag: "#G2R9RQLJQ",
        lifecycleState: "CLOSED",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-06T00:00:00.000Z"),
      },
      {
        id: "roster-alpha",
        title: "Masters 1 [A] | TH18 175k+",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        id: "roster-delta",
        title: "Champions 3 | Serious CWL (Invite-only)",
        clanTag: "#2RVGJYLC0",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-07T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
      { clanTag: "#QGRJ2222", _count: { clanTag: 50 } },
      { clanTag: "#G2R9RQLJQ", _count: { clanTag: 51 } },
      { clanTag: "#2RVGJYLC0", _count: { clanTag: 52 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    const description = String(payload?.embeds?.[0]?.toJSON?.().description ?? "");
    expect(description).toContain("**CWL**");
    expect(description.indexOf("Delta Clan")).toBeLessThan(description.indexOf("Alpha Clan"));
    expect(description.indexOf("Alpha Clan")).toBeLessThan(description.indexOf("Charlie Clan"));
    expect(description.indexOf("Charlie Clan")).toBeLessThan(description.indexOf("Beta Clan"));
  });

  it("renders a pre-spin CWL clan as idle in minimal display before any current-season match exists", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-pre-spin",
        title: "Pre-Spin Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: "https://discord.com/channels/1/2/3",
        postedAt: new Date("2026-03-02T00:00:00.000Z"),
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    mockCurrentCwlEventsForRequestedTags();

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = String(getFirstEmbedDescription(interaction));
    expect(description).toContain("| 💤 | 49 👥");
    expect(description).not.toContain("⚔️");
  });

  it("renders CWL minimal rows with the resolved unranked emoji and no literal UNK", async () => {
    const resolveByNameMock = vi.mocked(emojiResolverService.resolveByName);
    resolveByNameMock.mockImplementation(async (_client, name) => {
      if (String(name ?? "") === "unranked") {
        return { rendered: "<resolved:unranked>" } as any;
      }
      return null;
    });

    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValue([
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });
    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;

    await TrackedClan.run(client, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain(
      "<resolved:unranked> | [CWL Alpha](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PYLQ0289>) `#PYLQ0289` |",
    );
    expect(description).toContain("| 12 👥");
    expect(description).not.toContain("UNK");
    expect(description).not.toContain("leadRole:");
    expect(resolveByNameMock).toHaveBeenCalledWith(client, "unranked");
  });

  it("refreshes CWL minimal rows through the detailed refresh helper and rerenders the updated league on the first click", async () => {
    const resolveByNameMock = vi.mocked(emojiResolverService.resolveByName);
    resolveByNameMock.mockImplementation(async (_client, name) => {
      if (String(name ?? "") === "unranked") {
        return { rendered: "<resolved:unranked>" } as any;
      }
      return null;
    });

    const listRows = [
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Unranked",
        spinStatus: "searching",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
    ] as const;
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([...listRows]);
    const listMemberCountsMock = vi.spyOn(trackedClanListService, "listFwaClanMemberCountsForTags");
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 1,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 0,
        idleCount: 0,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Master League I",
            spinStatus: "matched",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 50,
            rosterTitle: "Refreshed Roster",
            rosterPostedMessageUrl: "https://discord.com/channels/1/2/99",
          },
        ],
      });

    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };
    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });

    await TrackedClan.run(client, interaction as any, cocService as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    expect(collectHandler).toBeTypeOf("function");
    const refreshButton = {
      ...makeButtonInteraction(`tracked-clan-list:cwl-summary:${interaction.id}:refresh`),
      user: interaction.user,
    };
    await collectHandler?.(refreshButton);

    expect(refreshButton.update).toHaveBeenCalledTimes(1);
    const refreshingDescription = String(
      refreshButton.update.mock.calls[0]?.[0]?.embeds?.[0]?.toJSON?.().description ??
        refreshButton.update.mock.calls[0]?.[0]?.embeds?.[0]?.data?.description ??
        refreshButton.update.mock.calls[0]?.[0]?.embeds?.[0]?.description ??
        "",
    );
    expect(refreshingDescription).toContain("<resolved:unranked> | [CWL Alpha]");
    expect(refreshingDescription).toContain("<a:a_search_1:1511521538715685016>");
    expect(resolveByNameMock).toHaveBeenCalledWith(client, "a_search_1");
    expect(refreshHelperMock).toHaveBeenCalledTimes(1);
    expect(refreshHelperMock).toHaveBeenCalledWith({
      season: "2026-03",
      guildId: interaction.guildId ?? null,
      cocService,
    });
    expect(listMemberCountsMock).not.toHaveBeenCalled();

    const finalDescription = String(
      interaction.editReply.mock.calls[1]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "",
    );
    expect(finalDescription).toContain("<:CWL_Master_1:1511515179236593674> M1");
    expect(finalDescription).toContain("⚔️");
    expect(finalDescription).not.toContain("UNK");
  });

  it("restores the CWL minimal refresh button after a failed detailed refresh", async () => {
    const resolveByNameMock = vi.mocked(emojiResolverService.resolveByName);
    resolveByNameMock.mockImplementation(async (_client, name) => {
      if (String(name ?? "") === "unranked") {
        return { rendered: "<resolved:unranked>" } as any;
      }
      return null;
    });

    const listRows = [
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Unranked",
        spinStatus: "searching",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
    ] as const;
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([...listRows]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockRejectedValueOnce(new Error("boom"));

    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };
    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });

    await TrackedClan.run(client, interaction as any, cocService as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    expect(collectHandler).toBeTypeOf("function");
    const refreshButton = {
      ...makeButtonInteraction(`tracked-clan-list:cwl-summary:${interaction.id}:refresh`),
      user: interaction.user,
      replied: true,
    };

    await collectHandler?.(refreshButton);

    expect(refreshButton.update).toHaveBeenCalledTimes(1);
    const refreshingDescription = String(
      refreshButton.update.mock.calls[0]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "",
    );
    expect(refreshingDescription).toContain("<resolved:unranked> | [CWL Alpha]");
    expect(refreshingDescription).toContain("| 49 👥");

    expect(refreshHelperMock).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(2);

    const restoredPayload = interaction.editReply.mock.calls[1]?.[0] as any;
    const restoredDescription = String(restoredPayload?.embeds?.[0]?.toJSON?.().description ?? "");
    const restoredComponents = JSON.stringify(restoredPayload?.components ?? []);
    expect(restoredDescription).toContain("<resolved:unranked> | [CWL Alpha]");
    expect(restoredDescription).not.toContain("M1");
    expect(restoredComponents).toContain('"Refresh"');
    expect(restoredComponents).not.toContain('"disabled":true');
    expect(refreshButton.followUp).toHaveBeenCalledTimes(1);
    expect(String(refreshButton.followUp.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Failed to refresh tracked clan CWL details.",
    );
  });

  it("renders detailed CWL rows with league labels, spin status, counts, roster links, and sorted order", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
      { cwlClanTag: "#QGRJ2222", _count: { cwlClanTag: 31 } },
      { cwlClanTag: "#G2R9RQLJQ", _count: { cwlClanTag: 27 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
      { clanTag: "#QGRJ2222", _count: { clanTag: 50 } },
      { clanTag: "#G2R9RQLJQ", _count: { clanTag: 51 } },
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([
      { clanTag: "#PYLQ0289" },
      { clanTag: "#G2R9RQLJQ" },
    ]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-a",
        title: "Alpha Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: "https://discord.com/channels/1/2/3",
        postedAt: new Date("2026-03-04T00:00:00.000Z"),
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        id: "roster-b",
        title: "Zulu Roster",
        clanTag: "#QGRJ2222",
        lifecycleState: "ACTIVE",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-05T00:00:00.000Z"),
      },
      {
        id: "roster-c",
        title: "Alpha Roster",
        clanTag: "#G2R9RQLJQ",
        lifecycleState: "CLOSED",
        postedMessageUrl: "https://discord.com/channels/1/2/4",
        postedAt: new Date("2026-03-06T00:00:00.000Z"),
        createdAt: new Date("2026-03-06T00:00:00.000Z"),
      },
    ]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const description = getFirstEmbedDescription(interaction);
    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    expect(description).toContain(
      "**[Alpha Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PYLQ0289>)** `#PYLQ0289` <:CWL_Champion_1:1511515166313939116>",
    );
    expect(description).toContain("Spin status: ⚔️");
    expect(description).toContain("Members: 37 CWL / 49 clan");
    expect(description).toContain("Roster: [Alpha Roster](<https://discord.com/channels/1/2/3>)");
    expect(description).toContain("Roster: Zulu Roster");
    expect(description).not.toContain("registry: CWL seasonal");
    expect(description).not.toContain("Champion League I");
    expect(description).not.toContain("Master League I");
    expect(description.indexOf("Alpha Clan")).toBeLessThan(description.indexOf("Beta Clan"));
    expect(description.indexOf("Charlie Clan")).toBeLessThan(description.indexOf("Beta Clan"));
    expect(description.indexOf("Alpha Roster")).toBeLessThan(description.indexOf("Zulu Roster"));
    expect(payload?.components?.length).toBeGreaterThanOrEqual(1);
    expect(payload?.components?.[payload.components.length - 1]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:cwl:tracked-clan-itx-1:refresh",
    );
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidTrackedClan.findMany).not.toHaveBeenCalled();
    expect(cocService.getClanWarLeagueGroup).not.toHaveBeenCalled();
  });

  it("renders a pre-spin CWL clan as idle in detailed display before any current-season match exists", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-pre-spin",
        title: "Pre-Spin Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "ACTIVE",
        postedMessageUrl: "https://discord.com/channels/1/2/3",
        postedAt: new Date("2026-03-02T00:00:00.000Z"),
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    mockCurrentCwlEventsForRequestedTags();

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("Spin status: 💤");
    expect(description).toContain("Members: 0 CWL / 49 clan");
    expect(description).toContain("Roster: [Pre-Spin Roster](<https://discord.com/channels/1/2/3>)");
    expect(description).not.toContain("⚔️");
  });

  it("renders detailed CWL rows in planned roster order when roster titles carry the bracketed assignment", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League II",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#2RVGJYLC0",
        name: "Delta Clan",
        leagueLabel: "Champion League III",
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValue([
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
      { cwlClanTag: "#QGRJ2222", _count: { cwlClanTag: 31 } },
      { cwlClanTag: "#G2R9RQLJQ", _count: { cwlClanTag: 27 } },
      { cwlClanTag: "#2RVGJYLC0", _count: { cwlClanTag: 12 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
      { clanTag: "#QGRJ2222", _count: { clanTag: 50 } },
      { clanTag: "#G2R9RQLJQ", _count: { clanTag: 51 } },
      { clanTag: "#2RVGJYLC0", _count: { clanTag: 52 } },
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      { clanTag: "#PYLQ0289" },
      { clanTag: "#G2R9RQLJQ" },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-beta",
        title: "Masters 2 [A] | TH17 - 18",
        clanTag: "#QGRJ2222",
        lifecycleState: "ACTIVE",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-05T00:00:00.000Z"),
      },
      {
        id: "roster-charlie",
        title: "Masters 1 [B] | TH18 175k+",
        clanTag: "#G2R9RQLJQ",
        lifecycleState: "CLOSED",
        postedMessageUrl: "https://discord.com/channels/1/2/4",
        postedAt: new Date("2026-03-06T00:00:00.000Z"),
        createdAt: new Date("2026-03-06T00:00:00.000Z"),
      },
      {
        id: "roster-alpha",
        title: "Masters 1 [A] | TH18 175k+",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: "https://discord.com/channels/1/2/3",
        postedAt: new Date("2026-03-04T00:00:00.000Z"),
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        id: "roster-delta",
        title: "Champions 3 | Serious CWL (Invite-only)",
        clanTag: "#2RVGJYLC0",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-07T00:00:00.000Z"),
      },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const payload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    const description = String(payload?.embeds?.[0]?.toJSON?.().description ?? "");
    expect(description.indexOf("Delta Clan")).toBeLessThan(description.indexOf("Alpha Clan"));
    expect(description.indexOf("Alpha Clan")).toBeLessThan(description.indexOf("Charlie Clan"));
    expect(description.indexOf("Charlie Clan")).toBeLessThan(description.indexOf("Beta Clan"));
    expect(description).toContain("Members: 37 CWL / 49 clan");
    expect(description).toContain("Roster: ");
    expect(description).not.toContain("registry: CWL seasonal");
  });

  it("resolves CWL league and spin emojis through the application emoji resolver by name", async () => {
    const resolveByNameMock = vi.mocked(emojiResolverService.resolveByName);
    resolveByNameMock.mockImplementation(async (_client, name) => {
      const lookup = String(name ?? "");
      if (lookup === "CWL_Champion_1") {
        return { rendered: "<resolved:cwl_champion_1>" } as any;
      }
      if (lookup === "a_search_1") {
        return { rendered: "<resolved:a_search_1>" } as any;
      }
      return null;
    });

    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        spinStatus: "searching",
        observedCwlRosterCount: 37,
        currentClanMemberCount: 49,
        rosterTitle: "Alpha Roster",
        rosterPostedMessageUrl: "https://discord.com/channels/1/2/3",
      },
    ]);

    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };
    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run(client, interaction as any, cocService as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("<resolved:cwl_champion_1>");
    expect(description).toContain("Spin status: <resolved:a_search_1>");
    expect(resolveByNameMock).toHaveBeenCalledWith(client, "CWL_Champion_1");
    expect(resolveByNameMock).toHaveBeenCalledWith(client, "a_search_1");
  });

  it("falls back to the literal CWL emoji token when resolver lookup fails", async () => {
    const resolveByNameMock = vi.mocked(emojiResolverService.resolveByName);
    resolveByNameMock.mockResolvedValue(null as any);

    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Champion League I",
        spinStatus: "searching",
        observedCwlRosterCount: 37,
        currentClanMemberCount: 49,
        rosterTitle: "Alpha Roster",
        rosterPostedMessageUrl: "https://discord.com/channels/1/2/3",
      },
    ]);

    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };
    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run(client, interaction as any, cocService as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("<:CWL_Champion_1:1511515166313939116>");
    expect(description).toContain("Spin status: <a:a_search_1:1511521538715685016>");
  });

  it("packs many short FWA clan blocks onto one page when they fit", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, index) => ({
        tag: `#2QG2C08U${index}`,
        name: `FWA Clan ${index + 1}`,
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        clanRoleId: null,
        clanBadge: null,
        shortName: `S${index + 1}`,
        createdAt: new Date(`2026-04-0${index + 1}T00:00:00.000Z`),
        updatedAt: new Date(`2026-04-0${index + 1}T00:00:00.000Z`),
      })),
    );

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = getFirstEmbedDescription(interaction);
    expect((description.match(/shortName:/g) ?? []).length).toBe(5);
    expect(description.length).toBeLessThanOrEqual(3900);
    expect(payload?.components).toEqual([]);
  });

  it("shows a detailed CWL refresh button and updates rows after refresh", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: "CWL Alpha",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      ])
      .mockResolvedValueOnce([
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: "CWL Alpha",
          leagueLabel: "Master League I",
          createdAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-before",
        title: "Old Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([{ clanTag: "#PYLQ0289", _count: { clanTag: 49 } }]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ season: "2026-03", state: "searching" }),
      getClan: vi.fn().mockResolvedValue({ name: "CWL Alpha", warLeague: { name: "Champion League I" } }),
    };
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
        {
          season: "2026-03",
          tag: "#PYLQ0289",
          name: "CWL Alpha",
          leagueLabel: "Master League I",
          spinStatus: "searching",
          observedCwlRosterCount: 31,
          currentClanMemberCount: 49,
          rosterTitle: "Old Roster",
          rosterPostedMessageUrl: null,
        },
    ]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 1,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 0,
        idleCount: 0,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Champion League I",
            spinStatus: "matched",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 50,
            rosterTitle: "Refreshed Roster",
            rosterPostedMessageUrl: "https://discord.com/channels/1/2/99",
          },
        ],
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);
    expect(vi.getTimerCount()).toBe(1);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    const refreshButton = makeButtonInteraction("tracked-clan-list:cwl:tracked-clan-itx-1:refresh");
    const collectPromise = collectHandler?.(refreshButton);
    await collectPromise;

    expect(refreshButton.update).toHaveBeenCalled();
    const refreshingPayload = refreshButton.update.mock.calls[0]?.[0] as any;
    const refreshingComponents = refreshingPayload?.components?.map((row: any) => row.toJSON?.());
    expect(String(refreshingPayload?.embeds?.[0]?.toJSON?.().description ?? "")).toContain(
      "Spin status: <a:a_search_1:1511521538715685016>",
    );
    expect(JSON.stringify(refreshingComponents)).toContain('"tracked-clan-list:cwl:tracked-clan-itx-1:refresh"');
    expect(JSON.stringify(refreshingComponents)).toContain('"disabled":true');
    expect(refreshHelperMock).toHaveBeenCalledWith(
      expect.objectContaining({
        season: "2026-03",
        guildId: "guild-1",
        cocService,
      }),
    );
    const refreshedCall = interaction.editReply.mock.calls.find((call) =>
      String(call[0]?.embeds?.[0]?.toJSON?.().description ?? "").includes(
        "<:CWL_Champion_1:1511515166313939116>",
      ),
    );
    expect(String(refreshedCall?.[0]?.embeds?.[0]?.toJSON?.().description ?? "")).toContain(
      "Members: 31 CWL / 50 clan",
    );
    expect(String(refreshedCall?.[0]?.embeds?.[0]?.toJSON?.().description ?? "")).toContain(
      "Roster: [Refreshed Roster](<https://discord.com/channels/1/2/99>)",
    );
    const latestPayload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    expect(JSON.stringify(latestPayload?.components?.map((row: any) => row.toJSON?.()) ?? [])).toContain(
      '"disabled":false',
    );
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    expect(refreshHelperMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the planned CWL order unchanged after a manual detailed refresh rerender", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#2RVGJYLC0",
        name: "Delta Clan",
        leagueLabel: "Champion League III",
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League II",
        spinStatus: "matched",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#2RVGJYLC0",
        name: "Delta Clan",
        leagueLabel: "Champion League III",
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Unranked",
        createdAt: new Date("2026-03-03T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League II",
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValue([
      { cwlClanTag: "#2RVGJYLC0", _count: { cwlClanTag: 12 } },
      { cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 37 } },
      { cwlClanTag: "#G2R9RQLJQ", _count: { cwlClanTag: 27 } },
      { cwlClanTag: "#QGRJ2222", _count: { cwlClanTag: 31 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValue([
      { clanTag: "#2RVGJYLC0", _count: { clanTag: 52 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 49 } },
      { clanTag: "#G2R9RQLJQ", _count: { clanTag: 51 } },
      { clanTag: "#QGRJ2222", _count: { clanTag: 50 } },
    ]);
    prismaMock.currentCwlRound.findMany.mockResolvedValue([
      { clanTag: "#PYLQ0289" },
      { clanTag: "#G2R9RQLJQ" },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-delta",
        title: "Champions 3 | Serious CWL (Invite-only)",
        clanTag: "#2RVGJYLC0",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        id: "roster-alpha",
        title: "Masters 1 [A] | TH18 175k+",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: "https://discord.com/channels/1/2/3",
        postedAt: new Date("2026-03-04T00:00:00.000Z"),
        createdAt: new Date("2026-03-04T00:00:00.000Z"),
      },
      {
        id: "roster-charlie",
        title: "Masters 1 [B] | TH18 175k+",
        clanTag: "#G2R9RQLJQ",
        lifecycleState: "CLOSED",
        postedMessageUrl: "https://discord.com/channels/1/2/4",
        postedAt: new Date("2026-03-06T00:00:00.000Z"),
        createdAt: new Date("2026-03-06T00:00:00.000Z"),
      },
      {
        id: "roster-beta",
        title: "Masters 2 [A] | TH17 - 18",
        clanTag: "#QGRJ2222",
        lifecycleState: "ACTIVE",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-05T00:00:00.000Z"),
      },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };

    const describeEditReply = (callIndex: number): string =>
      ((interaction.editReply.mock.calls[callIndex]?.[0] as any)?.embeds ?? [])
        .map((embed: any) => String(embed?.toJSON?.().description ?? ""))
        .join("\n");

    await TrackedClan.run({} as any, interaction as any, cocService as any);
    const initialDescription = describeEditReply(0);
    expect(initialDescription.indexOf("Delta Clan")).toBeLessThan(initialDescription.indexOf("Alpha Clan"));
    expect(initialDescription.indexOf("Alpha Clan")).toBeLessThan(initialDescription.indexOf("Charlie Clan"));
    expect(initialDescription.indexOf("Charlie Clan")).toBeLessThan(initialDescription.indexOf("Beta Clan"));

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    const refreshButton = makeButtonInteraction("tracked-clan-list:cwl:tracked-clan-itx-1:refresh");
    await collectHandler?.(refreshButton);

    expect(refreshButton.update).toHaveBeenCalled();
    const finalDescription = describeEditReply(interaction.editReply.mock.calls.length - 1);
    expect(finalDescription.indexOf("Delta Clan")).toBeLessThan(finalDescription.indexOf("Alpha Clan"));
    expect(finalDescription.indexOf("Alpha Clan")).toBeLessThan(finalDescription.indexOf("Charlie Clan"));
    expect(finalDescription.indexOf("Charlie Clan")).toBeLessThan(finalDescription.indexOf("Beta Clan"));
    expect(finalDescription).toContain("Members: 37 CWL / 49 clan");
  });

  it("keeps the planned CWL order unchanged after a manual minimal refresh rerender", async () => {
    const initialRows = [
      {
        season: "2026-03",
        tag: "#2RVGJYLC0",
        name: "Delta Clan",
        leagueLabel: "Champion League III",
        spinStatus: "matched",
        observedCwlRosterCount: 12,
        currentClanMemberCount: 52,
        rosterTitle: "Champions 3 | Serious CWL (Invite-only)",
        rosterPostedMessageUrl: null,
      },
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "Alpha Clan",
        leagueLabel: "Unranked",
        spinStatus: "matched",
        observedCwlRosterCount: 37,
        currentClanMemberCount: 49,
        rosterTitle: "Masters 1 [A] | TH18 175k+",
        rosterPostedMessageUrl: "https://discord.com/channels/1/2/3",
      },
      {
        season: "2026-03",
        tag: "#G2R9RQLJQ",
        name: "Charlie Clan",
        leagueLabel: "Unranked",
        spinStatus: "matched",
        observedCwlRosterCount: 27,
        currentClanMemberCount: 51,
        rosterTitle: "Masters 1 [B] | TH18 175k+",
        rosterPostedMessageUrl: "https://discord.com/channels/1/2/4",
      },
      {
        season: "2026-03",
        tag: "#QGRJ2222",
        name: "Beta Clan",
        leagueLabel: "Master League II",
        spinStatus: "idle",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 50,
        rosterTitle: "Masters 2 [A] | TH17 - 18",
        rosterPostedMessageUrl: null,
      },
    ];
    const refreshedRows = initialRows.map((row, index) => ({
      ...row,
      spinStatus: index === 0 ? "matched" : "searching",
      currentClanMemberCount: row.currentClanMemberCount + 1,
      rosterPostedMessageUrl: row.rosterPostedMessageUrl ?? `https://discord.com/channels/1/2/${index + 190}`,
    }));

    const listSpy = vi
      .spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay")
      .mockResolvedValue(initialRows as any);
    const refreshSpy = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: refreshedRows.length,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 0,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 2,
        idleCount: 1,
        rows: refreshedRows as any,
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });
    const cocService = {
      getClanWarLeagueGroup: vi.fn(),
      getClan: vi.fn(),
    };

    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce(
      initialRows.map((row) => ({
        season: row.season,
        tag: row.tag,
        name: row.name,
        leagueLabel: row.leagueLabel,
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      })),
    );
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce(
      initialRows.map((row) => ({
        season: row.season,
        tag: row.tag,
        name: row.name,
        leagueLabel: row.leagueLabel,
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      })),
    );

    await TrackedClan.run({} as any, interaction as any, cocService as any);
    const describePayload = (payload: any): string =>
      String((payload?.embeds ?? []).map((embed: any) => String(embed?.toJSON?.().description ?? "")).join("\n"));

    const initialPayload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    const initialDescription = describePayload(initialPayload);
    expect(initialDescription.indexOf("Delta Clan")).toBeLessThan(initialDescription.indexOf("Alpha Clan"));
    expect(initialDescription.indexOf("Alpha Clan")).toBeLessThan(initialDescription.indexOf("Charlie Clan"));
    expect(initialDescription.indexOf("Charlie Clan")).toBeLessThan(initialDescription.indexOf("Beta Clan"));

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    const refreshButton = makeButtonInteraction("tracked-clan-list:cwl-summary:tracked-clan-itx-1:refresh");
    await collectHandler?.(refreshButton);

    expect(refreshButton.update).toHaveBeenCalled();
    const finalPayload = interaction.editReply.mock.calls.at(-1)?.[0] as any;
    const finalDescription = describePayload(finalPayload);
    expect(finalDescription.indexOf("Delta Clan")).toBeLessThan(finalDescription.indexOf("Alpha Clan"));
    expect(finalDescription.indexOf("Alpha Clan")).toBeLessThan(finalDescription.indexOf("Charlie Clan"));
    expect(finalDescription.indexOf("Charlie Clan")).toBeLessThan(finalDescription.indexOf("Beta Clan"));
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("renders detailed CWL overflow as seamless multi-embed output without page footers", async () => {
    const rows = Array.from({ length: 4 }, (_, index) => {
      const tag = "#PYLQ0289";
      return {
        season: "2026-03",
        tag,
        name: `CWL Overflow Clan ${String(index + 1).padStart(2, "0")} `.repeat(24).trim(),
        leagueLabel: "Champion League I",
        createdAt: new Date(`2026-03-${String((index % 27) + 1).padStart(2, "0")}T00:00:00.000Z`),
      };
    });
    const cwlSeasonCounts = [{ cwlClanTag: "#PYLQ0289", _count: { cwlClanTag: 40 } }];
    const fwaCounts = [{ clanTag: "#PYLQ0289", _count: { clanTag: 50 } }];
    const rosterRows = [
      {
        id: "roster-overflow",
        title: "CWL Overflow Roster ".repeat(24).trim(),
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: "https://discord.com/channels/1/2/overflow",
        postedAt: new Date("2026-03-01T00:00:00.000Z"),
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ];
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows).mockResolvedValue(rows);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce(cwlSeasonCounts).mockResolvedValue(cwlSeasonCounts);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce(fwaCounts).mockResolvedValue(fwaCounts);
    prismaMock.roster.findMany.mockResolvedValueOnce(rosterRows).mockResolvedValue(rosterRows);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload =
      (interaction.editReply.mock.calls.find((call) => Array.isArray((call[0] as any)?.embeds))?.[0] as any) ??
      (interaction.editReply.mock.calls[0]?.[0] as any);
    const descriptions = getEmbedDescriptions(interaction);
    expect((payload?.embeds ?? []).length).toBeGreaterThan(1);
    expect(descriptions.every((description) => description.length <= 4096)).toBe(true);
    expect(descriptions.every((description) => !description.includes("Page 1/1"))).toBe(true);
    expect(JSON.stringify(payload?.embeds ?? [])).not.toContain("Page 1/1");
    expect(descriptions.join("\n")).toContain("Roster:");
    expect(payload?.components?.[payload.components.length - 1]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:cwl:tracked-clan-itx-1:refresh",
    );
  });

  it("does not start the detailed CWL auto-refresh interval when all rows are matched", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-before",
        title: "Old Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([{ clanTag: "#PYLQ0289", _count: { clanTag: 49 } }]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ season: "2026-03", state: "matched" }),
      getClan: vi.fn().mockResolvedValue({ name: "CWL Alpha", warLeague: { name: "Champion League I" } }),
    };
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        spinStatus: "matched",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
    ]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 0,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 0,
        idleCount: 0,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Champion League I",
            spinStatus: "matched",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 49,
            rosterTitle: "Old Roster",
            rosterPostedMessageUrl: null,
          },
        ],
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    expect(refreshHelperMock).not.toHaveBeenCalled();
  });

  it("does not start the detailed CWL auto-refresh interval when all rows are idle", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-before",
        title: "Old Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([{ clanTag: "#PYLQ0289", _count: { clanTag: 49 } }]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ season: "2026-03", state: "idle" }),
      getClan: vi.fn().mockResolvedValue({ name: "CWL Alpha", warLeague: { name: "Champion League I" } }),
    };
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        spinStatus: "idle",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
    ]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataSkippedCount: 0,
        matchedCount: 0,
        searchingCount: 0,
        idleCount: 1,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Master League I",
            spinStatus: "idle",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 49,
            rosterTitle: "Old Roster",
            rosterPostedMessageUrl: null,
          },
        ],
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    expect(refreshHelperMock).not.toHaveBeenCalled();
  });

  it("runs the detailed CWL auto-refresh interval and stops it once all rows are matched", async () => {
    const observeSpinMock = vi
      .spyOn(trackedClanListService, "observeCwlTrackedClanSpinStatusWithQueueContext")
      .mockResolvedValueOnce({ statusesByTag: new Map([["#PYLQ0289", "matched"]]), failedClanTags: [] })
      .mockResolvedValueOnce({ statusesByTag: new Map([["#PYLQ0290", "matched"]]), failedClanTags: [] });
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
      {
        season: "2026-03",
        tag: "#PYLQ0290",
        name: "CWL Beta",
        leagueLabel: "Master League II",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-before",
        title: "Old Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([{ clanTag: "#PYLQ0289", _count: { clanTag: 49 } }]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ season: "2026-03", state: "searching" }),
      getClan: vi.fn().mockResolvedValue({ name: "CWL Alpha", warLeague: { name: "Champion League I" } }),
    };
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        spinStatus: "searching",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
      {
        season: "2026-03",
        tag: "#PYLQ0290",
        name: "CWL Beta",
        leagueLabel: "Master League II",
        spinStatus: "searching",
        observedCwlRosterCount: 27,
        currentClanMemberCount: 48,
        rosterTitle: "Beta Roster",
        rosterPostedMessageUrl: null,
      },
    ]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 1,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 0,
        idleCount: 0,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Champion League I",
            spinStatus: "matched",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 50,
            rosterTitle: "Refreshed Roster",
            rosterPostedMessageUrl: "https://discord.com/channels/1/2/99",
          },
        ],
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(300000);
    expect(observeSpinMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(300000);

    expect(observeSpinMock).toHaveBeenCalledTimes(2);
    expect(observeSpinMock).toHaveBeenNthCalledWith(1, {
      season: "2026-03",
      clanTags: ["#PYLQ0289", "#PYLQ0290"],
      cocService,
    });
    expect(observeSpinMock).toHaveBeenNthCalledWith(2, {
      season: "2026-03",
      clanTags: ["#PYLQ0290"],
      cocService,
    });
    expect(refreshHelperMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const refreshedCall = interaction.editReply.mock.calls.find((call) =>
      String(call[0]?.embeds?.[0]?.toJSON?.().description ?? "").includes("Spin status: ⚔️"),
    );
    expect(String(refreshedCall?.[0]?.embeds?.[0]?.toJSON?.().description ?? "")).toContain(
      "Spin status: ⚔️",
    );
  });

  it("clears the detailed CWL auto-refresh interval when the collector ends", async () => {
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlPlayerClanSeason.groupBy.mockResolvedValueOnce([]);
    prismaMock.currentCwlRound.findMany.mockResolvedValueOnce([]);
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-before",
        title: "Old Roster",
        clanTag: "#PYLQ0289",
        lifecycleState: "OPEN",
        postedMessageUrl: null,
        postedAt: null,
        createdAt: new Date("2026-03-02T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([{ clanTag: "#PYLQ0289", _count: { clanTag: 49 } }]);
    const cocService = {
      getClanWarLeagueGroup: vi.fn().mockResolvedValue({ season: "2026-03", state: "searching" }),
      getClan: vi.fn().mockResolvedValue({ name: "CWL Alpha", warLeague: { name: "Champion League I" } }),
    };
    vi.spyOn(trackedClanListService, "listCwlTrackedClansForDetailedDisplay").mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        leagueLabel: "Master League I",
        spinStatus: "searching",
        observedCwlRosterCount: 31,
        currentClanMemberCount: 49,
        rosterTitle: "Old Roster",
        rosterPostedMessageUrl: null,
      },
    ]);
    const refreshHelperMock = vi
      .spyOn(trackedClanListService, "refreshCwlTrackedClanDetailedDisplayWithQueueContext")
      .mockResolvedValue({
        season: "2026-03",
        displayedClanCount: 1,
        failedClanCount: 0,
        failedClanTags: [],
        metadataHydratedCount: 1,
        metadataSkippedCount: 0,
        matchedCount: 1,
        searchingCount: 0,
        idleCount: 0,
        rows: [
          {
            season: "2026-03",
            tag: "#PYLQ0289",
            name: "CWL Alpha",
            leagueLabel: "Champion League I",
            spinStatus: "matched",
            observedCwlRosterCount: 31,
            currentClanMemberCount: 50,
            rosterTitle: "Refreshed Roster",
            rosterPostedMessageUrl: "https://discord.com/channels/1/2/99",
          },
        ],
      });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);
    expect(vi.getTimerCount()).toBe(1);

    await interaction.__collectorHandlers.end?.();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120000);
    expect(refreshHelperMock).not.toHaveBeenCalled();
  });

  it("moves long FWA blocks to the next page without splitting and keeps the paginator active", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Long FWA Clan ".repeat(220),
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        clanRoleId: null,
        clanBadge: null,
        shortName: "LONG",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        tag: "#2QG2C08U9",
        name: "Medium FWA Clan ".repeat(70),
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        clanRoleId: null,
        clanBadge: null,
        shortName: "MED",
        createdAt: new Date("2026-04-02T00:00:00.000Z"),
        updatedAt: new Date("2026-04-02T00:00:00.000Z"),
      },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const initialPayload = interaction.editReply.mock.calls[0]?.[0] as any;
    const initialDescription = getFirstEmbedDescription(interaction);
    expect(initialDescription).toContain("shortName: LONG");
    expect(initialDescription).not.toContain("shortName: MED");
    expect(initialDescription.length).toBeLessThanOrEqual(3900);
    expect(initialPayload?.components).toHaveLength(1);
    expect(initialPayload?.embeds?.[0]?.toJSON?.().footer?.text).toBe("Page 1/2");

    const collectHandler = interaction.__collectorHandlers.collect as ((button: any) => Promise<void>) | undefined;
    expect(collectHandler).toBeDefined();

    const nextButton = makeButtonInteraction("tracked-clan-list:tracked-clan-itx-1:next");
    await collectHandler?.(nextButton);

    expect(nextButton.update).toHaveBeenCalledTimes(1);
    const nextPayload = nextButton.update.mock.calls[0]?.[0] as any;
    const nextDescription = String(nextPayload?.embeds?.[0]?.toJSON?.().description ?? "");
    expect(nextDescription).toContain("shortName: MED");
    expect(nextDescription).not.toContain("shortName: LONG");
    expect(nextDescription.length).toBeLessThanOrEqual(3900);
    expect(nextPayload?.components?.[0]?.toJSON?.().components?.[0]?.disabled).toBe(false);
    expect(nextPayload?.components?.[0]?.toJSON?.().components?.[1]?.disabled).toBe(true);
    expect(nextPayload?.embeds?.[0]?.toJSON?.().footer?.text).toBe("Page 2/2");
  });

  it("renders a combined grouped embed when type is omitted", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: null,
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: {},
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = getFirstEmbedDescription(interaction);
    expect(payload?.embeds).toHaveLength(1);
    expect(description).toContain("**FWA**");
    expect(description).toContain("**CWL**");
    expect(description).toContain("**RAIDS**");
    expect(description).toContain(
      "**FWA**\n- [Alpha Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>) `#2QG2C08UP` | 49 👥",
    );
    expect(description).not.toContain("leadRole:");
    expect(description).toContain(
      "**CWL**\n- [CWL Alpha](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PYLQ0289>) `#PYLQ0289` | 12 👥",
    );
    expect(description).toContain("**RAIDS**");
    expect(description).toContain("Vanilla | 3331");
    expect(payload?.components).toHaveLength(1);
    expect(payload?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:summary:tracked-clan-itx-1:refresh",
    );
    expect(prismaMock.trackedClan.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.cwlTrackedClan.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.raidTrackedClan.findMany).toHaveBeenCalledTimes(1);
  });

  it("refreshes the overview member counts in place and disables the button while syncing", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: null,
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
      { clanTag: "2RVGJYLC0", _count: { clanTag: 3 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 50 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
      { clanTag: "2RVGJYLC0", _count: { clanTag: 3 } },
    ]);

    fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags.mockResolvedValueOnce({
      clanCount: 3,
      rowCount: 3,
      changedRowCount: 1,
      failedClans: [],
    });
    const cocService = {
      getClan: vi.fn(),
    };

    const interaction = createInteraction({
      subcommand: "list",
      strings: {},
    });

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    expect(collectHandler).toBeDefined();

    const refreshButton = makeButtonInteraction("tracked-clan-list:summary:tracked-clan-itx-1:refresh");
    const collectPromise = collectHandler?.(refreshButton);

    expect(refreshButton.update).toHaveBeenCalledTimes(1);
    const updatingPayload = refreshButton.update.mock.calls[0]?.[0] as any;
    expect(updatingPayload?.components?.[0]?.toJSON?.().components?.[0]?.label).toBe("Refreshing...");
    expect(updatingPayload?.components?.[0]?.toJSON?.().components?.[0]?.disabled).toBe(true);
    expect(interaction.editReply.mock.calls).toHaveLength(1);
    await collectPromise;

    expect(fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags).toHaveBeenCalledWith(
      ["#2QG2C08UP", "#PYLQ0289", "2RVGJYLC0"],
      { cocService },
    );
    expect(cocQueueMock.runWithCoCQueueContext).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: "interactive",
        source: "tracked-clan:list:member-counts-refresh:overview",
      }),
      expect.any(Function),
    );
    expect(interaction.editReply.mock.calls).toHaveLength(2);
    const refreshedDescription = String(
      interaction.editReply.mock.calls[1]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "",
    );
    expect(refreshedDescription).toContain(
      "- [Alpha Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>) `#2QG2C08UP` | 50 👥",
    );
    expect(refreshButton.followUp).not.toHaveBeenCalled();
  });

  it("reports partial overview refresh failures without blocking refreshed member counts", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: null,
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
      { clanTag: "2RVGJYLC0", _count: { clanTag: 3 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 50 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
      { clanTag: "2RVGJYLC0", _count: { clanTag: 3 } },
    ]);
    fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags.mockResolvedValueOnce({
      clanCount: 3,
      rowCount: 2,
      changedRowCount: 1,
      failedClans: ["#PYLQ0289"],
    });

    const interaction = createInteraction({
      subcommand: "list",
      strings: {},
    });

    await TrackedClan.run({} as any, interaction as any, { getClan: vi.fn() } as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    const refreshButton = makeButtonInteraction("tracked-clan-list:summary:tracked-clan-itx-1:refresh");
    const collectPromise = collectHandler?.(refreshButton);
    await collectPromise;

    expect(refreshButton.followUp).toHaveBeenCalledTimes(1);
    expect(String(refreshButton.followUp.mock.calls[0]?.[0]?.content ?? "")).toContain("#PYLQ0289");
    const refreshedDescription = String(
      interaction.editReply.mock.calls[1]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "",
    );
    expect(refreshedDescription).toContain("50 👥");
    expect(refreshedDescription).toContain("12 👥");
  });

  it("keeps the existing overview view and reports a clear failure when all refreshes fail", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: null,
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
    ]);
    fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags.mockResolvedValueOnce({
      clanCount: 1,
      rowCount: 0,
      changedRowCount: 0,
      failedClans: ["#2QG2C08UP"],
    });

    const interaction = createInteraction({
      subcommand: "list",
      strings: {},
    });

    await TrackedClan.run({} as any, interaction as any, { getClan: vi.fn() } as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    const refreshButton = makeButtonInteraction("tracked-clan-list:summary:tracked-clan-itx-1:refresh");
    const collectPromise = collectHandler?.(refreshButton);
    await collectPromise;

    expect(refreshButton.followUp).toHaveBeenCalledTimes(1);
    expect(String(refreshButton.followUp.mock.calls[0]?.[0]?.content ?? "")).toContain(
      "Failed to refresh member counts for the displayed clans.",
    );
    const refreshedDescription = String(
      interaction.editReply.mock.calls[1]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "",
    );
    expect(refreshedDescription).toContain("49 👥");
    expect(interaction.editReply.mock.calls[1]?.[0]?.components).toHaveLength(1);
  });

  it("renders a typed FWA minimal overview section without leadRole and with persisted member counts", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: "leader-channel-1",
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "minimal" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = getFirstEmbedDescription(interaction);
    expect(payload?.embeds?.[0]?.toJSON?.().title).toBe("Tracked Clans (FWA) (1)");
    expect(description).toContain("**FWA**");
    expect(description).toContain(
      "**FWA**\n- [Alpha Clan](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>) `#2QG2C08UP` | 49 👥",
    );
    expect(description).not.toContain("leadRole:");
    expect(payload?.components).toHaveLength(1);
    expect(payload?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:fwa-summary:tracked-clan-itx-1:refresh",
    );
    expect(prismaMock.cwlTrackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.raidTrackedClan.findMany).not.toHaveBeenCalled();
  });

  it("uses the shared FWA minimal list helper for the typed minimal view", async () => {
    const loadSpy = vi
      .spyOn(trackedClanListService, "loadFwaTrackedClanMinimalListState")
      .mockResolvedValueOnce({
        trackedClans: [
          {
            tag: "#2QG2C08UP",
            name: "Alpha Clan",
            loseStyle: "TRADITIONAL",
            mailChannelId: null,
            logChannelId: null,
            leaderChannelId: "leader-channel-1",
            clanRoleId: null,
            leadRoleId: "lead-role-1",
            clanBadge: null,
            shortName: "AC",
            createdAt: new Date("2026-04-01T00:00:00.000Z"),
          },
        ],
        refreshTags: ["#2QG2C08UP"],
        memberCountByTag: new Map([["#2QG2C08UP", 49]]),
      });
    const renderSpy = vi.spyOn(
      trackedClanListService,
      "buildFwaTrackedClanMinimalListRender",
    );

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "minimal" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        refreshPrefix: "tracked-clan-list:fwa-summary:tracked-clan-itx-1",
        refreshing: false,
        trackedClans: expect.arrayContaining([
          expect.objectContaining({
            tag: "#2QG2C08UP",
            name: "Alpha Clan",
          }),
        ]),
      }),
    );
    expect(getFirstEmbedDescription(interaction)).toContain("Alpha Clan");
    expect(getFirstEmbedDescription(interaction)).toContain("49");
  });

  it("refreshes the typed FWA minimal overview section in place", async () => {
    const loadSpy = vi
      .spyOn(trackedClanListService, "loadFwaTrackedClanMinimalListState")
      .mockResolvedValueOnce({
        trackedClans: [
          {
            tag: "#2QG2C08UP",
            name: "Alpha Clan",
            loseStyle: "TRADITIONAL",
            mailChannelId: null,
            logChannelId: null,
            leaderChannelId: "leader-channel-1",
            clanRoleId: null,
            leadRoleId: "lead-role-1",
            clanBadge: null,
            shortName: "AC",
            createdAt: new Date("2026-04-01T00:00:00.000Z"),
          },
        ],
        refreshTags: ["#2QG2C08UP"],
        memberCountByTag: new Map([["#2QG2C08UP", 49]]),
      });
    vi.spyOn(trackedClanListService, "buildFwaTrackedClanMinimalListRender");
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 50 } },
    ]);
    fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags.mockResolvedValueOnce({
      clanCount: 1,
      rowCount: 1,
      changedRowCount: 1,
      failedClans: [],
    });

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "minimal" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const collectHandler = interaction.__collectorHandlers.collect as
      | ((button: any) => Promise<void>)
      | undefined;
    expect(loadSpy).toHaveBeenCalledTimes(1);
    const refreshButton = makeButtonInteraction("tracked-clan-list:fwa-summary:tracked-clan-itx-1:refresh");
    await collectHandler?.(refreshButton);

    expect(fwaClanMembersSyncMock.refreshCurrentClanMembersForClanTags).toHaveBeenCalledWith(
      ["#2QG2C08UP"],
      { cocService: expect.any(Object) },
    );
    expect(refreshButton.update).toHaveBeenCalledTimes(1);
    expect(String(interaction.editReply.mock.calls[1]?.[0]?.embeds?.[0]?.toJSON?.().description ?? "")).toContain(
      "50",
    );
  });

  it("renders a typed CWL minimal overview section and ignores display when type is omitted", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        leaderChannelId: null,
        clanRoleId: null,
        leadRoleId: "lead-role-1",
        clanBadge: null,
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      {
        season: "2026-03",
        tag: "#PYLQ0289",
        name: "CWL Alpha",
        createdAt: new Date("2026-03-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", _count: { clanTag: 49 } },
      { clanTag: "#PYLQ0289", _count: { clanTag: 12 } },
      { clanTag: "2RVGJYLC0", _count: { clanTag: 3 } },
    ]);

    const typedInteraction = createInteraction({
      subcommand: "list",
      strings: { type: "CWL", display: "minimal" },
    });
    await TrackedClan.run({} as any, typedInteraction as any, {} as any);
    const typedDescription = getFirstEmbedDescription(typedInteraction);
    expect(typedDescription).toContain("**CWL**");
    expect(typedDescription).toContain(
      "- | [CWL Alpha](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=PYLQ0289>) `#PYLQ0289` | 💤 | 12 👥",
    );
    expect(typedDescription).not.toContain("leadRole:");
    expect(typedInteraction.editReply.mock.calls[0]?.[0]?.components).toHaveLength(1);
    expect(typedInteraction.editReply.mock.calls[0]?.[0]?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:cwl-summary:tracked-clan-itx-1:refresh",
    );

    const overviewInteraction = createInteraction({
      subcommand: "list",
      strings: { display: "minimal" },
    });
    await TrackedClan.run({} as any, overviewInteraction as any, {} as any);
    const overviewDescription = getFirstEmbedDescription(overviewInteraction);
    expect(overviewDescription).toContain("**FWA**");
    expect(overviewDescription).toContain("**CWL**");
    expect(overviewDescription).toContain("**RAIDS**");
    expect(overviewInteraction.editReply.mock.calls[0]?.[0]?.components).toHaveLength(1);
    expect(overviewInteraction.editReply.mock.calls[0]?.[0]?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:summary:tracked-clan-itx-1:refresh",
    );
  });

  it("renders the default typed RAIDS minimal overview section with join emoji, upgrades, and persisted member counts", async () => {
    prismaMock.raidTrackedClan.findMany.mockResolvedValueOnce([
      {
        clanTag: "2RVGJYLC0",
        name: "Vanilla",
        upgrades: 3331,
        joinType: "open",
        createdAt: new Date("2026-04-15T00:00:00.000Z"),
        updatedAt: new Date("2026-04-15T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaClanMemberCurrent.groupBy.mockResolvedValueOnce([
      { clanTag: "#2RVGJYLC0", _count: { clanTag: 3 } },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "RAIDS" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const payload = interaction.editReply.mock.calls[0]?.[0] as any;
    const description = getFirstEmbedDescription(interaction);
    expect(payload?.embeds?.[0]?.toJSON?.().title).toBe("Tracked Clans (RAIDS) (1)");
    expect(description).toContain("**RAIDS**");
    expect(description).toContain("**RAIDS**\n- 🔓 [Vanilla | 3331](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2RVGJYLC0>) `2RVGJYLC0` | 3 👥");
    expect(description).toContain("| 3 👥");
    expect(payload?.components).toHaveLength(1);
    expect(payload?.components?.[0]?.toJSON?.().components?.[0]?.custom_id).toBe(
      "tracked-clan-list:raids-summary:tracked-clan-itx-1:refresh",
    );
  });

  it("persists guild-local leaderChannelId without overwriting shared legacy routing", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: "leader-channel-1",
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
      channels: {
        "leader-channel": {
          id: "leader-channel-1",
          isTextBased: () => true,
        },
      },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect((prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any).create.leaderChannelId).toBeNull();
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { guildId_clanTag: { guildId: "guild-1", clanTag: "#2QG2C08UP" } },
      create: expect.objectContaining({ guildId: "guild-1", clanTag: "#2QG2C08UP", leaderChannelId: "leader-channel-1" }),
    }));
    expect(getReplyContent(interaction)).toContain("leaderChannel: <#leader-channel-1>");
    expect(getReplyContent(interaction)).toContain("leadRole: not set");
  });

  describe("clan-rep role configuration", () => {
    const savedRow = (repRoleId: string | null) => ({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      clanRoleId: null,
      leadRoleId: null,
      repRoleId,
      clanBadge: null,
      shortName: null,
    });
    const safeRole = {
      id: "rep-role-1",
      guild: { id: "guild-1" },
      managed: false,
      editable: true,
      permissions: { has: () => false },
    };
    const cocService = () => ({
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    });
    const syncedResult = (over: Record<string, unknown> = {}) => ({
      clanTag: "#2QG2C08UP",
      roleId: "rep-role-1",
      status: "synced",
      added: [],
      removed: [],
      alreadyCorrect: 0,
      unlinkedRepTagCount: 0,
      absentUserIds: [],
      failedUserIds: [],
      removalsSkipped: false,
      expectedUserCount: 0,
      ...over,
    });

    beforeEach(() => {
      vi.stubEnv("GUILD_ID", "guild-1");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("persists clan-rep, reconciles the clan and reports sync", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      repRoleSyncMock.reconcileRepRoles.mockResolvedValueOnce([syncedResult({ added: ["u1"], expectedUserCount: 1 })]);
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert.mock.calls[0]?.[0]).not.toHaveProperty("update.repRoleId");
      expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
        create: expect.objectContaining({ repRoleId: "rep-role-1" }),
        update: expect.objectContaining({ repRoleId: "rep-role-1" }),
      }));
      expect(repRoleSyncMock.reconcileRepRoles).toHaveBeenCalledWith(expect.anything(), {
        clanTags: ["#2QG2C08UP"],
      });
      expect(repRoleSyncMock.snapshotRepRoleForRelease).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("repRole: <@&rep-role-1>");
      expect(getReplyContent(interaction)).toContain("rep role sync: +1 added");
    });

    it("preserves the stored rep role and does not sync when clan-rep and reps are omitted", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP", "lose-style": "TRADITIONAL" },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      const args = prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any;
      expect(args.update).not.toHaveProperty("repRoleId");
      expect(repRoleSyncMock.reconcileRepRoles).not.toHaveBeenCalled();
      expect(repRoleSyncMock.releaseRepRole).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("repRole: <@&rep-role-1>");
    });

    it("syncs the stored rep role when reps are replaced without changing the role", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP", reps: "#2RVGJYLC0" },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(repRoleSyncMock.reconcileRepRoles).toHaveBeenCalledTimes(1);
      expect(repRoleSyncMock.releaseRepRole).not.toHaveBeenCalled();
    });

    it("clears the role with clear-clan-rep and releases it from the PREVIOUS reps without deleting it", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("rep-role-1"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "rep-role-1", userIds: ["old-rep"] });
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow(null));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      repRoleSyncMock.releaseRepRole.mockResolvedValueOnce(
        syncedResult({ removed: ["old-rep"], failedUserIds: [] }),
      );
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        booleans: { "clear-clan-rep": true },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      const args = prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any;
      expect(args.update).not.toHaveProperty("repRoleId");
      expect((prismaMock.trackedClanGuildConfig.upsert.mock.calls[0]?.[0] as any).update.repRoleId).toBeNull();
      expect(repRoleSyncMock.releaseRepRole).toHaveBeenCalledWith(expect.anything(), {
        roleId: "rep-role-1",
        clanTag: "#2QG2C08UP",
        userIds: ["old-rep"],
      });
      expect(repRoleSyncMock.reconcileRepRoles).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("repRole: not set");
      expect(getReplyContent(interaction)).toContain("released <@&rep-role-1> from 1 former rep(s)");
    });

    it("captures previous role evidence BEFORE saving when role and reps are replaced together", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "old-role", userIds: ["former-rep"] });
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow("rep-role-1"));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      repRoleSyncMock.releaseRepRole.mockResolvedValueOnce(syncedResult({ roleId: "old-role", removed: ["former-rep"] }));
      repRoleSyncMock.reconcileRepRoles.mockResolvedValueOnce([syncedResult()]);
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP", reps: "#2RVGJYLC0" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      const snapshotOrder = repRoleSyncMock.snapshotRepRoleForRelease.mock.invocationCallOrder[0]!;
      const upsertOrder = prismaMock.trackedClan.upsert.mock.invocationCallOrder[0]!;
      const releaseOrder = repRoleSyncMock.releaseRepRole.mock.invocationCallOrder[0]!;
      const reconcileOrder = repRoleSyncMock.reconcileRepRoles.mock.invocationCallOrder[0]!;
      expect(snapshotOrder).toBeLessThan(upsertOrder);
      expect(upsertOrder).toBeLessThan(releaseOrder);
      expect(releaseOrder).toBeLessThan(reconcileOrder);
      expect(repRoleSyncMock.releaseRepRole).toHaveBeenCalledWith(expect.anything(), {
        roleId: "old-role",
        clanTag: "#2QG2C08UP",
        userIds: ["former-rep"],
      });
    });

    it("refuses to change the rep role (nothing saved) when previous membership evidence cannot be read", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockRejectedValueOnce(new Error("db down"));
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("nothing was saved");
    });

    it("reports failed old-role cleanup as requiring operator action", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "old-role", userIds: ["former-rep"] });
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow(null));
      prismaMock.currentWar.upsert.mockResolvedValue({});
      repRoleSyncMock.releaseRepRole.mockResolvedValueOnce(
        syncedResult({ roleId: "old-role", failedUserIds: ["former-rep"] }),
      );
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        booleans: { "clear-clan-rep": true },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(getReplyContent(interaction)).toContain("OPERATOR ACTION REQUIRED");
      expect(getReplyContent(interaction)).toContain("<@former-rep>");

      // Unexpected exceptions are also surfaced, never swallowed.
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "old-role", userIds: ["former-rep"] });
      prismaMock.trackedClan.upsert.mockResolvedValueOnce(savedRow(null));
      repRoleSyncMock.releaseRepRole.mockRejectedValueOnce(new Error("boom"));
      const second = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        booleans: { "clear-clan-rep": true },
      });
      await TrackedClan.run({} as any, second as any, cocService() as any);
      expect(getReplyContent(second)).toContain("release failed unexpectedly");
      expect(getReplyContent(second)).not.toContain("remove it manually");
    });

    it("rejects roles with privileged permissions before persisting", async () => {
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": { ...safeRole, permissions: { has: () => true } } },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("Cannot use <@&rep-role-1> as clan-rep");
    });

    it("rejects roles the bot cannot manage (hierarchy / Manage Roles)", async () => {
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": { ...safeRole, editable: false } },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("bot cannot manage");
    });

    it("rejects roles from another guild and roles already used elsewhere", async () => {
      const crossGuild = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": { ...safeRole, guild: { id: "other-guild" } } },
      });
      await TrackedClan.run({} as any, crossGuild as any, cocService() as any);
      expect(getReplyContent(crossGuild)).toContain("does not belong to this server");

      repRoleSyncMock.findRepRoleConflict.mockResolvedValueOnce("it is the lead role for #PYLQ0289");
      const conflict = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });
      await TrackedClan.run({} as any, conflict as any, cocService() as any);
      expect(getReplyContent(conflict)).toContain("lead role");
      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
    });

    it("rejects configure/clear of rep roles outside the configured server or when GUILD_ID is unset", async () => {
      for (const env of ["guild-other", ""]) {
        vi.stubEnv("GUILD_ID", env);
        for (const input of [
          { roles: { "clan-rep": { id: "rep-role-1" } }, guildRoles: { "rep-role-1": safeRole } },
          { booleans: { "clear-clan-rep": true } },
          { strings: { tag: "#2QG2C08UP", "lose-style": "TRADITIONAL" } },
          { strings: { tag: "#2QG2C08UP", reps: "#2RVGJYLC0" } },
        ]) {
          const interaction = createInteraction({
            subcommand: "configure",
            strings: { tag: "#2QG2C08UP" },
            ...input,
          } as any);
          await TrackedClan.run({} as any, interaction as any, cocService() as any);
          expect(getReplyContent(interaction)).toContain("configured server");
        }
      }
      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(prismaMock.trackedClanRep.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.trackedClanRep.createMany).not.toHaveBeenCalled();
      expect(repRoleSyncMock.releaseRepRole).not.toHaveBeenCalled();
    });

    it("blocks clan-role/lead-role from reusing another clan's rep role", async () => {
      repRoleSyncMock.findClanUsingRoleAsRepRole.mockResolvedValue("#PYLQ0289");
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "lead-role": { id: "rep-role-1" } },
      });
      await TrackedClan.run({} as any, interaction as any, cocService() as any);
      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("it is the rep role for #PYLQ0289");
    });

    it("reports a concurrent duplicate rep role (unique constraint) instead of failing", async () => {
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
      prismaMock.trackedClan.upsert.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });
      await TrackedClan.run({} as any, interaction as any, cocService() as any);
      expect(getReplyContent(interaction)).toContain("already the rep role of another clan");
      expect(repRoleSyncMock.reconcileRepRoles).not.toHaveBeenCalled();
    });

    it("reads previous evidence and saves inside one exclusive transition, and re-checks ownership there", async () => {
      const order: string[] = [];
      repRoleSyncMock.runRepRoleTransition.mockImplementation(async (work: () => Promise<unknown>) => {
        order.push("enter");
        const out = await work();
        order.push("exit");
        return out;
      });
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      repRoleSyncMock.snapshotRepRoleForRelease.mockImplementationOnce(async () => {
        order.push("snapshot");
        return { roleId: "old-role", userIds: ["former-rep"] };
      });
      prismaMock.trackedClan.upsert.mockImplementationOnce(async () => {
        order.push("save");
        return savedRow("rep-role-1");
      });
      prismaMock.currentWar.upsert.mockResolvedValue({});
      repRoleSyncMock.releaseRepRole.mockImplementationOnce(async () => {
        order.push("release");
        return syncedResult({ roleId: "old-role", removed: ["former-rep"] });
      });
      repRoleSyncMock.reconcileRepRoles.mockResolvedValueOnce([syncedResult()]);
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(order).toEqual(["enter", "snapshot", "save", "exit", "release"]);
    });

    it("rejects inside the transition when ownership changed after the early check (nothing saved)", async () => {
      repRoleSyncMock.findRepRoleConflict
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("it is the clan role for #PYLQ0289");
      prismaMock.trackedClan.findUnique.mockResolvedValueOnce(savedRow("old-role"));
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(repRoleSyncMock.snapshotRepRoleForRelease).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("clan role for #PYLQ0289");
    });

    it("captures evidence and deletes the clan inside one exclusive transition", async () => {
      const order: string[] = [];
      repRoleSyncMock.runRepRoleTransition.mockImplementation(async (work: () => Promise<unknown>) => {
        order.push("enter");
        const out = await work();
        order.push("exit");
        return out;
      });
      repRoleSyncMock.snapshotRepRoleForRelease.mockImplementationOnce(async () => {
        order.push("snapshot");
        return { roleId: "rep-role-1", userIds: ["u1"] };
      });
      prismaMock.trackedClan.deleteMany.mockImplementationOnce(async () => {
        order.push("delete");
        return { count: 1 };
      });
      repRoleSyncMock.releaseRepRole.mockImplementationOnce(async () => {
        order.push("release");
        return syncedResult({ removed: ["u1"] });
      });
      const interaction = createInteraction({ subcommand: "remove", strings: { tag: "#2QG2C08UP", type: "FWA" } });
      await TrackedClan.run({} as any, interaction as any, {} as any);
      expect(order).toEqual(["enter", "snapshot", "delete", "exit", "release"]);
    });

    it("rejects clan-rep combined with clear-clan-rep", async () => {
      const interaction = createInteraction({
        subcommand: "configure",
        strings: { tag: "#2QG2C08UP" },
        roles: { "clan-rep": { id: "rep-role-1" } },
        booleans: { "clear-clan-rep": true },
        guildRoles: { "rep-role-1": safeRole },
      });

      await TrackedClan.run({} as any, interaction as any, cocService() as any);

      expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
      expect(getReplyContent(interaction)).toContain("not both");
    });

    it("releases the rep role (without deleting it) from the former reps when the FWA clan is removed", async () => {
      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "rep-role-1", userIds: ["u1"] });
      prismaMock.trackedClan.deleteMany.mockResolvedValue({ count: 1 });
      repRoleSyncMock.releaseRepRole.mockResolvedValueOnce(syncedResult({ removed: ["u1"] }));
      const interaction = createInteraction({
        subcommand: "remove",
        strings: { tag: "#2QG2C08UP", type: "FWA" },
      });

      await TrackedClan.run({} as any, interaction as any, {} as any);

      expect(repRoleSyncMock.releaseRepRole).toHaveBeenCalledWith(expect.anything(), {
        clanTag: "#2QG2C08UP",
        roleId: "rep-role-1",
        userIds: ["u1"],
      });
      expect(getReplyContent(interaction)).toContain("released <@&rep-role-1> from 1 former rep(s)");
    });

    it("refuses clan removal when rep role evidence cannot be read, and reports failed release honestly", async () => {
      repRoleSyncMock.snapshotRepRoleForRelease.mockRejectedValueOnce(new Error("db down"));
      const refused = createInteraction({ subcommand: "remove", strings: { tag: "#2QG2C08UP", type: "FWA" } });
      await TrackedClan.run({} as any, refused as any, {} as any);
      expect(prismaMock.trackedClan.deleteMany).not.toHaveBeenCalled();
      expect(getReplyContent(refused)).toContain("was not removed");

      repRoleSyncMock.snapshotRepRoleForRelease.mockResolvedValueOnce({ roleId: "rep-role-1", userIds: ["u1"] });
      prismaMock.trackedClan.deleteMany.mockResolvedValue({ count: 1 });
      repRoleSyncMock.releaseRepRole.mockResolvedValueOnce(syncedResult({ failedUserIds: ["u1"] }));
      const failed = createInteraction({ subcommand: "remove", strings: { tag: "#2QG2C08UP", type: "FWA" } });
      await TrackedClan.run({} as any, failed as any, {} as any);
      expect(getReplyContent(failed)).toContain("Removed tracked clan #2QG2C08UP from FWA registry.");
      expect(getReplyContent(failed)).toContain("OPERATOR ACTION REQUIRED");
    });
  });

  it("persists chatChannelId when /clan configure receives chat-channel", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      chatChannelId: "chat-channel-1",
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
      channels: {
        "chat-channel": {
          id: "chat-channel-1",
          isTextBased: () => true,
        },
      },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect((prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any).create.chatChannelId).toBeNull();
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ chatChannelId: "chat-channel-1" }),
      update: expect.objectContaining({ chatChannelId: "chat-channel-1" }),
    }));
    expect(getReplyContent(interaction)).toContain("chatChannel: <#chat-channel-1>");
  });

  it("never overwrites existing war state from /clan configure when the war lookup fails", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({ tag: "#2QG2C08UP" });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
    });
    prismaMock.currentWar.createMany.mockResolvedValue({ count: 0 });
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockRejectedValue(new Error("unavailable")),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.currentWar.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.currentWar.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(prismaMock.currentWar.upsert).not.toHaveBeenCalled();
  });

  it("preserves an existing chatChannelId when /clan configure omits chat-channel", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      chatChannelId: "chat-channel-1",
    });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      chatChannelId: "chat-channel-1",
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const update = (prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any)?.update ?? {};
    expect(Object.prototype.hasOwnProperty.call(update, "chatChannelId")).toBe(false);
    expect(getReplyContent(interaction)).toContain("chatChannel: <#chat-channel-1>");
  });

  it("does not copy legacy Discord routing into an unverified second guild", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      logChannelId: "legacy-private-log",
      leaderChannelId: "legacy-private-leader",
      clanBadge: "legacy-badge",
      shortName: "RD",
    });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({ tag: "#2QG2C08UP", name: "Alpha Clan" });
    const interaction = createInteraction({
      subcommand: "configure",
      guildId: "guild-b",
      strings: { tag: "#2QG2C08UP" },
    });

    await TrackedClan.run({} as any, interaction as any, {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    } as any);

    const create = (prismaMock.trackedClanGuildConfig.upsert.mock.calls[0]?.[0] as any).create;
    expect(create.guildId).toBe("guild-b");
    expect(create.logChannelId).toBeNull();
    expect(create.leaderChannelId).toBeNull();
    expect(create.clanBadge).toBeNull();
    expect(create.shortName).toBeNull();
  });

  it("rejects a non-text chat-channel before changing clan config", async () => {
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
      channels: {
        "chat-channel": {
          id: "voice-channel-1",
          isTextBased: () => false,
        },
      },
    });

    await TrackedClan.run({} as any, interaction as any, { getClan: vi.fn() } as any);

    expect(getReplyContent(interaction)).toBe("Chat channel must be a text-based channel.");
    expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
  });

  it("renders one tracked FWA clan's complete persisted configuration for /clan list tag", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: "Alpha Clan",
        loseStyle: "TRADITIONAL",
        mailChannelId: "mail-channel-1",
        logChannelId: "log-channel-1",
        leaderChannelId: "leader-channel-1",
        chatChannelId: "chat-channel-1",
        clanRoleId: "clan-role-1",
        leadRoleId: "lead-role-1",
        clanBadge: "🏰",
        shortName: "AC",
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.trackedClanRep.findMany.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", playerTag: "#PYLQ0289" },
    ]);
    const interaction = createInteraction({
      subcommand: "list",
      strings: { tag: "2QG2C08UP" },
    });
    const cocService = {
      getClan: vi.fn(),
      getCurrentWar: vi.fn(),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("shortName: AC");
    expect(description).toContain("lose-style: TRADITIONAL");
    expect(description).toContain("mailChannel: <#mail-channel-1>");
    expect(description).toContain("logChannel: <#log-channel-1>");
    expect(description).toContain("leaderChannel: <#leader-channel-1>");
    expect(description).toContain("chatChannel: <#chat-channel-1>");
    expect(description).toContain("clanRole: <@&clan-role-1>");
    expect(description).toContain("leadRole: <@&lead-role-1>");
    expect(description).toContain("clanBadge: 🏰");
    expect(description).toContain("reps: `#PYLQ0289`");
    expect(cocService.getClan).not.toHaveBeenCalled();
    expect(cocService.getCurrentWar).not.toHaveBeenCalled();
    expect(prismaMock.trackedClan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tag: "#2QG2C08UP" } }),
    );
  });

  it("rejects incompatible /clan list tag options clearly", async () => {
    const interaction = createInteraction({
      subcommand: "list",
      strings: { tag: "#2QG2C08UP", type: "FWA" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toBe("`tag` cannot be combined with `type` or `display`.");
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
  });

  it("returns a clear response for an untracked /clan list tag", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([]);
    const interaction = createInteraction({
      subcommand: "list",
      strings: { tag: "#2QG2C08UP" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toBe("Tracked clan not found: #2QG2C08UP.");
  });

  it("persists rep player tags when /clan configure receives reps", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.trackedClanRep.findMany.mockResolvedValueOnce([]);
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP", reps: "[#2RVGJYLC0,#PYLQ0289]" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.trackedClanRep.deleteMany).toHaveBeenCalledWith({
      where: { clanTag: "#2QG2C08UP" },
    });
    expect(prismaMock.trackedClanRep.createMany).toHaveBeenCalledWith({
      data: [
        { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
        { clanTag: "#2QG2C08UP", playerTag: "#PYLQ0289" },
      ],
    });
    expect(getReplyContent(interaction)).toContain("reps: #2RVGJYLC0, #PYLQ0289");
  });

  it("preserves existing rep player tags when /clan configure omits reps", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
    });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.trackedClanRep.findMany.mockResolvedValueOnce([
      { clanTag: "#2QG2C08UP", playerTag: "#2RVGJYLC0" },
      { clanTag: "#2QG2C08UP", playerTag: "#PYLQ0289" },
    ]);
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.trackedClanRep.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedClanRep.createMany).not.toHaveBeenCalled();
    expect(getReplyContent(interaction)).toContain("reps: #2RVGJYLC0, #PYLQ0289");
  });

  it("clears rep player tags when /clan configure receives reps:[]", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
    });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      clanRoleId: null,
      leadRoleId: null,
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP", reps: "[]" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect(prismaMock.trackedClanRep.deleteMany).toHaveBeenCalledWith({
      where: { clanTag: "#2QG2C08UP" },
    });
    expect(prismaMock.trackedClanRep.createMany).not.toHaveBeenCalled();
    expect(getReplyContent(interaction)).toContain("reps: not set");
  });

  it("rejects invalid rep tags before changing clan config", async () => {
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP", reps: "BADTAG" },
    });

    await TrackedClan.run({} as any, interaction as any, { getClan: vi.fn() } as any);

    expect(getReplyContent(interaction)).toContain("Invalid rep player tags");
    expect(prismaMock.trackedClan.upsert).not.toHaveBeenCalled();
    expect(prismaMock.trackedClanRep.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedClanRep.createMany).not.toHaveBeenCalled();
  });

  it("persists leadRoleId when /clan configure receives lead-role", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce(null);
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: null,
      clanRoleId: null,
      leadRoleId: "lead-role-1",
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
      roles: {
        "lead-role": {
          id: "lead-role-1",
        },
      },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    expect((prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any).create.leadRoleId).toBeNull();
    expect(prismaMock.trackedClanGuildConfig.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ leadRoleId: "lead-role-1" }),
      update: expect.objectContaining({ leadRoleId: "lead-role-1" }),
    }));
    expect(getReplyContent(interaction)).toContain("leadRole: <@&lead-role-1>");
  });

  it("keeps an existing leaderChannelId when /clan configure omits leader-channel", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      leaderChannelId: "leader-channel-1",
      leadRoleId: "lead-role-1",
    });
    prismaMock.trackedClan.upsert.mockResolvedValueOnce({
      tag: "#2QG2C08UP",
      name: "Alpha Clan",
      loseStyle: "TRIPLE_TOP_30",
      mailChannelId: null,
      logChannelId: null,
      leaderChannelId: "leader-channel-1",
      clanRoleId: null,
      leadRoleId: "lead-role-1",
      clanBadge: null,
      shortName: null,
    });
    prismaMock.currentWar.upsert.mockResolvedValue({});
    const interaction = createInteraction({
      subcommand: "configure",
      strings: { tag: "#2QG2C08UP" },
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ name: "Alpha Clan" }),
      getCurrentWar: vi.fn().mockResolvedValue(null),
    };

    await TrackedClan.run({} as any, interaction as any, cocService as any);

    const update = (prismaMock.trackedClan.upsert.mock.calls[0]?.[0] as any)?.update ?? {};
    expect(Object.prototype.hasOwnProperty.call(update, "leaderChannelId")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(update, "leadRoleId")).toBe(false);
    expect(getReplyContent(interaction)).toContain("leaderChannel: <#leader-channel-1>");
    expect(getReplyContent(interaction)).toContain("leadRole: <@&lead-role-1>");
  });

  it("falls back to the clan tag when a tracked FWA name is missing", async () => {
    prismaMock.trackedClan.findMany.mockResolvedValueOnce([
      {
        tag: "#2QG2C08UP",
        name: null,
        loseStyle: "TRADITIONAL",
        mailChannelId: null,
        logChannelId: null,
        clanRoleId: null,
        clanBadge: null,
        shortName: null,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);

    const interaction = createInteraction({
      subcommand: "list",
      strings: { type: "FWA", display: "detailed" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain(
      "**[#2QG2C08UP](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>)**",
    );
    expect(description).not.toContain("undefined");
    expect(description).not.toContain("null");
  });

  it("removes a RAIDS clan when explicit type:RAIDS is provided", async () => {
    prismaMock.raidTrackedClan.deleteMany.mockResolvedValue({ count: 1 });
    const interaction = createInteraction({
      subcommand: "remove",
      strings: { tag: "#2RVGJYLC0", type: "RAIDS" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(prismaMock.raidTrackedClan.deleteMany).toHaveBeenCalledWith({
      where: { clanTag: "2RVGJYLC0" },
    });
    expect(getReplyContent(interaction)).toContain(
      "Removed tracked clan #2RVGJYLC0 from RAIDS registry.",
    );
  });

  it("blocks ambiguous remove when tag exists in both FWA and CWL registries", async () => {
    prismaMock.trackedClan.findUnique.mockResolvedValue({ tag: "#PYLQ0289" });
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({ id: 99 });
    const interaction = createInteraction({
      subcommand: "remove",
      strings: { tag: "PYLQ0289" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toContain("Ambiguous remove for #PYLQ0289");
    expect(prismaMock.trackedClan.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.deleteMany).not.toHaveBeenCalled();
  });

  it("removes from CWL registry when explicit type:CWL is provided", async () => {
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({ id: 99 } as any);
    prismaMock.cwlTrackedClan.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.cwlPlayerClanSeason.deleteMany.mockResolvedValue({ count: 2 });
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 1 });
    const interaction = createInteraction({
      subcommand: "remove",
      strings: { tag: "#PYLQ0289", type: "CWL" },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(prismaMock.cwlTrackedClan.findFirst).toHaveBeenCalledWith({
      where: { season: "2026-03", tag: "#PYLQ0289" },
      select: { id: true },
    });
    expect(prismaMock.cwlTrackedClan.deleteMany).toHaveBeenCalledWith({
      where: { season: "2026-03", tag: "#PYLQ0289" },
    });
    expect(prismaMock.cwlPlayerClanSeason.deleteMany).toHaveBeenCalledWith({
      where: { season: "2026-03", cwlClanTag: "#PYLQ0289" },
    });
    expect(prismaMock.cwlRotationPlan.updateMany).toHaveBeenCalledWith({
      where: {
        season: "2026-03",
        isActive: true,
        OR: [{ clanTag: "#PYLQ0289", eventInstanceId: "mock-cwl-event-1" }],
      },
      data: {
        isActive: false,
      },
    });
    expect(prismaMock.currentWar.deleteMany).not.toHaveBeenCalled();
    expect(getReplyContent(interaction)).toContain(
      "Removed tracked clan #PYLQ0289 from CWL registry for season 2026-03.",
    );
  });

  it("removes from FWA registry and clears current-war rows when type:FWA is provided", async () => {
    prismaMock.trackedClan.deleteMany.mockResolvedValue({ count: 1 });
    const interaction = createInteraction({
      subcommand: "remove",
      strings: { tag: "PYLQ0289", type: "FWA" },
      guildId: "guild-99",
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(prismaMock.trackedClan.deleteMany).toHaveBeenCalledWith({
      where: { tag: "#PYLQ0289" },
    });
    expect(prismaMock.currentWar.deleteMany).toHaveBeenCalledWith({
      where: {
        guildId: "guild-99",
        clanTag: "#PYLQ0289",
      },
    });
    expect(getReplyContent(interaction)).toContain(
      "Removed tracked clan #PYLQ0289 from FWA registry.",
    );
  });

  it("uses the shared tracked-clan autocomplete service for clan suggestions", async () => {
    trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices.mockResolvedValueOnce([
      { name: "Alpha Clan (#2QG2C08UP)", value: "#2QG2C08UP" },
    ]);
    const interaction: any = {
      guildId: "guild-1",
      user: { id: "user-1" },
      options: {
        getSubcommandGroup: vi.fn().mockReturnValue("rep"),
        getSubcommand: vi.fn().mockReturnValue("add"),
        getFocused: vi.fn().mockReturnValue({
          name: "clan",
          value: "alpha",
        }),
      },
      respond: vi.fn().mockResolvedValue(undefined),
    };

    await TrackedClan.autocomplete(interaction);

    expect(
      trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices,
    ).toHaveBeenCalledWith({
      focusedText: "alpha",
      limit: 25,
    });
    expect(interaction.respond).toHaveBeenCalledWith([
      { name: "Alpha Clan (#2QG2C08UP)", value: "#2QG2C08UP" },
    ]);
  });

  it("uses the shared tracked-clan autocomplete service for /clan list tag", async () => {
    trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices.mockResolvedValueOnce([
      { name: "Alpha Clan (#2QG2C08UP)", value: "#2QG2C08UP" },
    ]);
    const interaction: any = {
      guildId: "guild-1",
      user: { id: "user-1" },
      options: {
        getSubcommandGroup: vi.fn().mockReturnValue(null),
        getSubcommand: vi.fn().mockReturnValue("list"),
        getFocused: vi.fn().mockReturnValue({
          name: "tag",
          value: "alpha",
        }),
      },
      respond: vi.fn().mockResolvedValue(undefined),
    };

    await TrackedClan.autocomplete(interaction);

    expect(trackedClanAutocompleteServiceMock.getTrackedClanAutocompleteChoices).toHaveBeenCalledWith({
      focusedText: "alpha",
      limit: 25,
    });
    expect(interaction.respond).toHaveBeenCalledWith([
      { name: "Alpha Clan (#2QG2C08UP)", value: "#2QG2C08UP" },
    ]);
  });

  it("sets a rep timezone with alias normalization and shows the local time preview", async () => {
    trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId.mockResolvedValueOnce(true);
    trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone.mockResolvedValueOnce({
      discordUserId: "111111111111111111",
      timeZone: "America/Los_Angeles",
      updatedByDiscordUserId: "user-1",
      updatedAt: new Date("2026-03-26T00:00:00.000Z"),
    });

    const interaction = createInteraction({
      subcommand: "timezone",
      subcommandGroup: "rep",
      strings: {
        user: "111111111111111111",
        timezone: "PST",
      },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId).toHaveBeenCalledWith(
      "111111111111111111",
    );
    expect(trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone).toHaveBeenCalledWith(
      prismaMock as any,
      {
        discordUserId: "111111111111111111",
        timeZone: "America/Los_Angeles",
        updatedByDiscordUserId: "user-1",
      },
    );
    expect(getReplyContent(interaction)).toContain("Set timezone for <@111111111111111111> to America/Los_Angeles.");
    expect(getReplyContent(interaction)).toContain("Current local time:");
    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
  });

  it("rejects representative eligibility writes from a non-owner guild", async () => {
    for (const subcommand of ["add", "remove"]) {
      const interaction = createInteraction({
        subcommand,
        subcommandGroup: "rep",
        guildId: "guild-other",
        strings: { clan: "#2QG2C08UP", player: "#2RVGJYLC0" },
      });

      await TrackedClan.run({} as any, interaction as any, {} as any);

      expect(getReplyContent(interaction)).toContain("alliance owner");
    }
    expect(prismaMock.trackedClan.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.trackedClanRep.createMany).not.toHaveBeenCalled();
    expect(prismaMock.trackedClanRep.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects invalid rep timezone aliases and leaves persistence untouched", async () => {
    trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId.mockResolvedValueOnce(true);
    const interaction = createInteraction({
      subcommand: "timezone",
      subcommandGroup: "rep",
      strings: {
        user: "111111111111111111",
        timezone: "NotATimeZone",
      },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toContain("Invalid timezone. Use a valid IANA timezone");
    expect(trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone).not.toHaveBeenCalled();
  });

  it("rejects timezone writes for players who are not configured reps", async () => {
    trackedClanRepServiceMock.hasTrackedClanRepAssignmentForDiscordUserId.mockResolvedValueOnce(false);
    const interaction = createInteraction({
      subcommand: "timezone",
      subcommandGroup: "rep",
      strings: {
        user: "111111111111111111",
        timezone: "PST",
      },
    });

    await TrackedClan.run({} as any, interaction as any, {} as any);

    expect(getReplyContent(interaction)).toContain(
      "<@111111111111111111> is not currently linked to any configured tracked clan rep account.",
    );
    expect(trackedClanRepServiceMock.upsertTrackedClanRepUserTimezone).not.toHaveBeenCalled();
  });

  it("groups tracked rep local times by Discord user with compact account rows", async () => {
    trackedClanRepServiceMock.listTrackedClanRepTimeRowsForClanTags.mockResolvedValueOnce([
      {
        clanTag: "#2QG2C08UP",
        clanName: "Alpha Clan",
        clanBadge: ":alpha:",
        trackedClanSortOrder: 0,
        repRows: [
          {
            playerTag: "#PYLQ0289",
            timeZone: "America/Los_Angeles",
            updatedByDiscordUserId: "user-1",
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
          {
            playerTag: "#PYLQ0290",
            timeZone: "America/Los_Angeles",
            updatedByDiscordUserId: "user-1",
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
        ],
      },
      {
        clanTag: "#2RVGJYLC0",
        clanName: "Beta Clan",
        clanBadge: ":beta:",
        trackedClanSortOrder: 1,
        repRows: [
          {
            playerTag: "#QGRJ2222",
            timeZone: "America/Chicago",
            updatedByDiscordUserId: null,
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
          {
            playerTag: "#Q8U8U8U8",
            timeZone: "America/New_York",
            updatedByDiscordUserId: null,
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
        ],
      },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", playerName: "Linked Alpha", discordUserId: "111111111111111111" },
      { playerTag: "#PYLQ0290", playerName: "Linked Beta", discordUserId: "111111111111111111" },
      { playerTag: "#QGRJ2222", playerName: null, discordUserId: null },
      { playerTag: "#Q8U8U8U8", playerName: null, discordUserId: null },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", playerName: null, townHall: 16 },
      { playerTag: "#PYLQ0290", playerName: null, townHall: 15 },
      { playerTag: "#QGRJ2222", playerName: "Unlinked One", townHall: 15 },
      { playerTag: "#Q8U8U8U8", playerName: "Unlinked Two", townHall: 14 },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([]);
    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;

    const interaction = createInteraction({
      subcommand: "time",
      subcommandGroup: "rep",
    });

    await TrackedClan.run(client, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description.match(/<@111111111111111111> \|/g)?.length ?? 0).toBe(1);
    expect(description.match(/Unlinked One \|/g)?.length ?? 0).toBe(1);
    expect(description.match(/Unlinked Two \|/g)?.length ?? 0).toBe(1);
    expect(description).toContain(":alpha: TH16");
    expect(description).toContain(":alpha: TH15");
    expect(description).toContain(":beta: TH15");
    expect(description).toContain(":beta: TH14");
    expect(description).toContain("Linked Alpha");
    expect(description).toContain("Linked Beta");
    expect(description).not.toContain("#2QG2C08UP");
    expect(description).not.toContain("#2RVGJYLC0");
    expect(description).not.toContain("#PYLQ0289");
    expect(description).not.toContain("#PYLQ0290");
    expect(description).not.toContain("#QGRJ2222");
    expect(description).not.toContain("#Q8U8U8U8");
    expect(description).not.toContain("timezone not set");
    expect(description).not.toContain("Unlinked reps");
    expect(description).not.toContain(":crown:");
  });

  it("scopes grouped tracked rep time output to one clan when clan is provided", async () => {
    trackedClanRepServiceMock.listTrackedClanRepTimeRowsForClanTags.mockResolvedValueOnce([
      {
        clanTag: "#2QG2C08UP",
        clanName: "Alpha Clan",
        clanBadge: ":alpha:",
        trackedClanSortOrder: 0,
        repRows: [
          {
            playerTag: "#PYLQ0289",
            timeZone: "America/Los_Angeles",
            updatedByDiscordUserId: "user-1",
            updatedAt: new Date("2026-03-26T00:00:00.000Z"),
          },
        ],
      },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", playerName: "Linked Alpha", discordUserId: "111111111111111111" },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", playerName: null, townHall: 16 },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([]);
    const client = { application: { fetch: vi.fn().mockResolvedValue(undefined) } } as any;

    const interaction = createInteraction({
      subcommand: "time",
      subcommandGroup: "rep",
      strings: { clan: "#2QG2C08UP" },
    });

    await TrackedClan.run(client, interaction as any, {} as any);

    expect(trackedClanRepServiceMock.listTrackedClanRepTimeRowsForClanTags).toHaveBeenCalledWith([
      "#2QG2C08UP",
    ]);
    const description = getFirstEmbedDescription(interaction);
    expect(description).toContain("<@111111111111111111> |");
    expect(description).toContain(":alpha: TH16");
    expect(description).not.toContain(":beta:");
    expect(description).not.toContain("#2QG2C08UP");
  });

  it("renders leaders for all registries from current roster roles and grouped links without notifying", async () => {
    const now = new Date("2026-03-26T00:00:00.000Z");
    prismaMock.trackedClan.findMany.mockImplementation(async (args: any) =>
      args?.where?.tag?.in
        ? [{ tag: "#2QG2C08UP", name: "Configured FWA", clanBadge: ":fwa:" }]
        : [{ tag: "#2QG2C08UP", name: "FWA Alpha", clanBadge: ":fwa:" }],
    );
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { season: "2026-03", tag: "#PYLQ0289", name: "CWL Alpha", leagueLabel: "Crystal League II", createdAt: now },
    ]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([
      { clanTag: "2RVGJYLC0", name: "Raid Alpha", createdAt: now },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      { clanTag: "#2QG2C08UP", playerTag: "#2QG2C08UPP", playerName: "Lead*One", role: "leader", sourceSyncedAt: now },
      { clanTag: "#2QG2C08UP", playerTag: "#2QG2C08UPY", playerName: "CoTwo", role: "co-leader", sourceSyncedAt: now },
      { clanTag: "#PYLQ0289", playerTag: "#PYLQ0289P", playerName: "Unlinked Co", role: "coLeader", sourceSyncedAt: now },
      { clanTag: "2RVGJYLC0", playerTag: "#2RVGJYLC0P", playerName: "Member", role: "member", sourceSyncedAt: now },
    ]);
    prismaMock.fwaFeedSyncState.findMany.mockResolvedValue([
      { scopeKey: "#2QG2C08UP", lastAttemptAt: now, lastSuccessAt: now, lastStatus: "NOOP", lastErrorSummary: null },
      { scopeKey: "#PYLQ0289", lastAttemptAt: now, lastSuccessAt: now, lastStatus: "SUCCESS", lastErrorSummary: null },
      { scopeKey: "#2RVGJYLC0", lastAttemptAt: now, lastSuccessAt: now, lastStatus: "NOOP", lastErrorSummary: null },
    ]);
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#2QG2C08UPP", discordUserId: "111111111111111111" },
      { playerTag: "#2QG2C08UPY", discordUserId: "111111111111111111" },
      { playerTag: "#PYLQ0289P", discordUserId: "not-a-discord-id" },
    ]);

    const interaction = createInteraction({ subcommand: "list", strings: { display: "leaders" } });
    await TrackedClan.run({} as any, interaction as any, {} as any);

    const description = getFirstEmbedDescription(interaction);
    expect(description.indexOf("**FWA**")).toBeLessThan(description.indexOf("**CWL**"));
    expect(description.indexOf("**CWL**")).toBeLessThan(description.indexOf("**RAIDS**"));
    expect(description.match(/\*\*(FWA|CWL|RAIDS)\*\*/g)).toHaveLength(3);
    expect(description.match(/Status:/g)).toHaveLength(3);
    expect(description).toContain(":fwa: [FWA Alpha]");
    expect(description).toContain("**FWA**\nStatus: CURRENT");
    expect(description).toContain("<@111111111111111111> — 👑 Lead\\*One");
    expect(description).toContain("; CoTwo");
    expect(description).toContain("Unlinked Co");
    expect(description).not.toContain("👑 Leader:");
    expect(description).not.toContain("Co-leader:");
    expect(description).not.toContain("Co-leaders:");
    expect(description).not.toContain("<@not-a-discord-id>");
    expect(description).toContain("No current leader/co-leader accounts found.");
    expect(description).not.toContain("Leadership:");
    expect(description).not.toContain("Elder");
    expect(interaction.editReply.mock.calls[0]?.[0]?.allowedMentions).toEqual({ users: [], roles: [] });
    expect(interaction.editReply.mock.calls[0]?.[0]?.components?.[0]?.toJSON?.().components?.[0]?.label).toBe(
      "Refresh Leaders",
    );
  });

  it("consolidates registry headers and marks mixed freshness clans", () => {
    const current = new Date("2026-03-26T00:00:00.000Z");
    const stale = new Date("2026-03-25T00:00:00.000Z");
    const makeClan = (registry: "FWA" | "CWL" | "RAIDS", clanTag: string, name: string, freshness: "CURRENT" | "STALE" | "UNAVAILABLE", observedAt: Date | null) => ({
      registry,
      clanTag,
      name,
      clanBadge: null,
      registryIcon: registry === "FWA" ? "🛡️" : registry === "CWL" ? "⚔️" : "🏰",
      leagueLabel: null,
      freshness,
      observedAt,
      lastError: null,
      leaderGroups: [],
    });
    const view = {
      season: "2026-03",
      totalClanCount: 6,
      displayedClanTags: [],
      sections: [
        {
          registry: "FWA" as const,
          clans: [
            makeClan("FWA", "#2QG2C08UP", "FWA One", "CURRENT", current),
            makeClan("FWA", "#2QG2C08UQ", "FWA Two", "CURRENT", stale),
          ],
        },
        {
          registry: "CWL" as const,
          clans: [
            makeClan("CWL", "#PYLQ0289", "CWL Current", "CURRENT", current),
            makeClan("CWL", "#PYLQ0290", "CWL Stale", "STALE", stale),
            makeClan("CWL", "#QGRJ2222", "CWL Unavailable", "UNAVAILABLE", null),
          ],
        },
        {
          registry: "RAIDS" as const,
          clans: [makeClan("RAIDS", "#2RVGJYLC0", "Raids Current", "CURRENT", current)],
        },
      ],
    };

    const pages = buildTrackedClanLeadersPages(view);
    const description = pages.join("\n\n");
    expect(description.match(/\*\*FWA\*\*/g)).toHaveLength(1);
    expect(description.match(/\*\*CWL\*\*/g)).toHaveLength(1);
    expect(description.match(/\*\*RAIDS\*\*/g)).toHaveLength(1);
    expect(description).toContain("**FWA**\nStatus: CURRENT — oldest update");
    expect(description).toContain("**CWL**\nStatus: MIXED — CURRENT 1, STALE 1, UNAVAILABLE 1");
    expect(description).toContain("⚠️ ⚔️ [CWL Stale]");
    expect(description).toContain("⚠️ ⚔️ [CWL Unavailable]");
    expect(description).not.toContain("⚠️ ⚔️ [CWL Current]");
    expect(description.match(/Status:/g)).toHaveLength(3);
    expect(description).not.toContain("Leadership:");
  });

  it("paginates leaders without dropping clans or accounts", () => {
    const view = {
      season: "2026-03",
      totalClanCount: 1,
      displayedClanTags: ["#2QG2C08UP"],
      sections: [
        {
          registry: "FWA" as const,
          clans: [
            {
              registry: "FWA" as const,
              clanTag: "#2QG2C08UP",
              name: "Pagination Clan",
              clanBadge: null,
              registryIcon: "🛡️",
              leagueLabel: null,
              freshness: "CURRENT" as const,
              observedAt: new Date("2026-03-26T00:00:00.000Z"),
              lastError: null,
              leaderGroups: Array.from({ length: 180 }, (_, index) => ({
                discordUserId: null,
                hasLeader: true,
                accounts: [
                  {
                    playerTag: `#PYLQ${String(index).padStart(4, "0")}`,
                    playerName: `Leader${index}`,
                    role: "leader" as const,
                    discordUserId: null,
                  },
                ],
              })),
            },
          ],
        },
      ],
    };

    const pages = buildTrackedClanLeadersPages(view);
    const combined = pages.join("\n");
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => page.length <= 3900)).toBe(true);
    expect(pages.every((page) => page.startsWith("**FWA**\nStatus: CURRENT"))).toBe(true);
    for (let index = 0; index < 180; index += 1) {
      expect(combined).toContain(`Leader${index}`);
    }
  });

});

