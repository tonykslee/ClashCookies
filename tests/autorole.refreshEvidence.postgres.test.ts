import { AutoRoleRuleType } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { autoRoleRefreshService } from "../src/services/AutoRoleRefreshService";
import { resolveCurrentCwlSeasonKey } from "../src/services/CwlRegistryService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Real PostgreSQL scenarios for the evidence autorole refresh decides from: guild isolation, season, current
 * CWL event and clan scoping. Each is observed through the public refresh methods. Skipped unless
 * AUTOROLE_EVIDENCE_PG_TEST_URL names a loopback `autorole_evidence_test[_suffix]` database that has the
 * Prisma schema and carries the disposable marker:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   AUTOROLE_EVIDENCE_PG_TEST_URL=<url> npx vitest run tests/autorole.refreshEvidence.postgres.test.ts
 */
const databaseUrl = process.env.AUTOROLE_EVIDENCE_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "autorole_evidence_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const RESET_TABLES = [
  "AutoRoleMemberState",
  "AutoRoleSyncRun",
  "AutoRolePendingRemoval",
  "AutoRoleRule",
  "AutoRoleGuildConfig",
  "PlayerLink",
  "PlayerCurrent",
  "TrackedClan",
  "CwlTrackedClan",
  "FwaClanMemberCurrent",
  "CwlEventInstance",
];

const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const ROLE = "200000000000000001";
const CLAN_A = "#2QG2C08UP";
const CLAN_B = "#G2R9RQLJQ";
const CLAN_UNTRACKED = "#PYLQ0289";
const SEASON = resolveCurrentCwlSeasonKey();
const OLD_SEASON = "2000-01";
const AT = new Date("2026-05-01T00:00:00.000Z");

const [U1, U2, U3, U4] = [1, 2, 3, 4].map((n) => `30000000000000000${n}`) as [string, string, string, string];
const TAGS: Record<string, string> = { [U1]: "#QGRJ2222", [U2]: "#GRJQ2222", [U3]: "#CJVU8899", [U4]: "#LLQQ0000" };

function makeMember(id: string) {
  const roles = new Set<string>();
  return {
    id,
    user: { id, bot: false },
    displayName: id,
    nickname: null,
    roles: {
      cache: { keys: () => roles.values(), has: (roleId: string) => roles.has(roleId) },
      add: async (roleId: string) => void roles.add(roleId),
      remove: async (roleId: string) => void roles.delete(roleId),
    },
  };
}

function makeGuild(userIds: string[]) {
  const all = new Map(userIds.map((id) => [id, makeMember(id)] as const));
  const guild = {
    id: GUILD,
    memberCount: all.size,
    roles: { cache: { has: () => true } },
    members: { cache: all, fetch: async (id: string) => all.get(id) },
  } as any;
  const holders = () => [...all.values()].filter((m) => m.roles.cache.has(ROLE)).map((m) => m.id);
  return { guild, holders };
}

const config = (data: { familyRoleId?: string; cwlClanRoleId?: string } = {}, guildId = GUILD) =>
  prisma.autoRoleGuildConfig.create({
    data: { guildId, enabled: true, removeStaleManagedRoles: true, ...data },
  });

const link = (...userIds: string[]) =>
  prisma.playerLink.createMany({
    data: userIds.map((discordUserId) => ({ playerTag: TAGS[discordUserId]!, discordUserId })),
  });

const tracked = (tag: string) => prisma.trackedClan.create({ data: { tag } });
const cwlRegistry = (tag: string, season = SEASON) => prisma.cwlTrackedClan.create({ data: { season, tag } });

/** A CWL event seen for one clan; only a current one should contribute membership. */
async function cwlEvent(id: string, clanTag: string, isCurrent: boolean) {
  await prisma.cwlEventInstance.create({
    data: { id, season: SEASON, anchorWarTag: `#${id}`, firstObservedAt: AT, lastObservedAt: AT },
  });
  await prisma.cwlEventClan.create({
    data: { eventInstanceId: id, season: SEASON, clanTag, isCurrent, firstObservedAt: AT, lastObservedAt: AT },
  });
}

async function cwlRoundMember(eventInstanceId: string, clanTag: string, userId: string) {
  const key = { eventInstanceId, clanTag };
  await prisma.currentCwlRound.upsert({
    where: { eventInstanceId_clanTag: key },
    create: { ...key, season: SEASON, roundDay: 1, roundState: "inWar", sourceUpdatedAt: AT },
    update: {},
  });
  await prisma.cwlRoundMemberCurrent.create({
    data: { ...key, season: SEASON, roundDay: 1, playerTag: TAGS[userId]!, playerName: userId },
  });
}

async function refreshUsers(guild: any, userIds: string[]) {
  for (const discordUserId of userIds) {
    await autoRoleRefreshService.refreshUser({ guild, guildId: GUILD, discordUserId });
  }
}

describe.skipIf(!databaseUrl)("autorole refresh evidence on disposable PostgreSQL", () => {
  beforeEach(async () => {
    // Must stay first: it verifies the connected database before anything changes it.
    await resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES, "autorole_evidence_test");
  });
  afterAll(() => prisma.$disconnect());

  it("takes previously evaluated members from this guild only", async () => {
    await config();
    await prisma.autoRoleMemberState.createMany({
      data: [
        { guildId: GUILD, discordUserId: U1 },
        { guildId: OTHER_GUILD, discordUserId: U2 },
      ],
    });
    const fetched: string[] = [];
    // A bulk fetch that returns nobody leaves the cache incomplete, so candidates come from stored evidence.
    const guild = {
      id: GUILD,
      memberCount: 2,
      roles: { cache: { has: () => true } },
      members: {
        cache: new Map(),
        fetch: async (arg: unknown) => {
          if (typeof arg !== "string") return new Map();
          fetched.push(arg);
          return makeMember(arg);
        },
      },
    } as any;

    await autoRoleRefreshService.refreshGuild({ guild, guildId: GUILD });

    expect(fetched).toEqual([U1]);
  });

  it("builds a CWL role from this season's clans and only their roster's linked accounts", async () => {
    await config({ cwlClanRoleId: ROLE });
    await link(U1, U2);
    await cwlRegistry(CLAN_A);
    await cwlRegistry(CLAN_B, OLD_SEASON);
    const requested: string[] = [];
    const cocService = {
      getClan: async (tag: string) => {
        requested.push(tag);
        return { tag, memberList: [{ tag: TAGS[U1], role: "member" }] };
      },
    } as any;
    const { guild, holders } = makeGuild([U1, U2]);

    const result = await autoRoleRefreshService.refreshRole({
      guild,
      guildId: GUILD,
      discordRoleId: ROLE,
      cocService,
    });

    expect(requested).toEqual([CLAN_A]);
    expect([result.evaluatedCount, holders()]).toEqual([1, [U1]]);
  });

  it("counts FWA members of tracked clans only as family", async () => {
    await config({ familyRoleId: ROLE });
    await link(U1, U2);
    await tracked(CLAN_A);
    await prisma.fwaClanMemberCurrent.createMany({
      data: [
        { clanTag: CLAN_A, playerTag: TAGS[U1]!, playerName: "in", sourceSyncedAt: AT },
        { clanTag: CLAN_UNTRACKED, playerTag: TAGS[U2]!, playerName: "out", sourceSyncedAt: AT },
      ],
    });
    const { guild, holders } = makeGuild([U1, U2]);

    await refreshUsers(guild, [U1, U2]);

    expect(holders()).toEqual([U1]);
  });

  it("counts CWL round members from the current event of this season's clans only", async () => {
    await config({ familyRoleId: ROLE });
    await link(U1, U2, U3, U4);
    await cwlRegistry(CLAN_A);
    await cwlRegistry(CLAN_B, OLD_SEASON);
    await cwlEvent("current", CLAN_A, true);
    await cwlEvent("replaced", CLAN_A, false);
    await cwlEvent("unregistered", CLAN_B, true);
    await cwlRoundMember("current", CLAN_A, U1);
    await cwlRoundMember("replaced", CLAN_A, U2);
    await cwlRoundMember("current", CLAN_UNTRACKED, U3);
    await cwlRoundMember("unregistered", CLAN_B, U4);
    const { guild, holders } = makeGuild([U1, U2, U3, U4]);

    await refreshUsers(guild, [U1, U2, U3, U4]);

    expect(holders()).toEqual([U1]);
  });

  it("builds a CWL clan rule from the current event of a clan registered this season", async () => {
    await config();
    await prisma.autoRoleRule.createMany({
      data: [CLAN_A, CLAN_B].map((targetValue) => ({
        guildId: GUILD,
        type: AutoRoleRuleType.CLAN,
        targetValue,
        discordRoleId: ROLE,
      })),
    });
    await link(U1, U2, U3);
    await cwlRegistry(CLAN_A);
    await cwlRegistry(CLAN_B, OLD_SEASON);
    await cwlEvent("current", CLAN_A, true);
    await cwlEvent("replaced", CLAN_A, false);
    await cwlEvent("unregistered", CLAN_B, true);
    await prisma.cwlPlayerClanSeason.createMany({
      data: (
        [
          ["current", CLAN_A, U1],
          ["replaced", CLAN_A, U2],
          ["unregistered", CLAN_B, U3],
        ] as const
      ).map(([eventInstanceId, cwlClanTag, userId]) => ({
        eventInstanceId,
        cwlClanTag,
        season: SEASON,
        playerTag: TAGS[userId]!,
      })),
    });
    const { guild, holders } = makeGuild([U1, U2, U3]);

    await refreshUsers(guild, [U1, U2, U3]);

    expect(holders()).toEqual([U1]);
  });
});
