import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (arg: any) => {
    if (typeof arg === "function") {
      return arg(prismaMock);
    }
    if (Array.isArray(arg)) {
      return Promise.all(arg);
    }
    return arg;
  }),
  roster: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
  },
  rosterGuildConfig: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  rosterGroup: {
    createMany: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  },
  rosterSignup: {
    findMany: vi.fn(),
    count: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  trackedClan: {
    findMany: vi.fn(),
  },
  raidTrackedClan: {
    findMany: vi.fn(),
  },
  playerLink: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
    upsert: vi.fn(),
  },
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaClanCatalog: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: {
    findMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
  cwlTrackedClan: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    createMany: vi.fn(),
    updateMany: vi.fn(),
  },
  cwlEventClan: {
    findMany: vi.fn(),
  },
  cwlRotationPlan: {
    updateMany: vi.fn(),
  },
  cwlPlayerClanSeason: {
    findMany: vi.fn(),
  },
  todoPlayerSnapshot: {
    findMany: vi.fn(),
    aggregate: vi.fn(),
    upsert: vi.fn(),
  },
}));

const playerLinkServiceMock = vi.hoisted(() => ({
  listPlayerLinksForDiscordUser: vi.fn(),
}));

const cwlStateServiceMock = vi.hoisted(() => ({
  listSeasonRosterForClan: vi.fn(),
  getCurrentRoundForClan: vi.fn(),
  refreshTrackedCwlStateForClan: vi.fn(),
}));

const cocServiceMock = vi.hoisted(() => ({
  getClan: vi.fn(),
  getPlayerRaw: vi.fn(),
}));

const fwaClanMembersSyncServiceMock = vi.hoisted(() => ({
  refreshCurrentClanMembersForClanTags: vi.fn(),
}));

const todoSnapshotServiceMock = vi.hoisted(() => ({
  listSnapshotsByPlayerTags: vi.fn(),
  listSnapshotsByClanTag: vi.fn(),
  refreshSnapshotsForPlayerTags: vi.fn(),
}));

const playerCurrentServiceMock = vi.hoisted(() => ({
  resolveCurrentPlayersForTags: vi.fn(),
  hydrateMissingCurrentPlayersForTags: vi.fn(),
  listPlayerCurrentByTags: vi.fn(),
  upsertPlayerCurrentFromLivePlayer: vi.fn(),
}));

const defermentServiceMock = vi.hoisted(() => ({
  listOpenDeferredWeightRowsByClanAndPlayerTags: vi.fn(),
  listRetiredDeferredWeightsByGuildAndPlayerTags: vi.fn(),
}));

function makeRosterEmojiClient(options?: { missing?: string[] }) {
  const makeEmoji = (name: string, rendered: string) => ({
    id: `${name}-id`,
    name,
    animated: false,
    toString: () => rendered,
  });

  const missing = new Set((options?.missing ?? []).map((entry) => String(entry).trim()).filter(Boolean));
  const emojis = new Map(
    [
      ["house", makeEmoji("house", "<:house:111>")],
      ["yes", makeEmoji("yes", "<:yes:901>")],
      ["no", makeEmoji("no", "<:no:902>")],
      ...Array.from({ length: 19 }, (_, index) => {
        const name = `th${index + 1}`;
        const id = name === "th19" ? "1572442203844902932" : `${index + 101}`;
        return missing.has(name) ? null : [name, makeEmoji(name, `<:${name}:${id}>`)] as const;
      }).filter((entry): entry is readonly [string, ReturnType<typeof makeEmoji>] => Boolean(entry)),
    ],
  );

  return {
    application: {
      fetch: vi.fn().mockResolvedValue(undefined),
      emojis: {
        fetch: vi.fn().mockResolvedValue(emojis),
      },
    },
  } as any;
}

function flattenComponentRows(components: any[]): any[] {
  return components.flatMap((row) => {
    const rowJson = row.toJSON?.() ?? row;
    return Array.isArray(rowJson?.components) ? rowJson.components : [];
  });
}

function getRosterSignupAccountOptions(panel: any): any[] {
  return flattenComponentRows(panel.components)
    .filter((component) => String(component?.custom_id ?? component?.customId ?? component?.data?.custom_id ?? component?.data?.customId ?? "").startsWith("roster-selection:account:"))
    .flatMap((component) => (Array.isArray(component?.options) ? component.options : []));
}

function getRosterSignupWeightInfoOptions(panel: any): any[] {
  return flattenComponentRows(panel.components)
    .filter((component) =>
      String(component?.custom_id ?? component?.customId ?? component?.data?.custom_id ?? component?.data?.customId ?? "").startsWith(
        "roster-selection:weight-info:",
      ),
    )
    .flatMap((component) => (Array.isArray(component?.options) ? component.options : []));
}

function makeValidRosterPlayerTag(index: number): string {
  const alphabet = ["0", "2", "8", "9"];
  const normalizedIndex = Math.max(0, Math.trunc(index));
  let remaining = normalizedIndex;
  const digits = [0, 0, 0, 0];
  for (let position = digits.length - 1; position >= 0; position -= 1) {
    digits[position] = remaining % alphabet.length;
    remaining = Math.trunc(remaining / alphabet.length);
  }
  return `#PQL${digits.map((digit) => alphabet[digit] ?? "0").join("")}`;
}

function makeResolvedPlayerCurrent(
  playerTag: string,
  townHall: number | null,
  overrides?: Partial<{
    currentWeight: number | null;
    currentWeightMeasuredAt: Date | null;
  }>,
): any {
  return {
    playerTag,
    playerName: null,
    townHall,
    currentClanTag: null,
    currentClanName: null,
    trophies: null,
    builderTrophies: null,
    warStars: null,
    expLevel: null,
    role: null,
    leagueName: null,
    currentWeight: overrides?.currentWeight ?? null,
    currentWeightSource: null,
    currentWeightMeasuredAt: overrides?.currentWeightMeasuredAt ?? null,
    achievementsJson: null,
    lastSeenAt: null,
    lastFetchedAt: null,
    lastSource: null,
    createdAt: null,
    updatedAt: null,
    source: townHall === null ? "missing" : "player_current",
    liveRefreshInvoked: false,
  };
}

function makePlayerCurrentMap(entries: Array<[string, number | null]>): Map<string, any> {
  return new Map(entries.map(([playerTag, townHall]) => [playerTag, makeResolvedPlayerCurrent(playerTag, townHall)] as const));
}

function makeDiscordClientWithMemberRoles(roleMap: Record<string, string[]>): any {
  return {
    guilds: {
      fetch: vi.fn(async (guildId: string) => ({
        members: {
          fetch: vi.fn(async (userId: string) => {
            const roleIds = roleMap[`${guildId}:${userId}`] ?? roleMap[userId] ?? [];
            return {
              roles: {
                cache: new Map(roleIds.map((roleId) => [roleId, { id: roleId } as const])),
              },
            };
          }),
        },
      })),
    },
  } as any;
}

function makeRosterRecord(overrides: Record<string, unknown> = {}): any {
  return {
    id: "roster-1",
    guildId: "guild-1",
    rosterType: "CWL",
    rosterCategory: "signup",
    title: "CWL Alpha Signup",
    clanTag: "#2QG2C08UP",
    startsAt: new Date("2026-04-20T00:00:00.000Z"),
    endsAt: null,
    visitorSignupOpensAt: null,
    timezone: "America/Los_Angeles",
    displayTimezone: "America/Los_Angeles",
    maxMembers: null,
    maxAccountsPerUser: null,
    minTownhall: null,
    maxTownhall: null,
    minimumWeight: null,
    requiredSignupRoleId: null,
    noRoleSignupLimit: 0,
    rosterRoleId: null,
    allowMultiSignup: true,
    sortBy: null,
    importMembers: false,
    lifecycleState: "OPEN",
    postedChannelId: null,
    postedMessageId: null,
    postedMessageUrl: null,
    postedAt: null,
    createdByDiscordUserId: "111111111111111111",
    updatedByDiscordUserId: "111111111111111111",
    createdAt: new Date("2026-04-20T00:00:00.000Z"),
    updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    ...overrides,
  };
}

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

vi.mock("../src/services/WeightInputDefermentService", () => ({
  formatPendingAge: (createdAt: Date, now: Date = new Date()) => {
    const totalHours = Math.floor(Math.max(0, now.getTime() - createdAt.getTime()) / (60 * 60 * 1000));
    return `${Math.floor(totalHours / 24)}d ${totalHours % 24}h`;
  },
  listOpenDeferredWeightRowsByClanAndPlayerTags:
    defermentServiceMock.listOpenDeferredWeightRowsByClanAndPlayerTags,
  listRetiredDeferredWeightsByGuildAndPlayerTags:
    defermentServiceMock.listRetiredDeferredWeightsByGuildAndPlayerTags,
}));

vi.mock("../src/services/PlayerLinkService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/PlayerLinkService")>(
    "../src/services/PlayerLinkService",
  );
  return {
    ...actual,
    listPlayerLinksForDiscordUser: playerLinkServiceMock.listPlayerLinksForDiscordUser,
  };
});

vi.mock("../src/services/CwlStateService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/CwlStateService")>(
    "../src/services/CwlStateService",
  );
  return {
    ...actual,
    cwlStateService: cwlStateServiceMock,
  };
});

vi.mock("../src/services/TodoSnapshotService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/TodoSnapshotService")>(
    "../src/services/TodoSnapshotService",
  );
  return {
    ...actual,
    todoSnapshotService: todoSnapshotServiceMock,
  };
});

vi.mock("../src/services/PlayerCurrentService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/PlayerCurrentService")>(
    "../src/services/PlayerCurrentService",
  );
  return {
    ...actual,
    playerCurrentService: playerCurrentServiceMock,
  };
});

vi.mock("../src/services/fwa-feeds/FwaClanMembersSyncService", async () => {
  const actual = await vi.importActual<typeof import("../src/services/fwa-feeds/FwaClanMembersSyncService")>(
    "../src/services/fwa-feeds/FwaClanMembersSyncService",
  );
  return {
    ...actual,
    FwaClanMembersSyncService: class {
      refreshCurrentClanMembersForClanTags = fwaClanMembersSyncServiceMock.refreshCurrentClanMembersForClanTags;
    },
  };
});

import {
  ROSTER_DEFAULT_GROUPS,
  ROSTER_DEFAULT_DISPLAY_COLUMNS,
  buildRosterSignupRoleRequirementLines,
  buildRosterMoveResultSummary,
  evaluateRosterDelayedSignupPolicy,
  formatRosterSignupEligibilityIssueBlock,
  formatRosterSignupEndStatus,
  formatRosterVisitorSignupStatus,
  isRosterSignupWindowOpen,
  parseRosterDisplayColumnsInput,
  rosterService,
  ROSTER_LIFECYCLE_STATE,
  resolveRosterDisplayColumns,
  type RosterDelayedSignupPolicyInput,
  type RosterDelayedSignupPolicyResult,
} from "../src/services/RosterService";
import { resolveCurrentCwlSeasonKey } from "../src/services/CwlRegistryService";
import { PLAYER_CURRENT_SIGNUP_MAX_AGE_MS } from "../src/services/PlayerCurrentService";
import * as rosterWeightServiceModule from "../src/services/RosterWeightService";

describe("RosterService", () => {
  function mockConflictLookupForLifecycleState(
    conflictLifecycleState: "ACTIVE" | "OPEN" | "CLOSED" | "ARCHIVED",
    options?: {
      conflictingTags?: string[];
      currentRosterTags?: string[];
      conflictRosterId?: string;
      conflictRosterTitle?: string;
    },
  ) {
    const conflictRosterId = options?.conflictRosterId ?? "conflicting-roster";
    const conflictRosterTitle = options?.conflictRosterTitle ?? "Champions CWL";
    const conflictingTags = new Set(options?.conflictingTags ?? ["#PQL0289"]);
    const currentRosterTags = new Set(options?.currentRosterTags ?? []);

    prismaMock.roster.findMany.mockImplementation(async (args: any) => {
      const lifecycleFilter = args?.where?.lifecycleState?.in as string[] | undefined;
      if (!Array.isArray(lifecycleFilter) || !lifecycleFilter.includes(conflictLifecycleState)) {
        return [];
      }

      return [
        {
          id: conflictRosterId,
          title: conflictRosterTitle,
          startsAt: new Date("2026-04-19T00:00:00.000Z"),
          createdAt: new Date("2026-04-18T00:00:00.000Z"),
        },
      ];
    });

    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterIds = args?.where?.rosterId?.in as string[] | undefined;
      if (Array.isArray(rosterIds)) {
        return rosterIds.includes(conflictRosterId)
          ? [...conflictingTags].map((playerTag) => ({
              playerTag,
              rosterId: conflictRosterId,
            }))
          : [];
      }

      const rosterId = String(args?.where?.rosterId ?? "");
      if (rosterId === "roster-1") {
        return [...currentRosterTags].map((playerTag) => ({ playerTag }));
      }

      return [];
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof prismaMock) => Promise<unknown>) =>
      callback(prismaMock as any),
    );
    prismaMock.roster.create.mockResolvedValue({ id: "roster-1" });
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      visitorSignupOpensAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    prismaMock.roster.findFirst.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      visitorSignupOpensAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        visitorSignupOpensAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        _count: {
          groups: 2,
          signups: 2,
        },
      },
    ]);
    prismaMock.roster.update.mockResolvedValue({} as never);
    prismaMock.roster.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.roster.delete.mockResolvedValue({} as never);
    prismaMock.$queryRaw.mockResolvedValue([
      { id: "roster-1", lifecycleState: "OPEN", endsAt: null, minimumWeight: null, maximumWeight: null },
    ]);
    prismaMock.rosterGroup.createMany.mockResolvedValue({ count: 2 });
    prismaMock.rosterGroup.findMany.mockResolvedValue([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
      {
        id: "group-substitute",
        key: "substitute",
        name: "Substitute",
        description: "Reserve roster members",
        sortOrder: 1,
      },
    ]);
    prismaMock.rosterGroup.findFirst.mockResolvedValue({
      id: "group-confirmed",
      key: "confirmed",
      name: "Confirmed",
      description: "Primary roster members",
      sortOrder: 0,
    });
    prismaMock.rosterSignup.findMany.mockResolvedValue([]);
    prismaMock.rosterSignup.count.mockResolvedValue(0);
    prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 0 });
    prismaMock.rosterSignup.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.rosterSignup.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.playerLink.findMany.mockResolvedValue([]);
    prismaMock.playerLink.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.upsert.mockResolvedValue({} as never);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaClanCatalog.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.upsert.mockResolvedValue({} as never);
    prismaMock.externalPlayerWeightCurrent.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({
      name: "CWL Alpha",
      leagueLabel: "Champion League II",
    });
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlEventClan.findMany.mockImplementation(async (args: any) => {
      const clanTags = Array.isArray(args?.where?.clanTag?.in) ? args.where.clanTag.in : [];
      return clanTags.map((clanTag: string) => ({
        clanTag,
        eventInstance: {
          id: `event-${clanTag.replace(/[^A-Z0-9]/g, "").toLowerCase()}`,
          season: resolveCurrentCwlSeasonKey(),
          anchorWarTag: `#WAR${clanTag.slice(-2)}`,
          firstObservedAt: new Date("2026-03-01T00:00:00.000Z"),
          lastObservedAt: new Date("2026-03-01T00:00:00.000Z"),
        },
      }));
    });
    prismaMock.cwlRotationPlan.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValue([]);
    prismaMock.todoPlayerSnapshot.findMany.mockResolvedValue([]);
    prismaMock.todoPlayerSnapshot.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _max: { lastUpdatedAt: null, updatedAt: null },
    });
    prismaMock.todoPlayerSnapshot.upsert.mockResolvedValue({} as never);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([]);
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([]);
    cwlStateServiceMock.getCurrentRoundForClan.mockResolvedValue(null);
    cwlStateServiceMock.refreshTrackedCwlStateForClan.mockResolvedValue({
      season: resolveCurrentCwlSeasonKey(),
      trackedClanCount: 1,
      refreshedClanCount: 1,
      currentRoundCount: 1,
      currentMemberCount: 1,
      historyRoundCount: 1,
      historyMemberCount: 1,
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([]);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([]);
    todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockResolvedValue({
      playerCount: 0,
      updatedCount: 0,
    });
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(new Map());
    playerCurrentServiceMock.hydrateMissingCurrentPlayersForTags.mockResolvedValue(new Map());
    playerCurrentServiceMock.upsertPlayerCurrentFromLivePlayer.mockResolvedValue(null);
    defermentServiceMock.listOpenDeferredWeightRowsByClanAndPlayerTags.mockResolvedValue(new Map());
    defermentServiceMock.listRetiredDeferredWeightsByGuildAndPlayerTags.mockResolvedValue(new Map());
    fwaClanMembersSyncServiceMock.refreshCurrentClanMembersForClanTags.mockResolvedValue({
      clanCount: 1,
      rowCount: 1,
      changedRowCount: 1,
      failedClans: [],
    });
    cocServiceMock.getClan.mockReset();
    cocServiceMock.getClan.mockResolvedValue({
      name: "CWL Alpha",
      warLeague: { name: "Champion League II" },
    });
  });

  it("creates a roster with default Confirmed and Substitute groups", async () => {
    await rosterService.createRoster({
      guildId: "guild-1",
      rosterType: "cwl",
      title: "CWL Alpha Signup",
      timezone: "PST",
      minimumWeight: 145000,
      maximumWeight: 180000,
      createdByDiscordUserId: "111111111111111111",
    });

    expect(prismaMock.roster.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          guildId: "guild-1",
          rosterType: "CWL",
          title: "CWL Alpha Signup",
          timezone: "America/Los_Angeles",
          displayTimezone: "America/Los_Angeles",
          minimumWeight: 145000,
          maximumWeight: 180000,
          topWarWeightSize: null,
        }),
      }),
    );
    expect(prismaMock.rosterGroup.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining(
        ROSTER_DEFAULT_GROUPS.map((group) =>
          expect.objectContaining({
            key: group.key,
            name: group.name,
          }),
        ),
      ),
    });
  });

  it("persists only the explicit Off, Top 15, or Top 30 display size", async () => {
    await rosterService.createRoster({ guildId: "guild-1", rosterType: "CWL", title: "CWL Alpha", topWarWeightSize: 30 });
    expect((prismaMock.roster.create.mock.calls.at(-1)?.[0] as any).data.topWarWeightSize).toBe(30);

    await expect(
      rosterService.createRoster({ guildId: "guild-1", rosterType: "CWL", title: "Invalid", topWarWeightSize: 20 }),
    ).rejects.toThrow("Top war weight display size must be Off, 15, or 30.");
  });

  it("rejects a minimum account weight above the maximum on create", async () => {
    await expect(
      rosterService.createRoster({
        guildId: "guild-1",
        rosterType: "FWA",
        title: "FWA signup",
        minimumWeight: 180001,
        maximumWeight: 180000,
      }),
    ).rejects.toThrow("Minimum account weight cannot be greater than maximum account weight.");
    expect(prismaMock.roster.create).not.toHaveBeenCalled();
  });

  it("rejects an invalid maximum account weight on create", async () => {
    await expect(
      rosterService.createRoster({
        guildId: "guild-1",
        rosterType: "FWA",
        title: "FWA signup",
        maximumWeight: 0,
      }),
    ).rejects.toThrow("maximum_weight must be a whole account weight from 1 to 2147483647.");
    expect(prismaMock.roster.create).not.toHaveBeenCalled();
  });

  it("keeps the built-in roster display column default in the new order", () => {
    expect(ROSTER_DEFAULT_DISPLAY_COLUMNS).toEqual([
      "townhall_icons",
      "discord_username",
      "player_name",
      "player_tag",
    ]);
  });

  it("parses, stores, and resets guild roster display columns through the service", async () => {
    const parsed = parseRosterDisplayColumnsInput(" townhall_icons, DISCORD_USERNAME, player_name, player_tag ");
    expect(parsed).toEqual({
      ok: true,
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
    });

    const duplicate = parseRosterDisplayColumnsInput("player_name,player_name");
    expect(duplicate).toEqual({
      ok: false,
      error: 'Duplicate roster column key "player_name". Use /roster show to view the valid column keys.',
    });

    const unknown = parseRosterDisplayColumnsInput("player_name,unknown_key");
    expect(unknown).toEqual({
      ok: false,
      error: 'Unknown roster column key "unknown_key". Use /roster show to view the valid column keys.',
    });

    prismaMock.rosterGuildConfig.upsert.mockResolvedValueOnce({
      guildId: "guild-1",
      defaultDisplayColumns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-06-22T13:00:00.000Z"),
      updatedAt: new Date("2026-06-22T13:00:00.000Z"),
    } as any);
    prismaMock.rosterGuildConfig.deleteMany.mockResolvedValueOnce({ count: 1 });

    await expect(
      rosterService.setRosterGuildDisplayColumns({
        guildId: "guild-1",
        displayColumns: parsed.ok ? parsed.columns : [],
        updatedByDiscordUserId: "111111111111111111",
      }),
    ).resolves.toEqual({
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      source: "server_override",
    });
    expect(prismaMock.rosterGuildConfig.upsert).toHaveBeenCalledWith({
      where: { guildId: "guild-1" },
      create: {
        guildId: "guild-1",
        defaultDisplayColumns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
        updatedByDiscordUserId: "111111111111111111",
      },
      update: {
        defaultDisplayColumns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
        updatedByDiscordUserId: "111111111111111111",
      },
    });

    await expect(
      rosterService.resetRosterGuildDisplayColumns({
        guildId: "guild-1",
      }),
    ).resolves.toEqual({
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      source: "built_in",
    });
    expect(prismaMock.rosterGuildConfig.deleteMany).toHaveBeenCalledWith({
      where: { guildId: "guild-1" },
    });
  });

  it("returns the built-in layout when resetting an already cleared guild override", async () => {
    prismaMock.rosterGuildConfig.deleteMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      rosterService.resetRosterGuildDisplayColumns({
        guildId: "guild-1",
      }),
    ).resolves.toEqual({
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      source: "built_in",
    });
    expect(prismaMock.rosterGuildConfig.deleteMany).toHaveBeenCalledWith({
      where: { guildId: "guild-1" },
    });
  });

  it("resolves explicit roster overrides before guild defaults and built-in fallback", () => {
    expect(
      resolveRosterDisplayColumns({
        rosterDisplayColumns: ["player_name", "discord_username", "player_tag"],
        guildDisplayColumns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      }),
    ).toEqual({
      columns: ["player_name", "discord_username", "player_tag"],
      source: "roster_override",
    });

    expect(
      resolveRosterDisplayColumns({
        rosterDisplayColumns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
        guildDisplayColumns: ["player_name", "discord_username"],
      }),
    ).toEqual({
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      source: "roster_override",
    });

    expect(
      resolveRosterDisplayColumns({
        rosterDisplayColumns: null,
        guildDisplayColumns: ["player_name", "discord_username"],
      }),
    ).toEqual({
      columns: ["player_name", "discord_username"],
      source: "server_override",
    });

    expect(
      resolveRosterDisplayColumns({
        rosterDisplayColumns: ["invalid" as any],
        guildDisplayColumns: ["player_name", "discord_username"],
      }),
    ).toEqual({
      columns: ["player_name", "discord_username"],
      source: "server_override",
    });

    expect(
      resolveRosterDisplayColumns({
        rosterDisplayColumns: null,
        guildDisplayColumns: ["invalid" as any],
      }),
    ).toEqual({
      columns: ["townhall_icons", "discord_username", "player_name", "player_tag"],
      source: "built_in",
    });
  });

  it("renders uncustomized rosters using the guild default display columns on post", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      visitorSignupOpensAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 50,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: null,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterGuildConfig.findUnique.mockResolvedValueOnce({
      defaultDisplayColumns: ["player_name", "discord_username", "player_tag"],
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      makePlayerCurrentMap([["#PQL0289", 16]]),
    );
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1");
    const description = String(payload?.embed.toJSON().description ?? "");
    const headerLine = description.split("\n").find((line) => line.startsWith("`PLAYER")) ?? "";

    expect(headerLine).toContain("PLAYER");
    expect(headerLine).toContain("USERNAME");
    expect(headerLine.indexOf("PLAYER")).toBeLessThan(headerLine.indexOf("USERNAME"));
    expect(headerLine.indexOf("USERNAME")).toBeLessThan(headerLine.indexOf("Player tag"));
  });

  it("stores null for visitor signup opening when omitted during roster create", async () => {
    await rosterService.createRoster({
      guildId: "guild-1",
      rosterType: "cwl",
      title: "CWL Alpha Signup",
      timezone: "PST",
      createdByDiscordUserId: "111111111111111111",
    });

    expect(prismaMock.roster.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          visitorSignupOpensAt: null,
        }),
      }),
    );
  });

  it("stores the provided visitor signup opening instant unchanged during roster create", async () => {
    const visitorSignupOpensAt = new Date("2026-05-01T17:30:00.000Z");

    await rosterService.createRoster({
      guildId: "guild-1",
      rosterType: "cwl",
      title: "CWL Alpha Signup",
      timezone: "PST",
      visitorSignupOpensAt,
      createdByDiscordUserId: "111111111111111111",
    });

    expect(prismaMock.roster.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          visitorSignupOpensAt,
        }),
      }),
    );
  });

  it("stores null for visitor signup opening when explicitly cleared during roster create", async () => {
    await rosterService.createRoster({
      guildId: "guild-1",
      rosterType: "cwl",
      title: "CWL Alpha Signup",
      timezone: "PST",
      visitorSignupOpensAt: null,
      createdByDiscordUserId: "111111111111111111",
    });

    expect(prismaMock.roster.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          visitorSignupOpensAt: null,
        }),
      }),
    );
  });

  it("rejects an invalid visitor signup opening instant during roster create", async () => {
    await expect(
      rosterService.createRoster({
        guildId: "guild-1",
        rosterType: "cwl",
        title: "CWL Alpha Signup",
        timezone: "PST",
        visitorSignupOpensAt: new Date("invalid") as any,
        createdByDiscordUserId: "111111111111111111",
      }),
    ).rejects.toThrow("visitorSignupOpensAt must be a valid Date.");
    expect(prismaMock.roster.create).not.toHaveBeenCalled();
  });

  it("hydrates CWL tracked-clan metadata while creating a CWL roster", async () => {
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });

    await rosterService.createRoster({
      guildId: "guild-1",
      rosterType: "cwl",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      timezone: "PST",
      createdByDiscordUserId: "111111111111111111",
      cocService: cocServiceMock as any,
    });

    const season = resolveCurrentCwlSeasonKey();
    expect(prismaMock.cwlTrackedClan.createMany).toHaveBeenCalledWith({
      data: [
        {
          season,
          tag: "#2QG2C08UP",
          name: null,
          leagueLabel: null,
        },
      ],
      skipDuplicates: true,
    });
    expect(cocServiceMock.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season,
        tag: "#2QG2C08UP",
        OR: [{ name: null }, { name: "" }, { leagueLabel: null }, { leagueLabel: "" }],
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League II",
      },
    });
  });

  it("renders signup role requirement helper lines for roster info and signup posts", () => {
    expect(
      buildRosterSignupRoleRequirementLines({
        requiredSignupRoleId: null,
        noRoleSignupLimit: 0,
      }),
    ).toEqual(["Required role: none"]);

    expect(
      buildRosterSignupRoleRequirementLines({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 3,
      }),
    ).toEqual(["Required role: <@&123456789012345678>", "No-role allowance: 3"]);
  });

  describe("RosterService signup window", () => {
    const now = new Date("2026-09-01T12:00:00.000Z");

    it.each([
      ["OPEN", null, true],
      ["ACTIVE", new Date("2026-09-01T12:00:01.000Z"), true],
      ["OPEN", new Date("2026-09-01T12:00:00.000Z"), false],
      ["ACTIVE", new Date("2026-08-31T23:59:59.000Z"), false],
      ["CLOSED", null, false],
      ["ARCHIVED", null, false],
    ] as const)("evaluates lifecycle and endsAt together (%s)", (lifecycleState, endsAt, expected) => {
      expect(isRosterSignupWindowOpen({ lifecycleState, endsAt }, now)).toBe(expected);
    });

    it("renders the configured deadline and closed state", () => {
      const endsAt = new Date("2026-09-01T13:00:00.000Z");
      expect(formatRosterSignupEndStatus({ endsAt, now })).toContain("Self-service signups close");
      expect(formatRosterSignupEndStatus({ endsAt, now: new Date(endsAt.getTime()) })).toBe(
        "Self-service signups: Closed",
      );
    });

    it("rejects a selection panel when an OPEN roster deadline has passed", async () => {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        ...makeRosterRecord(),
        endsAt: new Date("2026-09-01T11:59:59.000Z"),
        lifecycleState: "OPEN",
      } as any);

      const result = await rosterService.createRosterSignupSelectionPanel({
        rosterId: "roster-1",
        groupKey: "confirmed",
        discordUserId: "111111111111111111",
      });

      expect(result).toEqual({ outcome: "roster_closed", rosterId: "roster-1" });
      expect(prismaMock.rosterGroup.findMany).not.toHaveBeenCalled();
    });

    it("rechecks the deadline immediately before creating signup rows", async () => {
      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
        { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);
      prismaMock.roster.findUnique
        .mockResolvedValueOnce({
          ...makeRosterRecord(),
          rosterType: "FWA",
          endsAt: new Date("2030-01-01T00:00:00.000Z"),
          lifecycleState: "OPEN",
        } as any);
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: "roster-1",
          lifecycleState: "OPEN",
          endsAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      ]);

      const result = await rosterService.signupLinkedAccounts({
        rosterId: "roster-1",
        groupKey: "confirmed",
        discordUserId: "111111111111111111",
        playerTags: ["#PQL0289"],
      });

      expect(result.outcome).toBe("roster_closed");
      expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    });

    it.each([
      ["null", null, "OPEN"],
      ["future", new Date("2030-01-01T00:00:00.000Z"), "ACTIVE"],
    ] as const)("creates through the locked transaction for %s endsAt", async (_label, endsAt, lifecycleState) => {
      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
        { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);
      prismaMock.roster.findUnique.mockResolvedValueOnce(
        makeRosterRecord({ endsAt, lifecycleState }),
      );
      const events: string[] = [];
      const lockedRosterQuery = vi.fn(async () => {
        events.push("lock");
        return [{ id: "roster-1", lifecycleState, endsAt }];
      });
      const transactionCreateMany = vi.fn(async () => {
        events.push("create");
        return { count: 1 };
      });
      const transactionClient = {
        $queryRaw: lockedRosterQuery,
        rosterSignup: { createMany: transactionCreateMany },
      };
      prismaMock.$transaction.mockImplementationOnce(async (callback: (tx: any) => Promise<unknown>) =>
        callback(transactionClient),
      );

      const result = await rosterService.signupLinkedAccounts({
        rosterId: "roster-1",
        groupKey: "confirmed",
        discordUserId: "111111111111111111",
        playerTags: ["#PQL0289"],
      });

      expect(result.outcome).toBe("created");
      expect(events).toEqual(["lock", "create"]);
      expect(lockedRosterQuery).toHaveBeenCalledTimes(1);
      expect(String((lockedRosterQuery.mock.calls[0]?.[0] as any)?.sql ?? "")).toContain("FOR UPDATE");
      expect(transactionCreateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.any(Array), skipDuplicates: true }),
      );
      expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    });

    it.each([
      ["closed lifecycle", { lifecycleState: "CLOSED", endsAt: null }],
      ["expired deadline", { lifecycleState: "OPEN", endsAt: new Date("2026-01-01T00:00:00.000Z") }],
    ] as const)("writes no rows when the locked roster is %s", async (_label, lockedRoster) => {
      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
        { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);
      prismaMock.roster.findUnique.mockResolvedValueOnce(
        makeRosterRecord({ endsAt: new Date("2030-01-01T00:00:00.000Z"), lifecycleState: "OPEN" }),
      );
      const transactionCreateMany = vi.fn();
      const transactionClient = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: "roster-1", ...lockedRoster }]),
        rosterSignup: { createMany: transactionCreateMany },
      };
      prismaMock.$transaction.mockImplementationOnce(async (callback: (tx: any) => Promise<unknown>) =>
        callback(transactionClient),
      );

      const result = await rosterService.signupLinkedAccounts({
        rosterId: "roster-1",
        groupKey: "confirmed",
        discordUserId: "111111111111111111",
        playerTags: ["#PQL0289"],
      });

      expect(result.outcome).toBe("roster_closed");
      expect(transactionCreateMany).not.toHaveBeenCalled();
      expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    });

    it("conditionally closes only due OPEN or ACTIVE roster rows", async () => {
      const now = new Date("2026-09-01T12:00:00.000Z");
      prismaMock.roster.findMany.mockResolvedValueOnce([
        {
          ...makeRosterRecord(),
          lifecycleState: "ACTIVE",
          endsAt: new Date("2026-09-01T11:00:00.000Z"),
        },
      ] as any);
      prismaMock.roster.updateMany.mockResolvedValueOnce({ count: 1 });

      const result = await rosterService.closeDueRosters(now);

      expect(result).toMatchObject({ dueCount: 1, closedRosters: [{ id: "roster-1" }], failedCount: 0 });
      expect(prismaMock.roster.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            lifecycleState: { in: ["OPEN", "ACTIVE"] },
            endsAt: { lte: now },
          },
        }),
      );
      expect(prismaMock.roster.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "roster-1",
            lifecycleState: { in: ["OPEN", "ACTIVE"] },
            endsAt: { lte: now },
          },
          data: { lifecycleState: "CLOSED" },
        }),
      );
    });
  });

  it("signs up only the selected linked accounts and skips duplicates by player tag", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany
      .mockResolvedValueOnce([{ playerTag: "#PQL0289" }])
      .mockResolvedValueOnce([]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289", "#QGRJ2222"],
    });

    expect(result).toMatchObject({
      outcome: "created",
      rosterId: "roster-1",
      groupKey: "confirmed",
      groupName: "Confirmed",
      linkedTags: ["#PQL0289", "#QGRJ2222"],
      createdTags: ["#QGRJ2222"],
      duplicateTags: ["#PQL0289"],
      missingLinkedTags: [],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#QGRJ2222",
          playerName: "#QGRJ2222",
          discordUserId: "111111111111111111",
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("reports selected tags without a player link while creating linked tags", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289", "#QGRJ2222"],
    });

    expect(result).toMatchObject({
      outcome: "created",
      linkedTags: ["#PQL0289"],
      createdTags: ["#PQL0289"],
      duplicateTags: [],
      missingLinkedTags: ["#QGRJ2222"],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ playerTag: "#PQL0289" })],
      skipDuplicates: true,
    });
  });

  it("marks signup selection accounts below the minimum weight while keeping eligible accounts available", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Low Weight", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Eligible Weight", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#2QG2C08UP", linkedName: "Unknown Weight", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
      { playerTag: "#PQL0289", trophies: 5200 },
      { playerTag: "#QGRJ2222", trophies: 5400 },
      { playerTag: "#2QG2C08UP", trophies: 5000 },
    ] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag: "#QGRJ2222",
        weight: 165000,
        measuredAt: new Date("2026-04-20T02:00:00.000Z"),
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15, { currentWeight: 140000 })],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", 15, { currentWeight: 165000 })],
        ["#2QG2C08UP", makeResolvedPlayerCurrent("#2QG2C08UP", 15, { currentWeight: null })],
      ]),
    );

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const accountOptions = getRosterSignupAccountOptions(result.panel);
    const infoOptions = getRosterSignupWeightInfoOptions(result.panel);
    expect(accountOptions.map((option) => [option.value, option.description, option.default] as const)).toEqual([
      ["#QGRJ2222", "#QGRJ2222 | available", false],
    ]);
    expect(infoOptions.map((option) => [option.value, option.description] as const)).toEqual([
      ["#PQL0289", "#PQL0289 | ⚠️ below minimum weight"],
      ["#2QG2C08UP", "#2QG2C08UP | ⚠️ weight unavailable"],
    ]);
  });

  it("keeps a manual override eligible when FWA is below minimum weight", async () => {
    const playerTag = "#PQL0289";
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag, linkedName: "Manual Eligible", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      {
        playerTag,
        latestKnownWeight: 145000,
        lastSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
      },
    ] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
      { playerTag, trophies: 5200 },
    ] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag,
        weight: 160000,
        measuredAt: new Date("2026-04-22T09:00:00.000Z"),
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([
        [
          playerTag,
          makeResolvedPlayerCurrent(playerTag, 15, {
            currentWeight: 160000,
            currentWeightMeasuredAt: new Date("2026-04-22T09:00:00.000Z"),
          }),
        ],
      ]),
    );

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const accountOptions = getRosterSignupAccountOptions(result.panel);
    // The FWA catalog row is authoritative fallback evidence; a larger cached external value
    // cannot make the account eligible when the catalog weight is below the configured minimum.
    expect(accountOptions.map((option) => option.value)).toEqual(["none"]);
  });

  it("applies town hall and minimum weight gates together when both are configured", async () => {
    const playerTag = "#PQL0289";
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag, linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValue([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([[playerTag, makeResolvedPlayerCurrent(playerTag, 12, { currentWeight: 160000 })]]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([[playerTag, makeResolvedPlayerCurrent(playerTag, 12, { currentWeight: 160000 })]]),
    );

    const townhallBlocked = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(townhallBlocked).toMatchObject({
      outcome: "townhall_out_of_range",
      blockedTags: [playerTag],
    });

    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([
        [
          playerTag,
          makeResolvedPlayerCurrent(playerTag, 13, {
            currentWeight: 140000,
            currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
          }),
        ],
      ]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([
        [
          playerTag,
          makeResolvedPlayerCurrent(playerTag, 13, {
            currentWeight: 140000,
            currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
          }),
        ],
      ]),
    );

    const weightBlocked = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(weightBlocked).toMatchObject({
      outcome: "minimum_weight_unavailable",
      blockedTags: [playerTag],
    });
  });

  it("allows signup when the selected account meets the minimum weight requirement", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { id: "roster-1", lifecycleState: "OPEN", endsAt: null, minimumWeight: 150000, maximumWeight: null },
    ]);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Eligible", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [
          "#PQL0289",
          makeResolvedPlayerCurrent("#PQL0289", 15, {
            currentWeight: 160000,
            currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
          }),
        ],
      ]),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
  });

  it("accepts an account at the cap and blocks only the over-cap account in a mixed signup", async () => {
    const atCapTag = "#PQL0289";
    const overCapTag = "#QGRJ2222";
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { id: "roster-1", lifecycleState: "OPEN", endsAt: null, minimumWeight: null, maximumWeight: 150000 },
    ]);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: atCapTag, linkedName: "At Cap", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: overCapTag, linkedName: "Over Cap", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [atCapTag, makeResolvedPlayerCurrent(atCapTag, 15, { currentWeight: 150000 })],
        [overCapTag, makeResolvedPlayerCurrent(overCapTag, 15, { currentWeight: 150001 })],
      ]),
    );

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "created", createdTags: [atCapTag] });
    expect(result.eligibilityIssues).toContainEqual(
      expect.objectContaining({ playerTag: overCapTag, reason: "maximum_weight_exceeded" }),
    );
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ playerTag: atCapTag })] }),
    );
  });

  it("blocks max-only signup when the selected account weight is unknown", async () => {
    const playerTag = "#PQL0289";
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag, linkedName: "Unknown", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "minimum_weight_unavailable", blockedTags: [playerTag] });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
  });

  it("retains an existing signup when the roster maximum is tightened above its current weight", async () => {
    const playerTag = "#PQL0289";
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag, linkedName: "Existing", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([{ playerTag, groupId: "group-confirmed" }] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "already_signed_up", duplicateTags: [playerTag] });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.deleteMany).not.toHaveBeenCalled();
  });

  it("imports only accounts within the cap and counts over-cap candidates as skipped", async () => {
    const atCapTag = "#PQL0289";
    const overCapTag = "#QGRJ2222";
    prismaMock.roster.findUnique.mockImplementation(async () =>
      makeRosterRecord({ rosterType: "FWA", importMembers: true, maximumWeight: 150000, noRoleSignupLimit: 10 }),
    );
    prismaMock.fwaClanMemberCurrent.findMany
      .mockResolvedValueOnce([
        { playerTag: atCapTag, playerName: "At Cap" },
        { playerTag: overCapTag, playerName: "Over Cap" },
      ] as any)
      .mockResolvedValue([] as any);
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const tags = args?.where?.playerTag?.in as string[] | undefined;
      return (tags ?? [atCapTag, overCapTag]).map((playerTag) => ({
        playerTag,
        discordUserId: playerTag === atCapTag ? "111111111111111111" : "222222222222222222",
        playerName: playerTag === atCapTag ? "At Cap" : "Over Cap",
      })) as any;
    });
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockImplementation(async ({ discordUserId }: { discordUserId: string }) => {
      const playerTag = discordUserId === "111111111111111111" ? atCapTag : overCapTag;
      return [{ playerTag, linkedName: playerTag === atCapTag ? "At Cap" : "Over Cap", linkedAt: new Date("2026-04-20T00:00:00.000Z") }];
    });
    playerCurrentServiceMock.listPlayerCurrentByTags.mockImplementation(async (tags: string[]) =>
      new Map(tags.map((tag) => [tag, makeResolvedPlayerCurrent(tag, 15, { currentWeight: tag === atCapTag ? 150000 : 150001 })])),
    );
    prismaMock.$queryRaw.mockImplementation(async () => [
      { id: "roster-1", lifecycleState: "OPEN", endsAt: null, minimumWeight: null, maximumWeight: 150000 },
    ]);
    prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 1 });
    const result = await rosterService.importRosterMembers({ rosterId: "roster-1" });

    expect(result).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.rosterSignup.createMany.mock.calls[0]?.[0].data).toEqual([
      expect.objectContaining({ playerTag: atCapTag }),
    ]);
  });


  it("rejects a stale signup when the maximum weight changes before the locked write", async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { id: "roster-1", lifecycleState: "OPEN", endsAt: null, minimumWeight: 150000, maximumWeight: 150000 },
    ]);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Eligible", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      maximumWeight: 160000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [
          "#PQL0289",
          makeResolvedPlayerCurrent("#PQL0289", 15, {
            currentWeight: 160000,
            currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
          }),
        ],
      ]),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "roster_settings_changed", createdTags: [] });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
  });

  it("keeps an authorized manager add successful when advisory weight lookup fails", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    prismaMock.rosterGroup.findFirst.mockResolvedValueOnce({ id: "group-confirmed", key: "confirmed", name: "Confirmed" } as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([
      { playerTag: "#PQL0289", discordUserId: "111111111111111111", playerName: "Alpha" },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    prismaMock.rosterSignup.createMany.mockResolvedValueOnce({ count: 1 });
    vi.spyOn(rosterWeightServiceModule, "resolveRosterCurrentWeightRecords").mockRejectedValueOnce(
      new Error("weight sources unavailable"),
    );

    const result = await rosterService.addRosterSignupsForManager({
      rosterId: "roster-1",
      groupKey: "confirmed",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "999999999999999999",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({ outcome: "created", createdTags: ["#PQL0289"] });
    expect(result.warnings).toContain("#PQL0289 weight status unavailable; staff override applied.");
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledTimes(1);
  });

  it("allows an authorized manager add above the cap and reports the override", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    prismaMock.playerLink.findMany.mockResolvedValue([
      { playerTag: "#PQL0289", discordUserId: "111111111111111111", playerName: "Alpha" },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValue([] as any);
    prismaMock.rosterSignup.createMany.mockResolvedValueOnce({ count: 1 });
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15, { currentWeight: 150001 })]]),
    );

    const result = await rosterService.addRosterSignupsForManager({
      rosterId: "roster-1",
      groupKey: "confirmed",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "999999999999999999",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({ outcome: "created", createdTags: ["#PQL0289"] });
    expect(result.warnings).toContain("Alpha (#PQL0289) exceeds the 150k maximum weight; staff override applied.");
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledTimes(1);
  });

  it("keeps a committed authorized transfer successful when advisory weight lookup fails", async () => {
    prismaMock.roster.findUnique
      .mockResolvedValueOnce(makeRosterRecord({ id: "roster-1", title: "Source" }))
      .mockResolvedValueOnce({ guildId: "guild-1", clanTag: "#2QG2C08UP", maximumWeight: 150000 } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce(
      makeRosterRecord({ id: "roster-2", title: "Target" }),
    );
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      { id: "group-confirmed", key: "confirmed", name: "Confirmed", description: "", sortOrder: 0 },
    ] as any);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      return args?.where?.rosterId === "roster-1"
        ? [{ id: "signup-1", rosterId: "roster-1", groupId: "group-confirmed", playerTag: "#PQL0289", playerName: "Alpha", discordUserId: "111111111111111111", group: { id: "group-confirmed", key: "confirmed", name: "Confirmed", description: "", sortOrder: 0 } }] as any
        : [] as any;
    });
    prismaMock.rosterSignup.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.rosterSignup.deleteMany.mockResolvedValueOnce({ count: 1 });
    vi.spyOn(rosterWeightServiceModule, "resolveRosterCurrentWeightRecords").mockRejectedValueOnce(
      new Error("weight sources unavailable"),
    );

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "999999999999999999",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({ outcome: "changed", movedTags: ["#PQL0289"] });
    expect(result.warnings).toContain("#PQL0289 weight status unavailable; staff override applied.");
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("allows an authorized transfer above the target cap and reports the override", async () => {
    prismaMock.roster.findUnique
      .mockResolvedValueOnce(makeRosterRecord({ id: "roster-1", title: "Source" }))
      .mockResolvedValueOnce({ guildId: "guild-1", clanTag: "#2QG2C08UP", maximumWeight: 150000 } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce(makeRosterRecord({ id: "roster-2", title: "Target" }));
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      { id: "group-confirmed", key: "confirmed", name: "Confirmed", description: "", sortOrder: 0 },
    ] as any);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) =>
      args?.where?.rosterId === "roster-1"
        ? [{ id: "signup-1", rosterId: "roster-1", groupId: "group-confirmed", playerTag: "#PQL0289", playerName: "Alpha", discordUserId: "111111111111111111", group: { id: "group-confirmed", key: "confirmed", name: "Confirmed", description: "", sortOrder: 0 } }] as any
        : [] as any,
    );
    prismaMock.rosterSignup.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.rosterSignup.deleteMany.mockResolvedValueOnce({ count: 1 });
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15, { currentWeight: 150001 })]]),
    );

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "999999999999999999",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({ outcome: "changed", movedTags: ["#PQL0289"] });
    expect(result.warnings).toContain("#PQL0289 exceeds the 150k maximum weight; staff override applied.");
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("rejects signup when the selected account is below the minimum weight", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Below Minimum", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [
          "#PQL0289",
          makeResolvedPlayerCurrent("#PQL0289", 15, {
            currentWeight: 140000,
            currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
          }),
        ],
      ]),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "minimum_weight_below_minimum",
      blockedTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
  });

  it("rejects signup when the selected account has unknown weight", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Unknown Weight", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]),
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "minimum_weight_unavailable",
      blockedTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
  });

  it("keeps TH-gated signup selection behavior while applying minimum weight labels to visible accounts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Low TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Eligible TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValueOnce(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 12)],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", 13)],
      ]),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
      { playerTag: "#QGRJ2222", trophies: 5400 },
    ] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag: "#QGRJ2222",
        weight: 140000,
        measuredAt: new Date("2026-04-20T02:00:00.000Z"),
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 12, { currentWeight: null })],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", 13, { currentWeight: 140000 })],
      ]),
    );

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const options = result.panel.components
      .flatMap((row) => {
        const rowJson = row.toJSON?.() as any;
        return Array.isArray(rowJson?.components) ? rowJson.components : [];
      })
      .flatMap((component: any) => (Array.isArray(component.options) ? component.options : []));
    const accountOptions = options.filter((option: any) => String(option.value ?? "").startsWith("#"));
    expect(accountOptions.map((option: any) => option.value)).toEqual(["#QGRJ2222"]);
    expect(accountOptions.find((option: any) => option.value === "#QGRJ2222")?.description).toBe(
      "#QGRJ2222 | ⚠️ below minimum weight",
    );
  });

  it("blocks signup without the required role when the no-role allowance is exhausted", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 0,
      }),
    );
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any).mockResolvedValueOnce([
      { discordUserId: "222222222222222222" },
    ] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289"],
    });

    expect(result).toMatchObject({
      outcome: "signup_role_required",
      requiredSignupRoleId: "123456789012345678",
      noRoleSignupLimit: 0,
      currentNoRoleSignupCount: 1,
      remainingNoRoleSignupSlots: 0,
      blockedTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
  });

  it("allows signup without the required role while the no-role allowance remains", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 1,
      }),
    );
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any).mockResolvedValueOnce([] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289"],
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalled();
  });

  it("lets members with the required role sign up without consuming the allowance", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 0,
      }),
    );
    prismaMock.rosterSignup.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        { discordUserId: "222222222222222222" },
      ] as any);
    const discordClient = makeDiscordClientWithMemberRoles({
      "guild-1:111111111111111111": ["123456789012345678"],
    });

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289"],
      discordClient,
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalled();
    expect(discordClient.guilds.fetch).toHaveBeenCalledWith("guild-1");
  });

  it("shows an empty signup panel when the no-role allowance is exhausted for users without the required role", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 0,
      }),
    );
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any).mockResolvedValueOnce([
      { discordUserId: "222222222222222222" },
    ] as any);
    const discordClient = makeDiscordClientWithMemberRoles({});

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      discordClient,
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    expect(result.panel.embed.toJSON().description ?? "").toContain(
      "This roster requires <@&123456789012345678>. The no-role signup allowance has already been used.",
    );
    expect(result.panel.components.flatMap((row) => {
      const rowJson = row.toJSON?.() as any;
      return Array.isArray(rowJson?.components)
        ? rowJson.components.flatMap((component: any) =>
            Array.isArray(component.options) ? component.options.map((option: any) => option.value) : [],
          )
        : [];
    })).toEqual(expect.arrayContaining(["none"]));
  });

  it("lets manager add bypass the required signup role and no-role allowance gate", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        requiredSignupRoleId: "123456789012345678",
        noRoleSignupLimit: 0,
        maximumWeight: 150000,
      }),
    );
    prismaMock.rosterGroup.findFirst.mockResolvedValueOnce({
      id: "group-confirmed",
      key: "confirmed",
      name: "Confirmed",
      description: "Primary roster members",
      sortOrder: 0,
    } as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        discordUserId: "111111111111111111",
        playerName: "Alpha",
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "conflicting-roster",
        title: "Champions CWL",
        startsAt: new Date("2026-04-19T00:00:00.000Z"),
        createdAt: new Date("2026-04-18T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      { playerTag: "#PQL0289", rosterId: "conflicting-roster" },
    ] as any);
    prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 1 });

    const result = await rosterService.addRosterSignupsForManager({
      rosterId: "roster-1",
      groupKey: "confirmed",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "999999999999999999",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({
      outcome: "created",
      linkedTags: ["#PQL0289"],
      createdTags: ["#PQL0289"],
      missingLinkedTags: [],
      warnings: expect.arrayContaining([
        "#PQL0289 weight status unavailable; staff override applied.",
        "Override: #PQL0289 (#PQL0289) was already signed up on Champions CWL.",
      ]),
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            rosterId: "roster-1",
            groupId: "group-confirmed",
            playerTag: "#PQL0289",
          }),
        ]),
        skipDuplicates: true,
      }),
    );
  });

  it("prefers player current, catalog, snapshot, and link names when writing roster signups", async () => {
    const alphaTag = makeValidRosterPlayerTag(1);
    const bravoTag = makeValidRosterPlayerTag(2);
    const charlieTag = makeValidRosterPlayerTag(3);
    const deltaTag = makeValidRosterPlayerTag(4);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: alphaTag, linkedName: null, linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: bravoTag, linkedName: null, linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: charlieTag, linkedName: null, linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: deltaTag, linkedName: null, linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [alphaTag, { playerTag: alphaTag, playerName: "Current Alpha", townHall: 15 } as any],
        [bravoTag, { playerTag: bravoTag, playerName: bravoTag, townHall: 14 } as any],
        [charlieTag, { playerTag: charlieTag, playerName: null, townHall: 13 } as any],
        [deltaTag, { playerTag: deltaTag, playerName: null, townHall: 12 } as any],
      ]),
    );
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: alphaTag, latestName: "Fallback Alpha" },
      { playerTag: bravoTag, latestName: "Fallback Bravo" },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: charlieTag,
        playerName: "Snapshot Charlie",
        clanTag: null,
        clanName: null,
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: alphaTag,
        playerName: "Link Alpha",
        discordUsername: "alpha-user",
        discordUserId: "111111111111111111",
      },
      {
        playerTag: bravoTag,
        playerName: "Link Bravo",
        discordUsername: "bravo-user",
        discordUserId: "111111111111111111",
      },
      {
        playerTag: charlieTag,
        playerName: "Link Charlie",
        discordUsername: "charlie-user",
        discordUserId: "111111111111111111",
      },
      {
        playerTag: deltaTag,
        playerName: "Link Delta",
        discordUsername: "delta-user",
        discordUserId: "111111111111111111",
      },
    ] as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: [alphaTag, bravoTag, charlieTag, deltaTag],
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: [alphaTag, bravoTag, charlieTag, deltaTag],
      createdAccounts: [
        { playerTag: alphaTag, playerName: "Current Alpha" },
        { playerTag: bravoTag, playerName: "Fallback Bravo" },
        { playerTag: charlieTag, playerName: "Snapshot Charlie" },
        { playerTag: deltaTag, playerName: "Link Delta" },
      ],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ playerTag: alphaTag, playerName: "Current Alpha" }),
        expect.objectContaining({ playerTag: bravoTag, playerName: "Fallback Bravo" }),
        expect.objectContaining({ playerTag: charlieTag, playerName: "Snapshot Charlie" }),
        expect.objectContaining({ playerTag: deltaTag, playerName: "Link Delta" }),
      ],
      skipDuplicates: true,
    });
    expect(playerCurrentServiceMock.listPlayerCurrentByTags).toHaveBeenCalledWith([
      alphaTag,
      bravoTag,
      charlieTag,
      deltaTag,
    ]);
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: [alphaTag, bravoTag, charlieTag, deltaTag],
      cocService: null,
      requireFields: ["playerName"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("reports the specific linked accounts missing town hall data when town hall gating is configured", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", null)],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", null)],
      ]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "townhall_unavailable",
      blockedTags: ["#PQL0289", "#QGRJ2222"],
      blockedAccounts: [
        { playerTag: "#PQL0289", playerName: "#PQL0289" },
        { playerTag: "#QGRJ2222", playerName: "#QGRJ2222" },
      ],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: ["#PQL0289", "#QGRJ2222"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("prefers resolved current-player town hall when available for signup eligibility", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 16)]]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([
      { playerTag: "#PQL0289", playerName: "Alpha", townHall: 16 },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: ["#PQL0289"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("uses persisted fallback data when the current-player cache is missing town hall", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: "#PQL0289", latestTownHall: 15 },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: ["#PQL0289"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("keeps signup blocked when the resolved town hall is still unavailable", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", null)]]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([
      { playerTag: "#PQL0289", playerName: "Alpha", townHall: null },
    ]);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      { playerTag: "#PQL0289", townHall: 15 },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "townhall_unavailable",
      blockedTags: ["#PQL0289"],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: ["#PQL0289"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("reuses resolved current-player data on repeated signup checks for the same roster", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags
      .mockResolvedValueOnce(new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 15)]]))
      .mockResolvedValueOnce(new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 14)]]));
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    const first = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });
    const second = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(first).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(second).toMatchObject({
      outcome: "created",
      createdTags: ["#PQL0289"],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledTimes(2);
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenNthCalledWith(1, {
      playerTags: ["#PQL0289"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenNthCalledWith(2, {
      playerTags: ["#PQL0289"],
      cocService: null,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("uses live current-player hydration when the cached town hall is still missing", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#298CG8UJG", linkedName: "Player 298", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([["#298CG8UJG", makeResolvedPlayerCurrent("#298CG8UJG", 15)]]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      cocService: { getPlayerRaw: vi.fn() } as any,
    });

    expect(result).toMatchObject({
      outcome: "created",
      createdTags: ["#298CG8UJG"],
    });
    expect(playerCurrentServiceMock.resolveCurrentPlayersForTags).toHaveBeenCalledWith({
      playerTags: ["#298CG8UJG"],
      cocService: { getPlayerRaw: expect.any(Function) } as any,
      requireFields: ["townHall"],
      refreshPolicy: "missing_or_stale",
      maxAcceptedAgeMs: PLAYER_CURRENT_SIGNUP_MAX_AGE_MS,
    });
  });

  it("still blocks when the recovered town hall is out of range", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 13)]]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: 15,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      cocService: { getPlayerRaw: vi.fn() } as any,
    });

    expect(result).toMatchObject({
      outcome: "townhall_out_of_range",
      blockedTags: ["#PQL0289"],
      blockedAccounts: [{ playerTag: "#PQL0289", playerName: "#PQL0289" }],
    });
  });

  it("allows signup to proceed when town hall data is missing and no town hall gating is configured", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      linkedTags: ["#PQL0289"],
      createdTags: ["#PQL0289"],
      duplicateTags: [],
      missingLinkedTags: [],
    });
    expect(cwlStateServiceMock.listSeasonRosterForClan).not.toHaveBeenCalled();
  });

  it.each(["OPEN", "ACTIVE"] as const)(
    "blocks signup when the same player is already signed up on another relevant %s roster",
    async (conflictLifecycleState) => {
      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
        { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);
      mockConflictLookupForLifecycleState(conflictLifecycleState);

      const result = await rosterService.signupLinkedAccounts({
        rosterId: "roster-1",
        groupKey: "confirmed",
        discordUserId: "111111111111111111",
      });

      expect(result).toMatchObject({
        outcome: "cwl_roster_conflict",
        rosterId: "roster-1",
        blockedTags: ["#PQL0289"],
        blockedAccounts: [{ playerTag: "#PQL0289", playerName: "#PQL0289" }],
        conflictingRosterIds: ["conflicting-roster"],
        conflictingAccounts: [
          {
            playerTag: "#PQL0289",
            playerName: "#PQL0289",
            conflictingRosterId: "conflicting-roster",
            conflictingRosterTitle: "Champions CWL",
          },
        ],
      });
      expect(prismaMock.roster.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            lifecycleState: expect.objectContaining({
              in: expect.arrayContaining([conflictLifecycleState]),
            }),
          }),
        }),
      );
    },
  );

  it("allows same-roster re-selection when the account is already signed up on the current roster", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    mockConflictLookupForLifecycleState("OPEN", { conflictingTags: [], currentRosterTags: ["#PQL0289"] });

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "already_signed_up",
      rosterId: "roster-1",
      linkedTags: ["#PQL0289"],
      duplicateTags: ["#PQL0289"],
      missingLinkedTags: [],
      createdTags: [],
    });
  });

  it("does not block signup when the only prior signup is on a closed or archived roster", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    mockConflictLookupForLifecycleState("CLOSED");

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      rosterId: "roster-1",
      groupKey: "confirmed",
      linkedTags: ["#PQL0289"],
      createdTags: ["#PQL0289"],
      duplicateTags: [],
      missingLinkedTags: [],
    });
    expect(prismaMock.roster.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lifecycleState: expect.objectContaining({
            in: expect.arrayContaining(["OPEN", "ACTIVE"]),
          }),
        }),
      }),
    );
  });

  it("does not apply CWL conflict lookup to non-CWL rosters", async () => {
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "created",
      rosterId: "roster-1",
      linkedTags: ["#PQL0289"],
      createdTags: ["#PQL0289"],
      duplicateTags: [],
      missingLinkedTags: [],
    });
    expect(prismaMock.roster.findMany).not.toHaveBeenCalled();
  });

  it("blocks mixed selections when one linked account conflicts on another CWL roster", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#G2RG9JCRL", linkedName: "Charlie", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    mockConflictLookupForLifecycleState("OPEN", {
      conflictingTags: ["#QGRJ2222"],
      currentRosterTags: ["#PQL0289"],
    });

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289", "#QGRJ2222", "#G2RG9JCRL"],
    });

    expect(result).toMatchObject({
      outcome: "created",
      rosterId: "roster-1",
      linkedTags: ["#PQL0289", "#QGRJ2222", "#G2RG9JCRL"],
      duplicateTags: ["#PQL0289"],
      createdTags: ["#G2RG9JCRL"],
      eligibilityIssues: [
        {
          playerTag: "#QGRJ2222",
          playerName: "#QGRJ2222",
          reason: "cwl_roster_conflict",
          rosterId: "conflicting-roster",
          rosterTitle: "Champions CWL",
        },
      ],
    });
  });

  it("formats multi-reason signup eligibility issues by account", () => {
    expect(
      formatRosterSignupEligibilityIssueBlock([
        { playerTag: "#P1", playerName: "Alpha", reason: "minimum_weight_below_minimum" },
        {
          playerTag: "#P2",
          playerName: null,
          reason: "cwl_roster_conflict",
          rosterId: "roster-b",
          rosterTitle: "Champions CWL",
        },
        { playerTag: "#P2", playerName: null, reason: "townhall_out_of_range" },
      ]),
    ).toBe(
      "Unable to sign up some accounts:\n" +
        "- Alpha (#P1) → below minimum weight\n" +
        "- #P2 → already signed up on Champions CWL; town hall out of range",
    );
  });

  it("renders grouped signup entries and shows the compact roster board header", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 90000 }));
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-substitute",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-substitute",
          key: "substitute",
          name: "Substitute",
          description: "Reserve roster members",
          sortOrder: 1,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        discordUsername: "TonyLee",
      },
      {
        playerTag: "#QGRJ2222",
        discordUsername: null,
      },
    ] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        latestTownHall: 16,
        latestKnownWeight: 42_000,
        lastSyncedAt: new Date("2026-04-20T01:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        latestTownHall: 15,
        latestKnownWeight: 55_000,
        lastSyncedAt: new Date("2026-04-20T01:05:00.000Z"),
      },
    ] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        trophies: 5200,
        weight: 99_000,
        sourceSyncedAt: new Date("2026-04-20T01:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        trophies: 5400,
        weight: 88_000,
        sourceSyncedAt: new Date("2026-04-20T01:05:00.000Z"),
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Dawn",
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#2QG2C08UP",
        clanName: "Gabbar",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Taxes",
      },
      {
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Taxes",
        weight: 88_000,
      },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce({
      name: "RISING DAWN",
      leagueLabel: "Champion League II",
    });
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 16,
      },
      {
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        townHall: 15,
      },
      {
        playerTag: "#OLD1111",
        playerName: "OldTimer",
        townHall: 14,
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      makePlayerCurrentMap([
        ["#PQL0289", 16],
        ["#QGRJ2222", 15],
        ["#OLD1111", 14],
      ]),
    );

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const description = payload?.embed.toJSON().description ?? "";
    const embedTitle = payload?.embed.toJSON().title ?? "";
    const lines = description.split("\n");
    const headerLine = lines.find(
      (line) => line.includes(":house:") && line.includes("USERNAME") && line.includes("PLAYER") && line.includes("Player tag"),
    );
    const confirmedRow = lines.find((line) => line.includes("TonyLee") && line.includes("Alpha"));
    const substituteRow = lines.find((line) => line.includes("Bravo") && line.includes("#QGRJ2222"));
    expect(headerLine).toBeTruthy();
    expect(confirmedRow).toBeTruthy();
    expect(substituteRow).toBeTruthy();
    expect(embedTitle).toBe("RISING DAWN");
    expect(description).toContain(
      "**[CWL Alpha Signup](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP)** Champion League II",
    );
    expect(description).toContain("**Confirmed - 1**");
    expect(description).toContain("**Substitute - 1**");
    expect(description).toContain("Max. Weight: 90k");
    expect(description).not.toContain("above maximum weight");
    expect(description).toContain("TonyLee");
    expect(description).toContain("\nTotal 2/");
    expect(description).not.toContain("```");
    expect(description).not.toContain("<@");
    const normalizedHeader = (headerLine ?? "").replace(/`/g, "");
    expect(normalizedHeader).toContain(":house:");
    expect(normalizedHeader.indexOf("USERNAME")).toBeLessThan(normalizedHeader.indexOf("PLAYER"));
    expect(normalizedHeader.indexOf("PLAYER")).toBeLessThan(normalizedHeader.indexOf("Player tag"));
    expect((confirmedRow ?? "").replace(/`/g, "")).toContain(":th16:");
    expect((confirmedRow ?? "").replace(/`/g, "")).toContain("TonyLee");
    expect((confirmedRow ?? "").replace(/`/g, "")).toContain("Alpha");
    expect((confirmedRow ?? "").replace(/`/g, "")).toContain("#PQL0289");
    expect((substituteRow ?? "").replace(/`/g, "")).toContain(":th15:");
    expect((substituteRow ?? "").replace(/`/g, "")).toContain("-");
    expect((substituteRow ?? "").replace(/`/g, "")).toContain("Bravo");
    expect((substituteRow ?? "").replace(/`/g, "")).toContain("#QGRJ2222");
    expect(cocServiceMock.getClan).not.toHaveBeenCalled();
    const componentIds = payload?.components.flatMap((row) => {
      const rowJson = row.toJSON() as any;
      return Array.isArray(rowJson.components)
        ? rowJson.components.map((component: any) => component.custom_id ?? component.customId ?? component.data?.custom_id ?? component.data?.customId)
        : [];
    }) ?? [];
    expect(componentIds).toEqual(
      expect.arrayContaining([
        "roster-post-action:refresh:roster-1",
        "roster-post-action:signup:roster-1",
        "roster-post-action:optout:roster-1",
        "roster-post-action:settings:roster-1",
      ]),
    );
    const buttonJson = payload?.components[0]?.toJSON() as any;
    const buttons = buttonJson?.components ?? [];
    const refreshButton = buttons.find((button: any) => button.custom_id === "roster-post-action:refresh:roster-1");
    const settingsButton = buttons.find((button: any) => button.custom_id === "roster-post-action:settings:roster-1");
    expect(refreshButton?.label ?? refreshButton?.data?.label ?? null).toBeNull();
    expect(settingsButton?.label ?? settingsButton?.data?.label ?? null).toBeNull();
  });

  it("falls back to the roster clan tag when the tracked CWL clan has no resolved name", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce({
      name: null,
      leagueLabel: "Champion League II",
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Taxes",
      },
    ] as any);
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 16,
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(makePlayerCurrentMap([["#PQL0289", 16]]));

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    expect(String(payload?.embed.toJSON().title ?? "")).toBe("#2QG2C08UP");
    expect(String(payload?.embed.toJSON().title ?? "")).not.toContain("Rising Taxes");
  });

  it("prefers PlayerCurrent, then Todo, then FWA, then exact-season CWL data for roster TH icons", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: JSON.stringify(["townhall_icons", "player_name"]),
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      makePlayerCurrentMap([["#PQL0289", 15]]),
    );
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 14,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        latestName: "Alpha",
        latestTownHall: 13,
        latestKnownWeight: null,
        firstSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        townHall: 12,
      },
    ] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1", null, {
      emojiClient: makeRosterEmojiClient(),
    });
    const description = String(payload?.embed.toJSON().description ?? "");
    const rowLine = description.split("\n").find((line) => /^(?:<:th15:\d+>|:th15:)\s+/.test(line)) ?? "";

    expect(rowLine).toMatch(/^(?:<:th15:\d+>|:th15:)\s+`Alpha\s*`$/);
    expect(rowLine).not.toMatch(/(?:<:th14:\d+>|:th14:|<:th13:\d+>|:th13:|<:th12:\d+>|:th12:)/);
  });

  it("renders a customized posted roster board using saved ordered columns and sort mode", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 50,
      maxAccountsPerUser: null,
      minTownhall: 13,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: "weight",
      displayColumns: JSON.stringify([
        "player_name",
        "discord_username",
        "clan_name",
        "weight",
      ]),
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:05:00.000Z"),
        createdAt: new Date("2026-04-20T00:05:00.000Z"),
        updatedAt: new Date("2026-04-20T00:05:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([
      { playerTag: "#PQL0289", discordUsername: "alpha-user" },
      { playerTag: "#QGRJ2222", discordUsername: "bravo-user" },
    ] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        trophies: 5200,
        weight: 42_000,
        clanTag: "#2QG2C08UP",
        sourceSyncedAt: new Date("2026-04-20T01:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        trophies: 5400,
        weight: null,
        clanTag: "#2QG2C08UP",
        sourceSyncedAt: new Date("2026-04-20T01:05:00.000Z"),
      },
    ] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        weight: 40_000,
        measuredAt: new Date("2026-04-20T02:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        weight: 55_000,
        measuredAt: new Date("2026-04-20T02:05:00.000Z"),
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Dawn",
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Dawn",
      },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue(null as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const description = payload?.embed.toJSON().description ?? "";
    const lines = description.split("\n");
    const headerLine = lines.find((line) => line.startsWith("`PLAYER"));
    const bravoRowIndex = lines.findIndex((line) => line.startsWith("`") && line.includes("Bravo"));
    const alphaRowIndex = lines.findIndex((line) => line.startsWith("`") && line.includes("Alpha"));
    const bravoRowLine = lines.find((line) => line.startsWith("`") && line.includes("Bravo")) ?? "";
    expect(headerLine?.length).toBeGreaterThan(0);
    expect(headerLine?.length).toBe(bravoRowLine.length);
    expect(headerLine).toContain("PLAYER");
    expect(headerLine).toContain("USERNAME");
    expect(headerLine).toContain("CLAN");
    expect(headerLine).toContain("Weight");
    expect(headerLine).not.toContain("Player name");
    expect(headerLine).not.toContain("Discord username");
    expect(headerLine).not.toContain("Clan name");
    expect(bravoRowIndex).toBeGreaterThan(-1);
    expect(alphaRowIndex).toBeGreaterThan(-1);
    expect(bravoRowIndex).toBeLessThan(alphaRowIndex);
    expect(description).toContain("bravo-user");
    expect(description).toContain("55k");
    expect(description).toContain("42k");
    expect(description).toContain("Min. TH 13");
    expect(description).not.toContain("```");
  });

  it("renders optional weight source and weight age columns from the resolved current-weight source", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        topWarWeightSize: 15,
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
        {
          id: "signup-2",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#QGRJ2222",
          playerName: "Bravo",
          discordUserId: "222222222222222222",
          signedUpAt: new Date("2026-04-20T00:05:00.000Z"),
          createdAt: new Date("2026-04-20T00:05:00.000Z"),
          updatedAt: new Date("2026-04-20T00:05:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValueOnce([
        { playerTag: "#PQL0289", discordUsername: "alpha-user" },
        { playerTag: "#QGRJ2222", discordUsername: "bravo-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PQL0289",
          latestTownHall: 16,
          latestKnownWeight: 42_000,
          lastSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          trophies: 5200,
          weight: 99_000,
          clanTag: "#2QG2C08UP",
          sourceSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
        {
          playerTag: "#QGRJ2222",
          trophies: 5400,
          weight: 88_000,
          clanTag: "#2QG2C08UP",
          sourceSyncedAt: new Date("2026-04-22T08:00:00.000Z"),
        },
      ] as any);
      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#QGRJ2222",
          weight: 55_000,
          measuredAt: new Date("2026-04-21T09:00:00.000Z"),
        },
      ] as any);
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
        {
          playerTag: "#QGRJ2222",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

      const payload = await rosterService.buildRosterSignupPayload("roster-1");
      const description = payload?.embed.toJSON().description ?? "";
      expect(description).toContain("SOURCE");
      expect(description).toContain("AGE");
      expect(description).toContain("FWA");
      expect(description).toContain("99k");
      expect(description).toContain("88k");
      expect(description).not.toContain("Manual");
      expect(description).not.toContain("0d 2h");
      expect(description).not.toContain("1d 3h");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the deferment-winning roster weight and sorts it ahead of lower weights", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValue({
        id: "roster-1",
        guildId: "1324040917602013261",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2JCJYGRCY",
        startsAt: new Date("2026-06-10T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-06-10T00:00:00.000Z"),
        updatedAt: new Date("2026-06-10T00:00:00.000Z"),
        sortBy: "weight",
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        topWarWeightSize: 15,
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValue([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PL22CGC0",
          playerName: "Jess",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-06-10T00:00:00.000Z"),
          createdAt: new Date("2026-06-10T00:00:00.000Z"),
          updatedAt: new Date("2026-06-10T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
        {
          id: "signup-2",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#QGRJ2222",
          playerName: "Bravo",
          discordUserId: "222222222222222222",
          signedUpAt: new Date("2026-06-10T00:05:00.000Z"),
          createdAt: new Date("2026-06-10T00:05:00.000Z"),
          updatedAt: new Date("2026-06-10T00:05:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValue([
        { playerTag: "#PL22CGC0", discordUsername: "jess-user" },
        { playerTag: "#QGRJ2222", discordUsername: "bravo-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PL22CGC0",
          latestTownHall: 18,
          latestKnownWeight: 164000,
          lastSyncedAt: new Date("2026-06-04T12:44:51.860Z"),
        },
        {
          playerTag: "#QGRJ2222",
          latestTownHall: 17,
          latestKnownWeight: 160000,
          lastSyncedAt: new Date("2026-06-04T12:44:51.860Z"),
        },
      ] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
        {
          playerTag: "#PL22CGC0",
          trophies: 5200,
          weight: 164000,
          clanTag: "#2JCJYGRCY",
          sourceSyncedAt: new Date("2026-06-04T12:44:51.860Z"),
        },
        {
          playerTag: "#QGRJ2222",
          trophies: 5000,
          weight: 160000,
          clanTag: "#2JCJYGRCY",
          sourceSyncedAt: new Date("2026-06-04T12:44:51.860Z"),
        },
      ] as any);
      defermentServiceMock.listOpenDeferredWeightRowsByClanAndPlayerTags.mockResolvedValue(
        new Map([
          [
            "#2JCJYGRCY",
            new Map([
              [
                "#PL22CGC0",
                {
                  deferredWeight: 178000,
                  createdAt: new Date("2026-06-10T10:04:42.664Z"),
                  scopeKey: "guild:1324040917602013261|clan:2JCJYGRCY",
                },
              ],
            ]),
          ],
        ]),
      );
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
        {
          playerTag: "#PL22CGC0",
          clanTag: "#2JCJYGRCY",
          clanName: "Cyklons",
        },
        {
          playerTag: "#QGRJ2222",
          clanTag: "#2JCJYGRCY",
          clanName: "Cyklons",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({
        name: "Cyklons",
        leagueLabel: "Champion League II",
      } as any);

      const view = await rosterService.getRosterView("roster-1");
      expect(view?.signups.map((signup) => signup.playerTag)).toEqual(["#PL22CGC0", "#QGRJ2222"]);
      expect(view?.signups[0]).toMatchObject({
        playerTag: "#PL22CGC0",
        weight: 178000,
        weightSource: "WeightInputDeferment",
        weightMeasuredAt: new Date("2026-06-10T10:04:42.664Z"),
      });

      const payload = await rosterService.buildRosterSignupPayload("roster-1");
      const description = String(payload?.embed.toJSON().description ?? "");
      expect(description).toContain("178k");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders PlayerCurrent shared current weight in the roster board weight column when no FWA weight exists", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#QGRJ2222",
          playerName: "Bravo",
          discordUserId: "222222222222222222",
          signedUpAt: new Date("2026-04-20T00:05:00.000Z"),
          createdAt: new Date("2026-04-20T00:05:00.000Z"),
          updatedAt: new Date("2026-04-20T00:05:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValueOnce([
        { playerTag: "#QGRJ2222", discordUsername: "bravo-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#QGRJ2222",
          trophies: 5400,
          weight: null,
          sourceSyncedAt: new Date("2026-04-22T08:00:00.000Z"),
        },
      ] as any);
      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
      playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
        new Map([
          [
            "#QGRJ2222",
            makeResolvedPlayerCurrent("#QGRJ2222", 15, {
              currentWeight: 160000,
              currentWeightMeasuredAt: new Date("2026-04-21T08:00:00.000Z"),
            }),
          ],
        ]),
      );
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
        {
          playerTag: "#QGRJ2222",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

      const payload = await rosterService.buildRosterSignupPayload("roster-1");
      const description = String(payload?.embed.toJSON().description ?? "");

      expect(description).toContain("160k");
      expect(description).toContain("1d 4h");
    } finally {
      vi.useRealTimers();
    }
  });

  it("populates roster view signup weights from the shared resolver before rendering", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValueOnce([
        { playerTag: "#PQL0289", discordUsername: "alpha-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PQL0289",
          latestTownHall: 16,
          latestKnownWeight: 145_000,
          lastSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          trophies: 5200,
          weight: 99_000,
          clanTag: "#2QG2C08UP",
          sourceSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          weight: 150_000,
          measuredAt: new Date("2026-04-21T08:00:00.000Z"),
        },
      ] as any);
      playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

      const view = await rosterService.getRosterView("roster-1");

      expect(view?.signups).toHaveLength(1);
      expect(view?.signups[0]).toMatchObject({
        playerTag: "#PQL0289",
        weight: 99_000,
        weightSource: "FWA",
        weightMeasuredAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps current FWA ahead of a higher cached manual weight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        topWarWeightSize: 15,
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValueOnce([
        { playerTag: "#PQL0289", discordUsername: "alpha-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PQL0289",
          latestTownHall: 16,
          latestKnownWeight: 145_000,
          lastSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          trophies: 5200,
          weight: 99_000,
          clanTag: "#2QG2C08UP",
          sourceSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          weight: 150_000,
          measuredAt: new Date("2026-04-21T08:00:00.000Z"),
        },
      ] as any);
      playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

      const payload = await rosterService.buildRosterSignupPayload("roster-1");
      const description = String(payload?.embed.toJSON().description ?? "");

      expect(description).toContain("99k");
      expect(description).toContain("Top 15 known avg weight: 99.0k (1/15 target slots weighted; only 1 member available; 1/1 members weighted)");
      expect(payload?.embed.toJSON().fields).toEqual([
        { name: "⚠️ Weights to check", value: expect.stringMatching(/^Top weights with unknown date \(1\): /) },
      ]);
      expect(description).toContain("FWA");
      expect(description).not.toContain("Manual");
      expect(description).not.toContain("1d 4h");
      expect(description).not.toContain("145k");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recalculates the average and names unweighted signups on each build, only while the average is on", async () => {
      prismaMock.roster.findUnique.mockResolvedValue({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        topWarWeightSize: 15,
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValue([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());

      const before = (await rosterService.buildRosterSignupPayload("roster-1"))!.embed.toJSON();
      expect(before.description).toContain("Top 15 avg weight unavailable (0/1 known)");
      expect(before.fields).toEqual([{ name: "⚠️ Weights to check", value: "Unweighted (1): Alpha" }]);

      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([
        { playerTag: "#PQL0289", weight: 150_000, measuredAt: new Date() },
      ] as any);
      const after = (await rosterService.buildRosterSignupPayload("roster-1"))!.embed.toJSON();
      expect(after.description).toContain("Top 15 known avg weight: 150.0k");
      expect(after.fields).toBeUndefined();

      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
      const roster = await prismaMock.roster.findUnique();
      prismaMock.roster.findUnique.mockResolvedValue({ ...roster, topWarWeightSize: null });
      const off = (await rosterService.buildRosterSignupPayload("roster-1"))!.embed.toJSON();
      expect(off.description).not.toContain("avg weight");
      expect(off.fields).toBeUndefined();
  });

  it("renders the higher FWA weight in the roster board weight column when it wins", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T12:00:00.000Z"));
    try {
      prismaMock.roster.findUnique.mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        sortBy: null,
        displayColumns: JSON.stringify(["player_name", "weight", "weight_source", "weight_age"]),
        minTownhall: 13,
        maxTownhall: null,
        maxMembers: 50,
        maxAccountsPerUser: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        importMembers: false,
      } as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      prismaMock.playerLink.findMany.mockResolvedValueOnce([
        { playerTag: "#PQL0289", discordUsername: "alpha-user" },
      ] as any);
      prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
        {
          playerTag: "#PQL0289",
          latestTownHall: 16,
          latestKnownWeight: 150_000,
          lastSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          trophies: 5200,
          weight: 99_000,
          sourceSyncedAt: new Date("2026-04-22T10:00:00.000Z"),
        },
      ] as any);
      prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          weight: 145_000,
          measuredAt: new Date("2026-04-21T08:00:00.000Z"),
        },
      ] as any);
      playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
      todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
        {
          playerTag: "#PQL0289",
          clanTag: "#2QG2C08UP",
          clanName: "Rising Dawn",
        },
      ] as any);
      prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

      const payload = await rosterService.buildRosterSignupPayload("roster-1");
      const description = String(payload?.embed.toJSON().description ?? "");

      expect(description).toContain("150k");
      expect(description).toContain("FWA");
      expect(description).not.toContain("2h");
      expect(description).not.toContain("145k");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders townhall icons and row indexes in displayed order", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      sortBy: "player_name",
      displayColumns: JSON.stringify(["player_name", "townhall_icons", "index"]),
      minTownhall: 13,
      maxTownhall: null,
      maxMembers: 50,
      maxAccountsPerUser: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      importMembers: false,
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:05:00.000Z"),
        createdAt: new Date("2026-04-20T00:05:00.000Z"),
        updatedAt: new Date("2026-04-20T00:05:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([
      { playerTag: "#QGRJ2222", discordUsername: "bravo-user" },
      { playerTag: "#PQL0289", discordUsername: "alpha-user" },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      makePlayerCurrentMap([
        ["#QGRJ2222", 18],
        ["#PQL0289", 8],
      ]),
    );
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
      { playerTag: "#QGRJ2222", clanTag: "#2QG2C08UP", clanName: "Rising Dawn" },
      { playerTag: "#PQL0289", clanTag: "#2QG2C08UP", clanName: "Rising Dawn" },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1", null, {
      emojiClient: makeRosterEmojiClient(),
    });
    const description = payload?.embed.toJSON().description ?? "";
    const lines = description.split("\n");
    const headerLine = lines.find((line) => line.startsWith("`PLAYER")) ?? "";
    const alphaRowIndex = lines.findIndex((line) => line.startsWith("`") && line.includes("Alpha"));
    const bravoRowIndex = lines.findIndex((line) => line.startsWith("`") && line.includes("Bravo"));
    const bravoRow = lines.find((line) => line.startsWith("`") && line.includes("Bravo")) ?? "";
    const alphaRow = lines.find((line) => line.startsWith("`") && line.includes("Alpha")) ?? "";

    expect(headerLine).toContain("PLAYER");
    expect(headerLine).toContain("<:house:111>");
    expect(headerLine).toContain("INDEX");
    expect(alphaRowIndex).toBeGreaterThan(-1);
    expect(bravoRowIndex).toBeGreaterThan(-1);
    expect(alphaRowIndex).toBeLessThan(bravoRowIndex);
    expect(bravoRow).toContain("<:th18:118>");
    expect(alphaRow).toContain("<:th8:108>");
    expect(alphaRow).toContain("1");
    expect(bravoRow).toContain("2");
  });

  it("renders TH1 through TH19 as app emojis and falls back safely when one emoji is missing", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: JSON.stringify(["townhall_icons", "player_name"]),
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce(
      Array.from({ length: 19 }, (_, index) => {
        const townHall = index + 1;
        return {
          id: `signup-${townHall}`,
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: makeValidRosterPlayerTag(townHall),
          playerName: `Player ${townHall}`,
          discordUserId: `${townHall}`.padStart(18, "1"),
          signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        };
      }) as any,
    );
    prismaMock.playerLink.findMany.mockResolvedValueOnce(
      Array.from({ length: 19 }, (_, index) => ({
        playerTag: makeValidRosterPlayerTag(index + 1),
        discordUsername: `player-${index + 1}`,
      })) as any,
    );
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      makePlayerCurrentMap(
        Array.from({ length: 19 }, (_, index) => [makeValidRosterPlayerTag(index + 1), index + 1] as const),
      ),
    );
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce(
      Array.from({ length: 19 }, (_, index) => ({
        playerTag: makeValidRosterPlayerTag(index + 1),
        clanTag: "#2QG2C08UP",
        clanName: "Rising Dawn",
      })) as any,
    );
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1", null, {
      emojiClient: makeRosterEmojiClient({ missing: ["th7"] }),
    });
    const description = String(payload?.embed.toJSON().description ?? "");

    expect(payload).toBeTruthy();
    expect(description).toContain("<:th1:101>");
    expect(description).toContain("<:th2:102>");
    expect(description).toContain("<:th3:103>");
    expect(description).toContain("<:th4:104>");
    expect(description).toContain("<:th5:105>");
    expect(description).toContain("<:th6:106>");
    expect(description).toContain(":th7:");
    expect(description).toContain("<:th8:108>");
    expect(description).toContain("<:th9:109>");
    expect(description).toContain("<:th18:118>");
    expect(description).toContain("<:th19:1572442203844902932>");
  });

  it("renders Max. TH when only maximum town hall is configured", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 50,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: 17,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        clanTag: "#2QG2C08UP",
        clanName: "Rising Dawn",
      },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue(null as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const description = payload?.embed.toJSON().description ?? "";
    expect(description).toContain("Total 1/50 | Max. TH 17");
    expect(description).not.toContain("Min. TH");
  });

  it("renders both minimum and maximum town hall requirements when both are configured", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 40,
      maxAccountsPerUser: null,
      minTownhall: 17,
      maxTownhall: 17,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:05:00.000Z"),
        createdAt: new Date("2026-04-20T00:05:00.000Z"),
        updatedAt: new Date("2026-04-20T00:05:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const description = payload?.embed.toJSON().description ?? "";
    expect(description).toContain("Total 2/40 | Min. TH 17 | Max. TH 17");
  });

  it("renders a total-only summary when no town hall bounds are configured", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 50,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValueOnce([] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const description = payload?.embed.toJSON().description ?? "";
    expect(description).toContain("Total 1/50");
    expect(description).not.toContain("Min. TH");
    expect(description).not.toContain("Max. TH");
  });

  it("refreshes only rostered player tags before rebuilding the posted roster payload", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValueOnce([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({
      name: "RISING DAWN",
      leagueLabel: "Champion League II",
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        townHall: 15,
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 15,
        clanTag: "#2QG2C08UP",
        clanName: "Rising Taxes",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Taxes",
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(makePlayerCurrentMap([["#PQL0289", 15]]));
    todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockImplementation(async ({ cocService }) => {
      await cocService?.getPlayerRaw("#PQL0289", { suppressTelemetry: true });
      return {
        playerCount: 1,
        updatedCount: 1,
      };
    });
    const refreshRosterBoardSourceDataSpy = vi.spyOn(
      rosterService,
      "refreshRosterBoardSourceData",
    );

    const payload = await rosterService.refreshRosterSignupPayload("roster-1", cocServiceMock as any);

    expect(refreshRosterBoardSourceDataSpy).toHaveBeenCalledWith("roster-1", cocServiceMock, null);
    expect(todoSnapshotServiceMock.refreshSnapshotsForPlayerTags).toHaveBeenCalledWith(
      expect.objectContaining({
        playerTags: ["#PQL0289"],
        cocService: cocServiceMock,
      }),
    );
    expect(cwlStateServiceMock.refreshTrackedCwlStateForClan).toHaveBeenCalledWith({
      cocService: cocServiceMock,
      clanTag: "#2QG2C08UP",
    });
    expect(cocServiceMock.getClan).toHaveBeenCalledWith("#2QG2C08UP");
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith({
      where: {
        season: resolveCurrentCwlSeasonKey(),
        tag: "#2QG2C08UP",
      },
      data: {
        name: "CWL Alpha",
        leagueLabel: "Champion League II",
      },
    });
    expect(payload).toBeTruthy();
    expect(String(payload?.embed.toJSON().title ?? "")).toBe("RISING DAWN");
    expect(String(payload?.embed.toJSON().description ?? "")).toContain(
      "**[CWL Alpha Signup](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP)** Champion League II",
    );
  });

  it("keeps a live-recovered town hall visible when the posted roster payload is rebuilt", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#298CG8UJG",
        playerName: "Player 298",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockImplementation(async ({ cocService }) => {
      await cocService?.getPlayerRaw("#298CG8UJG", { suppressTelemetry: true });
      return {
        playerCount: 1,
        updatedCount: 1,
      };
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: "#298CG8UJG",
        townHall: 15,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "CWL Alpha",
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
    const refreshRosterBoardSourceDataSpy = vi
      .spyOn(rosterService, "refreshRosterBoardSourceData")
      .mockResolvedValue(true);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        townHallLevel: 15,
        clan: { tag: "#2QG2C08UP" },
      }),
    } as any;
    const payload = await rosterService.refreshRosterSignupPayload("roster-1", cocService);

    expect(refreshRosterBoardSourceDataSpy).toHaveBeenCalledWith("roster-1", cocService, null);
    expect(payload).toBeTruthy();
    const description = String(payload?.embed.toJSON().description ?? "");
    expect(description).toContain(":th15:");
    expect(description).toContain("Player 298");
    expect(description).not.toContain("`- Player 298");
  });

  it("keeps a refreshed town hall visible on the roster board even when the live player is clanless", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#298CG8UJG",
        playerName: "Player 298",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    todoSnapshotServiceMock.refreshSnapshotsForPlayerTags.mockImplementation(async ({ cocService }) => {
      await cocService?.getPlayerRaw("#298CG8UJG", { suppressTelemetry: true });
      return {
        playerCount: 1,
        updatedCount: 1,
      };
    });
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: "#298CG8UJG",
        townHall: 15,
        clanTag: null,
        clanName: null,
        cwlClanTag: null,
        cwlClanName: null,
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(makePlayerCurrentMap([["#298CG8UJG", 15]]));
    const refreshRosterBoardSourceDataSpy = vi
      .spyOn(rosterService, "refreshRosterBoardSourceData")
      .mockResolvedValue(true);
    const cocService = {
      getPlayerRaw: vi.fn().mockResolvedValue({
        townHallLevel: 15,
      }),
    } as any;
    const payload = await rosterService.refreshRosterSignupPayload("roster-1", cocService);

    expect(refreshRosterBoardSourceDataSpy).toHaveBeenCalledWith("roster-1", cocService, null);
    expect(payload).toBeTruthy();
    const description = String(payload?.embed.toJSON().description ?? "");
    expect(description).toContain(":th15:");
    expect(description).toContain("Player 298");
    expect(description).not.toContain("`- Player 298");
  });

  it("renders a dash when every roster TH source is empty or invalid", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: JSON.stringify(["townhall_icons", "player_name"]),
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValueOnce([] as any);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValueOnce([] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce(null as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(new Map());
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 0,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        latestName: "Alpha",
        latestTownHall: 0,
        latestKnownWeight: null,
        firstSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.cwlPlayerClanSeason.findMany.mockResolvedValueOnce([
      {
        playerTag: "#PQL0289",
        townHall: 0,
      },
    ] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1", null, {
      emojiClient: makeRosterEmojiClient(),
    });
    const description = String(payload?.embed.toJSON().description ?? "");
    const rowLine = description.split("\n").find((line) => /^-+\s+/.test(line)) ?? "";

    expect(rowLine).toMatch(/^-+\s+`Alpha\s*`$/);
  });

  it("repairs missing signup names during roster refresh and renders the repaired value", async () => {
    const rosterPlayerTag = makeValidRosterPlayerTag(1);
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.rosterSignup.updateMany.mockResolvedValue({ count: 1 } as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: rosterPlayerTag, latestName: "DJ13" },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUsername: null,
        discordUserId: "111111111111111111",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);

    const hydrated = await rosterService.refreshRosterBoardSourceData("roster-1", cocServiceMock as any, null);
    expect(hydrated).toBe(true);
    expect(prismaMock.rosterSignup.updateMany).toHaveBeenCalledWith({
      where: {
        rosterId: "roster-1",
        playerTag: rosterPlayerTag,
        OR: [{ playerName: null }, { playerName: "" }],
      },
      data: {
        playerName: "DJ13",
      },
    });
    const payload = await rosterService.buildRosterSignupPayload("roster-1", cocServiceMock as any);

    expect(payload).toBeTruthy();
    expect(String(payload?.embed.toJSON().description ?? "")).toContain("DJ13");
  });

  it("repairs missing signup names from the snapshot owner during roster refresh", async () => {
    const rosterPlayerTag = makeValidRosterPlayerTag(2);
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.rosterSignup.updateMany.mockResolvedValue({ count: 1 } as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUsername: null,
        discordUserId: "111111111111111111",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: "naruto uzumaki",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);

    const hydrated = await rosterService.refreshRosterBoardSourceData("roster-1", null, null);

    expect(hydrated).toBe(true);
    expect(prismaMock.rosterSignup.updateMany).toHaveBeenCalledWith({
      where: {
        rosterId: "roster-1",
        playerTag: rosterPlayerTag,
        OR: [{ playerName: null }, { playerName: "" }],
      },
      data: {
        playerName: "naruto uzumaki",
      },
    });
  });

  it("does not overwrite an existing signup name during roster refresh", async () => {
    const rosterPlayerTag = "#PQL0289";
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: "Keep Me",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: rosterPlayerTag, latestName: "DJ13" },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUsername: null,
        discordUserId: "111111111111111111",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);

    await rosterService.refreshRosterBoardSourceData("roster-1", null, null);

    expect(prismaMock.rosterSignup.updateMany).not.toHaveBeenCalled();
  });

  it("repairs tag-like signup names during roster refresh when a better source exists", async () => {
    const rosterPlayerTag = "#PQL0289";
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: rosterPlayerTag,
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.rosterSignup.updateMany.mockResolvedValue({ count: 1 } as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: rosterPlayerTag, latestName: "DJ13" },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUsername: null,
        discordUserId: "111111111111111111",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);

    await rosterService.refreshRosterBoardSourceData("roster-1", null, null);

    expect(prismaMock.rosterSignup.updateMany).toHaveBeenCalledWith({
      where: {
        rosterId: "roster-1",
        playerTag: rosterPlayerTag,
        playerName: rosterPlayerTag,
      },
      data: {
        playerName: "DJ13",
      },
    });
  });

  it("backfills missing discord usernames during roster refresh when Discord can resolve them", async () => {
    const rosterPlayerTag = makeValidRosterPlayerTag(1);
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: "Keep Me",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const hasBackfillFilter = Array.isArray(args?.where?.OR);
      if (hasBackfillFilter) {
        return [
          {
            playerTag: rosterPlayerTag,
            discordUserId: "111111111111111111",
            discordUsername: null,
          },
        ];
      }
      return [
        {
          playerTag: rosterPlayerTag,
          playerName: null,
          discordUsername: null,
          discordUserId: "111111111111111111",
        },
      ];
    });
    const guildMembersFetch = vi.fn().mockResolvedValue({
      user: {
        username: "alpha-user",
      },
    });
    const guildFetch = vi.fn().mockResolvedValue({
      members: {
        fetch: guildMembersFetch,
      },
    });
    const usersFetch = vi.fn().mockResolvedValue({
      username: "alpha-user",
    });
    const discordClient = {
      guilds: {
        fetch: guildFetch,
      },
      users: {
        fetch: usersFetch,
      },
    } as any;

    const hydrated = await rosterService.refreshRosterBoardSourceData("roster-1", cocServiceMock as any, discordClient);
    expect(hydrated).toBe(true);
    expect(guildFetch).toHaveBeenCalledWith("guild-1");
    expect(guildMembersFetch).toHaveBeenCalledWith("111111111111111111");
  });

  it("falls back cleanly when no persisted CWL league label is available", async () => {
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValue({
      name: "CWL Alpha",
      leagueLabel: null,
    });
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        rosterId: "roster-1",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    prismaMock.rosterSignup.count.mockResolvedValueOnce(0);
    const payload = await rosterService.buildRosterSignupPayload("roster-1");
    expect(String(payload?.embed.toJSON().description ?? "")).toContain(
      "**[CWL Alpha Signup](https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP)** CWL",
    );
  });

  it("force refreshes a stale CWL league label before rerendering a roster post", async () => {
    const trackedClanRecord = {
      name: "CWL Alpha",
      leagueLabel: "Champion League III",
    };
    prismaMock.cwlTrackedClan.findFirst.mockImplementation(async () => trackedClanRecord as any);
    prismaMock.cwlTrackedClan.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tag: "#2QG2C08UP" }]);
    prismaMock.cwlTrackedClan.createMany.mockResolvedValue({ count: 1 } as any);
    prismaMock.cwlTrackedClan.updateMany.mockImplementation(async ({ data }: any) => {
      Object.assign(trackedClanRecord, data);
      return { count: 1 };
    });
    prismaMock.rosterSignup.findMany.mockResolvedValue([] as any);
    prismaMock.rosterGroup.findMany.mockResolvedValue([] as any);
    prismaMock.rosterSignup.count.mockResolvedValue(0 as any);

    const hydrated = await rosterService.refreshRosterBoardSourceData(
      "roster-1",
      cocServiceMock as any,
      null,
    );
    expect(hydrated).toBe(true);
    expect(prismaMock.cwlTrackedClan.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          season: resolveCurrentCwlSeasonKey(),
          tag: "#2QG2C08UP",
        },
        data: {
          name: "CWL Alpha",
          leagueLabel: "Champion League II",
        },
      }),
    );

    const payload = await rosterService.buildRosterSignupPayload("roster-1", cocServiceMock as any);
    expect(String(payload?.embed.toJSON().description ?? "")).toContain("Champion League II");
    expect(String(payload?.embed.toJSON().description ?? "")).not.toContain("Champion League III");
  });

  it("builds a signup selection panel that lets a user choose linked accounts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockResolvedValue([{ playerTag: "#PQL0289" }]);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const payload = result.panel;
    const description = payload.embed.toJSON().description ?? "";
    expect(description).toContain("Choose a group and linked accounts for Confirmed.");
    expect(description).toContain("Selected: 0 / 2");
    const selectIds = payload.components.flatMap((row) => {
      const rowJson = row.toJSON() as any;
      return Array.isArray(rowJson.components)
        ? rowJson.components.map((component: any) => component.custom_id ?? component.customId ?? component.data?.custom_id ?? component.data?.customId)
        : [];
    });
    expect(selectIds).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^roster-selection:group:/),
        expect.stringMatching(/^roster-selection:account:/),
      ]),
    );
    expect(payload.selectedTags).toEqual([]);
  });

  it("shows the other CWL roster title for linked accounts already signed up elsewhere", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterId = args?.where?.rosterId;
      if (typeof rosterId === "string") {
        return [] as any;
      }
      if (Array.isArray(rosterId?.in)) {
        return [{ playerTag: "#QGRJ2222", rosterId: "roster-2" }] as any;
      }
      return [] as any;
    });
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-2",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Beta Finals Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-05-01T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      } as any,
    ]);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const options = getRosterSignupAccountOptions(result.panel);
    const optionByValue = new Map(options.map((option) => [option.value, option] as const));
    expect(optionByValue.get("#PQL0289")?.description).toBe("#PQL0289 | available");
    expect(optionByValue.get("#QGRJ2222")?.description).toBe("📝 CWL Beta Finals Signup");
    expect(String(optionByValue.get("#QGRJ2222")?.description ?? "").length).toBeLessThanOrEqual(100);
  });

  it("renders the roster signup availability matrix with available, signed up, conflict, below minimum weight, and unavailable states", async () => {
    const availableTag = makeValidRosterPlayerTag(1);
    const signedUpTag = makeValidRosterPlayerTag(2);
    const conflictTag = makeValidRosterPlayerTag(3);
    const lowWeightTag = makeValidRosterPlayerTag(4);
    const unavailableTag = makeValidRosterPlayerTag(5);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: availableTag, linkedName: "Available", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: signedUpTag, linkedName: "Signed Up", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: conflictTag, linkedName: "Conflict", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: lowWeightTag, linkedName: "Low Weight", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: unavailableTag, linkedName: "Unavailable", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      minimumWeight: 150000,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterId = args?.where?.rosterId;
      if (rosterId === "roster-1") {
        return [{ playerTag: signedUpTag }] as any;
      }
      if (Array.isArray(rosterId?.in)) {
        return [{ playerTag: conflictTag, rosterId: "conflicting-roster" }] as any;
      }
      return [] as any;
    });
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "conflicting-roster",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "Champions CWL",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-19T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-18T00:00:00.000Z"),
        updatedAt: new Date("2026-04-18T00:00:00.000Z"),
      } as any,
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        [availableTag, makeResolvedPlayerCurrent(availableTag, 15, { currentWeight: 160000 })],
        [signedUpTag, makeResolvedPlayerCurrent(signedUpTag, 15, { currentWeight: 160000 })],
        [conflictTag, makeResolvedPlayerCurrent(conflictTag, 15, { currentWeight: 160000 })],
        [lowWeightTag, makeResolvedPlayerCurrent(lowWeightTag, 15, { currentWeight: 140000 })],
        [unavailableTag, makeResolvedPlayerCurrent(unavailableTag, 15, { currentWeight: null })],
      ]),
    );

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const accountOptionByValue = new Map(
      getRosterSignupAccountOptions(result.panel).map((option) => [option.value, option] as const),
    );
    const weightInfoByValue = new Map(
      getRosterSignupWeightInfoOptions(result.panel).map((option) => [option.value, option] as const),
    );
    expect(accountOptionByValue.get(availableTag)?.description).toBe(`${availableTag} | available`);
    expect(accountOptionByValue.get(signedUpTag)?.description).toBe(`${signedUpTag} | already signed up`);
    expect(accountOptionByValue.get(conflictTag)?.description).toBe("📝 Champions CWL");
    expect(weightInfoByValue.get(lowWeightTag)?.description).toBe(`${lowWeightTag} | ⚠️ below minimum weight`);
    expect(weightInfoByValue.get(unavailableTag)?.description).toBe(`${unavailableTag} | ⚠️ weight unavailable`);
  });

  it("keeps the current roster signed-up label when the account is already on this roster", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterId = args?.where?.rosterId;
      if (typeof rosterId === "string") {
        return [{ playerTag: "#PQL0289" }] as any;
      }
      if (Array.isArray(rosterId?.in)) {
        return [{ playerTag: "#PQL0289", rosterId: "roster-2" }] as any;
      }
      return [] as any;
    });
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-2",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Beta Finals Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-05-01T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      } as any,
    ]);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const options = getRosterSignupAccountOptions(result.panel);
    expect(options.find((option) => option.value === "#PQL0289")?.description).toBe("#PQL0289 | already signed up");
  });

  it("ignores closed CWL rosters when showing signup conflicts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterId = args?.where?.rosterId;
      if (typeof rosterId === "string") {
        return [] as any;
      }
      if (Array.isArray(rosterId?.in)) {
        return [{ playerTag: "#PQL0289", rosterId: "roster-closed" }] as any;
      }
      return [] as any;
    });
    prismaMock.roster.findMany.mockImplementation(async (args: any) => {
      const lifecycleFilter = args?.where?.lifecycleState?.in as string[] | undefined;
      return Array.isArray(lifecycleFilter) && lifecycleFilter.includes("CLOSED")
        ? [
            {
              id: "roster-closed",
              guildId: "guild-1",
              rosterType: "CWL",
              rosterCategory: "signup",
              title: "CWL Closed Roster",
              clanTag: "#2QG2C08UP",
              startsAt: new Date("2026-04-10T00:00:00.000Z"),
              endsAt: null,
              timezone: "America/Los_Angeles",
              displayTimezone: "America/Los_Angeles",
              lifecycleState: "CLOSED",
              postedChannelId: null,
              postedMessageId: null,
              postedMessageUrl: null,
              postedAt: null,
              createdByDiscordUserId: "111111111111111111",
              updatedByDiscordUserId: "111111111111111111",
              createdAt: new Date("2026-04-01T00:00:00.000Z"),
              updatedAt: new Date("2026-04-01T00:00:00.000Z"),
            } as any,
          ]
        : [];
    });

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const options = getRosterSignupAccountOptions(result.panel);
    expect(options.find((option) => option.value === "#PQL0289")?.description).toBe("#PQL0289 | available");
  });

  it("ignores non-CWL rosters when showing signup conflicts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "roster-2",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Beta Finals Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-05-01T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      } as any,
    ]);

    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Spring Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      allowMultiSignup: true,
    } as any);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    expect(prismaMock.roster.findMany).not.toHaveBeenCalled();
    if (result.outcome !== "ready") return;
    const options = getRosterSignupAccountOptions(result.panel);
    expect(options.find((option) => option.value === "#PQL0289")?.description).toBe("#PQL0289 | available");
  });

  it("filters TH-gated signup selection options to only viable linked accounts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Low TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Eligible TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#2QG2C08UP", linkedName: "Unknown TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 12)],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", 13)],
        ["#2QG2C08UP", makeResolvedPlayerCurrent("#2QG2C08UP", null)],
      ]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      minTownhall: 13,
      maxTownhall: 15,
      allowMultiSignup: true,
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValueOnce([
      { playerTag: "#PQL0289", townHall: 12 },
      { playerTag: "#QGRJ2222", townHall: 13 },
    ] as any);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const optionValues = result.panel.components.flatMap((row) => {
      const rowJson = row.toJSON?.() as any;
      return Array.isArray(rowJson?.components)
        ? rowJson.components.flatMap((component: any) =>
            Array.isArray(component.options) ? component.options.map((option: any) => option.value) : [],
          )
        : [];
    });
    expect(optionValues).toContain("#QGRJ2222");
    expect(optionValues).not.toContain("#PQL0289");
    expect(optionValues).not.toContain("#2QG2C08UP");
  });

  it("explains when TH-gated signup accounts are hidden because town hall could not be determined", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Low TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#2QG2C08UP", linkedName: "Unknown TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", null)],
        ["#2QG2C08UP", makeResolvedPlayerCurrent("#2QG2C08UP", null)],
      ]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      minTownhall: 13,
      maxTownhall: 15,
      allowMultiSignup: true,
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const description = result.panel.embed.toJSON().description ?? "";
    expect(description).toContain("Town hall could not be determined for your linked accounts right now.");
    const accountMenu = result.panel.components
      .map((row) => row.toJSON?.() as any)
      .flatMap((rowJson) => (Array.isArray(rowJson?.components) ? rowJson.components : []))
      .find((component: any) => String(component?.custom_id ?? component?.customId ?? component?.data?.custom_id ?? component?.data?.customId ?? "").startsWith("roster-selection:account:"));
    expect((accountMenu?.options ?? []).map((option: any) => option.value)).toEqual(["none"]);
  });

  it("explains when TH-gated signup accounts are all outside the roster town hall range", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Low TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "High TH", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 12)],
        ["#QGRJ2222", makeResolvedPlayerCurrent("#QGRJ2222", 16)],
      ]),
    );
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      minTownhall: 13,
      maxTownhall: 15,
      allowMultiSignup: true,
    } as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([] as any);

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      groupKey: "confirmed",
    });

    expect(result).toMatchObject({ outcome: "ready" });
    if (result.outcome !== "ready") return;
    const description = result.panel.embed.toJSON().description ?? "";
    expect(description).toContain("No linked accounts met this roster's town hall requirements.");
    const accountMenu = result.panel.components
      .map((row) => row.toJSON?.() as any)
      .flatMap((rowJson) => (Array.isArray(rowJson?.components) ? rowJson.components : []))
      .find((component: any) => String(component?.custom_id ?? component?.customId ?? component?.data?.custom_id ?? component?.data?.customId ?? "").startsWith("roster-selection:account:"));
    expect((accountMenu?.options ?? []).map((option: any) => option.value)).toEqual(["none"]);
  });

  it("builds the manager add-user panel with chunked linked-player menus and a disabled confirm button until required selections exist", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce(
      Array.from({ length: 30 }, (_, index) => {
        return {
          playerTag: makeValidRosterPlayerTag(index),
          linkedName: `Player ${index + 1}`,
          linkedAt: new Date("2026-04-20T00:00:00.000Z"),
        };
      }),
    );

    const opened = await rosterService.createRosterManagerUserSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      mode: "add_user",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const openedJson = opened.panel.embed.toJSON();
    expect(String(openedJson.title ?? "")).toBe("Adding Roster Users");
    expect(String(openedJson.description ?? "")).toContain("Select a Discord user.");
    expect(String(openedJson.description ?? "")).toContain("Selected user: none");
    expect(String(openedJson.description ?? "")).toContain("Selected group: Confirmed");
    expect(String(openedJson.description ?? "")).toContain("Selected players: 0");
    expect(opened.panel.components.length).toBeLessThanOrEqual(5);

    const openedComponents = flattenComponentRows(opened.panel.components);
    expect(
      openedComponents
        .filter((component) => Array.isArray(component.options))
        .map((component) => component.placeholder ?? component.data?.placeholder),
    ).toEqual(["No linked players found"]);
    expect(
      openedComponents
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: true },
      { label: "Cancel", disabled: false },
    ]);

    const selected = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedDiscordUserId: "222222222222222222",
      selectedDiscordUserLabel: "Roster User (@rosteruser)",
    });
    expect(selected).toMatchObject({ outcome: "updated" });
    if (selected.outcome !== "updated") return;

    const selectedJson = selected.panel.embed.toJSON();
    expect(String(selectedJson.description ?? "")).toContain("Selected user: Roster User (@rosteruser)");
    expect(String(selectedJson.description ?? "")).toContain("Selected players: 0");
    expect(selected.panel.components.length).toBeLessThanOrEqual(5);
    const selectedComponents = flattenComponentRows(selected.panel.components);
    expect(
      selectedComponents
        .filter((component) => Array.isArray(component.options))
        .map((component) => component.placeholder ?? component.data?.placeholder),
    ).toEqual(["Select Players [1 - 25]", "Select Players [26 - 30]"]);
    expect(
      selectedComponents
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: true },
      { label: "Cancel", disabled: false },
    ]);

    const selectedWithPlayers = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(14)],
    });
    expect(selectedWithPlayers).toMatchObject({ outcome: "updated" });
    if (selectedWithPlayers.outcome !== "updated") return;
    expect(selectedWithPlayers.panel.selectedTags).toEqual([makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(14)]);
    expect(
      flattenComponentRows(selectedWithPlayers.panel.components)
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: false },
      { label: "Cancel", disabled: false },
    ]);

    const groupPicker = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      groupPickerVisible: true,
    });
    expect(groupPicker).toMatchObject({ outcome: "updated" });
    if (groupPicker.outcome !== "updated") return;
    expect(flattenComponentRows(groupPicker.panel.components)).toHaveLength(1);
    expect(String(groupPicker.panel.embed.toJSON().description ?? "")).toContain("Select a roster group to continue.");

    const restored = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedGroupKey: "confirmed",
    });
    expect(restored).toMatchObject({ outcome: "updated" });
    if (restored.outcome !== "updated") return;
    expect(restored.panel.selectedTags).toEqual([makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(14)]);
    expect(
      flattenComponentRows(restored.panel.components)
        .filter((component) => Array.isArray(component.options))
        .map((component) => component.placeholder ?? component.data?.placeholder),
    ).toEqual(["Select Players [1 - 25]", "Select Players [26 - 30]"]);
    expect(
      flattenComponentRows(restored.panel.components)
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: false },
      { label: "Cancel", disabled: false },
    ]);
  });

  it("builds the manager add panel from the selected user's linked accounts and shows blocked reasons", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 40,
      maxAccountsPerUser: 3,
      minTownhall: 13,
      maxTownhall: 15,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: null,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: makeValidRosterPlayerTag(1),
        playerName: "Alpha",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: { id: "group-confirmed", key: "confirmed", name: "Confirmed", description: "Primary roster members", sortOrder: 0 },
      },
    ] as any);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce([
      {
        playerTag: makeValidRosterPlayerTag(1),
        linkedName: "Alpha",
        linkedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
      {
        playerTag: makeValidRosterPlayerTag(2),
        linkedName: "Bravo",
        linkedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([
        [makeValidRosterPlayerTag(1), { townHall: 15 }],
        [makeValidRosterPlayerTag(2), { townHall: 16 }],
      ]),
    );

    const opened = await rosterService.createRosterManageActionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      selectedDiscordUserId: "222222222222222222",
      selectedDiscordUserLabel: "Roster User (@rosteruser)",
      action: "add",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const description = String(opened.panel.embed.toJSON().description ?? "");
    expect(description).toContain("User: <@222222222222222222>");
    expect(description).toContain("Blocked accounts");
    expect(description).toContain("Already signed up on this roster");
    expect(description).not.toContain("No eligible accounts found for this action.");

    const optionValues = flattenComponentRows(opened.panel.components)
      .filter((component) => Array.isArray(component.options))
      .filter((component) => String(component.customId ?? component.custom_id ?? component.data?.custom_id ?? "").includes(":accounts:"))
      .flatMap((component) => (component.options ?? []).map((option: any) => option.value));
    expect(optionValues).toEqual([makeValidRosterPlayerTag(2)]);
  });

  it("pages manager add-user linked players across more than three select rows without dropping selections", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce(
      Array.from({ length: 76 }, (_, index) => ({
        playerTag: makeValidRosterPlayerTag(index),
        linkedName: `Player ${index + 1}`,
        linkedAt: new Date("2026-04-20T00:00:00.000Z"),
      })),
    );

    const opened = await rosterService.createRosterManagerUserSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      mode: "add_user",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const selectedUser = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedDiscordUserId: "222222222222222222",
      selectedDiscordUserLabel: "Roster User (@rosteruser)",
    });
    expect(selectedUser).toMatchObject({ outcome: "updated" });
    if (selectedUser.outcome !== "updated") return;

    expect(selectedUser.panel.components.length).toBeLessThanOrEqual(5);
    expect(
      flattenComponentRows(selectedUser.panel.components)
        .filter((component) => Array.isArray(component.options))
        .map((component) => component.placeholder ?? component.data?.placeholder),
    ).toEqual(["Select Players [1 - 25]", "Select Players [26 - 50]", "Select Players [51 - 75]"]);
    expect(
      flattenComponentRows(selectedUser.panel.components)
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: false },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: true },
      { label: "Cancel", disabled: false },
    ]);

    const firstPageSelection = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedPlayerTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1)],
      playerPageIndex: 0,
    });
    expect(firstPageSelection).toMatchObject({ outcome: "updated" });
    if (firstPageSelection.outcome !== "updated") return;
    expect(firstPageSelection.panel.selectedTags).toEqual([makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1)]);

    const secondWindow = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      playerPageWindowDelta: 1,
    });
    expect(secondWindow).toMatchObject({ outcome: "updated" });
    if (secondWindow.outcome !== "updated") return;
    expect(secondWindow.panel.selectedTags).toEqual([makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1)]);
    expect(
      flattenComponentRows(secondWindow.panel.components)
        .filter((component) => Array.isArray(component.options))
        .map((component) => component.placeholder ?? component.data?.placeholder),
    ).toEqual(["Select Players [26 - 50]", "Select Players [51 - 75]", "Select Players [76 - 76]"]);
    expect(
      flattenComponentRows(secondWindow.panel.components)
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: false },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: false },
      { label: "Cancel", disabled: false },
    ]);

    const secondPageSelection = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedPlayerTags: [makeValidRosterPlayerTag(75)],
      playerPageIndex: 3,
    });
    expect(secondPageSelection).toMatchObject({ outcome: "updated" });
    if (secondPageSelection.outcome !== "updated") return;
    expect(secondPageSelection.panel.selectedTags).toEqual([
      makeValidRosterPlayerTag(0),
      makeValidRosterPlayerTag(1),
      makeValidRosterPlayerTag(75),
    ]);

    const addRosterSignupsForManagerSpy = vi.spyOn(rosterService, "addRosterSignupsForManager").mockResolvedValueOnce({
      outcome: "created",
      rosterId: "roster-1",
      groupKey: "confirmed",
      groupName: "Confirmed",
      requestedTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(75)],
      linkedTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(75)],
      createdTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(75)],
      duplicateTags: [],
      missingLinkedTags: [],
    } as any);
    try {
      const confirmed = await rosterService.confirmRosterSelectionPanel({
        sessionId: opened.panel.sessionId,
        discordUserId: "111111111111111111",
      });
      expect(confirmed).toMatchObject({
        outcome: "add_user",
        result: {
          outcome: "created",
          rosterId: "roster-1",
          groupKey: "confirmed",
          groupName: "Confirmed",
        },
      });
      expect(addRosterSignupsForManagerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rosterId: "roster-1",
          groupKey: "confirmed",
          playerTags: [makeValidRosterPlayerTag(0), makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(75)],
          bypassEligibility: true,
        }),
      );
    } finally {
      addRosterSignupsForManagerSpy.mockRestore();
    }
  });

  it("shows a clear empty state and keeps confirm disabled when the selected Discord user has no linked player accounts", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce([]);

    const opened = await rosterService.createRosterManagerUserSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      mode: "add_user",
    });
    if (opened.outcome !== "ready") {
      throw new Error("Expected roster selection panel to open.");
    }

    const updated = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedDiscordUserId: "222222222222222222",
      selectedDiscordUserLabel: "Empty User (@empty)",
    });
    expect(updated).toMatchObject({ outcome: "updated" });
    if (updated.outcome !== "updated") return;

    expect(String(updated.panel.embed.toJSON().description ?? "")).toContain(
      "No linked player accounts were found for that Discord user.",
    );
    expect(
      flattenComponentRows(updated.panel.components)
        .filter((component) => typeof component.style === "number")
        .map((component) => ({ label: component.label ?? component.data?.label, disabled: Boolean(component.disabled ?? component.data?.disabled) })),
    ).toEqual([
      { label: "Previous", disabled: true },
      { label: "Next", disabled: true },
      { label: "Select Group", disabled: false },
      { label: "Confirm", disabled: true },
      { label: "Cancel", disabled: false },
    ]);
  });

  it("confirms manager add and remove flows through the roster mutation helpers", async () => {
    const addRosterSignupsForManagerSpy = vi
      .spyOn(rosterService, "addRosterSignupsForManager")
      .mockResolvedValue({
        outcome: "created",
        rosterId: "roster-1",
        groupKey: "confirmed",
        groupName: "Confirmed",
        requestedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
        linkedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
        createdTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
        duplicateTags: [],
        missingLinkedTags: [],
      } as any);
    const removeRosterSignupsAsManagerSpy = vi
      .spyOn(rosterService, "removeRosterSignupsAsManager")
      .mockResolvedValue({
        outcome: "removed",
        rosterId: "roster-1",
        removedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
        missingTags: [],
      } as any);
    try {
      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce([
        { playerTag: makeValidRosterPlayerTag(1), linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
        { playerTag: makeValidRosterPlayerTag(2), linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);

      const addOpened = await rosterService.createRosterManagerUserSelectionPanel({
        rosterId: "roster-1",
        discordUserId: "111111111111111111",
        mode: "add_user",
      });
      if (addOpened.outcome !== "ready") throw new Error("Expected add panel to open.");
      await rosterService.updateRosterSelectionPanel({
        sessionId: addOpened.panel.sessionId,
        discordUserId: "111111111111111111",
        selectedDiscordUserId: "222222222222222222",
        selectedDiscordUserLabel: "Roster User (@rosteruser)",
      });
      await rosterService.updateRosterSelectionPanel({
        sessionId: addOpened.panel.sessionId,
        discordUserId: "111111111111111111",
        selectedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
      });
      await rosterService.updateRosterSelectionPanel({
        sessionId: addOpened.panel.sessionId,
        discordUserId: "111111111111111111",
        selectedGroupKey: "confirmed",
      });
      const addConfirmed = await rosterService.confirmRosterSelectionPanel({
        sessionId: addOpened.panel.sessionId,
        discordUserId: "111111111111111111",
      });
      expect(addConfirmed).toMatchObject({
        outcome: "add_user",
        result: {
          outcome: "created",
          rosterId: "roster-1",
          groupKey: "confirmed",
          groupName: "Confirmed",
        },
      });
      expect(addRosterSignupsForManagerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rosterId: "roster-1",
          groupKey: "confirmed",
          playerTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
          updatedByDiscordUserId: "111111111111111111",
        }),
      );

      playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce([
        { playerTag: makeValidRosterPlayerTag(1), linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
        { playerTag: makeValidRosterPlayerTag(2), linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      ]);
      const removeOpened = await rosterService.createRosterManagerUserSelectionPanel({
        rosterId: "roster-1",
        discordUserId: "111111111111111111",
        mode: "remove_user",
      });
      if (removeOpened.outcome !== "ready") throw new Error("Expected remove panel to open.");
      await rosterService.updateRosterSelectionPanel({
        sessionId: removeOpened.panel.sessionId,
        discordUserId: "111111111111111111",
        selectedDiscordUserId: "222222222222222222",
        selectedDiscordUserLabel: "Roster User (@rosteruser)",
      });
      await rosterService.updateRosterSelectionPanel({
        sessionId: removeOpened.panel.sessionId,
        discordUserId: "111111111111111111",
        selectedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
      });
      const removeConfirmed = await rosterService.confirmRosterSelectionPanel({
        sessionId: removeOpened.panel.sessionId,
        discordUserId: "111111111111111111",
      });
      expect(removeConfirmed).toMatchObject({
        outcome: "remove_user",
        result: {
          outcome: "removed",
          rosterId: "roster-1",
          removedTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
        },
      });
      expect(removeRosterSignupsAsManagerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rosterId: "roster-1",
          playerTags: [makeValidRosterPlayerTag(1), makeValidRosterPlayerTag(2)],
          updatedByDiscordUserId: "111111111111111111",
        }),
      );
    } finally {
      addRosterSignupsForManagerSpy.mockRestore();
      removeRosterSignupsAsManagerSpy.mockRestore();
    }
  });

  it("moves roster signups to a different roster and preserves the resolved destination group per player", async () => {
    prismaMock.roster.findUnique
      .mockResolvedValueOnce({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "Source Roster",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        maxMembers: null,
        maxAccountsPerUser: null,
        minTownhall: null,
        maxTownhall: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        sortBy: null,
        importMembers: false,
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      } as any)
      .mockResolvedValueOnce({ guildId: "guild-1", clanTag: "#2QG2C08UP", maximumWeight: 150000 } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Target Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "conflicting-roster",
        title: "Champions CWL",
        startsAt: new Date("2026-04-19T00:00:00.000Z"),
        createdAt: new Date("2026-04-18T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
      {
        id: "group-substitute",
        key: "substitute",
        name: "Substitute",
        description: "Reserve roster members",
        sortOrder: 1,
      },
    ] as any);
    let rosterSignupFindManyCall = 0;
    prismaMock.rosterSignup.findMany.mockImplementation(async () => {
      rosterSignupFindManyCall += 1;
      if (rosterSignupFindManyCall === 1) {
        return [
          {
            id: "signup-1",
            rosterId: "roster-1",
            groupId: "group-confirmed",
            playerTag: "#PQL0289",
            playerName: "Alpha",
            discordUserId: "111111111111111111",
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
          },
          {
            id: "signup-2",
            rosterId: "roster-1",
            groupId: "group-confirmed",
            playerTag: "#QGRJ2222",
            playerName: "Bravo",
            discordUserId: "222222222222222222",
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
          },
          {
            id: "signup-3",
            rosterId: "roster-1",
            groupId: "group-confirmed",
            playerTag: "#CUV02898",
            playerName: "Charlie",
            discordUserId: "333333333333333333",
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
          },
        ] as any;
      }
      if (rosterSignupFindManyCall === 2) {
        return [
          {
            playerTag: "#QGRJ2222",
            discordUserId: "222222222222222222",
          },
        ] as any;
      }
      return [] as any;
    });
    prismaMock.rosterSignup.createMany.mockResolvedValueOnce({ count: 2 });
    prismaMock.rosterSignup.deleteMany.mockResolvedValueOnce({ count: 2 });

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289", "#QGRJ2222", "#CUV02898"],
      updatedByDiscordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "changed",
      sourceRosterId: "roster-1",
      sourceRosterTitle: "Source Roster",
      targetRosterId: "roster-2",
      targetRosterTitle: "Target Roster",
      requestedTags: ["#PQL0289", "#QGRJ2222", "#CUV02898"],
      movedTags: ["#PQL0289", "#CUV02898"],
      duplicateTags: ["#QGRJ2222"],
      missingTags: [],
      warnings: expect.arrayContaining([
        "#PQL0289 weight status unavailable; staff override applied.",
        "#CUV02898 weight status unavailable; staff override applied.",
      ]),
    });
    expect(result.movedAccounts).toEqual([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        targetGroupKey: "confirmed",
        targetGroupName: "Confirmed",
      },
      {
        playerTag: "#CUV02898",
        playerName: "Charlie",
        targetGroupKey: "confirmed",
        targetGroupName: "Confirmed",
      },
    ]);
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          rosterId: "roster-2",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
        }),
        expect.objectContaining({
          rosterId: "roster-2",
          groupId: "group-confirmed",
          playerTag: "#CUV02898",
          playerName: "Charlie",
          discordUserId: "333333333333333333",
        }),
      ],
      skipDuplicates: false,
    });
    expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledWith({
      where: {
        rosterId: "roster-1",
        playerTag: { in: ["#PQL0289", "#CUV02898"] },
      },
    });
  });

  it("rejects change roster when the requested target group is missing from the destination roster", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Source Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Target Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      targetGroupKey: "substitute",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "target_group_not_found",
      targetGroupKey: "substitute",
      requestedTags: ["#PQL0289"],
      movedTags: [],
      duplicateTags: [],
      missingTags: ["#PQL0289"],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.deleteMany).not.toHaveBeenCalled();
  });

  it("returns account_limit_exceeded when the target roster still has space but the player exceeds the per-user limit", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Source Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Target Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 10,
      maxAccountsPerUser: 1,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "conflicting-roster",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "Champions CWL",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-19T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-18T00:00:00.000Z"),
        updatedAt: new Date("2026-04-18T00:00:00.000Z"),
      } as any,
    ]);
    prismaMock.rosterSignup.findMany
      .mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any)
      .mockResolvedValueOnce([
        {
          playerTag: "#ZZZ99999",
          discordUserId: "111111111111111111",
        },
      ] as any)
      .mockResolvedValueOnce([] as any);

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "account_limit_exceeded",
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      requestedTags: ["#PQL0289"],
      movedTags: [],
      duplicateTags: [],
      missingTags: [],
      blockedTags: ["#PQL0289"],
      blockedAccounts: [{ playerTag: "#PQL0289", playerName: "Alpha" }],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.deleteMany).not.toHaveBeenCalled();
  });

  it("returns roster_full when the target roster capacity is exhausted", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Source Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Target Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 1,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);
    prismaMock.rosterSignup.findMany
      .mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any)
      .mockResolvedValueOnce([
        {
          playerTag: "#ZZZ99999",
          discordUserId: "222222222222222222",
        },
      ] as any)
      .mockResolvedValueOnce([] as any);

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "roster_full",
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      requestedTags: ["#PQL0289"],
      movedTags: [],
      duplicateTags: [],
      missingTags: [],
      blockedTags: ["#PQL0289"],
      blockedAccounts: [{ playerTag: "#PQL0289", playerName: "Alpha" }],
    });
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.deleteMany).not.toHaveBeenCalled();
  });

  it("bypasses roster limit and town hall checks when managers change roster entries", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Source Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "CLOSED",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.roster.findFirst.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Target Roster",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 1,
      maxAccountsPerUser: 1,
      minTownhall: 15,
      maxTownhall: 15,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "CLOSED",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ] as any);
    prismaMock.roster.findMany.mockResolvedValue([
      {
        id: "conflicting-roster",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "Champions CWL",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-19T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-18T00:00:00.000Z"),
        updatedAt: new Date("2026-04-18T00:00:00.000Z"),
      } as any,
    ]);
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const rosterId = args?.where?.rosterId;
      if (rosterId === "roster-1") {
        return [
          {
            id: "signup-1",
            rosterId: "roster-1",
            groupId: "group-confirmed",
            playerTag: "#PQL0289",
            playerName: "Alpha",
            discordUserId: "111111111111111111",
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
          },
        ] as any;
      }
      if (rosterId === "roster-2") {
        return [
          {
            playerTag: "#ZZZ99999",
            discordUserId: "111111111111111111",
          },
        ] as any;
      }
      if (Array.isArray(rosterId?.in)) {
        return [
          {
            playerTag: "#PQL0289",
            rosterId: "conflicting-roster",
          },
        ] as any;
      }
      return [] as any;
    });
    prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 1 });
    prismaMock.rosterSignup.deleteMany.mockResolvedValue({ count: 1 });

    const result = await rosterService.changeRosterSignups({
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "111111111111111111",
      bypassEligibility: true,
    });

    expect(result).toMatchObject({
      outcome: "changed",
      sourceRosterId: "roster-1",
      targetRosterId: "roster-2",
      targetGroupKey: null,
      requestedTags: ["#PQL0289"],
      movedTags: ["#PQL0289"],
      duplicateTags: [],
      missingTags: [],
      blockedTags: [],
      blockedAccounts: [],
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          rosterId: "roster-2",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
        }),
      ],
      skipDuplicates: false,
    });
    expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledWith({
      where: {
        rosterId: "roster-1",
        playerTag: { in: ["#PQL0289"] },
      },
    });
  });

  it("builds roster ping previews for everyone, missing, and unregistered targets", async () => {
    const alphaTag = makeValidRosterPlayerTag(1);
    const bravoTag = makeValidRosterPlayerTag(2);
    const charlieTag = makeValidRosterPlayerTag(3);
    const deltaTag = makeValidRosterPlayerTag(4);
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-a",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: alphaTag,
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-b",
        rosterId: "roster-1",
        groupId: "group-substitute",
        playerTag: bravoTag,
        playerName: "Bravo",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-substitute",
          key: "substitute",
          name: "Substitute",
          description: "Reserve roster members",
          sortOrder: 1,
        },
      },
      {
        id: "signup-c",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: charlieTag,
        playerName: "Charlie",
        discordUserId: "333333333333333333",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    cocServiceMock.getClan.mockResolvedValue({
      name: "CWL Alpha",
      members: [
        { tag: alphaTag, name: "Alpha" },
        { tag: deltaTag, name: "Delta" },
      ],
    } as any);
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const select = args?.select ?? {};
      const tagList = (args?.where?.playerTag?.in ?? []) as string[];
      if (select.discordUserId) {
        const rows = tagList.includes(deltaTag)
          ? [
              {
                playerTag: alphaTag,
                discordUserId: "111111111111111111",
                discordUsername: "alpha",
                createdAt: new Date("2026-04-20T00:00:00.000Z"),
              },
              {
                playerTag: deltaTag,
                discordUserId: "444444444444444444",
                discordUsername: "delta",
                createdAt: new Date("2026-04-20T00:00:00.000Z"),
              },
            ]
          : [
              {
                playerTag: alphaTag,
                discordUserId: "111111111111111111",
                discordUsername: "alpha",
                createdAt: new Date("2026-04-20T00:00:00.000Z"),
              },
              {
                playerTag: bravoTag,
                discordUserId: "222222222222222222",
                discordUsername: "bravo",
                createdAt: new Date("2026-04-20T00:00:00.000Z"),
              },
            ];
        return rows.filter((row) => tagList.includes(row.playerTag));
      }
      return [
        { playerTag: alphaTag, discordUsername: "alpha", createdAt: new Date("2026-04-20T00:00:00.000Z") },
        { playerTag: bravoTag, discordUsername: "bravo", createdAt: new Date("2026-04-20T00:00:00.000Z") },
      ].filter((row) => tagList.includes(row.playerTag));
    });
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
      {
        playerTag: alphaTag,
        playerName: "Alpha",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        townHall: 15,
      },
      {
        playerTag: deltaTag,
        playerName: "Delta",
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
        townHall: 16,
      },
    ] as any);

    const everyone = await rosterService.createRosterPingSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      pingOption: "everyone",
      groupKey: "confirmed",
      message: "Good luck tonight!",
      cocService: cocServiceMock as any,
    });
    const missing = await rosterService.createRosterPingSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      pingOption: "missing",
      cocService: cocServiceMock as any,
    });
    const unregistered = await rosterService.createRosterPingSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      pingOption: "unregistered",
      groupKey: "confirmed",
      cocService: cocServiceMock as any,
    });

    expect(everyone).toMatchObject({ outcome: "ready" });
    expect(missing).toMatchObject({ outcome: "ready" });
    expect(unregistered).toMatchObject({ outcome: "ready" });
    if (everyone.outcome !== "ready" || missing.outcome !== "ready" || unregistered.outcome !== "ready") {
      throw new Error("Expected roster ping previews to open.");
    }

    expect(everyone.panel.targetCount).toBe(1);
    expect(String(everyone.panel.embed.toJSON().description ?? "")).toContain("Ping option: everyone");
    expect(String(everyone.panel.embed.toJSON().description ?? "")).toContain(`Alpha (${alphaTag}) <@111111111111111111>`);
    expect(String(everyone.panel.embed.toJSON().description ?? "")).not.toContain(`Bravo (${bravoTag})`);

    expect(missing.panel.targetCount).toBe(1);
    expect(String(missing.panel.embed.toJSON().description ?? "")).toContain("Ping option: missing");
    expect(String(missing.panel.embed.toJSON().description ?? "")).toContain(`Bravo (${bravoTag}) <@222222222222222222>`);

    expect(unregistered.panel.targetCount).toBe(1);
    expect(String(unregistered.panel.embed.toJSON().description ?? "")).toContain("Ping option: unregistered");
    expect(String(unregistered.panel.embed.toJSON().description ?? "")).toContain("Group: Confirmed (not applied)");
    expect(String(unregistered.panel.embed.toJSON().description ?? "")).toContain(`Delta (${deltaTag}) <@444444444444444444>`);
  });

  it("confirms a roster ping session once and builds the consolidated public message", async () => {
    const alphaTag = makeValidRosterPlayerTag(1);
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-a",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: alphaTag,
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const select = args?.select ?? {};
      const tagList = (args?.where?.playerTag?.in ?? []) as string[];
      if (select.discordUserId) {
        return [
          {
            playerTag: alphaTag,
            discordUserId: "111111111111111111",
            discordUsername: "alpha",
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
          },
        ];
      }
      return [{ playerTag: alphaTag, discordUsername: "alpha", createdAt: new Date("2026-04-20T00:00:00.000Z") }].filter(
        (row) => tagList.includes(row.playerTag),
      );
    });

    const opened = await rosterService.createRosterPingSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      pingOption: "everyone",
    });
    if (opened.outcome !== "ready") {
      throw new Error("Expected roster ping preview to open.");
    }

    const confirmed = await rosterService.confirmRosterPingSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });
    expect(confirmed).toMatchObject({
      outcome: "posted",
      rosterId: "roster-1",
      targetCount: 1,
    });
    if (confirmed.outcome !== "posted") return;

    expect(confirmed.messageContents).toHaveLength(1);
    expect(confirmed.messageContents[0]).toContain("CWL Alpha Signup - CWL Alpha");
    expect(confirmed.messageContents[0]).toContain(`Alpha (${alphaTag}) <@111111111111111111>`);

    const replay = await rosterService.confirmRosterPingSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });
    expect(replay).toEqual({
      outcome: "session_not_found",
      sessionId: opened.panel.sessionId,
    });
  });

  it("chunks roster ping output without dropping targets when the public message exceeds Discord limits", async () => {
    const targetCount = 80;
    const signups = Array.from({ length: targetCount }, (_, index) => {
      const playerTag = makeValidRosterPlayerTag(index + 1);
      return {
        id: `signup-${index + 1}`,
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag,
        playerName: `Player ${String(index + 1).padStart(2, "0")}`,
        discordUserId: `11111111111111${String(index + 1).padStart(5, "0")}`,
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      };
    });

    prismaMock.rosterSignup.findMany.mockResolvedValue(signups as any);
    prismaMock.playerLink.findMany.mockImplementation(async (args: any) => {
      const tagList = (args?.where?.playerTag?.in ?? []) as string[];
      const select = args?.select ?? {};
      if (!select.discordUserId) {
        return [];
      }
      return tagList.map((playerTag, index) => ({
        playerTag,
        discordUserId: `11111111111111${String(index + 1).padStart(5, "0")}`,
        discordUsername: `user-${String(index + 1).padStart(2, "0")}`,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
      }));
    });
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([] as any);

    const opened = await rosterService.createRosterPingSelectionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      pingOption: "everyone",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") {
      throw new Error("Expected roster ping preview to open.");
    }
    expect(opened.panel.targetCount).toBe(targetCount);

    const confirmed = await rosterService.confirmRosterPingSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });
    expect(confirmed).toMatchObject({
      outcome: "posted",
      rosterId: "roster-1",
      targetCount,
    });
    if (confirmed.outcome !== "posted") return;

    expect(confirmed.messageContents.length).toBeGreaterThan(1);
    expect(confirmed.messageContents.every((content) => content.length <= 2000)).toBe(true);
    expect(confirmed.messageContents[0]).toContain("CWL Alpha Signup - CWL Alpha");
    expect(confirmed.messageContents.every((content) => content.startsWith("[CWL Alpha Signup"))).toBe(true);
    const joined = confirmed.messageContents.join("\n");
    expect((joined.match(/<@/g) ?? []).length).toBe(targetCount);
    for (const signup of signups) {
      expect(joined).toContain(signup.playerTag);
      expect(joined).toContain(signup.playerName);
    }
  });

  it("signs up multiple selected accounts through the roster selection session", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
      { playerTag: "#QGRJ2222", linkedName: "Bravo", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockResolvedValue([]);
    prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 2 });

    const opened = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });
    if (opened.outcome !== "ready") {
      throw new Error("Expected roster selection panel to open.");
    }

    const updated = await rosterService.updateRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedTags: ["#PQL0289", "#QGRJ2222"],
    });
    if (updated.outcome !== "updated") {
      throw new Error("Expected roster selection panel to update.");
    }

    const confirmed = await rosterService.confirmRosterSelectionPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });

    expect(confirmed).toMatchObject({
      outcome: "signup",
      result: {
        outcome: "created",
        rosterId: "roster-1",
        groupKey: "confirmed",
        groupName: "Confirmed",
        linkedTags: ["#PQL0289", "#QGRJ2222"],
        createdTags: ["#PQL0289", "#QGRJ2222"],
        duplicateTags: [],
        missingLinkedTags: [],
      },
    });
    expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "#PQL0289",
          discordUserId: "111111111111111111",
        }),
        expect.objectContaining({
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#QGRJ2222",
          playerName: "#QGRJ2222",
          discordUserId: "111111111111111111",
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("peeks roster selection session identity without consuming it", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);

    const opened = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });
    if (opened.outcome !== "ready") {
      throw new Error("Expected roster selection panel to open.");
    }

    const ready = await rosterService.peekRosterSelectionSession({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });
    expect(ready).toEqual({
      outcome: "ready",
      session: {
        sessionId: opened.panel.sessionId,
        mode: "signup",
        rosterId: "roster-1",
        ownerDiscordUserId: "111111111111111111",
        selectedDiscordUserId: null,
        selectedGroupKey: "confirmed",
      },
    });

    const forbidden = await rosterService.peekRosterSelectionSession({
      sessionId: opened.panel.sessionId,
      discordUserId: "222222222222222222",
    });
    expect(forbidden).toEqual({ outcome: "forbidden" });

    const replay = await rosterService.peekRosterSelectionSession({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
    });
    expect(replay).toEqual({
      outcome: "ready",
      session: {
        sessionId: opened.panel.sessionId,
        mode: "signup",
        rosterId: "roster-1",
        ownerDiscordUserId: "111111111111111111",
        selectedDiscordUserId: null,
        selectedGroupKey: "confirmed",
      },
    });
  });

  it("lets users remove only their own signup entries", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      { playerTag: "#PQL0289" },
    ] as any);
    prismaMock.rosterSignup.deleteMany.mockResolvedValue({ count: 1 });

    const result = await rosterService.removeRosterSignups({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289", "#QGRJ2222"],
    });

    expect(result).toMatchObject({
      outcome: "removed",
      rosterId: "roster-1",
      removedTags: ["#PQL0289"],
      notOwnedTags: ["#QGRJ2222"],
    });
    expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          rosterId: "roster-1",
          discordUserId: "111111111111111111",
        }),
      }),
    );
  });

  it.each([
    ["closed", "CLOSED"],
    ["archived", "ARCHIVED"],
  ] as const)("blocks signup selection when the roster is %s", async (_label, lifecycleState) => {
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState,
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });

    const result = await rosterService.createRosterSignupSelectionPanel({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "roster_closed",
      rosterId: "roster-1",
    });
  });

  it.each(["OPEN", "CLOSED"] as const)(
    "allows managers to add, move, and remove roster entries on %s rosters",
    async (lifecycleState) => {
      const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
      prismaMock.roster.findUnique.mockResolvedValue({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Signup",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "America/Los_Angeles",
        displayTimezone: "America/Los_Angeles",
        maxMembers: 1,
        maxAccountsPerUser: 1,
        minTownhall: 15,
        maxTownhall: 15,
        lifecycleState,
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: "111111111111111111",
        updatedByDiscordUserId: "111111111111111111",
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
      });
      prismaMock.playerLink.findMany.mockResolvedValue([
        {
          playerTag: "#PQL0289",
          discordUserId: "111111111111111111",
          playerName: "Alpha",
        },
        {
          playerTag: "#QGRJ2222",
          discordUserId: "222222222222222222",
          playerName: "Bravo",
        },
      ]);
      playerCurrentServiceMock.resolveCurrentPlayersForTags.mockResolvedValue(new Map());
      prismaMock.rosterSignup.findMany
        .mockResolvedValueOnce([]) // add existing rows
        .mockResolvedValueOnce([] as any) // add CWL conflict lookup
        .mockResolvedValueOnce([
          { playerTag: "#PQL0289", groupId: "group-confirmed" },
          { playerTag: "#QGRJ2222", groupId: "group-confirmed" },
        ] as any)
        .mockResolvedValueOnce([
          { playerTag: "#PQL0289", playerName: "Alpha" },
          { playerTag: "#QGRJ2222", playerName: "Bravo" },
        ] as any);
      prismaMock.rosterSignup.createMany.mockResolvedValue({ count: 2 });
      prismaMock.rosterSignup.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.rosterSignup.deleteMany.mockResolvedValue({ count: 2 });
      prismaMock.rosterGroup.findFirst.mockResolvedValueOnce({
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      });
      prismaMock.rosterGroup.findFirst.mockResolvedValueOnce({
        id: "group-substitute",
        key: "substitute",
        name: "Substitute",
        description: "Reserve roster members",
        sortOrder: 1,
      });

      const added = await rosterService.addRosterSignupsForManager({
        rosterId: "roster-1",
        groupKey: "confirmed",
        playerTags: ["#PQL0289", "#QGRJ2222"],
        updatedByDiscordUserId: "999999999999999999",
        bypassEligibility: true,
      });
      const moved = await rosterService.moveRosterSignups({
        rosterId: "roster-1",
        groupKey: "substitute",
        playerTags: ["#PQL0289", "#QGRJ2222"],
        updatedByDiscordUserId: "999999999999999999",
      });
      const removed = await rosterService.removeRosterSignupsAsManager({
        rosterId: "roster-1",
        playerTags: ["#PQL0289", "#QGRJ2222"],
        updatedByDiscordUserId: "999999999999999999",
      });

      expect(added).toMatchObject({
        outcome: "created",
        linkedTags: ["#PQL0289", "#QGRJ2222"],
        createdTags: ["#PQL0289", "#QGRJ2222"],
        createdAccounts: [
          { playerTag: "#PQL0289", playerName: "Alpha" },
          { playerTag: "#QGRJ2222", playerName: "Bravo" },
        ],
        duplicateTags: [],
        missingLinkedTags: [],
      });
      expect(prismaMock.rosterSignup.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              rosterId: "roster-1",
              groupId: "group-confirmed",
              playerTag: "#PQL0289",
              playerName: "Alpha",
              discordUserId: "111111111111111111",
            }),
            expect.objectContaining({
              rosterId: "roster-1",
              groupId: "group-confirmed",
              playerTag: "#QGRJ2222",
              playerName: "Bravo",
              discordUserId: "222222222222222222",
            }),
          ]),
          skipDuplicates: true,
        }),
      );

      expect(moved).toMatchObject({
        outcome: "moved",
        groupKey: "substitute",
        groupName: "Substitute",
        movedTags: ["#PQL0289", "#QGRJ2222"],
        duplicateTags: [], 
        missingTags: [],
      });
      expect(consoleInfoSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "[roster] move_signups_result rosterId=roster-1 destinationGroupKey=substitute destinationGroupName=Substitute requestedCount=2 movedCount=2 duplicateCount=0 missingCount=0 outcome=moved",
        ),
      );
      expect(prismaMock.rosterSignup.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            rosterId: "roster-1",
            playerTag: { in: ["#PQL0289", "#QGRJ2222"] },
          }),
          data: { groupId: "group-substitute" },
        }),
      );

      expect(removed).toMatchObject({
        outcome: "removed",
        removedTags: ["#PQL0289", "#QGRJ2222"],
        notOwnedTags: [],
      });
      consoleInfoSpy.mockRestore();
      expect(prismaMock.rosterSignup.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            rosterId: "roster-1",
            playerTag: { in: ["#PQL0289", "#QGRJ2222"] },
          }),
        }),
      );
    },
  );

  it("formats move summaries with destination, duplicate, and missing buckets", () => {
    expect(
      buildRosterMoveResultSummary(
        {
          outcome: "nothing_moved",
          rosterId: "roster-1",
          groupKey: "confirmed",
          groupName: "Confirmed",
          requestedTags: ["#PQL0289"],
          movedTags: [],
          duplicateTags: ["#PQL0289"],
          missingTags: [],
        } as any,
      ),
    ).toBe("Selected signup(s) are already in Confirmed: #PQL0289.");

    expect(
      buildRosterMoveResultSummary(
        {
          outcome: "nothing_moved",
          rosterId: "roster-1",
          groupKey: "confirmed",
          groupName: "Confirmed",
          requestedTags: ["#PQL0289", "#QGRJ2222"],
          movedTags: [],
          duplicateTags: ["#PQL0289"],
          missingTags: ["#QGRJ2222"],
        } as any,
      ),
    ).toBe(
      "Selected signup(s) are already in Confirmed: #PQL0289.\nNot found on that roster: #QGRJ2222.",
    );

    expect(
      buildRosterMoveResultSummary(
        {
          outcome: "moved",
          rosterId: "roster-1",
          groupKey: "substitute",
          groupName: "Substitute",
          requestedTags: ["#PQL0289", "#QGRJ2222"],
          movedTags: ["#PQL0289"],
          duplicateTags: ["#QGRJ2222"],
          missingTags: ["#ZZZ99999"],
        } as any,
      ),
    ).toBe(
      "Changed group for #PQL0289 to Substitute.\nSelected signup(s) are already in Substitute: #QGRJ2222.\nNot found on that roster: #ZZZ99999.",
    );

    expect(
      buildRosterMoveResultSummary(
        {
          outcome: "nothing_moved",
          rosterId: "roster-1",
          groupKey: "confirmed",
          groupName: "Confirmed",
          requestedTags: ["#PQL0289"],
          movedTags: [],
          duplicateTags: [],
          missingTags: ["#PQL0289"],
        } as any,
      ),
    ).toBe("None of the selected signups were found on that roster.");
  });

  it("renders move panels as Change Group with target-group controls", async () => {
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: makeValidRosterPlayerTag(1),
        playerName: "Alpha",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValueOnce([
      {
        playerTag: makeValidRosterPlayerTag(1),
        linkedName: "Alpha",
        linkedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValueOnce(
      new Map([[makeValidRosterPlayerTag(1), { townHall: 15 }]]),
    );

    const opened = await rosterService.createRosterManageActionPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
      selectedDiscordUserId: "222222222222222222",
      selectedDiscordUserLabel: "Roster User (@rosteruser)",
      action: "move",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    expect(String(opened.panel.embed.toJSON().title ?? "")).toBe("Manage Roster — Change Group");
    const componentRows = flattenComponentRows(opened.panel.components);
    const confirmButton = componentRows.find((component) =>
      String(component.customId ?? component.custom_id ?? component.data?.custom_id ?? "").includes(":action:confirm:"),
    );
    const confirmButtonJson = confirmButton?.toJSON?.() ?? confirmButton ?? {};
    expect(String(confirmButtonJson.label ?? "")).toBe("Confirm Change Group");
    const groupSelect = componentRows.find((component) =>
      String(component.customId ?? component.custom_id ?? component.data?.custom_id ?? "").includes(":group:"),
    );
    const groupSelectJson = groupSelect?.toJSON?.() ?? groupSelect ?? {};
    expect(String(groupSelectJson.placeholder ?? "")).toBe("Select target group");
  });

  it("creates roster-centric Change Group panels with the current roster, current group, target group, and group players", async () => {
    const confirmedPlayerTag = makeValidRosterPlayerTag(1);
    const substitutePlayerTag = makeValidRosterPlayerTag(2);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: confirmedPlayerTag,
        playerName: "Alpha",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-substitute",
        playerTag: substitutePlayerTag,
        playerName: "Bravo",
        discordUserId: "333333333333333333",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-substitute",
          key: "substitute",
          name: "Substitute",
          description: "Reserve roster members",
          sortOrder: 1,
        },
      },
    ] as any);
    const opened = await rosterService.createRosterPostChangeGroupPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const componentRows = flattenComponentRows(opened.panel.components);
    const selectMenus = componentRows.filter((component) => Array.isArray(component.options));
    const rosterSelect = selectMenus.find((component) => String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select roster"));
    const currentGroupSelect = selectMenus.find((component) => String(component.placeholder ?? component.data?.placeholder ?? "").includes("current group"));
    const targetGroupSelect = selectMenus.find((component) => String(component.placeholder ?? component.data?.placeholder ?? "").includes("target group"));
    const playerSelect = selectMenus.find((component) => String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select players"));

    expect(String(opened.panel.embed.toJSON().title ?? "")).toBe("Change Group");
    expect(String(rosterSelect?.placeholder ?? rosterSelect?.data?.placeholder ?? "")).toBe("Select roster");
    expect(
      rosterSelect?.options?.find((option: any) => option.value === "roster-1")?.default ??
        rosterSelect?.data?.options?.find((option: any) => option.value === "roster-1")?.default ??
        false,
    ).toBe(true);
    expect(String(currentGroupSelect?.placeholder ?? currentGroupSelect?.data?.placeholder ?? "")).toBe(
      "Select current group",
    );
    expect(
      currentGroupSelect?.options?.find((option: any) => option.value === "confirmed")?.default ??
        currentGroupSelect?.data?.options?.find((option: any) => option.value === "confirmed")?.default ??
        false,
    ).toBe(true);
    expect(String(targetGroupSelect?.placeholder ?? targetGroupSelect?.data?.placeholder ?? "")).toBe(
      "Select target group",
    );
    expect(
      targetGroupSelect?.options?.find((option: any) => option.value === "confirmed")?.default ??
        targetGroupSelect?.data?.options?.find((option: any) => option.value === "confirmed")?.default ??
        false,
    ).toBe(true);
    expect(String(playerSelect?.placeholder ?? playerSelect?.data?.placeholder ?? "")).toContain("Select players");
    expect(playerSelect?.options?.map((option: any) => option.value) ?? playerSelect?.data?.options?.map((option: any) => option.value)).toEqual([
      confirmedPlayerTag,
    ]);
  });

  it("reloads the roster-centric Change Group panel players when the current group changes and clears selected players", async () => {
    const confirmedPlayerTag = makeValidRosterPlayerTag(1);
    const substitutePlayerTag = makeValidRosterPlayerTag(2);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: confirmedPlayerTag,
        playerName: "Alpha",
        discordUserId: "222222222222222222",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-substitute",
        playerTag: substitutePlayerTag,
        playerName: "Bravo",
        discordUserId: "333333333333333333",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-substitute",
          key: "substitute",
          name: "Substitute",
          description: "Reserve roster members",
          sortOrder: 1,
        },
      },
    ] as any);

    const opened = await rosterService.createRosterPostChangeGroupPanel({
      rosterId: "roster-1",
      discordUserId: "111111111111111111",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const changed = await rosterService.updateRosterPostChangeGroupPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedCurrentGroupKey: "substitute",
    });
    expect(changed).toMatchObject({ outcome: "updated" });
    if (changed.outcome !== "updated") return;

    const changedJson = changed.panel.embed.toJSON();
    expect(String(changedJson.description ?? "")).toContain("Current group: Substitute");
    expect(String(changedJson.description ?? "")).toContain("Selected players: 0");
  });

  it("creates roster-centric Change Roster panels with current and target roster controls and eligible players", async () => {
    const currentRoster = makeRosterRecord({
      id: "roster-current",
      title: "Current CWL Signup",
      clanTag: "#AAAA",
      rosterType: "CWL",
      rosterCategory: "signup",
    });
    const targetRoster = makeRosterRecord({
      id: "roster-target",
      title: "Target CWL Signup",
      clanTag: "#BBBB",
      rosterType: "CWL",
      rosterCategory: "signup",
    });
    prismaMock.roster.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.guildId === "guild-1") {
        return [
          { ...currentRoster, _count: { groups: 2, signups: 2 } },
          { ...targetRoster, _count: { groups: 2, signups: 1 } },
        ] as any;
      }
      return [];
    });
    prismaMock.roster.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.id === currentRoster.id) return currentRoster;
      if (where?.id === targetRoster.id) return targetRoster;
      return null;
    });
    prismaMock.rosterGroup.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.rosterId === currentRoster.id) {
        return [
          {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
          {
            id: "group-substitute",
            key: "substitute",
            name: "Substitute",
            description: "Reserve roster members",
            sortOrder: 1,
          },
        ] as any;
      }
      if (where?.rosterId === targetRoster.id) {
        return [
          {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
          {
            id: "group-substitute",
            key: "substitute",
            name: "Substitute",
            description: "Reserve roster members",
            sortOrder: 1,
          },
        ] as any;
      }
      return [];
    });
    prismaMock.rosterSignup.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.rosterId === currentRoster.id && !where?.playerTag) {
        return [
          {
            id: "signup-1",
            rosterId: currentRoster.id,
            groupId: "group-confirmed",
            playerTag: makeValidRosterPlayerTag(1),
            playerName: "Alpha",
            discordUserId: "222222222222222222",
            signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
            updatedAt: new Date("2026-04-20T00:00:00.000Z"),
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
            townHall: 16,
          },
          {
            id: "signup-2",
            rosterId: currentRoster.id,
            groupId: "group-confirmed",
            playerTag: makeValidRosterPlayerTag(2),
            playerName: "Bravo",
            discordUserId: "333333333333333333",
            signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
            updatedAt: new Date("2026-04-20T00:00:00.000Z"),
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
            townHall: 17,
          },
        ] as any;
      }
      if (where?.rosterId === targetRoster.id && !where?.playerTag) {
        return [
          {
            id: "target-signup-1",
            rosterId: targetRoster.id,
            groupId: "group-confirmed",
            playerTag: makeValidRosterPlayerTag(2),
            playerName: "Bravo",
            discordUserId: "333333333333333333",
            signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
            updatedAt: new Date("2026-04-20T00:00:00.000Z"),
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
            townHall: 17,
          },
        ] as any;
      }
      if (Array.isArray(where?.playerTag?.in)) {
        return [] as any;
      }
      return [] as any;
    });
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([]);

    const opened = await rosterService.createRosterPostChangeRosterPanel({
      rosterId: currentRoster.id,
      discordUserId: "111111111111111111",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    expect(String(opened.panel.embed.toJSON().title ?? "")).toBe("Change Roster");
    const componentRows = flattenComponentRows(opened.panel.components);
    const selectMenus = componentRows.filter((component) => Array.isArray(component.options));
    const currentRosterSelect = selectMenus.find((component) =>
      String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select current roster"),
    );
    const targetRosterSelect = selectMenus.find((component) =>
      String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select target roster"),
    );
    const targetGroupSelect = selectMenus.find((component) =>
      String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select target group"),
    );
    const playerSelect = selectMenus.find((component) =>
      String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select players"),
    );
    expect(currentRosterSelect?.options?.find((option: any) => option.value === currentRoster.id)?.default ?? false).toBe(
      true,
    );
    expect(
      targetRosterSelect?.options?.some((option: any) => option.value === currentRoster.id) ??
        targetRosterSelect?.data?.options?.some((option: any) => option.value === currentRoster.id) ??
        false,
    ).toBe(false);
    expect(targetRosterSelect?.options?.find((option: any) => option.value === targetRoster.id)?.default ?? false).toBe(
      true,
    );
    expect(targetGroupSelect?.options?.find((option: any) => option.value === "confirmed")?.default ?? false).toBe(true);
    expect(playerSelect?.options?.map((option: any) => option.value) ?? []).toEqual([makeValidRosterPlayerTag(1)]);
    expect(String(opened.panel.embed.toJSON().description ?? "")).toContain("Eligible players: 1");
    expect(String(opened.panel.embed.toJSON().description ?? "")).toContain("Blocked players: 1");
  });

  it("reloads the roster-centric Change Roster panel when the current roster changes and clears selected players", async () => {
    const currentRoster = makeRosterRecord({
      id: "roster-current",
      title: "Current CWL Signup",
      clanTag: "#AAAA",
      rosterType: "CWL",
      rosterCategory: "signup",
    });
    const targetRoster = makeRosterRecord({
      id: "roster-target",
      title: "Target CWL Signup",
      clanTag: "#BBBB",
      rosterType: "CWL",
      rosterCategory: "signup",
    });
    prismaMock.roster.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.guildId === "guild-1") {
        return [
          { ...currentRoster, _count: { groups: 2, signups: 1 } },
          { ...targetRoster, _count: { groups: 2, signups: 0 } },
        ] as any;
      }
      return [];
    });
    prismaMock.roster.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.id === currentRoster.id) return currentRoster;
      if (where?.id === targetRoster.id) return targetRoster;
      return null;
    });
    prismaMock.rosterGroup.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.rosterId === currentRoster.id || where?.rosterId === targetRoster.id) {
        return [
          {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        ] as any;
      }
      return [];
    });
    prismaMock.rosterSignup.findMany.mockImplementation(async ({ where }: any) => {
      if (where?.rosterId === currentRoster.id && !where?.playerTag) {
        return [
          {
            id: "signup-1",
            rosterId: currentRoster.id,
            groupId: "group-confirmed",
            playerTag: makeValidRosterPlayerTag(1),
            playerName: "Alpha",
            discordUserId: "222222222222222222",
            signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
            createdAt: new Date("2026-04-20T00:00:00.000Z"),
            updatedAt: new Date("2026-04-20T00:00:00.000Z"),
            group: {
              id: "group-confirmed",
              key: "confirmed",
              name: "Confirmed",
              description: "Primary roster members",
              sortOrder: 0,
            },
            townHall: 16,
          },
        ] as any;
      }
      if (where?.rosterId === targetRoster.id && !where?.playerTag) {
        return [] as any;
      }
      if (Array.isArray(where?.playerTag?.in)) {
        return [] as any;
      }
      return [] as any;
    });
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([]);

    const opened = await rosterService.createRosterPostChangeRosterPanel({
      rosterId: currentRoster.id,
      discordUserId: "111111111111111111",
    });
    expect(opened).toMatchObject({ outcome: "ready" });
    if (opened.outcome !== "ready") return;

    const changed = await rosterService.updateRosterPostChangeRosterPanel({
      sessionId: opened.panel.sessionId,
      discordUserId: "111111111111111111",
      selectedCurrentRosterId: targetRoster.id,
    });
    expect(changed).toMatchObject({ outcome: "updated" });
    if (changed.outcome !== "updated") return;

    const changedJson = changed.panel.embed.toJSON();
    expect(String(changedJson.description ?? "")).toContain("Current roster: Target CWL Signup");
    expect(String(changedJson.description ?? "")).toContain("Selected players: 0");
    const componentRows = flattenComponentRows(changed.panel.components);
    const selectMenus = componentRows.filter((component) => Array.isArray(component.options));
    const targetRosterSelect = selectMenus.find((component) =>
      String(component.placeholder ?? component.data?.placeholder ?? "").includes("Select target roster"),
    );
    expect(
      targetRosterSelect?.options?.some((option: any) => option.value === targetRoster.id) ??
        targetRosterSelect?.data?.options?.some((option: any) => option.value === targetRoster.id) ??
        false,
    ).toBe(false);
    expect(
      targetRosterSelect?.options?.find((option: any) => option.value === currentRoster.id)?.default ??
        targetRosterSelect?.data?.options?.find((option: any) => option.value === currentRoster.id)?.default ??
        false,
    ).toBe(true);
  });

  it("rejects archived roster mutations for manager add, move, and remove actions", async () => {
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "ARCHIVED",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });

    const added = await rosterService.addRosterSignupsForManager({
      rosterId: "roster-1",
      groupKey: "confirmed",
      playerTags: ["#PQL0289", "#QGRJ2222"],
      updatedByDiscordUserId: "999999999999999999",
    });
    const moved = await rosterService.moveRosterSignups({
      rosterId: "roster-1",
      groupKey: "substitute",
      playerTags: ["#PQL0289", "#QGRJ2222"],
      updatedByDiscordUserId: "999999999999999999",
    });
    const removed = await rosterService.removeRosterSignupsAsManager({
      rosterId: "roster-1",
      playerTags: ["#PQL0289", "#QGRJ2222"],
      updatedByDiscordUserId: "999999999999999999",
    });

    expect(added).toMatchObject({
      outcome: "roster_archived",
      rosterId: "roster-1",
      groupKey: "confirmed",
      groupName: null,
      requestedTags: ["#PQL0289", "#QGRJ2222"],
      linkedTags: [],
      createdTags: [],
      duplicateTags: [],
      missingLinkedTags: ["#PQL0289", "#QGRJ2222"],
    });
    expect(moved).toMatchObject({
      outcome: "roster_archived",
      rosterId: "roster-1",
      groupKey: "substitute",
      requestedTags: ["#PQL0289", "#QGRJ2222"],
      movedTags: [],
      duplicateTags: [],
      missingTags: ["#PQL0289", "#QGRJ2222"],
    });
    expect(removed).toMatchObject({
      outcome: "roster_archived",
      rosterId: "roster-1",
      removedTags: [],
      ignoredTags: ["#PQL0289", "#QGRJ2222"],
      notOwnedTags: [],
    });
    expect(prismaMock.playerLink.findMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterGroup.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.findMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.createMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.rosterSignup.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps change group moves unaffected by CWL signup conflict warnings", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: null,
      maxAccountsPerUser: null,
      minTownhall: null,
      maxTownhall: null,
      maximumWeight: 150000,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      importMembers: false,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);
    prismaMock.rosterGroup.findFirst.mockResolvedValueOnce({
      id: "group-substitute",
      key: "substitute",
      name: "Substitute",
      description: "Reserve roster members",
      sortOrder: 1,
    });
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.rosterSignup.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await rosterService.moveRosterSignups({
      rosterId: "roster-1",
      groupKey: "substitute",
      playerTags: ["#PQL0289"],
      updatedByDiscordUserId: "111111111111111111",
    });

    expect(result).toMatchObject({
      outcome: "moved",
      rosterId: "roster-1",
      groupKey: "substitute",
      groupName: "Substitute",
      requestedTags: ["#PQL0289"],
      movedTags: ["#PQL0289"],
      duplicateTags: [],
      missingTags: [],
    });
    expect(result).not.toHaveProperty("warnings");
  });

  it("builds a manager roster report view from current CWL clan members, not stale season roster participants", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: 150000 }));
    prismaMock.rosterSignup.findMany.mockResolvedValue([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
      {
        id: "signup-2",
        rosterId: "roster-1",
        groupId: "group-substitute",
        playerTag: "#ZZZZ1111",
        playerName: "Outlier",
        discordUserId: "333333333333333333",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-substitute",
          key: "substitute",
          name: "Substitute",
          description: "Reserve roster members",
          sortOrder: 1,
        },
      },
    ] as any);
    prismaMock.rosterGroup.findMany.mockResolvedValue([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
      {
        id: "group-substitute",
        key: "substitute",
        name: "Substitute",
        description: "Reserve roster members",
        sortOrder: 1,
      },
    ]);
    cocServiceMock.getClan.mockResolvedValue({
      name: "Rising Crowns",
      members: [
        { tag: "#PQL0289", name: "Alpha" },
        { tag: "#QGRJ2222", name: "Bravo" },
      ],
    } as any);
    todoSnapshotServiceMock.listSnapshotsByClanTag.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 16,
        clanTag: "#2QG2C08UP",
        clanName: "Rising Crowns",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Crowns",
      },
      {
        playerTag: "#OLD1111",
        playerName: "OldTimer",
        townHall: 14,
        clanTag: "#2QG2C08UP",
        clanName: "Rising Crowns",
        cwlClanTag: "#2QG2C08UP",
        cwlClanName: "Rising Crowns",
      },
    ] as any);
    cwlStateServiceMock.listSeasonRosterForClan.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 16,
      },
      {
        playerTag: "#OLD1111",
        playerName: "OldTimer",
        townHall: 14,
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      new Map([
        ["#PQL0289", makeResolvedPlayerCurrent("#PQL0289", 16, { currentWeight: 150001 })],
        ["#OLD1111", makeResolvedPlayerCurrent("#OLD1111", 14)],
      ]),
    );
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        discordUserId: "111111111111111111",
        discordUsername: "alpha-user",
      },
      {
        playerTag: "#QGRJ2222",
        discordUserId: "222222222222222222",
        discordUsername: "bravo-user",
      },
    ] as any);
    prismaMock.cwlTrackedClan.findFirst.mockResolvedValueOnce({
      name: "RISING DAWN",
      leagueLabel: "Champion League II",
    });

    const report = await rosterService.buildRosterManagerReadinessText({
      rosterId: "roster-1",
      cocService: cocServiceMock as any,
      emojiClient: makeRosterEmojiClient(),
    });

    expect(report).toContain("Clan: RISING DAWN `#2QG2C08UP` ([Open in-game](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>))");
    expect(report).toContain("**Groups**");
    expect(report).toContain("Max. Weight: 150k");
    expect(report).toContain("⚠️ above maximum weight");
    expect(report).toContain("⚠️ weight unavailable");
    expect(report).toContain("**Confirmed** (1)");
    expect(report).toContain("- <:th16:116> Alpha <:yes:901>");
    expect(report).toContain("Unregistered members:");
    expect(report).toContain("- - Bravo `#QGRJ2222` <@222222222222222222>");
    expect(report).not.toContain("None");
    expect(report).not.toContain("#OLD1111");
    expect(cocServiceMock.getClan).toHaveBeenCalledWith("#2QG2C08UP");
  });

  it("builds a manager roster report view from the current FWA clan membership table", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-2",
        groupId: "group-confirmed",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
      {
        id: "group-confirmed",
        key: "confirmed",
        name: "Confirmed",
        description: "Primary roster members",
        sortOrder: 0,
      },
    ]);
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#PQL0289",
        playerName: "Alpha",
        townHall: 16,
      },
      {
        clanTag: "#2QG2C08UP",
        playerTag: "#QGRJ2222",
        playerName: "Bravo",
        townHall: 15,
      },
    ] as any);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(new Map());
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        latestName: "Alpha",
        latestTownHall: 16,
        latestKnownWeight: null,
        firstSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSeenAt: new Date("2026-04-20T00:00:00.000Z"),
        lastSyncedAt: new Date("2026-04-20T00:00:00.000Z"),
      },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        discordUserId: "111111111111111111",
        discordUsername: "alpha-user",
      },
      {
        playerTag: "#QGRJ2222",
        discordUserId: "222222222222222222",
        discordUsername: "bravo-user",
      },
    ] as any);

    const report = await rosterService.buildRosterManagerReadinessText({
      rosterId: "roster-2",
      cocService: cocServiceMock as any,
      emojiClient: makeRosterEmojiClient(),
    });

    expect(report).toContain("Clan: Unknown Clan `#2QG2C08UP` ([Open in-game](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QG2C08UP>))");
    expect(report).toContain("**Groups**");
    expect(report).toContain("**Confirmed** (1)");
    expect(report).not.toContain("#OLD1111");
  });

  it("falls back to the player tag when all candidate names are tag-like or missing", async () => {
    const rosterPlayerTag = "#PQL0289";
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUserId: "111111111111111111",
        signedUpAt: new Date("2026-04-20T00:00:00.000Z"),
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      },
    ] as any);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      { playerTag: rosterPlayerTag, latestName: rosterPlayerTag },
    ] as any);
    prismaMock.playerLink.findMany.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        discordUsername: null,
        discordUserId: "111111111111111111",
      },
    ] as any);
    todoSnapshotServiceMock.listSnapshotsByPlayerTags.mockResolvedValue([
      {
        playerTag: rosterPlayerTag,
        playerName: null,
        clanTag: "#2QG2C08UP",
        clanName: "CWL Alpha",
      },
    ] as any);

    const payload = await rosterService.buildRosterSignupPayload("roster-1", null);

    expect(payload).toBeTruthy();
    expect(String(payload?.embed.toJSON().description ?? "")).toContain(rosterPlayerTag);
  });

  it("renders closed rosters with disabled signup controls", async () => {
    prismaMock.roster.findUnique.mockResolvedValue({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      lifecycleState: "CLOSED",
      postedChannelId: "channel-1",
      postedMessageId: "message-1",
      postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/message-1",
      postedAt: new Date("2026-04-20T00:00:00.000Z"),
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "111111111111111111",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    });

    const payload = await rosterService.buildRosterSignupPayload("roster-1");

    expect(payload).toBeTruthy();
    const componentIds = payload?.components.flatMap((row) => {
      const rowJson = row.toJSON() as any;
      return Array.isArray(rowJson.components)
        ? rowJson.components.map((component: any) => component.custom_id ?? component.customId ?? component.data?.custom_id ?? component.data?.customId)
        : [];
    }) ?? [];
    expect(componentIds).toEqual(
      expect.arrayContaining([
        "roster-post-action:refresh:roster-1",
        "roster-post-action:signup:roster-1",
        "roster-post-action:optout:roster-1",
        "roster-post-action:settings:roster-1",
      ]),
    );
    const buttonJson = payload?.components[0]?.toJSON() as any;
    const firstButton = buttonJson?.components?.[1];
    expect(Boolean(firstButton?.disabled ?? firstButton?.data?.disabled)).toBe(true);
  });

  it("retains the primary roster post, updates continuations and deletes surplus messages on shrink", async () => {
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({
      roster: {
        id: "roster-1", postedChannelId: "channel-1", postedMessageId: "primary",
        postedContinuationMessageIds: ["continuation-1", "continuation-2"],
        postedMessageUrl: "https://discord.com/channels/guild-1/channel-1/primary",
        postedAt: new Date("2026-04-20T00:00:00.000Z"), updatedByDiscordUserId: "owner-1",
      },
    } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue({
      embed: { title: "page 1" },
      embeds: [
        { title: "page 1", description: "a".repeat(4000) },
        { title: "page 2", description: "b".repeat(2000) },
        { title: "page 3", description: "c" },
      ],
      components: [],
    } as any);
    const messages = new Map<string, any>([
      ["primary", { id: "primary", channelId: "channel-1", url: "https://discord.com/channels/guild-1/channel-1/primary", edit: vi.fn(), delete: vi.fn() }],
      ["continuation-1", { id: "continuation-1", edit: vi.fn(), delete: vi.fn() }],
      ["continuation-2", { id: "continuation-2", edit: vi.fn(), delete: vi.fn() }],
    ]);
    const channel = {
      isTextBased: () => true,
      messages: { fetch: vi.fn(async (query: any) => messages.get(typeof query === "string" ? query : query.message) ?? null) },
      send: vi.fn(),
    };
    const client = { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any;
    prismaMock.roster.update.mockResolvedValue({});

    const result = await rosterService.refreshPostedRoster({ rosterId: "roster-1", client });

    expect(result.outcome).toBe("refreshed");
    expect(messages.get("primary").edit).toHaveBeenCalledWith(expect.objectContaining({ embeds: [
      expect.objectContaining({ title: "page 1", description: "a".repeat(4000), footer: expect.objectContaining({ text: expect.stringMatching(/\[\[_ccr1\./) }) }),
    ] }));
    expect(messages.get("continuation-1").edit).toHaveBeenCalledWith(expect.objectContaining({ embeds: [
      expect.objectContaining({ title: "page 2", description: "b".repeat(2000), footer: expect.objectContaining({ text: expect.stringMatching(/\.0001\]\]$/) }) }),
      { title: "page 3", description: "c" },
    ] }));
    expect(messages.get("continuation-2").delete).toHaveBeenCalledTimes(1);
    expect(prismaMock.roster.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ postedContinuationMessageIds: ["continuation-1"] }),
    }));
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("rediscovers a footer-marked continuation after restart when the stored ID list is incomplete", async () => {
    const encodedRosterId = Buffer.from("roster-1", "utf8").toString("base64url");
    const operationId = "0123456789abcdef0123456789abcdef";
    const makePage = (id: string, pageIndex: number) => ({
      id,
      channelId: "channel-1",
      url: `https://discord.com/channels/guild-1/channel-1/${id}`,
      author: { id: "bot-1" },
      createdTimestamp: new Date("2026-04-20T00:01:00.000Z").getTime(),
      embeds: [{ description: `old-${pageIndex}`, footer: { text: `[[_ccr1.${encodedRosterId}.${operationId}.${String(pageIndex).padStart(4, "0")}]]` } }],
      edit: vi.fn(),
      delete: vi.fn(),
    });
    const primary = makePage("primary", 0);
    const continuation = makePage("continuation-1", 1);
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({
      roster: {
        id: "roster-1", createdAt: new Date("2026-04-20T00:00:00.000Z"),
        postedChannelId: "channel-1", postedMessageId: "primary", postedContinuationMessageIds: [],
        postedMessageUrl: primary.url, postedAt: new Date("2026-04-20T00:00:00.000Z"), updatedByDiscordUserId: "owner-1",
      },
    } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue({
      embed: { title: "page 1" },
      embeds: [{ title: "page 1", description: "a".repeat(4000) }, { title: "page 2", description: "b".repeat(2000) }],
      components: [],
    } as any);
    const history = [primary, continuation];
    const channel = {
      id: "channel-1",
      isTextBased: () => true,
      permissionsFor: () => ({ has: () => true }),
      messages: {
        fetch: vi.fn(async (query: any) => {
          if (query?.limit) return new Map(history.map((item) => [item.id, item]));
          const id = typeof query === "string" ? query : query.message;
          return history.find((item) => item.id === id) ?? null;
        }),
      },
      send: vi.fn(),
    };
    const client = { user: { id: "bot-1" }, channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any;
    prismaMock.roster.update.mockResolvedValue({});

    const result = await rosterService.refreshPostedRoster({ rosterId: "roster-1", client });

    expect(result.outcome).toBe("refreshed");
    expect(continuation.edit).toHaveBeenCalledWith(expect.objectContaining({ embeds: [
      expect.objectContaining({ title: "page 2", description: "b".repeat(2000), footer: expect.objectContaining({ text: expect.stringMatching(/\.0001\]\]$/) }) }),
    ] }));
    expect(channel.send).not.toHaveBeenCalled();
    expect(prismaMock.roster.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ postedContinuationMessageIds: ["continuation-1"] }),
    }));
  });

  it.each([
    ["the recorded pages are intact", ["continuation-1"]],
    ["a new page is needed", []],
  ])("keeps refreshing in a channel too busy to search when %s", async (_label, recordedIds) => {
    const marker = (pageIndex: number) =>
      `[[_ccr1.${Buffer.from("roster-1", "utf8").toString("base64url")}.0123456789abcdef0123456789abcdef.000${pageIndex}]]`;
    const makePage = (id: string, pageIndex: number) => ({
      id, channelId: "channel-1", url: `https://discord.com/channels/guild-1/channel-1/${id}`,
      embeds: [{ footer: { text: marker(pageIndex) } }], edit: vi.fn(), delete: vi.fn(),
    });
    const pages = new Map([["primary", makePage("primary", 0)], ["continuation-1", makePage("continuation-1", 1)]]);
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({
      roster: {
        id: "roster-1", createdAt: new Date("2026-04-20T00:00:00.000Z"),
        postedChannelId: "channel-1", postedMessageId: "primary", postedContinuationMessageIds: recordedIds,
        postedAt: new Date("2026-04-20T00:00:00.000Z"), updatedByDiscordUserId: "owner-1",
      },
    } as any);
    vi.spyOn(rosterService, "buildRosterSignupPayload").mockResolvedValue({
      embed: { title: "page 1" },
      embeds: [{ title: "page 1", description: "a".repeat(4000) }, { title: "page 2", description: "b".repeat(2000) }],
      components: [],
    } as any);
    // Every history page is full of newer chatter, so a search can never reach the roster's creation time.
    let chatterId = 0;
    const channel = {
      id: "channel-1",
      isTextBased: () => true,
      permissionsFor: () => ({ has: () => true }),
      messages: {
        fetch: vi.fn(async (query: any) => query?.limit
          ? new Map(Array.from({ length: 100 }, () => {
              const id = `chat-${chatterId += 1}`;
              return [id, { id, author: { id: "someone" }, createdTimestamp: Date.parse("2026-05-01T00:00:00.000Z") }];
            }))
          : pages.get(query.message) ?? null),
      },
      send: vi.fn().mockResolvedValue({ id: "continuation-new" }),
    };
    const client = { user: { id: "bot-1" }, channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any;
    prismaMock.roster.update.mockResolvedValue({});

    const result = await rosterService.refreshPostedRoster({ rosterId: "roster-1", client });

    expect(result.outcome).toBe("refreshed");
    expect(pages.get("primary")!.edit).toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledTimes(recordedIds.length === 0 ? 1 : 0);
  });

  it.each([
    [10008, "message_not_found"],
    [10003, "message_not_found"],
    [50013, "reconciliation_failed"],
  ] as const)("distinguishes missing roster primary from ambiguous fetch failure (%i)", async (code, outcome) => {
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({
      roster: { id: "roster-1", postedChannelId: "channel-1", postedMessageId: "primary" },
    } as any);
    const channel = {
      isTextBased: () => true,
      messages: { fetch: vi.fn().mockRejectedValue(Object.assign(new Error("Discord API response"), { code })) },
    };
    const client = { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as any;

    const result = await rosterService.refreshPostedRoster({ rosterId: "roster-1", client });

    expect(result.outcome).toBe(outcome);
  });

  it("updates roster lifecycle state explicitly for managers", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
    } as any);

    const result = await rosterService.updateRosterLifecycleState({
      rosterId: "roster-1",
      lifecycleState: "ARCHIVED",
      updatedByDiscordUserId: "999999999999999999",
    });

    expect(result).toEqual({
      outcome: "updated",
      rosterId: "roster-1",
      lifecycleState: "ARCHIVED",
    });
    expect(prismaMock.roster.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "roster-1" },
        data: expect.objectContaining({
          lifecycleState: "ARCHIVED",
          updatedByDiscordUserId: "999999999999999999",
        }),
      }),
    );
  });

  it("updates roster metadata explicitly for roster edit flows", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
    } as any);
    prismaMock.roster.update.mockResolvedValueOnce({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "CWL Alpha Signup (Updated)",
      clanTag: "#2QG2C08UP",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/New_York",
      displayTimezone: "America/New_York",
      minimumWeight: 155000,
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: "111111111111111111",
      updatedByDiscordUserId: "999999999999999999",
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    } as any);

    const result = await rosterService.updateRoster({
      rosterId: "roster-1",
      title: "CWL Alpha Signup (Updated)",
      clanTag: "#2QG2C08UP",
      timezone: "America/New_York",
      displayTimezone: "America/New_York",
      minimumWeight: 155000,
      updatedByDiscordUserId: "999999999999999999",
    });

    expect(result).toMatchObject({
      id: "roster-1",
      title: "CWL Alpha Signup (Updated)",
      clanTag: "#2QG2C08UP",
      timezone: "America/New_York",
      displayTimezone: "America/New_York",
      minimumWeight: 155000,
    });
    expect(prismaMock.roster.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "roster-1" },
        data: expect.objectContaining({
          title: "CWL Alpha Signup (Updated)",
          clanTag: "#2QG2C08UP",
          timezone: "America/New_York",
          displayTimezone: "America/New_York",
          minimumWeight: 155000,
          updatedByDiscordUserId: "999999999999999999",
        }),
      }),
    );
  });

  it("updates the optional top war weight display setting without changing roster capacity", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({ id: "roster-1", minimumWeight: null, maximumWeight: null } as any);
    prismaMock.roster.update.mockResolvedValueOnce(makeRosterRecord({ topWarWeightSize: 15, maxMembers: 22 }));

    const updated = await rosterService.updateRoster({ rosterId: "roster-1", topWarWeightSize: 15 });

    expect(updated?.topWarWeightSize).toBe(15);
    expect(prismaMock.roster.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "roster-1" }, data: expect.objectContaining({ topWarWeightSize: 15 }) }),
    );
  });

  it("returns visitor signup opening timestamps from roster views", async () => {
    const visitorSignupOpensAt = new Date("2026-05-01T17:30:00.000Z");
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        visitorSignupOpensAt,
      }),
    );

    const view = await rosterService.getRosterView("roster-1");

    expect(view?.roster.visitorSignupOpensAt).toBe(visitorSignupOpensAt);
  });

  it("rejects a weight edit that makes the stored minimum exceed the effective maximum", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      minimumWeight: 150000,
      maximumWeight: 170000,
    } as any);

    await expect(
      rosterService.updateRoster({ rosterId: "roster-1", minimumWeight: 180000 }),
    ).rejects.toThrow("Minimum account weight cannot be greater than maximum account weight.");
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("returns a readable weight-range error when a concurrent bound edit violates the database constraint", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      minimumWeight: 150000,
      maximumWeight: null,
    } as any);
    prismaMock.roster.update.mockRejectedValueOnce({
      code: "P2004",
      meta: { database_error: "violates check constraint Roster_weight_bounds_check" },
    });

    await expect(rosterService.updateRoster({ rosterId: "roster-1", maximumWeight: 170000 })).rejects.toThrow(
      "Minimum account weight cannot be greater than maximum account weight.",
    );
    expect(prismaMock.roster.update).toHaveBeenCalledTimes(1);
  });

  it("preserves unrelated edits when a legacy minimum weight exceeds the new command range", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      minimumWeight: 1500000,
      maximumWeight: null,
    } as any);
    prismaMock.roster.update.mockResolvedValueOnce(makeRosterRecord({ title: "Updated title", minimumWeight: 1500000 }));

    const updated = await rosterService.updateRoster({ rosterId: "roster-1", title: "Updated title" });

    expect(updated?.minimumWeight).toBe(1500000);
    expect(prismaMock.roster.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ title: "Updated title" }) }),
    );
  });

  it("clears the maximum weight without changing the stored minimum", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({
      id: "roster-1",
      minimumWeight: 150000,
      maximumWeight: 170000,
    } as any);
    prismaMock.roster.update.mockResolvedValueOnce(makeRosterRecord({ maximumWeight: null }));

    await rosterService.updateRoster({ rosterId: "roster-1", maximumWeight: null });

    const updateData = (prismaMock.roster.update.mock.calls.at(-1)?.[0] as any).data;
    expect(updateData.maximumWeight).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(updateData, "minimumWeight")).toBe(false);
  });

  it("preserves visitor signup opening timestamps when omitted during roster edit", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({ id: "roster-1" } as any);

    await rosterService.updateRoster({
      rosterId: "roster-1",
      title: "CWL Alpha Signup (Updated)",
      updatedByDiscordUserId: "999999999999999999",
    });

    const updateCall = prismaMock.roster.update.mock.calls.at(-1)?.[0] as any;
    expect(Object.prototype.hasOwnProperty.call(updateCall.data, "visitorSignupOpensAt")).toBe(false);
  });

  it("replaces visitor signup opening timestamps during roster edit", async () => {
    const visitorSignupOpensAt = new Date("2026-05-02T10:15:00.000Z");
    prismaMock.roster.findUnique.mockResolvedValueOnce({ id: "roster-1" } as any);

    await rosterService.updateRoster({
      rosterId: "roster-1",
      visitorSignupOpensAt,
      updatedByDiscordUserId: "999999999999999999",
    });

    const updateCall = prismaMock.roster.update.mock.calls.at(-1)?.[0] as any;
    expect(updateCall.data.visitorSignupOpensAt).toBe(visitorSignupOpensAt);
  });

  it("clears visitor signup opening timestamps during roster edit", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({ id: "roster-1" } as any);

    await rosterService.updateRoster({
      rosterId: "roster-1",
      visitorSignupOpensAt: null,
      updatedByDiscordUserId: "999999999999999999",
    });

    const updateCall = prismaMock.roster.update.mock.calls.at(-1)?.[0] as any;
    expect(updateCall.data.visitorSignupOpensAt).toBeNull();
  });

  it("rejects an invalid visitor signup opening instant during roster edit", async () => {
    prismaMock.roster.findUnique.mockResolvedValueOnce({ id: "roster-1" } as any);

    await expect(
      rosterService.updateRoster({
        rosterId: "roster-1",
        visitorSignupOpensAt: new Date("invalid") as any,
        updatedByDiscordUserId: "999999999999999999",
      }),
    ).rejects.toThrow("visitorSignupOpensAt must be a valid Date.");
    expect(prismaMock.roster.update).not.toHaveBeenCalled();
  });

  it("continues to allow signup flows when visitor signup opening timestamps are present", async () => {
    const visitorSignupOpensAt = new Date("2030-01-01T00:00:00.000Z");
    prismaMock.roster.findUnique.mockResolvedValueOnce(
      makeRosterRecord({
        visitorSignupOpensAt,
      }),
    );
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#PQL0289", linkedName: "Alpha", linkedAt: new Date("2026-04-20T00:00:00.000Z") },
    ]);
    prismaMock.rosterSignup.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const result = await rosterService.signupLinkedAccounts({
      rosterId: "roster-1",
      groupKey: "confirmed",
      discordUserId: "111111111111111111",
      playerTags: ["#PQL0289"],
    });

    expect(result.outcome).toBe("created");
  });

  describe("RosterService visitor signup status rendering", () => {
    function makeVisitorSignupRoster(visitorSignupOpensAt: Date | null) {
      return makeRosterRecord({
        visitorSignupOpensAt,
      });
    }

    function countExactLine(description: string, expectedLine: string): number {
      return description.split("\n").filter((line) => line === expectedLine).length;
    }

    async function buildRosterDescription(visitorSignupOpensAt: Date | null, now?: Date): Promise<string> {
      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(visitorSignupOpensAt));
      const payload = await rosterService.buildRosterSignupPayload(
        "roster-1",
        null,
        now ? { now } : undefined,
      );
      return String(payload?.embed.toJSON().description ?? "");
    }

    async function refreshRosterDescription(visitorSignupOpensAt: Date | null, now?: Date): Promise<string> {
      const refreshBoardSourceDataSpy = vi.spyOn(rosterService, "refreshRosterBoardSourceData").mockResolvedValue(true);
      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(visitorSignupOpensAt));
      try {
        const payload = await rosterService.refreshRosterSignupPayload(
          "roster-1",
          null,
          now ? { now } : undefined,
        );
        return String(payload?.embed.toJSON().description ?? "");
      } finally {
        refreshBoardSourceDataSpy.mockRestore();
      }
    }

    it("returns no status line when visitor signup opening time is null", () => {
      expect(
        formatRosterVisitorSignupStatus({
          visitorSignupOpensAt: null,
          now: new Date("2026-01-01T00:00:00.000Z"),
        }),
      ).toBeNull();
    });

    it("formats the visitor signup opening timestamp using second precision before opening", () => {
      const visitorSignupOpensAt = new Date("2026-05-01T17:30:00.987Z");
      expect(
        formatRosterVisitorSignupStatus({
          visitorSignupOpensAt,
          now: new Date("2026-05-01T17:29:59.999Z"),
        }),
      ).toBe(`Visitor signups: Opens <t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:F> (<t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:R>)`);
    });

    it("shows visitor signups as open at the exact opening boundary", () => {
      const visitorSignupOpensAt = new Date("2026-05-01T17:30:00.000Z");
      expect(
        formatRosterVisitorSignupStatus({
          visitorSignupOpensAt,
          now: new Date("2026-05-01T17:30:00.000Z"),
        }),
      ).toBe("Visitor signups: Open");
    });

    it("shows visitor signups as open after the opening boundary", () => {
      const visitorSignupOpensAt = new Date("2026-05-01T17:30:00.000Z");
      expect(
        formatRosterVisitorSignupStatus({
          visitorSignupOpensAt,
          now: new Date("2026-05-01T17:30:00.001Z"),
        }),
      ).toBe("Visitor signups: Open");
    });

    it("renders the timestamped status line exactly once before opening on the initial post payload", async () => {
      const visitorSignupOpensAt = new Date("2026-05-02T10:15:00.000Z");
      const now = new Date("2026-05-01T10:15:00.000Z");
      const description = await buildRosterDescription(visitorSignupOpensAt, now);
      const expectedLine = `Visitor signups: Opens <t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:F> (<t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:R>)`;

      expect(countExactLine(description, expectedLine)).toBe(1);
      expect(countExactLine(description, "Visitor signups: Open")).toBe(0);
    });

    it("renders the open status exactly once after opening on the initial post payload", async () => {
      const visitorSignupOpensAt = new Date("2026-05-02T10:15:00.000Z");
      const now = new Date("2026-05-02T10:15:00.001Z");
      const description = await buildRosterDescription(visitorSignupOpensAt, now);

      expect(countExactLine(description, "Visitor signups: Open")).toBe(1);
      expect(
        countExactLine(
          description,
          `Visitor signups: Opens <t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:F> (<t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:R>)`,
        ),
      ).toBe(0);
    });

    it("renders the timestamped status line exactly once before opening on the refresh payload", async () => {
      const visitorSignupOpensAt = new Date("2026-06-10T12:00:00.000Z");
      const now = new Date("2026-06-10T11:59:59.000Z");
      const description = await refreshRosterDescription(visitorSignupOpensAt, now);
      const expectedLine = `Visitor signups: Opens <t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:F> (<t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:R>)`;

      expect(countExactLine(description, expectedLine)).toBe(1);
      expect(countExactLine(description, "Visitor signups: Open")).toBe(0);
    });

    it("renders the open status exactly once after opening on the refresh payload", async () => {
      const visitorSignupOpensAt = new Date("2026-06-10T12:00:00.000Z");
      const now = new Date("2026-06-10T12:00:00.001Z");
      const description = await refreshRosterDescription(visitorSignupOpensAt, now);

      expect(countExactLine(description, "Visitor signups: Open")).toBe(1);
      expect(
        countExactLine(
          description,
          `Visitor signups: Opens <t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:F> (<t:${Math.floor(visitorSignupOpensAt.getTime() / 1000)}:R>)`,
        ),
      ).toBe(0);
    });

    it("omits the visitor signup status line when opening time is null and keeps the roster payload intact", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const description = await buildRosterDescription(null, new Date("2026-05-01T10:15:00.000Z"));
      warnSpy.mockRestore();

      expect(description).toContain("**[CWL Alpha Signup]");
      expect(description).toContain("Total 0/");
      expect(description).not.toContain("Visitor signups:");
    });

    it("removes the status line when a configured opening is cleared on refresh", async () => {
      const opening = new Date("2026-06-10T12:00:00.000Z");
      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(opening));
      const initialDescription = await rosterService.buildRosterSignupPayload("roster-1", null, {
        now: new Date("2026-06-10T11:59:59.000Z"),
      });
      expect(
        countExactLine(
          String(initialDescription?.embed.toJSON().description ?? ""),
          `Visitor signups: Opens <t:${Math.floor(opening.getTime() / 1000)}:F> (<t:${Math.floor(opening.getTime() / 1000)}:R>)`,
        ),
      ).toBe(1);
      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(null));
      const refreshedDescription = await refreshRosterDescription(null, new Date("2026-06-10T12:00:00.001Z"));

      expect(refreshedDescription).not.toContain("Visitor signups:");
    });

    it("updates the timestamp when the configured opening changes on refresh", async () => {
      const firstOpening = new Date("2026-06-10T12:00:00.000Z");
      const secondOpening = new Date("2026-06-11T12:45:00.000Z");

      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(firstOpening));
      const initialPayload = await rosterService.buildRosterSignupPayload("roster-1", null, {
        now: new Date("2026-06-10T11:59:59.000Z"),
      });

      prismaMock.roster.findUnique.mockResolvedValueOnce(makeVisitorSignupRoster(secondOpening));
      const refreshedDescription = await refreshRosterDescription(secondOpening, new Date("2026-06-11T12:44:59.000Z"));

      expect(
        countExactLine(
          String(initialPayload?.embed.toJSON().description ?? ""),
          `Visitor signups: Opens <t:${Math.floor(firstOpening.getTime() / 1000)}:F> (<t:${Math.floor(firstOpening.getTime() / 1000)}:R>)`,
        ),
      ).toBe(1);
      expect(
        countExactLine(
          refreshedDescription,
          `Visitor signups: Opens <t:${Math.floor(secondOpening.getTime() / 1000)}:F> (<t:${Math.floor(secondOpening.getTime() / 1000)}:R>)`,
        ),
      ).toBe(1);
    });

    it("omits invalid opening timestamps without rendering NaN and still renders the roster payload", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const description = await buildRosterDescription(new Date("invalid") as any, new Date("2026-05-01T10:15:00.000Z"));

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("stage=visitor_signup_status_invalid"),
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("roster_id=roster-1"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("guild_id=guild-1"));
      expect(description).toContain("CWL Alpha Signup");
      expect(description).toContain("Total 0/");
      expect(description).not.toContain("NaN");
      warnSpy.mockRestore();
    });

    it("keeps existing roster groups, instructions, requirements, components, and buttons intact when the status line is present", async () => {
      prismaMock.roster.findUnique.mockResolvedValueOnce(
        makeRosterRecord({
          visitorSignupOpensAt: new Date("2026-05-02T10:15:00.000Z"),
          requiredSignupRoleId: "required-role",
          noRoleSignupLimit: 2,
        }),
      );
      prismaMock.rosterGroup.findMany.mockResolvedValueOnce([
        {
          id: "group-confirmed",
          rosterId: "roster-1",
          key: "confirmed",
          name: "Confirmed",
          description: "Primary roster members",
          sortOrder: 0,
        },
      ] as any);
      prismaMock.rosterSignup.findMany.mockResolvedValueOnce([
        {
          id: "signup-1",
          rosterId: "roster-1",
          groupId: "group-confirmed",
          playerTag: "#PQL0289",
          playerName: "Alpha",
          discordUserId: "111111111111111111",
          signedUpAt: new Date("2026-05-01T10:00:00.000Z"),
          createdAt: new Date("2026-05-01T10:00:00.000Z"),
          updatedAt: new Date("2026-05-01T10:00:00.000Z"),
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: "Primary roster members",
            sortOrder: 0,
          },
        },
      ] as any);
      const payload = await rosterService.buildRosterSignupPayload("roster-1", null, {
        now: new Date("2026-05-01T10:15:00.000Z"),
      });
      const description = String(payload?.embed.toJSON().description ?? "");
      const componentIds = payload?.components.flatMap((row) => {
        const rowJson = row.toJSON() as any;
        return Array.isArray(rowJson.components)
          ? rowJson.components.map((component: any) => component.custom_id ?? component.customId ?? component.data?.custom_id ?? component.data?.customId)
          : [];
      }) ?? [];

      expect(description).toContain("Visitor signups: Opens");
      expect(description).toContain("**Confirmed - 1**");
      expect(description).toContain("Alpha");
      expect(description).toContain("Total 1/");
      expect(componentIds).toEqual(
        expect.arrayContaining([
          "roster-post-action:refresh:roster-1",
          "roster-post-action:signup:roster-1",
          "roster-post-action:optout:roster-1",
          "roster-post-action:settings:roster-1",
        ]),
      );
      expect(String(payload?.embed.toJSON().title ?? "")).toBe("CWL Alpha");
    });
  });

  describe("RosterService delayed-signup policy", () => {
    function makePolicyInput(
      overrides: Partial<RosterDelayedSignupPolicyInput> = {},
    ): RosterDelayedSignupPolicyInput {
      return {
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
        delayedSignupRoleIds: [" delayed-1 ", "delayed-2", "delayed-1"],
        actorRoleIds: [],
        allianceMemberRoleIds: [" alliance-1 ", "alliance-2", "alliance-1"],
        hasManagerBypass: false,
        now: new Date("2026-01-01T00:00:00.000Z"),
        ...overrides,
      };
    }

    function evaluatePolicy(
      overrides: Partial<RosterDelayedSignupPolicyInput> = {},
    ): RosterDelayedSignupPolicyResult {
      return evaluateRosterDelayedSignupPolicy(makePolicyInput(overrides));
    }

    it("allows when no visitor signup opening exists", () => {
      expect(
        evaluatePolicy({
          visitorSignupOpensAt: null,
        }),
      ).toEqual({
        allowed: true,
        reason: "no_opening_time",
      });
    });

    it("ignores invalid now when no visitor signup opening exists", () => {
      expect(
        evaluatePolicy({
          visitorSignupOpensAt: null,
          now: new Date("invalid") as any,
        }),
      ).toEqual({
        allowed: true,
        reason: "no_opening_time",
      });
    });

    it("rejects an invalid visitor signup opening instant", () => {
      expect(() =>
        evaluatePolicy({
          visitorSignupOpensAt: new Date("invalid") as any,
        }),
      ).toThrow("visitorSignupOpensAt must be a valid Date.");
    });

    it("allows when the opening time is already in the past", () => {
      expect(
        evaluatePolicy({
          visitorSignupOpensAt: new Date("2026-01-01T00:00:00.000Z"),
          now: new Date("2026-01-02T00:00:00.000Z"),
        }),
      ).toEqual({
        allowed: true,
        reason: "opening_reached",
      });
    });

    it("allows exactly at the opening boundary", () => {
      const opening = new Date("2026-01-02T12:00:00.000Z");
      expect(
        evaluatePolicy({
          visitorSignupOpensAt: opening,
          now: new Date("2026-01-02T12:00:00.000Z"),
        }),
      ).toEqual({
        allowed: true,
        reason: "opening_reached",
      });
    });

    it("allows when no delayed signup roles are configured", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: [],
        }),
      ).toEqual({
        allowed: true,
        reason: "no_delayed_roles",
      });
    });

    it("allows when the manager bypass is active", () => {
      expect(
        evaluatePolicy({
          hasManagerBypass: true,
        }),
      ).toEqual({
        allowed: true,
        reason: "manager_bypass",
      });
    });

    it("allows when the actor holds a recognized alliance-member role", () => {
      expect(
        evaluatePolicy({
          actorRoleIds: [" alliance-2 "],
        }),
      ).toEqual({
        allowed: true,
        reason: "alliance_member",
      });
    });

    it("allows alliance members even when they also hold delayed signup roles", () => {
      expect(
        evaluatePolicy({
          actorRoleIds: [" delayed-1 ", "alliance-1"],
        }),
      ).toEqual({
        allowed: true,
        reason: "alliance_member",
      });
    });

    it("allows when the actor lacks delayed signup roles but has unrelated roles", () => {
      expect(
        evaluatePolicy({
          actorRoleIds: ["unrelated-role"],
          allianceMemberRoleIds: [" alliance-1 "],
        }),
      ).toEqual({
        allowed: true,
        reason: "not_delayed_role",
      });
    });

    it("allows when the actor has neither delayed nor alliance-member roles", () => {
      expect(
        evaluatePolicy({
          actorRoleIds: [],
          allianceMemberRoleIds: [" alliance-1 "],
        }),
      ).toEqual({
        allowed: true,
        reason: "not_delayed_role",
      });
    });

    it("blocks when the actor holds any configured delayed signup role", () => {
      expect(
        evaluatePolicy({
          actorRoleIds: [" delayed-1 "],
        }),
      ).toEqual({
        allowed: false,
        reason: "delayed_signup_not_open",
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
      });
    });

    it("exposes the original opening Date when blocked", () => {
      const opening = new Date("2030-01-01T00:00:00.000Z");
      const result = evaluatePolicy({
        visitorSignupOpensAt: opening,
        actorRoleIds: ["delayed-2"],
      });

      expect(result.allowed).toBe(false);
      if (!result.allowed) {
        expect(result.reason).toBe("delayed_signup_not_open");
        expect(result.visitorSignupOpensAt).toBe(opening);
      }
    });

    it("uses any-match behavior for multiple delayed signup roles", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: [" delayed-a ", "delayed-b"],
          actorRoleIds: ["delayed-b"],
        }),
      ).toEqual({
        allowed: false,
        reason: "delayed_signup_not_open",
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
      });
    });

    it("uses any-match behavior for multiple alliance-member roles", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: ["delayed-a"],
          actorRoleIds: ["alliance-b"],
          allianceMemberRoleIds: [" alliance-a ", " alliance-b "],
        }),
      ).toEqual({
        allowed: true,
        reason: "alliance_member",
      });
    });

    it("ignores blank role IDs", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: ["", " ", "delayed-1"],
          actorRoleIds: ["delayed-1"],
          allianceMemberRoleIds: ["", " "],
        }),
      ).toEqual({
        allowed: false,
        reason: "delayed_signup_not_open",
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
      });
    });

    it("deduplicates repeated role IDs without changing behavior", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: ["delayed-1", "delayed-1", "delayed-2", "delayed-2"],
          actorRoleIds: ["delayed-2"],
        }),
      ).toEqual({
        allowed: false,
        reason: "delayed_signup_not_open",
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
      });
    });

    it("normalizes whitespace around role IDs", () => {
      expect(
        evaluatePolicy({
          delayedSignupRoleIds: [" delayed-1 "],
          actorRoleIds: [" delayed-1 "],
        }),
      ).toEqual({
        allowed: false,
        reason: "delayed_signup_not_open",
        visitorSignupOpensAt: new Date("2030-01-01T00:00:00.000Z"),
      });
    });

    it("rejects an invalid supplied now value", () => {
      expect(() =>
        evaluatePolicy({
          now: new Date("invalid") as any,
        }),
      ).toThrow("now must be a valid Date.");
    });

    it("is deterministic for the same explicit now", () => {
      const input = makePolicyInput({
        delayedSignupRoleIds: ["delayed-1"],
        actorRoleIds: ["member-1"],
        allianceMemberRoleIds: ["member-1"],
        now: new Date("2026-01-01T12:00:00.000Z"),
      });
      expect(evaluateRosterDelayedSignupPolicy(input)).toEqual(evaluateRosterDelayedSignupPolicy(input));
    });

    it("keeps manager bypass ahead of alliance-member precedence when both are present", () => {
      expect(
        evaluatePolicy({
          hasManagerBypass: true,
          actorRoleIds: ["alliance-1", "delayed-1"],
        }),
      ).toEqual({
        allowed: true,
        reason: "manager_bypass",
      });
    });
  });

  it("lists guild rosters with roster metadata and posting state", async () => {
    const rosters = await rosterService.listGuildRosters({
      guildId: "guild-1",
    });

    expect(rosters).toEqual([
      expect.objectContaining({
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        clanTag: "#2QG2C08UP",
        lifecycleState: "OPEN",
        groupCount: 2,
        signupCount: 2,
      }),
    ]);
    expect(prismaMock.roster.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "guild-1",
        }),
      }),
    );
  });

  it("lists linked roster signups for a Discord user grouped by roster and roster group", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#GGYLPVCUQ", linkedAt: new Date("2026-04-19T00:00:00.000Z"), linkedName: "Charmander" },
      { playerTag: "#YJCLLYU8C", linkedAt: new Date("2026-04-19T00:10:00.000Z"), linkedName: "Bulbasaur" },
      { playerTag: "#PQL0002", linkedAt: new Date("2026-04-19T00:20:00.000Z"), linkedName: "Pikachu" },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([{ tag: "#2P0J0YL8", name: "Serenity" }]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(
      makePlayerCurrentMap([
        ["#GGYLPVCUQ", 18],
        ["#YJCLLYU8C", 17],
        ["#PQL0002", null],
      ]),
    );

    const rosterOne = {
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
      rosterCategory: "signup",
      title: "Masters 2 [C] | TH17",
      clanTag: "#2P0J0YL8",
      startsAt: new Date("2026-04-20T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 40,
      maxAccountsPerUser: 2,
      minTownhall: 17,
      maxTownhall: 17,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "OPEN",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: null,
      updatedByDiscordUserId: null,
      createdAt: new Date("2026-04-20T00:00:00.000Z"),
      updatedAt: new Date("2026-04-20T00:00:00.000Z"),
    };
    const rosterTwo = {
      id: "roster-2",
      guildId: "guild-1",
      rosterType: "FWA",
      rosterCategory: "signup",
      title: "FWA Beta Signup",
      clanTag: null,
      startsAt: new Date("2026-04-22T00:00:00.000Z"),
      endsAt: null,
      timezone: "America/Los_Angeles",
      displayTimezone: "America/Los_Angeles",
      maxMembers: 30,
      maxAccountsPerUser: 1,
      minTownhall: null,
      maxTownhall: null,
      requiredSignupRoleId: null,
      noRoleSignupLimit: 0,
      rosterRoleId: null,
      allowMultiSignup: true,
      sortBy: null,
      displayColumns: null,
      importMembers: false,
      postButtonMode: "standard",
      lifecycleState: "CLOSED",
      postedChannelId: null,
      postedMessageId: null,
      postedMessageUrl: null,
      postedAt: null,
      createdByDiscordUserId: null,
      updatedByDiscordUserId: null,
      createdAt: new Date("2026-04-22T00:00:00.000Z"),
      updatedAt: new Date("2026-04-22T00:00:00.000Z"),
    };
    prismaMock.rosterSignup.findMany.mockImplementation(async (args: any) => {
      const allowedTags = new Set(((args?.where?.playerTag?.in as string[] | undefined) ?? []).map((tag) => String(tag)));
      return [
        {
          id: "signup-1",
          rosterId: rosterOne.id,
          groupId: "group-confirmed",
          playerTag: "#GGYLPVCUQ",
          playerName: "Charmander",
          townHall: 18,
          signedUpAt: new Date("2026-04-20T10:00:00.000Z"),
          roster: rosterOne,
          group: {
            id: "group-confirmed",
            key: "confirmed",
            name: "Confirmed",
            description: null,
            sortOrder: 0,
          },
        },
        {
          id: "signup-2",
          rosterId: rosterOne.id,
          groupId: "group-substitute",
          playerTag: "#YJCLLYU8C",
          playerName: "Bulbasaur",
          townHall: 17,
          signedUpAt: new Date("2026-04-20T11:00:00.000Z"),
          roster: rosterOne,
          group: {
            id: "group-substitute",
            key: "substitute",
            name: "Substitute",
            description: null,
            sortOrder: 1,
          },
        },
        {
          id: "signup-3",
          rosterId: rosterTwo.id,
          groupId: null,
          playerTag: "#PQL0002",
          playerName: null,
          townHall: null,
          signedUpAt: new Date("2026-04-22T10:00:00.000Z"),
          roster: rosterTwo,
          group: null,
        },
        {
          id: "signup-4",
          rosterId: "archived-roster",
          groupId: null,
          playerTag: "#PQL0002",
          playerName: "Archived",
          signedUpAt: new Date("2026-04-23T10:00:00.000Z"),
          roster: {
            ...rosterTwo,
            id: "archived-roster",
            title: "Archived Roster",
            clanTag: "#ARCHIV3D0",
            lifecycleState: "ARCHIVED",
          },
          group: null,
        },
      ]
        .filter((row) => allowedTags.has(row.playerTag))
        .filter((row) => row.roster.lifecycleState !== "ARCHIVED");
    });

    const result = await rosterService.listRosterSignupsForDiscordUser({
      guildId: "guild-1",
      discordUserId: "222222222222222222",
    });

    expect(result.linkedAccountCount).toBe(3);
    expect(result.signupCount).toBe(3);
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]).toMatchObject({
      roster: expect.objectContaining({
        id: "roster-1",
        title: "Masters 2 [C] | TH17",
        clanTag: "#2P0J0YL8",
      }),
      clanName: "Serenity",
    });
    expect(result.sections[0].groups.map((group) => group.name)).toEqual(["Confirmed", "Substitute"]);
    expect(result.sections[0].groups[0].signups.map((signup) => signup.playerTag)).toEqual(["#GGYLPVCUQ"]);
    expect(result.sections[0].groups[0].signups[0]?.townHall).toBe(18);
    expect(result.sections[0].groups[1].signups.map((signup) => signup.playerTag)).toEqual(["#YJCLLYU8C"]);
    expect(result.sections[0].groups[1].signups[0]?.townHall).toBe(17);
    expect(result.sections[1].groups.map((group) => group.name)).toEqual(["Ungrouped"]);
    expect(result.sections[1].groups[0].signups.map((signup) => signup.playerTag)).toEqual(["#PQL0002"]);
    expect(result.sections[1].groups[0].signups[0]?.townHall).toBeNull();
    expect(prismaMock.rosterSignup.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          playerTag: {
            in: ["#GGYLPVCUQ", "#YJCLLYU8C", "#PQL0002"],
          },
          roster: expect.objectContaining({
            guildId: "guild-1",
            lifecycleState: {
              in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.ACTIVE, ROSTER_LIFECYCLE_STATE.CLOSED],
            },
          }),
        }),
      }),
    );
  });

  it("resolves CWL clan names for roster signup sections without requiring the current season", async () => {
    playerLinkServiceMock.listPlayerLinksForDiscordUser.mockResolvedValue([
      { playerTag: "#GGYLPVCUQ", linkedAt: new Date("2026-04-19T00:00:00.000Z"), linkedName: "Charmander" },
    ]);
    prismaMock.trackedClan.findMany.mockResolvedValue([]);
    prismaMock.raidTrackedClan.findMany.mockResolvedValue([]);
    prismaMock.cwlTrackedClan.findMany.mockResolvedValue([{ tag: "2P0J0YL8", name: "Serenity" } as any]);
    playerCurrentServiceMock.listPlayerCurrentByTags.mockResolvedValue(makePlayerCurrentMap([["#GGYLPVCUQ", 18]]));

    prismaMock.rosterSignup.findMany.mockImplementation(async () => [
      {
        id: "signup-1",
        rosterId: "roster-1",
        groupId: "group-confirmed",
        playerTag: "#GGYLPVCUQ",
        playerName: "Charmander",
        townHall: 18,
        signedUpAt: new Date("2026-04-20T10:00:00.000Z"),
        roster: {
          id: "roster-1",
          guildId: "guild-1",
          rosterType: "CWL",
          rosterCategory: "signup",
          title: "Masters 2 [C] | TH17",
          clanTag: "2P0J0YL8",
          startsAt: new Date("2026-04-20T00:00:00.000Z"),
          endsAt: null,
          timezone: "America/Los_Angeles",
          displayTimezone: "America/Los_Angeles",
          maxMembers: 40,
          maxAccountsPerUser: 2,
          minTownhall: 17,
          maxTownhall: 17,
          requiredSignupRoleId: null,
          noRoleSignupLimit: 0,
          rosterRoleId: null,
          allowMultiSignup: true,
          sortBy: null,
          displayColumns: null,
          importMembers: false,
          postButtonMode: "standard",
          lifecycleState: "OPEN",
          postedChannelId: null,
          postedMessageId: null,
          postedMessageUrl: null,
          postedAt: null,
          createdByDiscordUserId: null,
          updatedByDiscordUserId: null,
          createdAt: new Date("2026-04-20T00:00:00.000Z"),
          updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        },
        group: {
          id: "group-confirmed",
          key: "confirmed",
          name: "Confirmed",
          description: null,
          sortOrder: 0,
        },
      },
    ] as any);

    const result = await rosterService.listRosterSignupsForDiscordUser({
      guildId: "guild-1",
      discordUserId: "222222222222222222",
    });

    expect(result.sections[0]?.clanName).toBe("Serenity");
    expect(prismaMock.cwlTrackedClan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tag: {
            in: ["#2P0J0YL8"],
          },
        },
      }),
    );
    const cwlQuery = prismaMock.cwlTrackedClan.findMany.mock.calls.at(-1)?.[0] as any;
    expect(cwlQuery.where).not.toHaveProperty("season");
  });

  it("lists only open-or-closed CWL rosters for the selected clan in roster autocomplete", async () => {
    prismaMock.roster.findMany.mockResolvedValueOnce([
      {
        id: "roster-1",
        guildId: "guild-1",
        rosterType: "CWL",
        rosterCategory: "signup",
        title: "CWL Alpha Open",
        clanTag: "#2QG2C08UP",
        startsAt: new Date("2026-04-20T00:00:00.000Z"),
        endsAt: null,
        timezone: "UTC",
        displayTimezone: "UTC",
        maxMembers: 15,
        maxAccountsPerUser: null,
        minTownhall: null,
        maxTownhall: null,
        rosterRoleId: null,
        allowMultiSignup: true,
        sortBy: null,
        displayColumns: null,
        importMembers: false,
        postButtonMode: "standard",
        lifecycleState: "OPEN",
        postedChannelId: null,
        postedMessageId: null,
        postedMessageUrl: null,
        postedAt: null,
        createdByDiscordUserId: null,
        updatedByDiscordUserId: null,
        createdAt: new Date("2026-04-20T00:00:00.000Z"),
        updatedAt: new Date("2026-04-20T00:00:00.000Z"),
        _count: { groups: 1, signups: 2 },
      },
    ] as any);

    const rosters = await rosterService.listCwlRostersForClan({
      guildId: "guild-1",
      clanTag: "#2QG2C08UP",
      query: "alpha",
    });

    expect(rosters).toEqual([
      expect.objectContaining({
        id: "roster-1",
        title: "CWL Alpha Open",
        rosterType: "CWL",
        lifecycleState: "OPEN",
      }),
    ]);
    expect(prismaMock.roster.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          guildId: "guild-1",
          rosterType: "CWL",
          clanTag: "#2QG2C08UP",
          lifecycleState: {
            in: [ROSTER_LIFECYCLE_STATE.OPEN, ROSTER_LIFECYCLE_STATE.CLOSED],
          },
          title: {
            contains: "alpha",
            mode: "insensitive",
          },
        }),
      }),
    );
  });

  it("finds guild rosters by id and hard-deletes rosters explicitly", async () => {
    const found = await rosterService.findGuildRosterById({
      guildId: "guild-1",
      rosterId: "roster-1",
    });
    expect(found).toMatchObject({
      id: "roster-1",
      guildId: "guild-1",
      rosterType: "CWL",
    });
    expect(prismaMock.roster.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "roster-1", guildId: "guild-1" },
        select: expect.objectContaining({ topWarWeightSize: true }),
      }),
    );

    const deleted = await rosterService.deleteRoster({
      rosterId: "roster-1",
    });
    expect(deleted).toMatchObject({
      outcome: "deleted",
      roster: {
        id: "roster-1",
        title: "CWL Alpha Signup",
      },
    });
    expect(prismaMock.roster.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "roster-1" },
      }),
    );
  });
});
