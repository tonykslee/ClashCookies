import { AutoRoleRuleType, AutoRoleRunTrigger } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoRoleRefreshService } from "../src/services/AutoRoleRefreshService";
import { autoRoleService } from "../src/services/AutoRoleService";
import { getCoCQueueContext } from "../src/services/CoCQueueContext";
import { playerCurrentService } from "../src/services/PlayerCurrentService";

const prismaMock = vi.hoisted(() => ({
  autoRoleSyncRun: {
    create: vi.fn(),
    update: vi.fn(),
  },
  duskRewardGrant: {
    findMany: vi.fn(async () => []),
  },
  autoRoleMemberState: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
  },
  cwlEventClan: {
    findMany: vi.fn(),
  },
  cwlRoundMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    findMany: vi.fn(),
  },
  autoRolePendingRemoval: {
    findMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

function buildMockCurrentCwlEventClanRows(tags: string[]) {
  const observedAt = new Date("2026-04-15T00:00:00.000Z");
  return tags.map((tag, index) => ({
    clanTag: tag,
    eventInstance: {
      id: `mock-cwl-event-${index + 1}`,
      season: "2026-04",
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

const cwlRegistryMock = vi.hoisted(() => ({
  resolveCurrentCwlSeasonKey: vi.fn(),
}));

const pollingModeMock = vi.hoisted(() => ({
  isMirrorPollingMode: vi.fn(),
}));

const dozzleLogMock = vi.hoisted(() => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
}));

const writeMemberStatesMock = vi.hoisted(() => vi.fn());

vi.mock("../src/services/AutoRoleMemberStatePersistence", () => ({
  AUTOROLE_MEMBER_STATE_BATCH_SIZE: 200,
  writeAutoRoleMemberStates: writeMemberStatesMock,
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/CwlRegistryService", () => cwlRegistryMock);

vi.mock("../src/services/PollingModeService", () => pollingModeMock);

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: dozzleLogMock,
}));

type GuildMemberLike = {
  id: string;
  user: { id: string; bot?: boolean };
  displayName: string;
  nickname: string | null;
  roles: {
    cache: {
      keys(): IterableIterator<string>;
      has(roleId: string): boolean;
    };
    add: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  };
  setNickname: ReturnType<typeof vi.fn>;
  __roleIds: string[];
};

function makeMember(id: string, roleIds: string[] = [], bot = false): GuildMemberLike {
  const roleState = [...roleIds];
  const add = vi.fn(async (roleId: string) => {
    if (!roleState.includes(roleId)) {
      roleState.push(roleId);
    }
  });
  const remove = vi.fn(async (roleId: string) => {
    const index = roleState.indexOf(roleId);
    if (index >= 0) {
      roleState.splice(index, 1);
    }
  });
  const setNickname = vi.fn(async () => undefined);
  return {
    id,
    user: { id, bot },
    displayName: `Member ${id}`,
    nickname: null,
    roles: {
      cache: {
        keys: () => roleState.values(),
        has: (roleId: string) => roleState.includes(roleId),
      },
      add,
      remove,
    },
    setNickname,
    __roleIds: roleState,
  };
}

function makeGuild(members: Map<string, GuildMemberLike>, roleIds: string[] = [], memberCount: number = members.size) {
  const guildRoleIds = new Set(roleIds);
  return {
    memberCount,
    roles: {
      cache: {
        has: (roleId: string) => guildRoleIds.has(roleId),
      },
    },
    members: {
      cache: members,
      fetch: vi.fn(async (discordUserId?: string) => {
        if (typeof discordUserId === "string") {
          return members.get(discordUserId);
        }
        return members;
      }),
    },
  } as any;
}

function makeRoleRefreshGuild(input: {
  initialMembers: Map<string, GuildMemberLike>;
  fullMembers: Map<string, GuildMemberLike>;
  roleIds?: string[];
  memberCount?: number;
}) {
  const guild = makeGuild(
    input.initialMembers,
    input.roleIds ?? [],
    input.memberCount ?? input.fullMembers.size,
  );
  guild.members.fetch = vi.fn(async (discordUserId?: string) => {
    if (typeof discordUserId === "string") {
      return input.fullMembers.get(discordUserId) ?? null;
    }
    return input.fullMembers;
  });
  return guild;
}

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: "config-1",
    guildId: "111111111111111111",
    enabled: true,
    killSwitchEnabled: false,
    removeStaleManagedRoles: false,
    applyNicknames: true,
    nicknameTemplate: "TH{th} {player}",
    nicknameExcludeRoleIds: [],
    trustedLinksAllowed: true,
    verifiedOnlyMode: false,
    syncEnabled: true,
    syncIntervalMinutes: 30,
    verifiedRoleId: null,
    familyRoleId: null,
    cwlClanRoleId: null,
    nonMemberRoleId: null,
    delayedSignupRoleIds: [],
    nonMemberEnabled: false,
    clanRoleRemovalDelayMinutes: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeRule(overrides: Record<string, unknown> = {}) {
  return {
    id: "rule-1",
    guildId: "111111111111111111",
    type: AutoRoleRuleType.VERIFIED,
    targetValue: "__verified__",
    discordRoleId: "222222222222222222",
    priority: 100,
    enabled: true,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    ...overrides,
  };
}

function makeLinkedAccount(input: {
  playerTag: string;
  discordUserId: string;
  playerName: string;
  verified?: boolean;
  source?: string;
}) {
  return {
    playerTag: input.playerTag,
    discordUserId: input.discordUserId,
    discordUsername: `user-${input.discordUserId}`,
    playerName: input.playerName,
    linkSource: input.source ?? "SELF_SERVICE",
    verificationStatus: input.verified === false ? "UNVERIFIED" : "VERIFIED",
    verificationMethod: input.verified === false ? null : "PLAYER_API_TOKEN",
    verifiedAt: input.verified === false ? null : new Date("2026-04-01T00:00:00.000Z"),
    verifiedByDiscordUserId: null,
    lastVerifiedAt: null,
    verificationFailureReason: null,
    importBatchKey: null,
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
  };
}

function makePlayerCurrent(input: {
  playerTag: string;
  playerName: string;
  currentClanTag?: string | null;
  role?: "member" | "elder" | "coLeader" | "leader" | null;
  leagueName?: string | null;
  lastFetchedAt?: Date | null;
  lastSource?: string | null;
}) {
  return {
    playerTag: input.playerTag,
    playerName: input.playerName,
    townHall: 16,
    currentClanTag: input.currentClanTag ?? "#2QG2C08UP",
    currentClanName: "Clan Name",
    trophies: 5000,
    builderTrophies: 2000,
    warStars: 300,
    expLevel: 250,
    role: input.role ?? "member",
    leagueName: input.leagueName === undefined ? "Legend League" : input.leagueName,
    currentWeight: 150000,
    currentWeightSource: "player_current",
    currentWeightMeasuredAt: new Date("2026-04-01T00:00:00.000Z"),
    achievementsJson: null,
    lastSeenAt: null,
    lastFetchedAt: input.lastFetchedAt ?? new Date(),
    lastSource: input.lastSource ?? "live_refresh",
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    source: "player_current",
    liveRefreshInvoked: false,
  };
}

function makeQueueAwareCocService(input: {
  livePlayersByTag: Map<string, any>;
  failedPlayerTags: string[];
}) {
  const failedPlayerTags = new Set(input.failedPlayerTags);
  return {
    getPlayerRaw: vi.fn(async (playerTag: string) => {
      expect(getCoCQueueContext()).toMatchObject({
        priority: "interactive",
        source: "autorole_user_refresh",
      });
      if (failedPlayerTags.has(playerTag)) {
        throw new Error(`live fetch failed for ${playerTag}`);
      }
      return input.livePlayersByTag.get(playerTag) ?? null;
    }),
  };
}

function makeClanMember(input: {
  tag: string;
  name: string;
  role?: "member" | "elder" | "coLeader" | "leader" | null;
  townHallLevel?: number;
  leagueName?: string | null;
}) {
  return {
    tag: input.tag,
    name: input.name,
    townHallLevel: input.townHallLevel ?? 16,
    role: input.role ?? "member",
    league: input.leagueName ? { name: input.leagueName } : null,
  };
}

function filterPlayerLinkRows(rows: any[], where: any): any[] {
  const playerTagFilter = where?.playerTag?.in ? new Set(where.playerTag.in) : null;
  const discordUserIdFilter = where?.discordUserId?.in ? new Set(where.discordUserId.in) : null;
  const discordUserIdEquals =
    typeof where?.discordUserId === "string"
      ? where.discordUserId
      : typeof where?.discordUserId?.equals === "string"
        ? where.discordUserId.equals
        : null;
  const discordUserIdRequired = where?.discordUserId?.not === null ? true : false;
  return rows.filter((row) => {
    if (playerTagFilter && !playerTagFilter.has(row.playerTag)) {
      return false;
    }
    if (discordUserIdFilter && !discordUserIdFilter.has(row.discordUserId)) {
      return false;
    }
    if (discordUserIdEquals && row.discordUserId !== discordUserIdEquals) {
      return false;
    }
    if (discordUserIdRequired && (row.discordUserId === null || row.discordUserId === undefined)) {
      return false;
    }
    return true;
  });
}

function filterPlayerCurrentRows(rows: any[], where: any): any[] {
  const playerTagFilter = where?.playerTag?.in ? new Set(where.playerTag.in) : null;
  const filtered = rows.filter((row) => {
    if (playerTagFilter && !playerTagFilter.has(row.playerTag)) {
      return false;
    }
    return true;
  });
  return filtered;
}

function persistedStates(): any[] {
  return writeMemberStatesMock.mock.calls.flatMap((args: unknown[]) => args[0] as any[]);
}

function bulkFetchCalls(guild: any): unknown[][] {
  return guild.members.fetch.mock.calls.filter((args: unknown[]) => typeof args[0] !== "string");
}

function targetedFetchCalls(guild: any): unknown[][] {
  return guild.members.fetch.mock.calls.filter((args: unknown[]) => typeof args[0] === "string");
}

function hydrationLogs(): string[] {
  return [...dozzleLogMock.info.mock.calls, ...dozzleLogMock.warn.mock.calls]
    .map((args: unknown[]) => String(args[0]))
    .filter((message) => message.includes("event=member_hydration"));
}

const HYDRATION_IDS = {
  guild: "111111111111111111",
  family: "111111111111111112",
  visitor: "444444444444444444",
  verifiedRole: "222222222222222222",
  visitorRole: "333333333333333333",
  staleClanRole: "555555555555555555",
};

/** A guild whose bulk fetch result is chosen per test; a full result fills the cache like discord.js does. */
function makeHydrationScenario(input: {
  warm?: boolean;
  bulk?: (fill: () => Map<string, GuildMemberLike>) => Promise<unknown>;
} = {}) {
  const family = makeMember(HYDRATION_IDS.family, [HYDRATION_IDS.visitorRole, HYDRATION_IDS.staleClanRole]);
  const visitor = makeMember(HYDRATION_IDS.visitor);
  const all = new Map<string, GuildMemberLike>([
    [family.id, family],
    [visitor.id, visitor],
  ]);
  const cache = new Map<string, GuildMemberLike>(input.warm ? all : []);
  const guild = makeGuild(
    cache,
    [HYDRATION_IDS.verifiedRole, HYDRATION_IDS.visitorRole, HYDRATION_IDS.staleClanRole],
    all.size,
  );
  const fill = () => {
    for (const [id, member] of all) cache.set(id, member);
    return new Map(all);
  };
  guild.members.fetch = vi.fn(async (arg?: unknown) => {
    if (typeof arg === "string") return all.get(arg) ?? null;
    return input.bulk ? input.bulk(fill) : fill();
  });

  prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
    filterPlayerLinkRows(
      [
        makeLinkedAccount({ playerTag: "#2QG2C08UP", discordUserId: family.id, playerName: "Family Member" }),
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: visitor.id,
          playerName: "Visitor Member",
          verified: false,
        }),
      ],
      where,
    ),
  );
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" },
  ]);
  prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
    { clanTag: "#2QG2C08UP", playerTag: "#2QG2C08UP" },
  ]);
  vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
    config: makeConfig({
      nonMemberRoleId: HYDRATION_IDS.visitorRole,
      nonMemberEnabled: true,
      removeStaleManagedRoles: true,
      clanRoleRemovalDelayMinutes: 1440,
    }),
    rules: [
      makeRule({ discordRoleId: HYDRATION_IDS.verifiedRole }),
      makeRule({
        id: "rule-2",
        type: AutoRoleRuleType.CLAN,
        targetValue: "#PYLQ0289",
        discordRoleId: HYDRATION_IDS.staleClanRole,
      }),
    ],
    exclusions: { users: [], roles: [] },
  } as any);

  const refresh = () => autoRoleRefreshService.refreshGuild({ guild, guildId: HYDRATION_IDS.guild });
  const mutations = () =>
    [family, visitor].map((member) => ({
      add: member.roles.add.mock.calls,
      remove: member.roles.remove.mock.calls,
      nickname: member.setNickname.mock.calls,
    }));
  return { guild, family, visitor, refresh, mutations };
}

async function refreshTrackedLeadGuildScenario(input: {
  linkedAccounts: any[];
  persistedPlayerCurrent: any[];
  liveMembers: any[];
  removeStaleManagedRoles?: boolean;
  cocService?: any;
}) {
  const leadRoleId = "222222222222222222";
  const clanTag = "#2QG2C08UP";
  const userId = "111111111111111111";
  const member = makeMember(userId, [leadRoleId]);
  const guild = makeGuild(new Map([[userId, member]]), [leadRoleId]);
  const cocService = input.cocService ?? {
    getClan: vi.fn(async () => ({
      tag: clanTag,
      name: "Lead Clan",
      memberList: input.liveMembers,
    })),
  };

  prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
    filterPlayerLinkRows(input.linkedAccounts, where));
  prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) =>
    filterPlayerCurrentRows(input.persistedPlayerCurrent, where));
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: clanTag, name: "Lead Clan", shortName: "LC", leadRoleId },
  ]);
  vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
    config: makeConfig({
      applyNicknames: false,
      removeStaleManagedRoles: input.removeStaleManagedRoles ?? true,
    }),
    rules: [],
    exclusions: { users: [], roles: [] },
  } as any);

  const result = await autoRoleRefreshService.refreshGuild({
    guild,
    guildId: "111111111111111111",
    cocService,
  });
  return { result, member, leadRoleId, cocService };
}

async function assertMalformedTrackedRoleRefreshAborts(input: {
  roleId: string;
  roleField: "leadRoleId" | "clanRoleId";
}) {
  const userId = "111111111111111111";
  const clanTag = "#2QG2C08UP";
  const member = makeMember(userId, [input.roleId]);
  const guild = makeRoleRefreshGuild({
    initialMembers: new Map(),
    fullMembers: new Map([[userId, member]]),
    roleIds: [input.roleId],
    memberCount: 1,
  });
  const cocService = {
    getClan: vi.fn(async () => ({
      tag: clanTag,
      name: "Tracked Clan",
      members: [],
    })),
  };

  prismaMock.playerLink.findMany.mockResolvedValue([]);
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: clanTag, name: "Tracked Clan", shortName: "TC", [input.roleField]: input.roleId },
  ]);
  vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
    config: makeConfig({
      applyNicknames: false,
      removeStaleManagedRoles: true,
    }),
    rules: [],
    exclusions: { users: [], roles: [] },
  } as any);

  await expect(
    autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: input.roleId,
      cocService: cocService as any,
    }),
  ).rejects.toThrow("Tracked clan fetch failed");

  expect(cocService.getClan).toHaveBeenCalledWith(clanTag);
  expect(member.roles.remove).not.toHaveBeenCalled();
  expect(writeMemberStatesMock).not.toHaveBeenCalled();
  expect(dozzleLogMock.warn).toHaveBeenCalledWith(
    expect.stringContaining("reason=roster_missing"),
  );
}

async function assertMalformedTrackedGuildRosterAborts(input: {
  clan: unknown;
  reason: string;
}) {
  await expect(refreshTrackedLeadGuildScenario({
    cocService: {
      getClan: vi.fn(async () => input.clan),
    },
    linkedAccounts: [
      makeLinkedAccount({
        playerTag: "#PYLQ0289",
        discordUserId: "111111111111111111",
        playerName: "Departed Account",
      }),
    ],
    persistedPlayerCurrent: [
      makePlayerCurrent({
        playerTag: "#PYLQ0289",
        playerName: "Departed Account",
        currentClanTag: "#2QG2C08UP",
        role: "coLeader",
      }),
    ],
    liveMembers: [
      makeClanMember({
        tag: "#QGRJ2222",
        name: "Ordinary Member",
        role: "member",
      }),
    ],
  })).rejects.toThrow("Tracked clan fetch failed");
  expect(writeMemberStatesMock).not.toHaveBeenCalled();
  expect(dozzleLogMock.warn).toHaveBeenCalledWith(
    expect.stringContaining(`reason=${input.reason}`),
  );
}

describe("AutoRoleRefreshService", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    cwlRegistryMock.resolveCurrentCwlSeasonKey.mockReturnValue("2026-04");
    pollingModeMock.isMirrorPollingMode.mockReturnValue(false);
    dozzleLogMock.info.mockReset();
    prismaMock.autoRoleSyncRun.create.mockResolvedValue({ id: "run-1" });
    prismaMock.autoRoleSyncRun.update.mockResolvedValue({});
    prismaMock.autoRoleMemberState.findMany.mockResolvedValue([]);
    writeMemberStatesMock.mockReset().mockResolvedValue(undefined);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlEventClan.findMany.mockReset();
    mockCurrentCwlEventsForRequestedTags();
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.autoRolePendingRemoval.findMany.mockResolvedValue([]);
    prismaMock.autoRolePendingRemoval.upsert.mockResolvedValue({});
    prismaMock.autoRolePendingRemoval.deleteMany.mockResolvedValue({});
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig(),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags");
    vi.spyOn(playerCurrentService, "resolveCurrentPlayersForTags").mockImplementation(async ({ playerTags }) => {
      const map = new Map<string, any>();
      for (const playerTag of playerTags) {
        map.set(playerTag, makePlayerCurrent({ playerTag, playerName: `Player ${playerTag}` }));
      }
      return map;
    });
  });

  it("logs tracked FWA clan fetch telemetry and an autorole refresh summary when telemetry is provided", async () => {
    const guild = makeGuild(new Map()) as any;
    guild.id = "111111111111111111";
    prismaMock.trackedClan.findMany.mockResolvedValue([
      {
        tag: "#PYLQ0289",
        name: "Clan One",
        shortName: "C1",
      },
    ]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        name: "Clan One",
        memberList: [
          makeClanMember({
            tag: "#QGRJ2222",
            name: "Ordinary Member",
            role: "member",
          }),
        ],
      }),
    };

    await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: guild.id,
      cocService: cocService as any,
      now: new Date("2026-05-18T12:00:00.000Z"),
      telemetry: {
        refreshId: `autorole_refresh:${guild.id}:1747569600000`,
        refreshStartedAtMs: 1747569600000,
        schedulerSource: "autorole_scheduler",
      },
    });

    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("[autorole] event=live_clan_fetch"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("event=autorole_run_start"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("event=autorole_run_complete"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("autorole_refresh_id=autorole_refresh:111111111111111111:1747569600000"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("fetch_label=tracked_fwa_clan"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("[autorole] event=autorole_refresh_summary"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("tracked_clan_count=1"),
    );
    expect(dozzleLogMock.info).toHaveBeenCalledWith(
      expect.stringContaining("live_clan_fetch_count=1"),
    );
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
  });

  it("refreshes one user, applies matching roles, and persists the run state", async () => {
    const userId = "111111111111111111";
    const roleId = "222222222222222222";
    const member = makeMember(userId);
    const guild = makeGuild(new Map([[userId, member]]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: userId,
          playerName: "Alpha",
          verified: true,
        }),
      ], where);
    });
    vi.spyOn(playerCurrentService, "resolveCurrentPlayersForTags").mockImplementationOnce(async ({ playerTags }) => {
      const map = new Map<string, any>();
      for (const playerTag of playerTags) {
        map.set(
          playerTag,
          makePlayerCurrent({
            playerTag,
            playerName: playerTag === "#2QG2C08UP" ? "Alpha" : `Player ${playerTag}`,
          }),
        );
      }
      return map;
    });

    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ applyNicknames: true, removeStaleManagedRoles: false }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.VERIFIED,
          targetValue: "__verified__",
          discordRoleId: roleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
    });

    expect(playerCurrentService.resolveCurrentPlayersForTags).toHaveBeenCalledWith(
      expect.objectContaining({
        requireFields: ["currentClanTag", "townHall", "role", "leagueName"],
      }),
    );
    expect(member.roles.add).toHaveBeenCalledWith(roleId);
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: { kind: "user", discordUserId: userId },
      evaluatedCount: 1,
      addedCount: 1,
      removedCount: 0,
      skippedCount: 0,
      failedCount: 0,
    });
    expect(result.memberResults[0]).toMatchObject({
      discordUserId: userId,
      status: "applied",
      nicknameStatus: "changed",
      nicknameReason: null,
    });
    expect(member.setNickname).toHaveBeenCalledWith("TH16 Alpha");
    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          guildId: "111111111111111111",
          scope: "USER",
          trigger: "MANUAL",
          scopeTargetId: userId,
          status: "RUNNING",
        }),
      }),
    );
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "COMPLETED",
          evaluatedCount: 1,
          appliedCount: 1,
          removedCount: 0,
          skippedCount: 0,
          error: null,
        }),
      }),
    );
    expect(persistedStates()).toHaveLength(1);
  });

  it("refreshes only the requested user when unrelated cached and linked users exist", async () => {
    const requestedUserId = "111111111111111111";
    const unrelatedCachedUserId = "222222222222222222";
    const unrelatedLinkedUserId = "333333333333333333";
    const verifiedRoleId = "444444444444444444";
    const requestedMember = makeMember(requestedUserId);
    const unrelatedCachedMember = makeMember(unrelatedCachedUserId, [verifiedRoleId]);
    const unrelatedLinkedMember = makeMember(unrelatedLinkedUserId);
    const guild = makeGuild(
      new Map([
        [unrelatedCachedUserId, unrelatedCachedMember],
        [unrelatedLinkedUserId, unrelatedLinkedMember],
      ]),
      [verifiedRoleId],
      4,
    );
    guild.members.fetch = vi.fn(async (discordUserId?: string) => {
      if (discordUserId === requestedUserId) {
        return requestedMember;
      }
      return guild.members.cache.get(String(discordUserId ?? "")) ?? null;
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: requestedUserId,
            playerName: "Requested User",
          }),
          makeLinkedAccount({
            playerTag: "#GRJQ2222",
            discordUserId: requestedUserId,
            playerName: "Requested User Alt",
          }),
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: unrelatedCachedUserId,
            playerName: "Unrelated Cached",
          }),
          makeLinkedAccount({
            playerTag: "#CJVU8899",
            discordUserId: unrelatedLinkedUserId,
            playerName: "Unrelated Linked",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            playerName: "Requested User",
            leagueName: "Gold League",
          }),
          makePlayerCurrent({
            playerTag: "#GRJQ2222",
            playerName: "Requested User Alt",
            leagueName: "Gold League",
          }),
          makePlayerCurrent({
            playerTag: "#PYLQ0289",
            playerName: "Unrelated Cached",
            leagueName: "Legend III",
          }),
          makePlayerCurrent({
            playerTag: "#CJVU8899",
            playerName: "Unrelated Linked",
            leagueName: "Champion I",
          }),
        ],
        where,
      );
    });
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 2,
      successCount: 2,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          "#QGRJ2222",
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            playerName: "Requested User",
            leagueName: "Gold League",
          }),
        ],
        [
          "#GRJQ2222",
          makePlayerCurrent({
            playerTag: "#GRJQ2222",
            playerName: "Requested User Alt",
            leagueName: "Gold League",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.VERIFIED,
          targetValue: "__verified__",
          discordRoleId: verifiedRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: requestedUserId,
      cocService: makeQueueAwareCocService({
        livePlayersByTag: new Map([
          ["#QGRJ2222", { tag: "#QGRJ2222", name: "Requested User", role: "member", league: { name: "Gold League" } }],
          ["#GRJQ2222", { tag: "#GRJQ2222", name: "Requested User Alt", role: "member", league: { name: "Gold League" } }],
        ]),
        failedPlayerTags: [],
      }) as any,
    });

    expect(guild.members.fetch.mock.calls.some((args: unknown[]) => args.length === 0)).toBe(false);
    expect(guild.members.fetch).toHaveBeenCalledWith(requestedUserId);
    expect(guild.members.fetch).not.toHaveBeenCalledWith(unrelatedCachedUserId);
    expect(guild.members.fetch).not.toHaveBeenCalledWith(unrelatedLinkedUserId);
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: ["#QGRJ2222", "#GRJQ2222"],
        source: "live_refresh",
      }),
    );
    expect(requestedMember.roles.add).toHaveBeenCalledWith(verifiedRoleId);
    expect(unrelatedCachedMember.roles.add).not.toHaveBeenCalled();
    expect(unrelatedLinkedMember.roles.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: { kind: "user", discordUserId: requestedUserId },
      evaluatedCount: 1,
      addedCount: 1,
      removedCount: 0,
      failedCount: 0,
    });
  });

  it("removes a stale CLAN role during user refresh when live current-clan data has moved", async () => {
    const userId = "111111111111111111";
    const oldClanTag = "#2QG2C08UP";
    const newClanTag = "#QGRJ2222";
    const roleId = "222222222222222222";
    const member = makeMember(userId, [roleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = {
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: oldClanTag,
            discordUserId: userId,
            playerName: "Moved Player",
          }),
      ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: oldClanTag }]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: oldClanTag,
        playerTag: oldClanTag,
      },
    ]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 1,
      successCount: 1,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          oldClanTag,
          makePlayerCurrent({
            playerTag: oldClanTag,
            playerName: "Moved Player",
            currentClanTag: newClanTag,
            currentClanName: "New Clan",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        removeStaleManagedRoles: true,
        clanRoleRemovalDelayMinutes: null,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: oldClanTag,
          discordRoleId: roleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: [oldClanTag],
        source: "live_refresh",
      }),
    );
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(member.roles.remove).toHaveBeenCalledWith(roleId);
    expect(result).toMatchObject({
      scope: { kind: "user", discordUserId: userId },
      removedCount: 1,
      addedCount: 0,
      failedCount: 0,
    });
  });

  it("preserves a stale CLAN role during user refresh when stale removal is disabled", async () => {
    const userId = "111111111111111111";
    const oldClanTag = "#2QG2C08UP";
    const newClanTag = "#QGRJ2222";
    const roleId = "222222222222222222";
    const member = makeMember(userId, [roleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = {
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: oldClanTag,
            discordUserId: userId,
            playerName: "Moved Player",
          }),
      ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: oldClanTag }]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: oldClanTag,
        playerTag: oldClanTag,
      },
    ]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 1,
      successCount: 1,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          oldClanTag,
          makePlayerCurrent({
            playerTag: oldClanTag,
            playerName: "Moved Player",
            currentClanTag: newClanTag,
            currentClanName: "New Clan",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        removeStaleManagedRoles: false,
        clanRoleRemovalDelayMinutes: null,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: oldClanTag,
          discordRoleId: roleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: { kind: "user", discordUserId: userId },
      removedCount: 0,
      addedCount: 0,
      failedCount: 0,
    });
  });

  it("grants a tracked-clan lead role during user refresh when the live current player is a leader", async () => {
    const userId = "111111111111111111";
    const clanTag = "#2QG2C08UP";
    const leadRoleId = "222222222222222222";
    const member = makeMember(userId);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = {
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: clanTag,
            discordUserId: userId,
            playerName: "Lead Player",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, leadRoleId }]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 1,
      successCount: 1,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          clanTag,
          makePlayerCurrent({
            playerTag: clanTag,
            playerName: "Lead Player",
            currentClanTag: clanTag,
            currentClanName: "Tracked Clan",
            role: "leader",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: [clanTag],
        source: "live_refresh",
      }),
    );
    expect(member.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: { kind: "user", discordUserId: userId },
      addedCount: 1,
      removedCount: 0,
      failedCount: 0,
    });
  });

  it("removes a stale tracked-clan lead role during user refresh when the player loses leader rank", async () => {
    const userId = "111111111111111111";
    const clanTag = "#2QG2C08UP";
    const leadRoleId = "222222222222222222";
    const member = makeMember(userId, [leadRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = {
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: clanTag,
            discordUserId: userId,
            playerName: "Former Lead",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, leadRoleId }]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 1,
      successCount: 1,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          clanTag,
          makePlayerCurrent({
            playerTag: clanTag,
            playerName: "Former Lead",
            currentClanTag: clanTag,
            currentClanName: "Tracked Clan",
            role: "member",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(member.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(result).toMatchObject({
      removedCount: 1,
      addedCount: 0,
      failedCount: 0,
    });
  });

  it("preserves a stale tracked-clan lead role during user refresh when stale removal is disabled", async () => {
    const userId = "111111111111111111";
    const clanTag = "#2QG2C08UP";
    const leadRoleId = "222222222222222222";
    const member = makeMember(userId, [leadRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = {
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: clanTag,
            discordUserId: userId,
            playerName: "Former Lead",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, leadRoleId }]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockResolvedValue({
      playerCount: 1,
      successCount: 1,
      failedPlayerTags: [],
    });
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          clanTag,
          makePlayerCurrent({
            playerTag: clanTag,
            playerName: "Former Lead",
            currentClanTag: clanTag,
            currentClanName: "Tracked Clan",
            role: "member",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      removedCount: 0,
      addedCount: 0,
      failedCount: 0,
    });
  });

  it("refreshes linked player profiles through the CoC queue and adds Legend when any successful account reports Legend III", async () => {
    const userId = "111111111111111111";
    const legendRoleId = "222222222222222222";
    const legendTag = "#PQL0289";
    const linkedTags = [
      legendTag,
      "#QGRJ2222",
      "#PYLQ0289",
      "#GRJV0289",
      "#CUV0289P",
      "#QGRJ0289",
    ];
    const member = makeMember(userId);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = makeQueueAwareCocService({
      livePlayersByTag: new Map([
        [
          legendTag,
          {
            tag: legendTag,
            name: "Legend Player",
            townHallLevel: 16,
            role: "member",
            leagueTier: { id: 105000034, name: "Legend III" },
            league: { name: "Legend League" },
          },
        ],
      ]),
      failedPlayerTags: linkedTags.filter((tag) => tag !== legendTag),
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        linkedTags.map((playerTag, index) =>
          makeLinkedAccount({
            playerTag,
            discordUserId: userId,
            playerName: `Linked ${index + 1}`,
          }),
        ),
        where,
      );
    });
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockImplementation(
      async ({ playerTags, cocService: liveCocService }: any) => {
        const failedPlayerTags: string[] = [];
        for (const playerTag of playerTags) {
          try {
            await liveCocService.getPlayerRaw(playerTag);
          } catch {
            failedPlayerTags.push(playerTag);
          }
        }
        return {
          playerCount: playerTags.length,
          successCount: playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
        };
      },
    );
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockImplementation(async (tags: string[]) => {
      return new Map(
        tags.map((playerTag) => [
          playerTag,
          makePlayerCurrent({
            playerTag,
            playerName: playerTag === legendTag ? "Legend Player" : `Player ${playerTag}`,
            leagueName: playerTag === legendTag ? "Legend III" : "Gold League",
          }),
        ]),
      );
    });
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ applyNicknames: false, removeStaleManagedRoles: false }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: legendRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledTimes(linkedTags.length);
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: linkedTags,
        source: "live_refresh",
      }),
    );
    expect(playerCurrentService.listPlayerCurrentByTags).toHaveBeenCalledWith([legendTag]);
    expect(member.roles.add).toHaveBeenCalledWith(legendRoleId);
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      addedCount: 1,
      removedCount: 0,
      failedCount: 0,
      linkedPlayerRefresh: {
        requestedPlayerCount: 6,
        successfulCount: 1,
        failedCount: 5,
        failedPlayerTags: linkedTags.filter((tag) => tag !== legendTag),
        queuePriority: "interactive",
        queueSource: "autorole_user_refresh",
        action: "partial_failure",
      },
    });
  });

  it("skips nickname writes during a partial linked refresh while still adding supported roles", async () => {
    const userId = "111111111111111111";
    const legendRoleId = "222222222222222222";
    const successfulTag = "#PQLQ";
    const failedTag = "#GRJV";
    const member = makeMember(userId);
    member.displayName = "Member 111 | EB | AK";
    member.nickname = "Member 111 | EB | AK";
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = makeQueueAwareCocService({
      livePlayersByTag: new Map([
        [
          successfulTag,
          {
            tag: successfulTag,
            name: "Legend Carrier",
            townHallLevel: 16,
            role: "member",
            leagueTier: { id: 105000034, name: "Legend III" },
            league: { name: "Legend League" },
          },
        ],
      ]),
      failedPlayerTags: [failedTag],
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: successfulTag,
            discordUserId: userId,
            playerName: "Legend Carrier",
          }),
          makeLinkedAccount({
            playerTag: failedTag,
            discordUserId: userId,
            playerName: "Unknown Carrier",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQLQ", name: "EB", shortName: "EB" },
      { tag: "#GRJV", name: "AK", shortName: "AK" },
    ]);
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockImplementation(
      async ({ playerTags, cocService: liveCocService }: any) => {
        const failedPlayerTags: string[] = [];
        for (const playerTag of playerTags) {
          try {
            await liveCocService.getPlayerRaw(playerTag);
          } catch {
            failedPlayerTags.push(playerTag);
          }
        }
        return {
          playerCount: playerTags.length,
          successCount: playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
        };
      },
    );
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          successfulTag,
          makePlayerCurrent({
            playerTag: successfulTag,
            playerName: "Legend Carrier",
            currentClanTag: "#PQLQ",
            currentClanName: "EB",
            leagueName: "Legend III",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: true,
        nicknameTemplate: "{discord} | {trackedClans}",
        removeStaleManagedRoles: false,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: legendRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledTimes(2);
    expect(playerCurrentService.listPlayerCurrentByTags).toHaveBeenCalledWith([successfulTag]);
    expect(member.roles.add).toHaveBeenCalledWith(legendRoleId);
    expect(member.setNickname).not.toHaveBeenCalled();
    expect(result.memberResults[0]).toMatchObject({
      status: "applied",
      nicknameStatus: "skipped",
      nicknameReason: "partial linked player refresh",
      rolesAdded: [legendRoleId],
    });
    expect(result.linkedPlayerRefresh).toMatchObject({
      requestedPlayerCount: 2,
      successfulCount: 1,
      failedCount: 1,
      failedPlayerTags: [failedTag],
      queuePriority: "interactive",
      queueSource: "autorole_user_refresh",
      action: "partial_failure",
    });
  });

  it("keeps live-backed managed roles when a partial linked refresh cannot resolve every linked account", async () => {
    const userId = "111111111111111111";
    const legendRoleId = "222222222222222222";
    const successfulTag = "#QGRJ2222";
    const failedTag = "#PYLQ0289";
    const member = makeMember(userId, [legendRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = makeQueueAwareCocService({
      livePlayersByTag: new Map([
        [
          successfulTag,
          {
            tag: successfulTag,
            name: "Strong Player",
            townHallLevel: 16,
            role: "member",
            league: { name: "Gold League" },
          },
        ],
      ]),
      failedPlayerTags: [failedTag],
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: successfulTag,
            discordUserId: userId,
            playerName: "Strong Player",
          }),
          makeLinkedAccount({
            playerTag: failedTag,
            discordUserId: userId,
            playerName: "Unknown Player",
          }),
        ],
        where,
      );
    });
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockImplementation(
      async ({ playerTags, cocService: liveCocService }: any) => {
        const failedPlayerTags: string[] = [];
        for (const playerTag of playerTags) {
          try {
            await liveCocService.getPlayerRaw(playerTag);
          } catch {
            failedPlayerTags.push(playerTag);
          }
        }
        return {
          playerCount: playerTags.length,
          successCount: playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
        };
      },
    );
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          successfulTag,
          makePlayerCurrent({
            playerTag: successfulTag,
            playerName: "Strong Player",
            leagueName: "Gold League",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: legendRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(member.setNickname).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(member.__roleIds).toContain(legendRoleId);
    expect(result).toMatchObject({
      addedCount: 0,
      removedCount: 0,
      failedCount: 0,
      linkedPlayerRefresh: {
        requestedPlayerCount: 2,
        successfulCount: 1,
        failedCount: 1,
        failedPlayerTags: [failedTag],
        queuePriority: "interactive",
        queueSource: "autorole_user_refresh",
        action: "partial_failure",
      },
    });
  });

  it("returns a failed member result and avoids stale removals when every linked live fetch fails", async () => {
    const userId = "111111111111111111";
    const legendRoleId = "222222222222222222";
    const failedTags = ["#PQL0289", "#QGRJ2222"];
    const member = makeMember(userId, [legendRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const now = new Date("2026-04-10T00:00:00.000Z");
    const cocService = makeQueueAwareCocService({
      livePlayersByTag: new Map(),
      failedPlayerTags: failedTags,
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        failedTags.map((playerTag, index) =>
          makeLinkedAccount({
            playerTag,
            discordUserId: userId,
            playerName: `Linked ${index + 1}`,
          }),
        ),
        where,
      );
    });
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockImplementation(
      async ({ playerTags, cocService: liveCocService }: any) => {
        const failedPlayerTags: string[] = [];
        for (const playerTag of playerTags) {
          try {
            await liveCocService.getPlayerRaw(playerTag);
          } catch {
            failedPlayerTags.push(playerTag);
          }
        }
        return {
          playerCount: playerTags.length,
          successCount: playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
        };
      },
    );
    const listPlayerCurrentSpy = vi.spyOn(playerCurrentService, "listPlayerCurrentByTags");
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: legendRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
      now,
    });

    expect(listPlayerCurrentSpy).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(member.setNickname).not.toHaveBeenCalled();
    expect(persistedStates()).toEqual([
      expect.objectContaining({
        guildId: "111111111111111111",
        discordUserId: userId,
        lastEvaluatedAt: now,
        lastAppliedAt: null,
        lastResultHash: expect.any(String),
        lastError: expect.stringContaining("linked player data could not be refreshed"),
      }),
    ]);
    expect(result).toMatchObject({
      addedCount: 0,
      removedCount: 0,
      skippedCount: 0,
      failedCount: 1,
      linkedPlayerRefresh: {
        requestedPlayerCount: 2,
        successfulCount: 0,
        failedCount: 2,
        failedPlayerTags: failedTags,
        queuePriority: "interactive",
        queueSource: "autorole_user_refresh",
        action: "failed",
      },
    });
    expect(result.memberResults[0]).toMatchObject({
      status: "failed",
      failureReasons: [
        expect.stringContaining("linked player data could not be refreshed"),
      ],
    });
  });

  it("removes a stale live-backed role once every linked account refreshes successfully and none match", async () => {
    const userId = "111111111111111111";
    const legendRoleId = "222222222222222222";
    const linkedTags = ["#QGRJ2222", "#PYLQ0289"];
    const member = makeMember(userId, [legendRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));
    const cocService = makeQueueAwareCocService({
      livePlayersByTag: new Map([
        [
          linkedTags[0],
          {
            tag: linkedTags[0],
            name: "Gold Player",
            townHallLevel: 16,
            role: "member",
            league: { name: "Gold League" },
          },
        ],
        [
          linkedTags[1],
          {
            tag: linkedTags[1],
            name: "Crystal Player",
            townHallLevel: 16,
            role: "member",
            league: { name: "Crystal League" },
          },
        ],
      ]),
      failedPlayerTags: [],
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        linkedTags.map((playerTag, index) =>
          makeLinkedAccount({
            playerTag,
            discordUserId: userId,
            playerName: `Linked ${index + 1}`,
          }),
        ),
        where,
      );
    });
    vi.spyOn(playerCurrentService, "refreshCurrentPlayersFromLiveTags").mockImplementation(
      async ({ playerTags, cocService: liveCocService }: any) => {
        const failedPlayerTags: string[] = [];
        for (const playerTag of playerTags) {
          try {
            await liveCocService.getPlayerRaw(playerTag);
          } catch {
            failedPlayerTags.push(playerTag);
          }
        }
        return {
          playerCount: playerTags.length,
          successCount: playerTags.length - failedPlayerTags.length,
          failedPlayerTags,
        };
      },
    );
    vi.spyOn(playerCurrentService, "listPlayerCurrentByTags").mockResolvedValue(
      new Map([
        [
          linkedTags[0],
          makePlayerCurrent({
            playerTag: linkedTags[0],
            playerName: "Gold Player",
            leagueName: "Gold League",
          }),
        ],
        [
          linkedTags[1],
          makePlayerCurrent({
            playerTag: linkedTags[1],
            playerName: "Crystal Player",
            leagueName: "Crystal League",
          }),
        ],
      ]),
    );
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: legendRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
      cocService: cocService as any,
    });

    expect(cocService.getPlayerRaw).toHaveBeenCalledTimes(linkedTags.length);
    expect(result.linkedPlayerRefresh).toMatchObject({
      requestedPlayerCount: 2,
      successfulCount: 2,
      failedCount: 0,
      failedPlayerTags: [],
      queuePriority: "interactive",
      queueSource: "autorole_user_refresh",
      action: "refreshed",
    });
    expect(member.roles.remove).toHaveBeenCalledWith(legendRoleId);
    expect(result).toMatchObject({
      addedCount: 0,
      removedCount: 1,
      failedCount: 0,
    });
  });

  it("keeps nickname refresh idempotent when discord display names already carry tracked clan labels", async () => {
    const userId = "111111111111111111";
    const member = makeMember(userId);
    member.displayName = "Tilonius | EB | AK";
    const guild = makeGuild(new Map([[userId, member]]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        {
          ...makeLinkedAccount({
            playerTag: "#PQLQ",
            discordUserId: userId,
            playerName: "EB Player",
            verified: true,
          }),
          createdAt: new Date("2026-04-01T00:00:00.000Z"),
          updatedAt: new Date("2026-04-01T00:00:00.000Z"),
        },
        {
          ...makeLinkedAccount({
            playerTag: "#GRJV",
            discordUserId: userId,
            playerName: "AK Player",
            verified: true,
          }),
          createdAt: new Date("2026-04-02T00:00:00.000Z"),
          updatedAt: new Date("2026-04-02T00:00:00.000Z"),
        },
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#PQLQ", name: "EB", shortName: "EB" },
      { tag: "#GRJV", name: "AK", shortName: "AK" },
    ]);
    vi.spyOn(playerCurrentService, "resolveCurrentPlayersForTags").mockResolvedValue(
      new Map<string, any>([
        [
          "#PQLQ",
          makePlayerCurrent({
            playerTag: "#PQLQ",
            playerName: "EB Player",
            currentClanTag: "#PQLQ",
            currentClanName: "EB",
          }),
        ],
        [
          "#GRJV",
          makePlayerCurrent({
            playerTag: "#GRJV",
            playerName: "AK Player",
            currentClanTag: "#GRJV",
            currentClanName: "AK",
          }),
        ],
      ]),
    );

    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: true,
        nicknameTemplate: "{discord} | {trackedClans}",
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const first = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
    });
    const second = await autoRoleRefreshService.refreshUser({
      guild,
      guildId: "111111111111111111",
      discordUserId: userId,
    });

    expect(first.memberResults[0]).toMatchObject({
      nicknameStatus: "unchanged",
      nicknameReason: null,
    });
    expect(second.memberResults[0]).toMatchObject({
      nicknameStatus: "unchanged",
      nicknameReason: null,
    });
    expect(member.setNickname).not.toHaveBeenCalled();
  });

  it("refreshes tracked FWA clans from clan member lists without player lookups", async () => {
    const clanRoleId = "222222222222222222";
    const townHallRoleId = "333333333333333333";
    const leagueRoleId = "444444444444444444";
    const clanRankRoleId = "555555555555555555";
    const staleHolderId = "111111111111111111";
    const qualifyingUserId = "666666666666666666";
    const outsiderId = "777777777777777777";
    const staleHolder = makeMember(staleHolderId, [
      clanRoleId,
      townHallRoleId,
      leagueRoleId,
      clanRankRoleId,
    ]);
    const qualifyingMember = makeMember(qualifyingUserId);
    const outsider = makeMember(outsiderId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [qualifyingUserId, qualifyingMember],
      [outsiderId, outsider],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") {
          return {
            tag: "#2QG2C08UP",
            name: "Tracked FWA",
            memberList: [
              {
                tag: "#PYLQ0289",
                name: "Pending Clan",
                townHallLevel: 16,
                role: "member",
                leagueTier: { id: 105000034, name: "Legend III" },
                league: { name: "Legend League" },
              },
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayer: vi.fn(async () => {
        throw new Error("getPlayer should not be called during no-arg refresh");
      }),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: staleHolderId,
          playerName: "Stale Holder",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: qualifyingUserId,
          playerName: "Pending Clan",
        }),
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: outsiderId,
          playerName: "Outsider",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Tracked FWA", shortName: "TF" },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: clanRoleId,
        }),
        makeRule({
          id: "rule-th",
          type: AutoRoleRuleType.TOWN_HALL,
          targetValue: "16",
          discordRoleId: townHallRoleId,
        }),
        makeRule({
          id: "rule-league",
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
        makeRule({
          id: "rule-rank",
          type: AutoRoleRuleType.CLAN_ROLE,
          targetValue: "member",
          discordRoleId: clanRankRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(cocService.getPlayer).not.toHaveBeenCalled();
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(clanRoleId);
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(townHallRoleId);
    // With no verified league observation for this link, preserve its existing Legend role.
    expect(staleHolder.roles.remove).not.toHaveBeenCalledWith(leagueRoleId);
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(clanRankRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(clanRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(townHallRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(leagueRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(clanRankRoleId);
    expect(outsider.roles.add).not.toHaveBeenCalled();
    expect(outsider.roles.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      evaluatedCount: 3,
      addedCount: 4,
      removedCount: 3,
      skippedCount: 1,
      failedCount: 0,
    });
    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          guildId: "111111111111111111",
          scope: "GUILD",
          trigger: "MANUAL",
          scopeTargetId: null,
          status: "RUNNING",
        }),
      }),
    );
  });

  it("aborts guild refresh before applying roles when a tracked clan fetch fails", async () => {
    const clanRoleId = "222222222222222222";
    const staleHolderId = "111111111111111111";
    const qualifyingUserId = "666666666666666666";
    const staleHolder = makeMember(staleHolderId, [clanRoleId]);
    const qualifyingMember = makeMember(qualifyingUserId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [qualifyingUserId, qualifyingMember],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === "#2QG2C08UP") {
          throw new Error("tracked clan fetch failed");
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayer: vi.fn(async () => {
        throw new Error("getPlayer should not be called during failed guild refresh");
      }),
    };

    prismaMock.playerLink.findMany.mockResolvedValue([
      makeLinkedAccount({
        playerTag: "#QGRJ2222",
        discordUserId: staleHolderId,
        playerName: "Stale Holder",
      }),
      makeLinkedAccount({
        playerTag: "#PYLQ0289",
        discordUserId: qualifyingUserId,
        playerName: "Pending Clan",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Tracked FWA", shortName: "TF" },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: clanRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshGuild({
        guild,
        guildId: "111111111111111111",
        cocService: cocService as any,
      }),
    ).rejects.toThrow("Tracked clan fetch failed");

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(qualifyingMember.roles.add).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("failed_clan_tags=#2QG2C08UP"),
        }),
      }),
    );
  });

  it("rejects an unmanaged role scope and records a failed run", async () => {
    const guild = makeGuild(new Map());

    await expect(
      autoRoleRefreshService.refreshRole({
        guild,
        guildId: "111111111111111111",
        discordRoleId: "999999999999999999",
      }),
    ).rejects.toThrow("That Discord role is not managed by autorole.");

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("That Discord role is not managed by autorole."),
        }),
      }),
    );
  });

  it("loads one clan member list for a clan-managed role and removes stale holders when enabled", async () => {
    const managedRoleId = "222222222222222222";
    const currentHolderId = "111111111111111111";
    const qualifyingUserId = "333333333333333333";
    const currentHolder = makeMember(currentHolderId, [managedRoleId]);
    const qualifyingMember = makeMember(qualifyingUserId);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [qualifyingUserId, qualifyingMember],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: currentHolderId,
          playerName: "Holder",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: qualifyingUserId,
          playerName: "Qualifier",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlPlayerClanSeason.findMany.mockImplementation(async ({ where }: any) => {
      if (!where.cwlClanTag.in.includes("#2QG2C08UP")) return [];
      return [
        {
          id: 1,
          season: "2026-04",
          playerTag: "#PYLQ0289",
          cwlClanTag: "#2QG2C08UP",
          playerName: "Qualifier",
          townHall: 16,
          daysParticipated: 2,
          lastRoundDay: 1,
          createdAt: new Date("2026-04-01T00:00:00.000Z"),
          updatedAt: new Date("2026-04-01T00:00:00.000Z"),
        },
      ];
    });
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ removeStaleManagedRoles: true }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: managedRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: managedRoleId,
    });

    expect(prismaMock.cwlPlayerClanSeason.findMany).toHaveBeenCalledTimes(1);
    expect(currentHolder.roles.remove).toHaveBeenCalledWith(managedRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(managedRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          guildId: "111111111111111111",
          scope: "ROLE",
          trigger: "MANUAL",
          scopeTargetId: managedRoleId,
          status: "RUNNING",
        }),
      }),
    );
  });

  it("refreshes a tracked-clan clan role from the owning clan profile without a full guild fetch", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const staleHolderId = "111111111111111111";
    const linkedUserId = "444444444444444444";
    const staleHolder = makeMember(staleHolderId, [clanRoleId]);
    const linkedUser = makeMember(linkedUserId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [linkedUserId, linkedUser],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              makeClanMember({
                tag: "#PYLQ0289",
                name: "Linked Member",
                role: "member",
                townHallLevel: 16,
                leagueName: "Legend III",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#OLD111",
            discordUserId: staleHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: linkedUserId,
            playerName: "Linked Member",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: clanRoleId,
      cocService: cocService as any,
    });

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTag);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(clanRoleId);
    expect(linkedUser.roles.add).toHaveBeenCalledWith(clanRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("aborts tracked-clan clan role refresh when one owning clan fetch fails", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const staleHolderId = "111111111111111111";
    const staleHolder = makeMember(staleHolderId, [clanRoleId]);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers: new Map([[staleHolderId, staleHolder]]),
      roleIds: [clanRoleId],
      memberCount: 1,
    });
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          throw new Error("tracked clan fetch failed");
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshRole({
        guild,
        guildId: "111111111111111111",
        discordRoleId: clanRoleId,
        cocService: cocService as any,
      }),
    ).rejects.toThrow("Tracked clan fetch failed");

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTag);
    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("failed_clan_tags=#2QG2C08UP"),
        }),
      }),
    );
  });

  it("creates and later clears pending removal for an uncached stale tracked-clan holder", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const staleHolderId = "111111111111111111";
    const staleHolder = makeMember(staleHolderId, [clanRoleId]);
    const fullMembers = new Map<string, GuildMemberLike>([[staleHolderId, staleHolder]]);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers,
      roleIds: [clanRoleId],
      memberCount: 1,
    });
    const firstNow = new Date("2026-05-01T12:00:00.000Z");
    const secondNow = new Date("2026-05-02T12:01:00.000Z");
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Tracked Member",
                role: "member",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#OLD111",
            discordUserId: staleHolderId,
            playerName: "Stale Holder",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    prismaMock.autoRolePendingRemoval.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ruleId: "rule-1",
          discordRoleId: clanRoleId,
          firstMissingAt: firstNow,
          lastCheckedAt: firstNow,
        },
      ] as any);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
        clanRoleRemovalDelayMinutes: 1440,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: clanTag,
          discordRoleId: clanRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const firstResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: clanRoleId,
      cocService: cocService as any,
      now: firstNow,
    });

    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(prismaMock.autoRolePendingRemoval.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.autoRolePendingRemoval.deleteMany).not.toHaveBeenCalled();
    expect(firstResult).toMatchObject({
      evaluatedCount: 1,
      addedCount: 0,
      removedCount: 0,
      failedCount: 0,
    });

    const secondResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: clanRoleId,
      cocService: cocService as any,
      now: secondNow,
    });

    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(2);
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(clanRoleId);
    expect(secondResult).toMatchObject({
      evaluatedCount: 1,
      addedCount: 0,
      removedCount: 1,
      failedCount: 0,
    });
    expect(prismaMock.autoRolePendingRemoval.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "111111111111111111",
          discordUserId: staleHolderId,
          discordRoleId: { in: [clanRoleId] },
        }),
      }),
    );
  });

  it("hydrates a current tracked-clan member from the full guild fetch and keeps the role", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const liveMemberId = "111111111111111111";
    const liveMember = makeMember(liveMemberId);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers: new Map([[liveMemberId, liveMember]]),
      roleIds: [clanRoleId],
      memberCount: 1,
    });
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              makeClanMember({
                tag: "#PYLQ0289",
                name: "Live Member",
                role: "member",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: liveMemberId,
            playerName: "Live Member",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: clanTag,
          discordRoleId: clanRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: clanRoleId,
      cocService: cocService as any,
    });

    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(liveMember.roles.add).toHaveBeenCalledWith(clanRoleId);
    expect(prismaMock.autoRolePendingRemoval.upsert).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      evaluatedCount: 1,
      addedCount: 1,
      removedCount: 0,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("aborts tracked-clan clan role refresh when the full guild fetch throws", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const guild = makeGuild(new Map(), [clanRoleId], 1);
    guild.members.fetch = vi.fn(async () => {
      throw new Error("full member fetch failed");
    });
    const cocService = {
      getClan: vi.fn(),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: clanTag,
          discordRoleId: clanRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshRole({
        guild,
        guildId: "111111111111111111",
        discordRoleId: clanRoleId,
        cocService: cocService as any,
      }),
    ).rejects.toThrow("complete guild member fetch");

    expect(cocService.getClan).not.toHaveBeenCalled();
    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(prismaMock.autoRolePendingRemoval.upsert).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(guild.members.fetch).not.toHaveBeenCalledWith("111111111111111111");
  });

  it("aborts tracked-clan clan role refresh when the full guild fetch remains incomplete", async () => {
    const clanRoleId = "333333333333333333";
    const clanTag = "#2QG2C08UP";
    const staleHolderId = "111111111111111111";
    const staleHolder = makeMember(staleHolderId, [clanRoleId]);
    const guild = makeGuild(new Map(), [clanRoleId], 2);
    guild.members.fetch = vi.fn(async () => new Map([[staleHolderId, staleHolder]]));
    const cocService = {
      getClan: vi.fn(),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Tracked Clan", shortName: "TC", clanRoleId, leadRoleId: null },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: clanTag,
          discordRoleId: clanRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshRole({
        guild,
        guildId: "111111111111111111",
        discordRoleId: clanRoleId,
        cocService: cocService as any,
      }),
    ).rejects.toThrow("Discord returned only 1/2 members");

    expect(cocService.getClan).not.toHaveBeenCalled();
    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(prismaMock.autoRolePendingRemoval.upsert).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
  });

  it("refreshes a tracked-clan lead role from the owning clan profile without player fanout", async () => {
    const leadRoleId = "222222222222222222";
    const clanTag = "#2QG2C08UP";
    const currentHolderId = "111111111111111111";
    const leaderUserId = "333333333333333333";
    const coLeaderUserId = "444444444444444444";
    const memberUserId = "555555555555555555";
    const elderUserId = "666666666666666666";
    const currentHolder = makeMember(currentHolderId, [leadRoleId]);
    const leaderUser = makeMember(leaderUserId);
    const coLeaderUser = makeMember(coLeaderUserId);
    const memberUser = makeMember(memberUserId, [leadRoleId]);
    const elderUser = makeMember(elderUserId, [leadRoleId]);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [leaderUserId, leaderUser],
      [coLeaderUserId, coLeaderUser],
      [memberUserId, memberUser],
      [elderUserId, elderUser],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Lead Clan",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Leader Player",
                role: "leader",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
              makeClanMember({
                tag: "#GRJQ2222",
                name: "CoLeader Player",
                role: "coLeader",
                townHallLevel: 15,
                leagueName: "Master League I",
              }),
              makeClanMember({
                tag: "#QPYL0289",
                name: "Member Player",
                role: "member",
                townHallLevel: 14,
                leagueName: "Crystal League I",
              }),
              makeClanMember({
                tag: "#CJVU8899",
                name: "Elder Player",
                role: "elder",
                townHallLevel: 13,
                leagueName: "Gold League I",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: currentHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: leaderUserId,
            playerName: "Leader Player",
          }),
          makeLinkedAccount({
            playerTag: "#GRJQ2222",
            discordUserId: coLeaderUserId,
            playerName: "CoLeader Player",
          }),
          makeLinkedAccount({
            playerTag: "#QPYL0289",
            discordUserId: memberUserId,
            playerName: "Member Player",
          }),
          makeLinkedAccount({
            playerTag: "#CJVU8899",
            discordUserId: elderUserId,
            playerName: "Elder Player",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, name: "Lead Clan", shortName: "LC", leadRoleId }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leadRoleId,
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTag);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
    expect(currentHolder.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(memberUser.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(elderUser.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(leaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(coLeaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(memberUser.roles.add).not.toHaveBeenCalled();
    expect(elderUser.roles.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      evaluatedCount: 5,
      addedCount: 2,
      removedCount: 3,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("creates and later clears pending removal for an uncached stale tracked-clan lead holder", async () => {
    const leadRoleId = "222222222222222222";
    const clanTag = "#2QG2C08UP";
    const staleHolderId = "111111111111111111";
    const leaderUserId = "333333333333333333";
    const staleHolder = makeMember(staleHolderId, [leadRoleId]);
    const leaderUser = makeMember(leaderUserId);
    const fullMembers = new Map<string, GuildMemberLike>([
      [staleHolderId, staleHolder],
      [leaderUserId, leaderUser],
    ]);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers,
      roleIds: [leadRoleId],
      memberCount: 2,
    });
    const firstNow = new Date("2026-05-03T12:00:00.000Z");
    const secondNow = new Date("2026-05-04T12:01:00.000Z");
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Lead Clan",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Leader Player",
                role: "leader",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: staleHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: leaderUserId,
            playerName: "Leader Player",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, name: "Lead Clan", shortName: "LC", leadRoleId }]);
    prismaMock.autoRolePendingRemoval.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ruleId: "rule-1",
          discordRoleId: leadRoleId,
          firstMissingAt: firstNow,
          lastCheckedAt: firstNow,
        },
      ] as any);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
        clanRoleRemovalDelayMinutes: 1440,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: clanTag,
          discordRoleId: leadRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const firstResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leadRoleId,
      cocService: cocService as any,
      now: firstNow,
    });

    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getPlayerRaw).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(prismaMock.autoRolePendingRemoval.upsert).toHaveBeenCalledTimes(1);
    expect(firstResult).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 0,
      failedCount: 0,
    });

    const secondResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leadRoleId,
      cocService: cocService as any,
      now: secondNow,
    });

    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(2);
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(secondResult).toMatchObject({
      evaluatedCount: 2,
      addedCount: 0,
      removedCount: 1,
      failedCount: 0,
    });
  });

  it("aborts tracked-clan lead role refresh when one owning clan fetch fails", async () => {
    const leadRoleId = "222222222222222222";
    const clanTag = "#2QG2C08UP";
    const currentHolderId = "111111111111111111";
    const currentHolder = makeMember(currentHolderId, [leadRoleId]);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers: new Map([[currentHolderId, currentHolder]]),
      roleIds: [leadRoleId],
      memberCount: 1,
    });
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          throw new Error("tracked clan fetch failed");
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTag, name: "Lead Clan", shortName: "A", leadRoleId },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshRole({
        guild,
        guildId: "111111111111111111",
        discordRoleId: leadRoleId,
        cocService: cocService as any,
      }),
    ).rejects.toThrow("Tracked clan fetch failed");

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTag);
    expect(guild.members.fetch.mock.calls.filter((args: unknown[]) => args.length === 0)).toHaveLength(1);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
    expect(currentHolder.roles.remove).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("failed_clan_tags=#2QG2C08UP"),
        }),
      }),
    );
  });

  it("preserves a stale tracked-clan lead role during role refresh when stale removal is disabled", async () => {
    const leadRoleId = "222222222222222222";
    const clanTag = "#2QG2C08UP";
    const currentHolderId = "111111111111111111";
    const leaderUserId = "333333333333333333";
    const currentHolder = makeMember(currentHolderId, [leadRoleId]);
    const leaderUser = makeMember(leaderUserId);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [leaderUserId, leaderUser],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Lead Clan",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Leader Player",
                role: "leader",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: currentHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: leaderUserId,
            playerName: "Leader Player",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, name: "Lead Clan", shortName: "LC", leadRoleId }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leadRoleId,
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
    expect(currentHolder.roles.remove).not.toHaveBeenCalled();
    expect(currentHolder.__roleIds).toContain(leadRoleId);
    expect(leaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });
  });

  it("refreshes all tracked clans that share a lead role and evaluates both member lists", async () => {
    const leadRoleId = "222222222222222222";
    const clanTagA = "#2QG2C08UP";
    const clanTagB = "#GRJQ8899";
    const staleHolderId = "111111111111111111";
    const leaderUserId = "333333333333333333";
    const coLeaderUserId = "444444444444444444";
    const staleHolder = makeMember(staleHolderId, [leadRoleId]);
    const leaderUser = makeMember(leaderUserId);
    const coLeaderUser = makeMember(coLeaderUserId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [leaderUserId, leaderUser],
      [coLeaderUserId, coLeaderUser],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTagA) {
          return {
            tag: clanTagA,
            name: "Lead Clan A",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Leader Player",
                role: "leader",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
            ],
          };
        }
        if (tag === clanTagB) {
          return {
            tag: clanTagB,
            name: "Lead Clan B",
            memberList: [
              makeClanMember({
                tag: "#GRJQ2222",
                name: "CoLeader Player",
                role: "coLeader",
                townHallLevel: 15,
                leagueName: "Master League I",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayerRaw: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: staleHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: leaderUserId,
            playerName: "Leader Player",
          }),
          makeLinkedAccount({
            playerTag: "#GRJQ2222",
            discordUserId: coLeaderUserId,
            playerName: "CoLeader Player",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: clanTagA, name: "Lead Clan A", shortName: "A", leadRoleId },
      { tag: clanTagB, name: "Lead Clan B", shortName: "B", leadRoleId },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leadRoleId,
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(2);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTagA);
    expect(cocService.getClan).toHaveBeenCalledWith(clanTagB);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(playerCurrentService.refreshCurrentPlayersFromLiveTags).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(leaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(coLeaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 3,
      addedCount: 2,
      removedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("removes stale tracked-clan lead roles during a successful guild refresh", async () => {
    const leadRoleId = "222222222222222222";
    const clanTag = "#2QG2C08UP";
    const currentHolderId = "111111111111111111";
    const leaderUserId = "333333333333333333";
    const currentHolder = makeMember(currentHolderId, [leadRoleId]);
    const leaderUser = makeMember(leaderUserId);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [leaderUserId, leaderUser],
    ]));
    const cocService = {
      getClan: vi.fn(async (tag: string) => {
        if (tag === clanTag) {
          return {
            tag: clanTag,
            name: "Lead Clan",
            memberList: [
              makeClanMember({
                tag: "#QGRJ2222",
                name: "Leader Player",
                role: "leader",
                townHallLevel: 16,
                leagueName: "Legend League",
              }),
            ],
          };
        }
        throw new Error(`unexpected clan lookup ${tag}`);
      }),
      getPlayer: vi.fn(),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: currentHolderId,
            playerName: "Stale Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: leaderUserId,
            playerName: "Leader Player",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#PYLQ0289",
            playerName: "Stale Holder",
            currentClanTag: clanTag,
            role: "coLeader",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: clanTag, name: "Lead Clan", shortName: "LC", leadRoleId }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(currentHolder.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(currentHolder.__roleIds).not.toContain(leadRoleId);
    expect(leaderUser.roles.add).toHaveBeenCalledWith(leadRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("removes a tracked-clan lead role when the fresh roster downgrades the persisted leader", async () => {
    const { result, member, leadRoleId } = await refreshTrackedLeadGuildScenario({
      linkedAccounts: [
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: "111111111111111111",
          playerName: "Downgraded Leader",
        }),
      ],
      persistedPlayerCurrent: [
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Downgraded Leader",
          currentClanTag: "#2QG2C08UP",
          role: "leader",
        }),
      ],
      liveMembers: [
        makeClanMember({
          tag: "#PYLQ0289",
          name: "Downgraded Leader",
          role: "member",
        }),
        makeClanMember({
          tag: "#QGRJ2222",
          name: "Elder Member",
          role: "elder",
        }),
      ],
    });

    expect(member.roles.remove).toHaveBeenCalledWith(leadRoleId);
    expect(result.removedCount).toBe(1);
  });

  it("retains a tracked-clan lead role when another linked account is a current co-leader", async () => {
    const { result, member, leadRoleId } = await refreshTrackedLeadGuildScenario({
      linkedAccounts: [
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: "111111111111111111",
          playerName: "Departed Account",
        }),
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: "111111111111111111",
          playerName: "Current CoLeader",
        }),
      ],
      persistedPlayerCurrent: [
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Departed Account",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
        makePlayerCurrent({
          playerTag: "#QGRJ2222",
          playerName: "Current CoLeader",
          currentClanTag: "#2QG2C08UP",
          role: "member",
        }),
      ],
      liveMembers: [
        makeClanMember({
          tag: "#QGRJ2222",
          name: "Current CoLeader",
          role: "coLeader",
        }),
      ],
    });

    expect(member.roles.remove).not.toHaveBeenCalledWith(leadRoleId);
    expect(member.__roleIds).toContain(leadRoleId);
    expect(result.removedCount).toBe(0);
  });

  it("preserves a stale tracked-clan lead role during guild refresh when stale removal is disabled", async () => {
    const { result, member, leadRoleId } = await refreshTrackedLeadGuildScenario({
      removeStaleManagedRoles: false,
      linkedAccounts: [
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: "111111111111111111",
          playerName: "Departed Account",
        }),
      ],
      persistedPlayerCurrent: [
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Departed Account",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
      ],
      liveMembers: [
        makeClanMember({
          tag: "#QGRJ2222",
          name: "Ordinary Member",
          role: "member",
        }),
      ],
    });

    expect(member.roles.remove).not.toHaveBeenCalledWith(leadRoleId);
    expect(member.__roleIds).toContain(leadRoleId);
    expect(result.removedCount).toBe(0);
  });

  it("aborts a guild tracked-clan refresh before any lead-role removal when the live fetch fails", async () => {
    const failingCocService = {
      getClan: vi.fn(async () => {
        throw new Error("tracked clan fetch failed");
      }),
    };

    await expect(refreshTrackedLeadGuildScenario({
      cocService: failingCocService,
      linkedAccounts: [
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: "111111111111111111",
          playerName: "Departed Account",
        }),
      ],
      persistedPlayerCurrent: [
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Departed Account",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
      ],
      liveMembers: [],
    })).rejects.toThrow("Tracked clan fetch failed");
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
  });

  it("aborts a guild tracked-clan refresh when the returned roster is missing", async () => {
    await expect(refreshTrackedLeadGuildScenario({
      cocService: {
        getClan: vi.fn(async () => ({
          tag: "#2QG2C08UP",
          name: "Lead Clan",
          members: [],
        })),
      },
      linkedAccounts: [
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: "111111111111111111",
          playerName: "Departed Account",
        }),
      ],
      persistedPlayerCurrent: [
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Departed Account",
          currentClanTag: "#2QG2C08UP",
          role: "coLeader",
        }),
      ],
      liveMembers: [],
    })).rejects.toThrow("Tracked clan fetch failed");
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("reason=roster_missing"),
    );
  });

  it("aborts a guild tracked-clan refresh when a roster member role is missing", async () => {
    await assertMalformedTrackedGuildRosterAborts({
      clan: {
        tag: "#2QG2C08UP",
        name: "Lead Clan",
        memberList: [{ tag: "#QGRJ2222", name: "Unknown Rank" }],
      },
      reason: "roster_member_role_invalid",
    });
  });

  it("aborts a guild tracked-clan refresh when a roster member role is unrecognized", async () => {
    await assertMalformedTrackedGuildRosterAborts({
      clan: {
        tag: "#2QG2C08UP",
        name: "Lead Clan",
        memberList: [{ tag: "#QGRJ2222", name: "Unknown Rank", role: "chief" }],
      },
      reason: "roster_member_role_invalid",
    });
  });

  it("aborts a guild tracked-clan refresh when the live roster is empty", async () => {
    await assertMalformedTrackedGuildRosterAborts({
      clan: {
        tag: "#2QG2C08UP",
        name: "Lead Clan",
        memberList: [],
      },
      reason: "roster_empty",
    });
  });

  it("aborts a tracked-clan lead-role refresh when the returned roster is unusable", async () => {
    await assertMalformedTrackedRoleRefreshAborts({
      roleId: "222222222222222222",
      roleField: "leadRoleId",
    });
  });

  it("aborts a tracked-clan clan-role refresh when the returned roster is unusable", async () => {
    await assertMalformedTrackedRoleRefreshAborts({
      roleId: "333333333333333333",
      roleField: "clanRoleId",
    });
  });

  it("does not remove tracked-clan lead roles during a non-lead role refresh", async () => {
    const managedRoleId = "222222222222222222";
    const leadRoleId = "444444444444444444";
    const currentHolderId = "111111111111111111";
    const qualifyingUserId = "333333333333333333";
    const currentHolder = makeMember(currentHolderId, [managedRoleId, leadRoleId]);
    const qualifyingMember = makeMember(qualifyingUserId);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [qualifyingUserId, qualifyingMember],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: currentHolderId,
            playerName: "Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: qualifyingUserId,
            playerName: "Qualifier",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", name: "Lead Clan", shortName: "LC", leadRoleId }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlPlayerClanSeason.findMany.mockImplementation(async ({ where }: any) => {
      if (!where.cwlClanTag.in.includes("#2QG2C08UP")) return [];
      return [
        {
          id: 1,
          season: "2026-04",
          playerTag: "#QGRJ2222",
          cwlClanTag: "#2QG2C08UP",
          playerName: "Qualifier",
          townHall: 16,
          daysParticipated: 2,
          lastRoundDay: 1,
          createdAt: new Date("2026-04-01T00:00:00.000Z"),
          updatedAt: new Date("2026-04-01T00:00:00.000Z"),
        },
      ];
    });
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: managedRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: managedRoleId,
    });

    expect(currentHolder.roles.remove).toHaveBeenCalledWith(managedRoleId);
    expect(currentHolder.roles.remove).not.toHaveBeenCalledWith(leadRoleId);
    expect(currentHolder.__roleIds).toContain(leadRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(managedRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
  });

  it("uses current-season tracked CWL member tags for family and CWL clan roles", async () => {
    const familyRoleId = "222222222222222222";
    const cwlClanRoleId = "333333333333333333";
    const fwaMemberId = "111111111111111111";
    const cwlMemberId = "444444444444444444";
    const outsiderId = "555555555555555555";
    const fwaMember = makeMember(fwaMemberId);
    const cwlMember = makeMember(cwlMemberId);
    const outsider = makeMember(outsiderId);
    const guild = makeGuild(new Map([
      [fwaMemberId, fwaMember],
      [cwlMemberId, cwlMember],
      [outsiderId, outsider],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: fwaMemberId,
          playerName: "FWA Member",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: cwlMemberId,
          playerName: "CWL Member",
        }),
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: outsiderId,
          playerName: "Outsider",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UP",
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        playerTag: "#PYLQ0289",
      },
    ]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        memberList: [{ tag: "#PYLQ0289", role: "member" }],
      }),
    };
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        familyRoleId,
        cwlClanRoleId,
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
    });

    expect(cwlRegistryMock.resolveCurrentCwlSeasonKey).toHaveBeenCalled();
    expect(prismaMock.cwlTrackedClan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { season: "2026-04" },
        select: { tag: true },
      }),
    );
    expect(prismaMock.cwlEventClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { clanTag: { in: ["#2QG2C08UP"] } },
        select: { clanTag: true, playerTag: true },
      }),
    );
    expect(prismaMock.cwlRoundMemberCurrent.findMany).not.toHaveBeenCalled();
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(fwaMember.roles.add).toHaveBeenCalledWith(familyRoleId);
    expect(cwlMember.roles.add).toHaveBeenCalledWith(familyRoleId);
    expect(cwlMember.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(outsider.roles.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      evaluatedCount: 3,
      addedCount: 3,
      removedCount: 0,
    });
  });

  it("preserves an existing Legend role on missing league data and removes it on a known demotion", async () => {
    const leagueRoleId = "222222222222222222";
    const holderId = "111111111111111111";
    const holder = makeMember(holderId, [leagueRoleId]);
    const guild = makeGuild(new Map([[holderId, holder]]), [leagueRoleId]);
    let leagueName: string | null = null;

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: holderId,
          playerName: "Legend Holder",
        }),
      ], where),
    );
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerCurrentRows([
        makePlayerCurrent({
          playerTag: "#PYLQ0289",
          playerName: "Legend Holder",
          leagueName,
        }),
      ], where),
    );
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ applyNicknames: false, removeStaleManagedRoles: true }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const unknownResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
    });
    expect(holder.roles.remove).not.toHaveBeenCalledWith(leagueRoleId);
    expect(unknownResult.removedCount).toBe(0);

    leagueName = "Golem League 19";
    const knownResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
    });
    expect(holder.roles.remove).toHaveBeenCalledWith(leagueRoleId);
    expect(knownResult.removedCount).toBe(1);
  });

  it("preserves a league role when the persisted known league observation is stale", async () => {
    const leagueRoleId = "222222222222222222";
    const holderId = "111111111111111111";
    const now = new Date("2026-08-11T12:00:00.000Z");
    const holder = makeMember(holderId, [leagueRoleId]);
    const guild = makeGuild(new Map([[holderId, holder]]), [leagueRoleId]);
    let current = makePlayerCurrent({
      playerTag: "#PYLQ0289",
      playerName: "Legend Holder",
      leagueName: "Legend League",
      lastFetchedAt: new Date("2026-08-11T00:00:00.000Z"),
      lastSource: "live_refresh",
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: holderId,
          playerName: "Legend Holder",
        }),
      ], where),
    );
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerCurrentRows([current], where),
    );
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ applyNicknames: false, removeStaleManagedRoles: true }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
      now,
    });
    expect(holder.roles.remove).not.toHaveBeenCalledWith(leagueRoleId);

    current = makePlayerCurrent({
      playerTag: "#PYLQ0289",
      playerName: "Legend Holder",
      leagueName: "Golem League 19",
      lastFetchedAt: now,
      lastSource: "live_refresh",
    });
    await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
      now,
    });
    expect(holder.roles.remove).toHaveBeenCalledWith(leagueRoleId);
  });

  it("refreshes a generic LEAGUE role from linked members without a full guild fetch", async () => {
    const leagueRoleId = "222222222222222222";
    const holderId = "111111111111111111";
    const legendUserId = "444444444444444444";
    const holder = makeMember(holderId, [leagueRoleId]);
    const legendUser = makeMember(legendUserId);
    const guild = makeGuild(new Map([[holderId, holder]]), [leagueRoleId], 2);
    guild.members.fetch = vi.fn(async (discordUserId?: string) => {
      if (discordUserId === legendUserId) {
        return legendUser;
      }
      return guild.members.cache.get(String(discordUserId ?? "")) ?? null;
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: legendUserId,
            playerName: "Legend User",
          }),
          makeLinkedAccount({
            playerTag: "#GRJQ2222",
            discordUserId: holderId,
            playerName: "Gold Holder",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#PYLQ0289",
            playerName: "Legend User",
            leagueName: "Legend III",
          }),
          makePlayerCurrent({
            playerTag: "#GRJQ2222",
            playerName: "Gold Holder",
            leagueName: "Gold League",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
    });

    expect(guild.members.fetch.mock.calls.some((args: unknown[]) => args.length === 0)).toBe(false);
    expect(guild.members.fetch).toHaveBeenCalledWith(legendUserId);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(holder.roles.remove).toHaveBeenCalledWith(leagueRoleId);
    expect(legendUser.roles.add).toHaveBeenCalledWith(leagueRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      failedCount: 0,
    });
  });

  it("marks a generic LEAGUE role refresh as partial when one fetched candidate is stale but still applies the loaded candidate", async () => {
    const leagueRoleId = "222222222222222222";
    const holderId = "111111111111111111";
    const legendUserId = "444444444444444444";
    const staleUserId = "555555555555555555";
    const holder = makeMember(holderId, [leagueRoleId]);
    const legendUser = makeMember(legendUserId);
    const guild = makeGuild(new Map([[holderId, holder]]), [leagueRoleId], 3);
    guild.members.fetch = vi.fn(async (discordUserId?: string) => {
      if (discordUserId === legendUserId) {
        return legendUser;
      }
      if (discordUserId === staleUserId) {
        throw new Error("member missing from guild");
      }
      return guild.members.cache.get(String(discordUserId ?? "")) ?? null;
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#GRJQ2222",
            discordUserId: holderId,
            playerName: "Gold Holder",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: legendUserId,
            playerName: "Legend User",
          }),
          makeLinkedAccount({
            playerTag: "#CJVU8899",
            discordUserId: staleUserId,
            playerName: "Stale User",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#GRJQ2222",
            playerName: "Gold Holder",
            leagueName: "Gold League",
          }),
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            playerName: "Legend User",
            leagueName: "Legend III",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: leagueRoleId,
    });

    expect(guild.members.fetch.mock.calls.some((args: unknown[]) => args.length === 0)).toBe(false);
    expect(guild.members.fetch).toHaveBeenCalledWith(legendUserId);
    expect(guild.members.fetch).toHaveBeenCalledWith(staleUserId);
    expect(holder.roles.remove).toHaveBeenCalledWith(leagueRoleId);
    expect(legendUser.roles.add).toHaveBeenCalledWith(leagueRoleId);
    expect(result.memberSourceSummary).toMatchObject({
      memberSourceMode: "partial_candidates",
      candidateUserCount: 3,
      targetedFetchRequestedCount: 2,
      targetedFetchSucceededCount: 1,
      targetedFetchFailedCount: 1,
    });
    expect(persistedStates()).toHaveLength(2);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
      failedCount: 0,
    });
  });

  it("falls back to targeted fetches when bulk hydration is rate limited and grants Legend League from persisted Legend III", async () => {
    const leagueRoleId = "222222222222222222";
    const cachedMemberId = "111111111111111111";
    const legendUserId = "444444444444444444";
    const cachedMember = makeMember(cachedMemberId);
    const legendUser = makeMember(legendUserId);
    const guild = makeGuild(new Map([[cachedMemberId, cachedMember]]), [leagueRoleId], 2);
    guild.members.fetch = vi.fn(async (arg?: unknown) => {
      if (typeof arg !== "string") {
        throw new Error("Request with opcode 8 was rate limited. Retry after 20 seconds.");
      }
      if (arg === legendUserId) {
        return legendUser;
      }
      return guild.members.cache.get(arg) ?? null;
    });

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: legendUserId,
            playerName: "Legend User",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            playerName: "Legend User",
            leagueName: "Legend III",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(bulkFetchCalls(guild)).toHaveLength(1);
    expect(guild.members.fetch).toHaveBeenCalledWith(legendUserId);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(legendUser.roles.add).toHaveBeenCalledWith(leagueRoleId);
    expect(result).toMatchObject({
      evaluatedCount: expect.any(Number),
      addedCount: 1,
      removedCount: 0,
    });
    expect(result.memberSourceSummary).toMatchObject({
      cacheCoverageComplete: false,
      memberSourceMode: "targeted_candidates",
    });
  });

  it("does not grant from persisted leagueName when tracked-clan roster data has no league payload", async () => {
    const leagueRoleId = "222222222222222222";
    const memberId = "111111111111111111";
    const member = makeMember(memberId);
    const guild = makeGuild(new Map([[memberId, member]]), [leagueRoleId]);

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: memberId,
            playerName: "Tracked Member",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#QGRJ2222",
            playerName: "Tracked Member",
            leagueName: "Legend III",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#QGRJ2222",
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => {
        if (clanTag === "#2QG2C08UP") {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              {
                tag: "#QGRJ2222",
                name: "Tracked Member",
                townHallLevel: 16,
                role: "member",
                league: null,
              },
            ],
          };
        }
        return null;
      }),
    } as any;
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService,
    });

    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(member.roles.add).not.toHaveBeenCalledWith(leagueRoleId);
    expect(cocService.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(result).toMatchObject({
      addedCount: 0,
      removedCount: 0,
    });
  });

  it("recognizes modern leagueTier payloads and rejects contradictory tracked roster facts", async () => {
    const leagueRoleId = "222222222222222222";
    const memberId = "111111111111111111";
    const member = makeMember(memberId);
    const guild = makeGuild(new Map([[memberId, member]]), [leagueRoleId]);

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#PYLQ0289",
            discordUserId: memberId,
            playerName: "Modern League Member",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#PYLQ0289",
            playerName: "Modern League Member",
            leagueName: null,
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => {
        if (clanTag === "#2QG2C08UP") {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              {
                tag: "#PYLQ0289",
                name: "Modern League Member",
                townHallLevel: 16,
                role: "member",
                leagueTier: { id: 105000034, name: "Legend III" },
              },
            ],
          };
        }
        return null;
      }),
    } as any;
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.LEAGUE,
          targetValue: "Legend League",
          discordRoleId: leagueRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService,
    });

    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(member.roles.add).toHaveBeenCalledWith(leagueRoleId);
    expect(cocService.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(result).toMatchObject({
      addedCount: 1,
      removedCount: 0,
    });

    cocService.getClan.mockImplementation(async (clanTag: string) => {
      if (clanTag === "#2QG2C08UP") {
        return {
          tag: clanTag,
          name: "Tracked Clan",
          memberList: [
            {
              tag: "#PYLQ0289",
              name: "Modern League Member",
              townHallLevel: 16,
              role: "member",
              leagueTier: { id: 105000034, name: "Legend III" },
              league: { name: "Champion I" },
            },
          ],
        };
      }
      return null;
    });

    await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService,
    });

    expect(member.roles.add).toHaveBeenCalledTimes(1);
  });

  it("does not fetch the full guild when the cache already covers every member", async () => {
    const verifiedRoleId = "222222222222222222";
    const memberId = "111111111111111111";
    const member = makeMember(memberId);
    const guild = makeGuild(new Map([[memberId, member]]), [verifiedRoleId], 1);

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#CUVJ8228",
            discordUserId: memberId,
            playerName: "Complete Cache Member",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerCurrentRows(
        [
          makePlayerCurrent({
            playerTag: "#CUVJ8228",
            playerName: "Complete Cache Member",
            leagueName: "Legend III",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.VERIFIED,
          targetValue: "__verified__",
          discordRoleId: verifiedRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(guild.members.fetch).not.toHaveBeenCalled();
    expect(member.roles.add).toHaveBeenCalledWith(verifiedRoleId);
    expect(result.memberSourceSummary).toMatchObject({
      cacheCoverageComplete: true,
      memberSourceMode: "cache_complete",
    });
  });

  it("suppresses visitor additions when the guild cache is incomplete but still removes visitor from family members", async () => {
    const visitorRoleId = "333333333333333333";
    const familyRoleId = "222222222222222222";
    const memberId = "111111111111111111";
    const visitorMemberId = "444444444444444444";
    const member = makeMember(memberId, [visitorRoleId]);
    const visitorMember = makeMember(visitorMemberId);
    const guild = makeGuild(
      new Map([
        [memberId, member],
        [visitorMemberId, visitorMember],
      ]),
      [familyRoleId, visitorRoleId],
      3,
    );

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#2QG2C08UP",
            discordUserId: memberId,
            playerName: "Family Member",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: visitorMemberId,
            playerName: "Visitor Member",
          }),
        ],
        where,
      );
    });
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UP",
      },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => {
        if (clanTag === "#2QG2C08UP") {
          return {
            tag: clanTag,
            name: "Tracked Clan",
            memberList: [
              {
                tag: "#2QG2C08UP",
                name: "Family Member",
                townHallLevel: 16,
                role: "member",
                league: { name: "Champion I" },
              },
            ],
          };
        }
        return null;
      }),
    } as any;
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: true,
        applyNicknames: false,
        removeStaleManagedRoles: false,
      }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: familyRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService,
    });

    expect(member.roles.remove).toHaveBeenCalledWith(visitorRoleId);
    expect(visitorMember.roles.add).not.toHaveBeenCalledWith(visitorRoleId);
    expect(result.memberSourceSummary).toMatchObject({
      cacheCoverageComplete: false,
      visitorRoleAdditionsSuppressed: true,
      memberSourceMode: "partial_candidates",
    });
  });

  it("adds visitor roles for non-family members and removes them from family members", async () => {
    const familyRoleId = "222222222222222222";
    const visitorRoleId = "333333333333333333";
    const trackedClanTag = "#2QG2C08UP";
    const familyMemberId = "111111111111111111";
    const visitorMemberId = "444444444444444444";
    const familyMember = makeMember(familyMemberId, [visitorRoleId]);
    const visitorMember = makeMember(visitorMemberId);
    const guild = makeGuild(
      new Map([
        [familyMemberId, familyMember],
        [visitorMemberId, visitorMember],
      ]),
      [familyRoleId, visitorRoleId],
    );

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows(
        [
          makeLinkedAccount({
            playerTag: "#2QG2C08UP",
            discordUserId: familyMemberId,
            playerName: "Family Member",
          }),
          makeLinkedAccount({
            playerTag: "#QGRJ2222",
            discordUserId: visitorMemberId,
            playerName: "Visitor Member",
          }),
        ],
        where,
      );
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: trackedClanTag, name: "Tracked Clan", shortName: "TC" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: trackedClanTag,
        playerTag: "#2QG2C08UP",
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        familyRoleId,
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: true,
        applyNicknames: false,
        removeStaleManagedRoles: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(familyMember.roles.remove).toHaveBeenCalledWith(visitorRoleId);
    expect(familyMember.roles.add).toHaveBeenCalledWith(familyRoleId);
    expect(visitorMember.roles.add).toHaveBeenCalledWith(visitorRoleId);
    expect(visitorMember.roles.remove).not.toHaveBeenCalledWith(visitorRoleId);
    expect(result.addedCount).toBe(2);
    expect(result.removedCount).toBe(1);
  });

  it("skips visitor role changes for bot members", async () => {
    const visitorRoleId = "333333333333333333";
    const botMemberId = "111111111111111111";
    const botMember = makeMember(botMemberId, [], true);
    const guild = makeGuild(new Map([[botMemberId, botMember]]), [visitorRoleId]);

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: true,
        applyNicknames: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(botMember.roles.add).not.toHaveBeenCalledWith(visitorRoleId);
    expect(botMember.roles.remove).not.toHaveBeenCalledWith(visitorRoleId);
    expect(result.addedCount).toBe(0);
    expect(result.removedCount).toBe(0);
  });

  it("includes nickname-excluded members in guild refreshes and cleans stale tracked-clan suffixes", async () => {
    const nicknameExcludeRoleId = "444444444444444444";
    const memberId = "111111111111111111";
    const member = makeMember(memberId, [nicknameExcludeRoleId]);
    member.nickname = "Tilonius | RR | ZG";
    member.displayName = "Tilonius | RR | ZG";
    const guild = makeGuild(new Map([[memberId, member]]), [nicknameExcludeRoleId]);

    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.trackedClan.findMany.mockResolvedValue([
      { tag: "#2QG2C08UP", name: "Zero Gravity", shortName: "ZG" },
      { tag: "#8PJLYRC8P", name: "Red Dawn", shortName: "RR" },
    ]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        applyNicknames: false,
        removeStaleManagedRoles: false,
        nicknameExcludeRoleIds: [nicknameExcludeRoleId],
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(member.setNickname).toHaveBeenCalledWith("Tilonius");
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(result.evaluatedCount).toBe(1);
    expect(result.memberResults[0]).toMatchObject({
      nicknameStatus: "changed",
      nicknameReason: `nickname excluded by role ${nicknameExcludeRoleId}`,
    });
  });

  it("treats members in the refreshed FWA set as family for visitor role removal", async () => {
    const visitorRoleId = "333333333333333333";
    const memberId = "111111111111111111";
    const visitorMember = makeMember(memberId, [visitorRoleId]);
    const guild = makeGuild(new Map([[memberId, visitorMember]]), [visitorRoleId]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => {
        if (clanTag === "#2QG2C08UP") {
          return {
            tag: "#2QG2C08UP",
            name: "Tracked Clan",
            memberList: [
              {
                tag: "#2QG2C08UP",
                name: "Visitor Member",
                townHallLevel: 16,
                role: "member",
                league: { name: "Champion I" },
              },
            ],
          };
        }
        return null;
      }),
    } as any;

    prismaMock.playerLink.findMany.mockResolvedValue([
      makeLinkedAccount({
        playerTag: "#2QG2C08UP",
        discordUserId: memberId,
        playerName: "Visitor Member",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: true,
        applyNicknames: false,
        removeStaleManagedRoles: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService,
    });

    expect(visitorMember.roles.add).not.toHaveBeenCalledWith(visitorRoleId);
    expect(visitorMember.roles.remove).toHaveBeenCalledWith(visitorRoleId);
    expect(result.addedCount).toBe(0);
    expect(result.removedCount).toBe(1);
  });

  it("leaves visitor roles unchanged when the visitor config is disabled", async () => {
    const familyRoleId = "222222222222222222";
    const visitorRoleId = "333333333333333333";
    const memberId = "111111111111111111";
    const member = makeMember(memberId, [visitorRoleId]);
    const guild = makeGuild(new Map([[memberId, member]]), [familyRoleId, visitorRoleId]);

    prismaMock.playerLink.findMany.mockResolvedValue([
      makeLinkedAccount({
        playerTag: "#QGRJ2222",
        discordUserId: memberId,
        playerName: "Visitor Member",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        familyRoleId,
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: false,
        applyNicknames: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(member.roles.add).not.toHaveBeenCalledWith(visitorRoleId);
    expect(member.roles.remove).not.toHaveBeenCalledWith(visitorRoleId);
    expect(result.addedCount).toBe(0);
    expect(result.removedCount).toBe(0);
  });

  it("skips visitor role changes cleanly when the configured role is missing", async () => {
    const visitorRoleId = "333333333333333333";
    const memberId = "111111111111111111";
    const member = makeMember(memberId);
    const guild = makeGuild(new Map([[memberId, member]]));

    prismaMock.playerLink.findMany.mockResolvedValue([
      makeLinkedAccount({
        playerTag: "#QGRJ2222",
        discordUserId: memberId,
        playerName: "Visitor Member",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP", name: "Tracked Clan", shortName: "TC" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        nonMemberRoleId: visitorRoleId,
        nonMemberEnabled: true,
        applyNicknames: false,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(member.roles.add).not.toHaveBeenCalledWith(visitorRoleId);
    expect(member.roles.remove).not.toHaveBeenCalledWith(visitorRoleId);
    expect(result.failedCount).toBe(0);
  });

  it("builds family role-scoped candidates from tracked member tags and current holders without resolving PlayerCurrent", async () => {
    const familyRoleId = "222222222222222222";
    const staleHolderId = "111111111111111111";
    const fwaCandidateId = "333333333333333333";
    const cwlCandidateId = "444444444444444444";
    const staleHolder = makeMember(staleHolderId, [familyRoleId]);
    const fwaCandidate = makeMember(fwaCandidateId);
    const cwlCandidate = makeMember(cwlCandidateId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [fwaCandidateId, fwaCandidate],
      [cwlCandidateId, cwlCandidate],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: staleHolderId,
          playerName: "Stale Holder",
        }),
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: fwaCandidateId,
          playerName: "FWA Candidate",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: cwlCandidateId,
          playerName: "CWL Candidate",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UP",
      },
    ]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        playerTag: "#PYLQ0289",
      },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        familyRoleId,
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: familyRoleId,
    });

    expect(prismaMock.playerLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          playerTag: { in: expect.arrayContaining(["#2QG2C08UP", "#PYLQ0289"]) },
        }),
      }),
    );
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(familyRoleId);
    expect(fwaCandidate.roles.add).toHaveBeenCalledWith(familyRoleId);
    expect(cwlCandidate.roles.add).toHaveBeenCalledWith(familyRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 3,
      addedCount: 2,
      removedCount: 1,
    });
  });

  it("builds cwl role-scoped candidates from tracked member tags and current holders without resolving PlayerCurrent", async () => {
    const cwlClanRoleId = "333333333333333333";
    const staleHolderId = "111111111111111111";
    const cwlCandidateId = "444444444444444444";
    const staleHolder = makeMember(staleHolderId, [cwlClanRoleId]);
    const cwlCandidate = makeMember(cwlCandidateId);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [cwlCandidateId, cwlCandidate],
    ]));
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        name: "CWL Clan",
        memberList: [{ tag: "#PYLQ0289", name: "CWL Candidate", role: "member" }],
      }),
    };

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: staleHolderId,
          playerName: "Stale Holder",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: cwlCandidateId,
          playerName: "CWL Candidate",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#PYLQ0289",
        playerTag: "#PYLQ0289",
      },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        cwlClanRoleId,
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    });

    expect(prismaMock.playerLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          playerTag: { in: ["#PYLQ0289"] },
        }),
      }),
    );
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(prismaMock.cwlRoundMemberCurrent.findMany).not.toHaveBeenCalled();
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(cwlClanRoleId);
    expect(cwlCandidate.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(result).toMatchObject({
      evaluatedCount: 2,
      addedCount: 1,
      removedCount: 1,
    });
  });

  it("removes the generic CWL clan role when the member is no longer in a tracked CWL clan", async () => {
    const cwlClanRoleId = "333333333333333333";
    const userId = "111111111111111111";
    const member = makeMember(userId, [cwlClanRoleId]);
    const guild = makeGuild(new Map([[userId, member]]));

    prismaMock.playerLink.findMany.mockResolvedValue([
      makeLinkedAccount({
        playerTag: "#PYLQ0289",
        discordUserId: userId,
        playerName: "CWL Member",
      }),
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        memberList: [{ tag: "#QGRJ2222", role: "member" }],
      }),
    };
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        cwlClanRoleId,
        applyNicknames: false,
        removeStaleManagedRoles: true,
      }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
    });

    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(member.roles.remove).toHaveBeenCalledWith(cwlClanRoleId);
    expect(result.removedCount).toBe(1);
    expect(result.addedCount).toBe(0);
  });

  it("uses only live current-season CWL rosters for the configured CWL role and leaves unrelated state untouched", async () => {
    const cwlClanRoleId = "333333333333333333";
    const unrelatedRoleId = "777777777777777777";
    const staleHolderId = "111111111111111111";
    const liveMemberOneId = "444444444444444444";
    const liveMemberTwoId = "555555555555555555";
    const staleHolder = makeMember(staleHolderId, [cwlClanRoleId]);
    staleHolder.nickname = "Manual Nickname";
    const liveMemberOne = makeMember(liveMemberOneId);
    const liveMemberTwo = makeMember(liveMemberTwoId, [unrelatedRoleId]);
    const guild = makeGuild(new Map([
      [staleHolderId, staleHolder],
      [liveMemberOneId, liveMemberOne],
      [liveMemberTwoId, liveMemberTwo],
    ]), [cwlClanRoleId, unrelatedRoleId]);
    const liveRosters = new Map([
      ["#PYLQ0289", [{ tag: "#PYLQ2222", name: "Live One", role: "member" }]],
      ["#GRJQ2222", [{ tag: "#GRJQ8888", name: "Live Two", role: "elder" }]],
    ]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => ({
        tag: clanTag,
        name: clanTag,
        memberList: liveRosters.get(clanTag as "#PYLQ0289" | "#GRJQ2222") ?? [],
      })),
    };
    const linkedAccounts = [
      makeLinkedAccount({ playerTag: "#HISTORICAL", discordUserId: staleHolderId, playerName: "Historical" }),
      makeLinkedAccount({ playerTag: "#PYLQ2222", discordUserId: liveMemberOneId, playerName: "Live One" }),
      makeLinkedAccount({ playerTag: "#GRJQ8888", discordUserId: liveMemberTwoId, playerName: "Live Two" }),
    ];

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows(linkedAccounts, where));
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#PYLQ0289" },
      { tag: "#PYLQ0289" },
      { tag: "#GRJQ2222" },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({
        cwlClanRoleId,
        verifiedRoleId: unrelatedRoleId,
        applyNicknames: true,
        removeStaleManagedRoles: true,
      }),
      rules: [makeRule({ discordRoleId: unrelatedRoleId })],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    });

    expect(cocService.getClan).toHaveBeenCalledTimes(2);
    expect(cocService.getClan).toHaveBeenCalledWith("#PYLQ0289");
    expect(cocService.getClan).toHaveBeenCalledWith("#GRJQ2222");
    expect(prismaMock.trackedClan.findMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlRoundMemberCurrent.findMany).not.toHaveBeenCalled();
    expect(prismaMock.cwlPlayerClanSeason.findMany).not.toHaveBeenCalled();
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
    expect(staleHolder.roles.remove).toHaveBeenCalledWith(cwlClanRoleId);
    expect(liveMemberOne.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(liveMemberTwo.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(liveMemberTwo.roles.remove).not.toHaveBeenCalledWith(unrelatedRoleId);
    expect(staleHolder.setNickname).not.toHaveBeenCalled();
    expect(liveMemberOne.setNickname).not.toHaveBeenCalled();
    expect(result).toMatchObject({ addedCount: 2, removedCount: 1, failedCount: 0 });
  });

  it("keeps manual and guild CWL refreshes on the same live membership source", async () => {
    const cwlClanRoleId = "333333333333333333";
    const staleHolderId = "111111111111111111";
    const liveMemberId = "444444444444444444";
    const staleHolder = makeMember(staleHolderId, [cwlClanRoleId]);
    const liveMember = makeMember(liveMemberId);
    const guild = makeGuild(
      new Map([
        [staleHolderId, staleHolder],
        [liveMemberId, liveMember],
      ]),
      [cwlClanRoleId],
    );
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        memberCount: 1,
        memberList: [{ tag: "#PYLQ2222", role: "member" }],
      }),
    };
    const linkedAccounts = [
      makeLinkedAccount({ playerTag: "#HISTORICAL", discordUserId: staleHolderId, playerName: "Historical" }),
      makeLinkedAccount({ playerTag: "#PYLQ2222", discordUserId: liveMemberId, playerName: "Live" }),
    ];
    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows(linkedAccounts, where));
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    prismaMock.cwlRoundMemberCurrent.findMany.mockResolvedValue([
      { clanTag: "#PYLQ0289", playerTag: "#HISTORICAL" },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, removeStaleManagedRoles: true, applyNicknames: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const manualResult = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    });
    const scheduledResult = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
      trigger: AutoRoleRunTrigger.SCHEDULED,
    });

    expect(manualResult).toMatchObject({ addedCount: 1, removedCount: 1 });
    expect(scheduledResult).toMatchObject({ addedCount: 0, removedCount: 0 });
    expect(staleHolder.roles.remove).toHaveBeenCalledTimes(1);
    expect(staleHolder.roles.add).not.toHaveBeenCalled();
    expect(liveMember.roles.add).toHaveBeenCalledTimes(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(2);
    expect(prismaMock.cwlRoundMemberCurrent.findMany).not.toHaveBeenCalled();
  });

  it("discovers and adds a newly eligible live CWL member outside the initial guild cache", async () => {
    const cwlClanRoleId = "333333333333333333";
    const liveMemberId = "444444444444444444";
    const liveMember = makeMember(liveMemberId);
    const guild = makeRoleRefreshGuild({
      initialMembers: new Map(),
      fullMembers: new Map([[liveMemberId, liveMember]]),
      roleIds: [cwlClanRoleId],
      memberCount: 1,
    });
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        memberCount: 1,
        memberList: [{ tag: "#PYLQ2222", role: "member" }],
      }),
    };
    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows([
        makeLinkedAccount({ playerTag: "#PYLQ2222", discordUserId: liveMemberId, playerName: "Live" }),
      ], where));
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, applyNicknames: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
      cocService: cocService as any,
    });

    expect(guild.members.fetch).toHaveBeenCalledWith(liveMemberId);
    expect(liveMember.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(result.addedCount).toBe(1);
    expect(cocService.getClan).toHaveBeenCalledTimes(1);
    expect(playerCurrentService.resolveCurrentPlayersForTags).not.toHaveBeenCalled();
  });

  it("aborts the configured CWL role refresh before mutations when any live roster fetch fails", async () => {
    const cwlClanRoleId = "333333333333333333";
    const holder = makeMember("111111111111111111", [cwlClanRoleId]);
    const guild = makeGuild(new Map([[holder.id, holder]]), [cwlClanRoleId]);
    const cocService = {
      getClan: vi.fn(async (clanTag: string) => {
        if (clanTag === "#GRJQ2222") throw new Error("CWL roster unavailable");
        return { tag: clanTag, memberList: [{ tag: "#LIVE", role: "member" }] };
      }),
    };
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([
      { tag: "#PYLQ0289" },
      { tag: "#GRJQ2222" },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, removeStaleManagedRoles: true, applyNicknames: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    })).rejects.toThrow("Tracked clan fetch failed");

    expect(holder.roles.add).not.toHaveBeenCalled();
    expect(holder.roles.remove).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
    expect(dozzleLogMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("event=cwl_role_roster_failure"),
    );
  });

  it("aborts the configured CWL role refresh when a live roster cannot be validated", async () => {
    const cwlClanRoleId = "333333333333333333";
    const holder = makeMember("111111111111111111", [cwlClanRoleId]);
    const guild = makeGuild(new Map([[holder.id, holder]]), [cwlClanRoleId]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({ tag: "#PYLQ0289", memberList: [{ tag: "#PYLQ2222" }] }),
    };
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, removeStaleManagedRoles: true, applyNicknames: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    })).rejects.toThrow("Tracked clan fetch failed");

    expect(holder.roles.remove).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "returns the wrong clan tag",
      clan: { tag: "#GRJQ2222", memberCount: 1, memberList: [{ tag: "#PYLQ2222", role: "member" }] },
    },
    {
      label: "reports an inconsistent member count",
      clan: { tag: "#PYLQ0289", memberCount: 2, memberList: [{ tag: "#PYLQ2222", role: "member" }] },
    },
  ])("aborts the configured CWL role refresh when a live roster $label", async ({ clan }) => {
    const cwlClanRoleId = "333333333333333333";
    const holder = makeMember("111111111111111111", [cwlClanRoleId]);
    const guild = makeGuild(new Map([[holder.id, holder]]), [cwlClanRoleId]);
    const cocService = { getClan: vi.fn().mockResolvedValue(clan) };
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, applyNicknames: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    })).rejects.toThrow("Tracked clan fetch failed");

    expect(holder.roles.add).not.toHaveBeenCalled();
    expect(holder.roles.remove).not.toHaveBeenCalled();
    expect(writeMemberStatesMock).not.toHaveBeenCalled();
  });

  it("keeps a stale CWL role when removal is disabled while still adding live eligible users", async () => {
    const cwlClanRoleId = "333333333333333333";
    const staleHolder = makeMember("111111111111111111", [cwlClanRoleId]);
    const liveMember = makeMember("444444444444444444");
    const guild = makeGuild(new Map([
      [staleHolder.id, staleHolder],
      [liveMember.id, liveMember],
    ]), [cwlClanRoleId]);
    const cocService = {
      getClan: vi.fn().mockResolvedValue({
        tag: "#PYLQ0289",
        memberList: [{ tag: "#PYLQ2222", role: "member" }],
      }),
    };
    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) =>
      filterPlayerLinkRows([
        makeLinkedAccount({ playerTag: "#HISTORICAL", discordUserId: staleHolder.id, playerName: "Stale" }),
        makeLinkedAccount({ playerTag: "#PYLQ2222", discordUserId: liveMember.id, playerName: "Live" }),
      ], where));
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#PYLQ0289" }]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ cwlClanRoleId, removeStaleManagedRoles: false, applyNicknames: true }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: cwlClanRoleId,
      cocService: cocService as any,
    });

    expect(staleHolder.roles.remove).not.toHaveBeenCalled();
    expect(liveMember.roles.add).toHaveBeenCalledWith(cwlClanRoleId);
    expect(staleHolder.setNickname).not.toHaveBeenCalled();
    expect(liveMember.setNickname).not.toHaveBeenCalled();
    expect(prismaMock.autoRolePendingRemoval.deleteMany).toHaveBeenCalled();
    for (const [call] of prismaMock.autoRolePendingRemoval.deleteMany.mock.calls) {
      expect(call.where.discordRoleId).toEqual({ in: [cwlClanRoleId] });
    }
    expect(result).toMatchObject({ addedCount: 1, removedCount: 0 });
  });

  it("preserves stale managed roles when stale removal is disabled", async () => {
    const managedRoleId = "222222222222222222";
    const currentHolderId = "111111111111111111";
    const qualifyingUserId = "333333333333333333";
    const currentHolder = makeMember(currentHolderId, [managedRoleId]);
    const qualifyingMember = makeMember(qualifyingUserId);
    const guild = makeGuild(new Map([
      [currentHolderId, currentHolder],
      [qualifyingUserId, qualifyingMember],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: currentHolderId,
          playerName: "Holder",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: qualifyingUserId,
          playerName: "Qualifier",
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([
      {
        id: 1,
        season: "2026-04",
        playerTag: "#PYLQ0289",
        cwlClanTag: "#2QG2C08UP",
        playerName: "Qualifier",
        townHall: 16,
        daysParticipated: 2,
        lastRoundDay: 1,
        createdAt: new Date("2026-04-01T00:00:00.000Z"),
        updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ] as any);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ removeStaleManagedRoles: false }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.CLAN,
          targetValue: "#2QG2C08UP",
          discordRoleId: managedRoleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: "111111111111111111",
      discordRoleId: managedRoleId,
    });

    expect(prismaMock.cwlPlayerClanSeason.findMany).toHaveBeenCalledTimes(1);
    expect(currentHolder.roles.remove).not.toHaveBeenCalled();
    expect(currentHolder.__roleIds).toContain(managedRoleId);
    expect(qualifyingMember.roles.add).toHaveBeenCalledWith(managedRoleId);
    expect(result.removedCount).toBe(0);
    expect(result.addedCount).toBe(1);
  });

  it("skips excluded users and excluded roles during a guild refresh", async () => {
    const verifiedRoleId = "222222222222222222";
    const excludedRoleId = "444444444444444444";
    const excludedUserId = "111111111111111111";
    const excludedRoleUserId = "333333333333333333";
    const normalUserId = "555555555555555555";

    const excludedUser = makeMember(excludedUserId);
    const excludedRoleUser = makeMember(excludedRoleUserId, [excludedRoleId]);
    const normalUser = makeMember(normalUserId);
    const guild = makeGuild(new Map([
      [excludedUserId, excludedUser],
      [excludedRoleUserId, excludedRoleUser],
      [normalUserId, normalUser],
    ]));

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: excludedUserId,
          playerName: "Excluded User",
        }),
        makeLinkedAccount({
          playerTag: "#PYLQ0289",
          discordUserId: excludedRoleUserId,
          playerName: "Excluded Role User",
        }),
        makeLinkedAccount({
          playerTag: "#QGRJ2222",
          discordUserId: normalUserId,
          playerName: "Normal User",
          verified: false,
        }),
      ], where);
    });
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2QG2C08UP" }]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#2QG2C08UP",
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#PYLQ0289",
      },
    ]);
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ removeStaleManagedRoles: true }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.VERIFIED,
          targetValue: "__verified__",
          discordRoleId: verifiedRoleId,
        }),
      ],
      exclusions: {
        users: [{ discordUserId: excludedUserId, reason: "manual" }],
        roles: [{ discordRoleId: excludedRoleId, reason: "manual" }],
      },
    } as any);

    const result = await autoRoleRefreshService.refreshGuild({
      guild,
      guildId: "111111111111111111",
    });

    expect(excludedUser.roles.add).not.toHaveBeenCalled();
    expect(excludedRoleUser.roles.add).not.toHaveBeenCalled();
    expect(normalUser.roles.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      evaluatedCount: 3,
      addedCount: 0,
      skippedCount: 2,
      failedCount: 0,
    });
  });

  it("records a failed run when autorole is disabled", async () => {
    const guild = makeGuild(new Map());
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ enabled: false }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshGuild({
        guild,
        guildId: "111111111111111111",
      }),
    ).rejects.toThrow("Autorole is disabled for this guild.");

    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("Autorole is disabled for this guild."),
        }),
      }),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("event=autorole_run_failed"),
    );
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  it("finalizes a failed refresh run exactly once when a pass step throws", async () => {
    const userId = "111111111111111111";
    const roleId = "222222222222222222";
    const member = makeMember(userId);
    const guild = makeGuild(new Map([[userId, member]]), [roleId]);

    prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => {
      return filterPlayerLinkRows([
        makeLinkedAccount({
          playerTag: "#2QG2C08UP",
          discordUserId: userId,
          playerName: "Alpha",
          verified: true,
        }),
      ], where);
    });
    writeMemberStatesMock.mockRejectedValueOnce(new Error("member state boom"));
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ removeStaleManagedRoles: false }),
      rules: [
        makeRule({
          type: AutoRoleRuleType.VERIFIED,
          targetValue: "__verified__",
          discordRoleId: roleId,
        }),
      ],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshGuild({
        guild,
        guildId: "111111111111111111",
      }),
    ).rejects.toThrow("member state boom");

    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("member state boom"),
        }),
      }),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledTimes(1);
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("event=autorole_run_failed"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("run_id=run-1"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("guild_id=111111111111111111"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("run_scope=GUILD"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("run_trigger=MANUAL"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("scope_target_id=none"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("status=FAILED"),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("member state boom"),
    );
  });

  it("records a failed run and blocks writes when the kill switch is enabled", async () => {
    const guild = makeGuild(new Map());
    vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
      config: makeConfig({ killSwitchEnabled: true }),
      rules: [],
      exclusions: { users: [], roles: [] },
    } as any);

    await expect(
      autoRoleRefreshService.refreshGuild({
        guild,
        guildId: "111111111111111111",
      }),
    ).rejects.toThrow("Autorole kill switch is enabled for this guild.");

    expect(prismaMock.autoRoleSyncRun.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "run-1" },
        data: expect.objectContaining({
          status: "FAILED",
          error: expect.stringContaining("Autorole kill switch is enabled for this guild."),
        }),
      }),
    );
    expect(dozzleLogMock.error).toHaveBeenCalledWith(
      expect.stringContaining("event=autorole_run_failed"),
    );
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });

  describe("guild-wide member hydration", () => {
    it("hydrates a cold cache with one bounded bulk request and matches a warm-cache refresh", async () => {
      const warm = makeHydrationScenario({ warm: true });
      const warmResult = await warm.refresh();
      expect(warm.guild.members.fetch).not.toHaveBeenCalled();
      expect(hydrationLogs()).toHaveLength(0);
      const warmPendingRemovals = prismaMock.autoRolePendingRemoval.upsert.mock.calls.length;

      prismaMock.autoRolePendingRemoval.upsert.mockClear();
      const cold = makeHydrationScenario();
      const coldResult = await cold.refresh();

      expect(cold.guild.members.fetch.mock.calls).toEqual([[{ time: 30_000 }]]);
      expect(cold.mutations()).toEqual(warm.mutations());
      expect(cold.visitor.roles.add).toHaveBeenCalledWith(HYDRATION_IDS.visitorRole);
      // The clan removal delay still holds the stale role after hydration.
      expect(cold.family.roles.remove).not.toHaveBeenCalledWith(HYDRATION_IDS.staleClanRole);
      expect(warmPendingRemovals).toBe(1);
      expect(prismaMock.autoRolePendingRemoval.upsert).toHaveBeenCalledTimes(1);
      expect(coldResult.memberSourceSummary).toEqual(warmResult.memberSourceSummary);
      expect(coldResult.memberSourceSummary).toMatchObject({
        memberSourceMode: "cache_complete",
        targetedFetchRequestedCount: 0,
        visitorRoleAdditionsSuppressed: false,
      });
      expect(hydrationLogs()).toEqual([
        expect.stringMatching(
          /outcome=complete duration_ms=\d+ bulk_request_count=1 guild_member_count=2 initial_cached_count=0 cached_count=2 coverage_complete=true fetched_count=2/,
        ),
      ]);
    });

    it.each([
      ["failed", async () => { throw new Error("gateway unavailable"); }],
      ["rate_limited", async () => { throw new Error("Request with opcode 8 was rate limited. Retry after 20 seconds."); }],
      ["incomplete", async () => new Map()],
    ])("keeps the targeted fallback and visitor suppression when hydration is %s", async (outcome, bulk) => {
      const scenario = makeHydrationScenario({ bulk: bulk as () => Promise<unknown> });

      const result = await scenario.refresh();

      expect(bulkFetchCalls(scenario.guild)).toHaveLength(1);
      expect(targetedFetchCalls(scenario.guild)).toHaveLength(2);
      expect(scenario.visitor.roles.add).not.toHaveBeenCalledWith(HYDRATION_IDS.visitorRole);
      expect(result.memberSourceSummary).toMatchObject({
        cacheCoverageComplete: false,
        visitorRoleAdditionsSuppressed: true,
        memberSourceMode: "partial_candidates",
        targetedFetchRequestedCount: 2,
      });
      expect(hydrationLogs()).toEqual([expect.stringContaining(`outcome=${outcome} `)]);
    });

    it("shares one bulk request between overlapping refreshes", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const scenario = makeHydrationScenario({
        bulk: async (fill) => {
          await gate;
          return fill();
        },
      });

      const first = scenario.refresh();
      const second = scenario.refresh();
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();
      await Promise.all([first, second]);

      expect(bulkFetchCalls(scenario.guild)).toHaveLength(1);
      expect(targetedFetchCalls(scenario.guild)).toHaveLength(0);
      expect(hydrationLogs()).toEqual(
        expect.arrayContaining([expect.stringContaining("outcome=shared_in_flight duration_ms=")]),
      );
    });

    it("does not repeat a failed bulk request until the cooldown and Discord retry delay pass", async () => {
      const startMs = Date.parse("2026-05-01T12:00:00.000Z");
      const clock = vi.spyOn(Date, "now").mockReturnValue(startMs);
      const scenario = makeHydrationScenario({
        bulk: async () => {
          throw Object.assign(new Error("Request with opcode 8 was rate limited."), {
            data: { retry_after: 120 },
          });
        },
      });

      await scenario.refresh();
      clock.mockReturnValue(startMs + 61_000);
      await scenario.refresh();
      expect(bulkFetchCalls(scenario.guild)).toHaveLength(1);
      expect(targetedFetchCalls(scenario.guild)).toHaveLength(4);
      expect(hydrationLogs()).toEqual(
        expect.arrayContaining([expect.stringContaining("outcome=skipped_cooldown")]),
      );

      clock.mockReturnValue(startMs + 121_000);
      await scenario.refresh();
      expect(bulkFetchCalls(scenario.guild)).toHaveLength(2);
    });

    const expectUnverifiedCoverage = (
      scenario: ReturnType<typeof makeHydrationScenario>,
      result: Awaited<ReturnType<ReturnType<typeof makeHydrationScenario>["refresh"]>>,
    ) => {
      expect(scenario.guild.members.cache.size).toBe(scenario.guild.memberCount);
      expect(scenario.visitor.roles.add).not.toHaveBeenCalledWith(HYDRATION_IDS.visitorRole);
      expect(result.memberSourceSummary).toMatchObject({
        cacheCoverageComplete: false,
        visitorRoleAdditionsSuppressed: true,
      });
      expect(result.memberSourceSummary?.memberSourceMode).not.toBe("cache_complete");
    };

    it("rejects a partial response even when it brings the cache to memberCount", async () => {
      const scenario: ReturnType<typeof makeHydrationScenario> = makeHydrationScenario({
        bulk: async () => {
          scenario.guild.members.cache.set(scenario.visitor.id, scenario.visitor);
          return new Map([[scenario.visitor.id, scenario.visitor]]);
        },
      });
      scenario.guild.members.cache.set(scenario.family.id, scenario.family);

      const result = await scenario.refresh();

      expectUnverifiedCoverage(scenario, result);
      expect(hydrationLogs()).toEqual([
        expect.stringMatching(/outcome=incomplete .*cached_count=2 coverage_complete=false fetched_count=1/),
      ]);
    });

    it("stays unverified after a failed request filled the cache, until a later request succeeds", async () => {
      const startMs = Date.parse("2026-05-01T12:00:00.000Z");
      const clock = vi.spyOn(Date, "now").mockReturnValue(startMs);
      let fail = true;
      const scenario = makeHydrationScenario({
        bulk: async (fill) => {
          const all = fill();
          if (fail) throw new Error("gateway chunk timeout");
          return all;
        },
      });

      expectUnverifiedCoverage(scenario, await scenario.refresh());
      expectUnverifiedCoverage(scenario, await scenario.refresh());
      expect(bulkFetchCalls(scenario.guild)).toHaveLength(1);

      fail = false;
      clock.mockReturnValue(startMs + 61_000);
      const recovered = await scenario.refresh();
      await scenario.refresh();

      expect(bulkFetchCalls(scenario.guild)).toHaveLength(2);
      expect(recovered.memberSourceSummary).toMatchObject({
        memberSourceMode: "cache_complete",
        visitorRoleAdditionsSuppressed: false,
      });
      expect(scenario.visitor.roles.add).toHaveBeenCalledWith(HYDRATION_IDS.visitorRole);
    });

    it("makes a refresh wait for the in-flight request even after the cache reaches memberCount", async () => {
      let fail: () => void = () => undefined;
      const gate = new Promise<void>((_resolve, reject) => {
        fail = () => reject(new Error("gateway chunk timeout"));
      });
      const scenario = makeHydrationScenario({
        bulk: async (fill) => {
          fill();
          return gate;
        },
      });

      const first = scenario.refresh();
      await vi.waitFor(() => expect(bulkFetchCalls(scenario.guild)).toHaveLength(1));
      expect(scenario.guild.members.cache.size).toBe(scenario.guild.memberCount);
      const second = scenario.refresh();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(prismaMock.autoRoleSyncRun.update).not.toHaveBeenCalled();
      fail();
      const results = await Promise.all([first, second]);

      for (const result of results) expectUnverifiedCoverage(scenario, result);
      expect(bulkFetchCalls(scenario.guild)).toHaveLength(1);
      expect(hydrationLogs()).toEqual(
        expect.arrayContaining([expect.stringContaining("shared_outcome=failed")]),
      );
    });
  });

  describe("member state batching", () => {
    const verifiedRoleId = "222222222222222222";
    const excludedRoleId = "999999999999999999";
    const userId = (index: number) => String(200000000000000000 + index).slice(0, 8) + String(index).padStart(10, "0");

    /** `noOp` members already hold the verified role; `changed` members receive it in this run. */
    function makeBatchScenario(input: { noOp: number; changed?: number; excluded?: number }) {
      const changed = input.changed ?? 0;
      const excluded = input.excluded ?? 0;
      const members = new Map<string, GuildMemberLike>();
      const links: ReturnType<typeof makeLinkedAccount>[] = [];
      for (let index = 0; index < input.noOp + changed + excluded; index += 1) {
        const id = userId(index);
        const roles =
          index >= input.noOp + changed ? [excludedRoleId] : index >= input.noOp ? [] : [verifiedRoleId];
        members.set(id, makeMember(id, roles));
        links.push(makeLinkedAccount({ playerTag: `#P${index}`, discordUserId: id, playerName: `P${index}` }));
      }
      prismaMock.playerLink.findMany.mockImplementation(async ({ where }: any) => filterPlayerLinkRows(links, where));
      vi.spyOn(autoRoleService, "getGuildStateSnapshot").mockResolvedValue({
        config: makeConfig({ applyNicknames: false }),
        rules: [makeRule({ discordRoleId: verifiedRoleId })],
        exclusions: { users: [], roles: [{ discordRoleId: excludedRoleId }] },
      } as any);
      const guild = makeGuild(members, [verifiedRoleId, excludedRoleId]);
      const refresh = () => autoRoleRefreshService.refreshGuild({ guild, guildId: "111111111111111111" });
      return { guild, members, refresh };
    }

    const batchSizes = () => writeMemberStatesMock.mock.calls.map((args: unknown[]) => (args[0] as unknown[]).length);

    it("batches skipped members, writes changes at once and flushes before completion", async () => {
      const scenario = makeBatchScenario({ noOp: 450, changed: 2, excluded: 3 });

      const result = await scenario.refresh();

      expect(result).toMatchObject({ evaluatedCount: 455, addedCount: 2, skippedCount: 453 });
      expect(batchSizes()).toEqual([200, 200, 1, 1, 53]);
      expect(persistedStates().filter((row) => row.lastAppliedAt !== null)).toHaveLength(2);
      expect(persistedStates().filter((row) => row.lastError?.startsWith("excluded role"))).toHaveLength(3);
      expect(new Set(persistedStates().map((row) => row.discordUserId)).size).toBe(455);
      const lastWriteOrder = Math.max(...writeMemberStatesMock.mock.invocationCallOrder);
      expect(lastWriteOrder).toBeLessThan(prismaMock.autoRoleSyncRun.update.mock.invocationCallOrder[0]!);
    });

    it("flushes pending rows and keeps the original error when a later member fails", async () => {
      const scenario = makeBatchScenario({ noOp: 3, changed: 1 });
      writeMemberStatesMock.mockRejectedValueOnce(new Error("member state boom"));

      await expect(scenario.refresh()).rejects.toThrow("member state boom");

      expect(batchSizes()).toEqual([1, 3]);
      expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "FAILED", error: "member state boom" }) }),
      );
    });

    it("fails the run when a batch write fails and does not retry that batch", async () => {
      const scenario = makeBatchScenario({ noOp: 250 });
      writeMemberStatesMock.mockRejectedValueOnce(new Error("batch boom"));

      await expect(scenario.refresh()).rejects.toThrow("batch boom");

      expect(batchSizes()).toEqual([200]);
      expect(prismaMock.autoRoleSyncRun.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
      );
    });
  });
});
