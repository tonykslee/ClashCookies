import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { Duskit } from "../src/commands/Dusk";
import {
  createDuskMarketEligibilityProvider,
  ELIGIBILITY_REASONS,
} from "../src/services/DuskMarketEligibilityService";
import {
  activeDuskEligibilityExceptions,
  listDuskEligibilityExceptionEvents,
  setDuskEligibilityException,
} from "../src/services/DuskEligibilityExceptionService";
import { reviewDuskMemberEligibility } from "../src/services/DuskMarketEligibilityService";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import * as economySettings from "../src/services/DuskGuildEconomySettings";

/**
 * Real PostgreSQL scenarios for Dusk Market eligibility over persisted ownership, membership and war
 * evidence. The schema is pushed, so ownership events are seeded directly instead of by trigger.
 */
const databaseUrl = process.env.DUSK_ELIGIBILITY_PG_TEST_URL;
const BASE = "dusk_eligibility_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "DuskGuildEnrollment",
  "PlayerLink",
  "PlayerLinkOwnershipEvent",
  "PlayerLinkOwnershipEpoch",
  "DuskIdentityBinding",
  "DuskIdentity",
  "AllianceClanMembershipInterval",
  "TrackedClan",
  "SyncCycle",
  "ClanWarHistory",
  "ClanWarParticipation",
  "WarLookup",
  "WarPlanComplianceEvaluation",
  "WarPlanViolation",
  "CwlTrackedClan",
  "CwlEventInstance",
  "GuildClan",
  "GuildClanWar",
  "GuildClanWarMember",
  "GuildClanWarAttack",
  "GuildClanMemberWeek",
  "TrackedMessage",
  "FwaBaseSwapAcknowledgment",
  "DuskEntitlement",
  "DuskWalletReservation",
  "DuskEligibilityExceptionEvent",
];

const GUILD = "eligibility-guild-a";
const OTHER_GUILD = "eligibility-guild-b";
const MEMBER = "200000000000000001";
const SELLER = "200000000000000002";
const MAIN = "#PYLQ0";
const ALT = "#PYLQ2";
const MATE = "#PYLQ8";
const CLAN = "#2QG2C08UP";
const SECOND_CLAN = "#2QG2C08UQ";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
/** Fixed so that exactly one CWL week (June) falls inside the 30-day window on every run. */
const NOW = new Date("2026-06-20T12:00:00.000Z");
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * HOUR);
const june = (day: number) => new Date(Date.UTC(2026, 5, day, 12));

const provider = createDuskMarketEligibilityProvider({ now: () => NOW });
const judge = (guildId = GUILD) => provider.evaluate({ guildId, discordUserId: MEMBER });
const unavailable = (reason: string) => ({ status: "unavailable", reason });

/** Number the guild's syncs in time order, one per recorded war plus one that predates the window. */
async function recordSyncs() {
  const wars = await admin.clanWarHistory.findMany({ orderBy: { warStartTime: "asc" } });
  const times = [{ warId: null as number | null, at: ago(35) }, ...wars.map((row) => ({
    warId: row.warId as number | null,
    at: new Date(row.warStartTime.getTime() - DAY),
  }))].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const [index, sync] of times.entries()) {
    await admin.syncCycle.create({
      data: {
        guildId: GUILD,
        syncNumber: 500 + index,
        syncTime: sync.at,
        resolvedAt: sync.at,
        resolutionSource: "ACTIVE_WAR_CONFIRMED",
      },
    });
    if (sync.warId !== null) {
      await admin.clanWarHistory.update({ where: { warId: sync.warId }, data: { syncNumber: 500 + index } });
    }
  }
}

async function evaluate(guildId = GUILD) {
  await recordSyncs();
  return judge(guildId);
}

async function identity(discordUserId: string): Promise<string> {
  const created = await admin.duskIdentity.create({ data: {} });
  await admin.duskIdentityBinding.create({ data: { discordUserId, identityId: created.id } });
  await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId: created.id, enrolledAt: ago(120) } });
  return created.id;
}

const owned = (playerTag: string, ownerIdentityId: string | null, recordedAt: Date, ownerProven = true) =>
  admin.playerLinkOwnershipEvent.create({
    data: { playerTag, kind: ownerIdentityId ? "SET" : "REMOVED", ownerIdentityId, ownerProven, recordedAt },
  });

const link = (playerTag: string, discordUserId = MEMBER) =>
  admin.playerLink.create({
    data: {
      playerTag,
      discordUserId,
      verificationStatus: "VERIFIED",
      verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: ago(200),
      verifiedByDiscordUserId: discordUserId,
    },
  });

const membership = (input: Partial<{
  playerTag: string;
  clanTag: string;
  from: Date;
  seen: Date;
  endedAt: Date | null;
  endReason: "TRANSFERRED" | "DEPARTED";
  guildId: string;
}> = {}) =>
  admin.allianceClanMembershipInterval.create({
    data: {
      guildId: input.guildId ?? GUILD,
      playerTag: input.playerTag ?? MAIN,
      clanTag: input.clanTag ?? CLAN,
      firstObservedAt: input.from ?? ago(90),
      lastObservedAt: input.seen ?? ago(0, 1),
      endedAt: input.endedAt ?? null,
      endReason: input.endReason ?? null,
    },
  });

type ArchiveGap = "no archive" | "no team size" | "unknown team size" | "short archive" | "one row" | "no rows";

let warSequence = 0;
async function war(input: Partial<{
  matchType: "FWA" | "BL";
  daysAgo: number;
  evaluation: "COMPLETED" | "PENDING" | null;
  playerTag: string;
  attacksMissed: number;
  gap: ArchiveGap;
}> = {}) {
  const start = ago((input.daysAgo ?? 5) + 1);
  const end = ago(input.daysAgo ?? 5);
  const matchType = input.matchType ?? "FWA";
  const opponentTag = `#2PP${++warSequence}`;
  const history = await admin.clanWarHistory.create({
    data: { clanTag: CLAN, opponentTag, matchType, warStartTime: start, warEndTime: end },
  });
  const roster = [
    { playerTag: input.playerTag ?? MAIN, attacksMissed: input.attacksMissed ?? 0 },
    { playerTag: MATE, attacksMissed: 0 },
  ];
  const stored = input.gap === "no rows" ? [] : input.gap === "one row" ? roster.slice(0, 1) : roster;
  await admin.clanWarParticipation.createMany({
    data: stored.map((row) => ({
      guildId: GUILD,
      warId: String(history.warId),
      clanTag: CLAN,
      playerTag: row.playerTag,
      attacksUsed: 2 - row.attacksMissed,
      attacksMissed: row.attacksMissed,
      starsEarned: 4,
      trueStars: 4,
      missedBoth: row.attacksMissed === 2,
      matchType,
      warStartTime: start,
      warEndTime: end,
    })),
  });
  if (input.gap !== "no archive") {
    await admin.warLookup.create({
      data: {
        warId: String(history.warId),
        clanTag: CLAN,
        opponentTag,
        startTime: start,
        endTime: end,
        payload: {
          warMeta: {
            warId: String(history.warId),
            clanTag: CLAN,
            opponentTag,
            startTime: start.toISOString(),
            state: "warEnded",
            synced: true,
            teamSize: input.gap === "no team size" ? null : input.gap === "short archive" ? 50 : 2,
            teamSizeSource: input.gap === "unknown team size" ? "unknown" : "war_event_snapshot",
          },
          clan: { members: roster.map((row) => ({ tag: row.playerTag })) },
          compliance: {
            canonical: {
              participants: roster.map((row) => ({ playerTag: row.playerTag, attacksUsed: 2 - row.attacksMissed })),
              attacks: [],
            },
          },
        },
      },
    });
  }
  const status = input.evaluation === undefined ? (matchType === "FWA" ? "COMPLETED" : null) : input.evaluation;
  const evaluation = status
    ? await admin.warPlanComplianceEvaluation.create({
        data: {
          guildId: GUILD,
          warId: history.warId,
          status,
          completedAt: status === "COMPLETED" ? end : null,
        },
      })
    : null;
  return { history, evaluation };
}

const violate = (evaluationId: string, playerTag = MAIN) =>
  admin.warPlanViolation.create({
    data: {
      evaluationId,
      playerTag,
      playerNameSnapshot: "synthetic",
      violationType: "OTHER_PLAN_VIOLATION",
      expectedBehavior: "synthetic",
      actualBehavior: "synthetic",
      attackDetails: {},
    },
  });

let promptSequence = 0;
/** A stored `/fwa base-swap` post, as the command and its reaction handler leave it. */
const prompt = (
  input: Partial<{
    section: "war_bases" | "fwa_bases" | "base_errors";
    discordUserId: string | null;
    acknowledged: boolean;
    daysAgo: number;
    guildId: string;
    status: "ACTIVE" | "EXPIRED" | "REPLACED" | "DELETED";
    warStartTimeIso: string;
  }> = {},
) =>
  admin.trackedMessage.create({
    data: {
      guildId: input.guildId ?? GUILD,
      channelId: "300000000000000001",
      messageId: `40000000000000000${++promptSequence}`,
      featureType: "FWA_BASE_SWAP",
      status: input.status ?? "ACTIVE",
      clanTag: CLAN,
      createdAt: ago(input.daysAgo ?? 3),
      metadata: {
        clanName: "synthetic",
        createdByUserId: SELLER,
        createdAtIso: ago(input.daysAgo ?? 3).toISOString(),
        ...(input.warStartTimeIso ? { warStartTimeIso: input.warStartTimeIso } : {}),
        entries: [
          {
            position: 1,
            playerTag: MAIN,
            playerName: "synthetic",
            discordUserId: input.discordUserId === undefined ? MEMBER : input.discordUserId,
            section: input.section ?? "war_bases",
            acknowledged: input.acknowledged ?? false,
          },
        ],
      },
    },
  });

/** A member whose account, ownership, tenure and recent war are all proven. */
async function established(historyFrom = ago(120)) {
  const [clock] = await admin.$queryRaw<{ relationOid: bigint; databaseOid: bigint }[]>`
    SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint AS "relationOid",
      (SELECT oid::bigint FROM pg_database WHERE datname = current_database()) AS "databaseOid"`;
  await admin.playerLinkOwnershipEpoch.create({
    data: { historyRelationOid: clock.relationOid, databaseOid: clock.databaseOid, validFrom: historyFrom },
  });
  await admin.trackedClan.createMany({ data: [{ tag: CLAN }, { tag: SECOND_CLAN }] });
  await admin.cwlTrackedClan.create({ data: { season: "2026-06", tag: "#9CWL" } });
  const memberId = await identity(MEMBER);
  await link(MAIN);
  await owned(MAIN, memberId, historyFrom);
  return memberId;
}

/** Enter the member's FWA clan in CWL and record its rounds. */
async function cwlWeek(input: { rounds?: number; teamSize?: number; attacksUsed?: number } = {}) {
  await admin.cwlTrackedClan.create({ data: { season: "2026-06", tag: CLAN } });
  const event = await admin.cwlEventInstance.create({
    data: { season: "2026-06", anchorWarTag: "#WAR1", firstObservedAt: june(2), lastObservedAt: june(10) },
  });
  for (let roundDay = 1; roundDay <= (input.rounds ?? 7); roundDay += 1) {
    await admin.cwlRoundHistory.create({
      data: {
        eventInstanceId: event.id,
        season: "2026-06",
        clanTag: CLAN,
        roundDay,
        roundState: "warEnded",
        teamSize: input.teamSize ?? 1,
        endTime: june(2 + roundDay),
        sourceUpdatedAt: june(2 + roundDay),
        members: {
          create: [{ season: "2026-06", playerTag: MAIN, playerName: "synthetic", attacksUsed: input.attacksUsed ?? 1 }],
        },
      },
    });
  }
}

describe.skipIf(!databaseUrl)("Dusk Market eligibility on real PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
  });

  afterAll(async () => {
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  it("accepts proven ownership, two months' tenure and a clean month", async () => {
    await established();
    await membership();
    await war();
    await war({ matchType: "BL", daysAgo: 12 });
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("does not require ownership history to reach back two months", async () => {
    await established(ago(3));
    await membership();
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("accepts an account another member gave up before the two months", async () => {
    const memberId = await established();
    const sellerId = await identity(SELLER);
    await admin.playerLinkOwnershipEvent.deleteMany();
    await owned(MAIN, sellerId, ago(110));
    await owned(MAIN, memberId, ago(80));
    await membership();
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("counts a transfer between alliance clans as continuous membership", async () => {
    await established();
    await membership({ clanTag: SECOND_CLAN, endedAt: ago(20), seen: ago(20, 1), endReason: "TRANSFERRED" });
    await membership({ from: ago(20) });
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("does not join two accounts' shorter histories into one tenure", async () => {
    const memberId = await established();
    await link(ALT);
    await owned(ALT, memberId, ago(100));
    await membership({ from: ago(30) });
    await membership({ playerTag: ALT, endedAt: ago(30), seen: ago(30, 1), endReason: "DEPARTED" });
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.tenure));
  });

  it("does not use another guild's evidence", async () => {
    await established();
    await membership();
    await war();
    expect(await evaluate(OTHER_GUILD)).toEqual(unavailable(ELIGIBILITY_REASONS.notEnrolled));
  });

  it.each([
    ["observed for under two months", { from: ago(45) }],
    ["no longer observed", { seen: ago(3) }],
  ])("cannot confirm tenure when the member was %s", async (_label, interval) => {
    await established();
    await membership(interval);
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.tenure));
  });

  it("does not bridge a long absence", async () => {
    await established();
    await membership({ seen: ago(40), endedAt: ago(40), endReason: "DEPARTED" });
    await membership({ from: ago(30) });
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.tenure));
  });

  it("accepts an ordinary current link without token verification", async () => {
    const memberId = await established();
    await admin.playerLink.update({
      where: { playerTag: MAIN },
      data: { verificationStatus: "UNVERIFIED", verificationMethod: null, verifiedAt: null, verifiedByDiscordUserId: null },
    });
    await admin.playerLinkOwnershipEvent.updateMany({ where: { playerTag: MAIN }, data: { ownerProven: false } });
    await membership();
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
    expect(memberId).toBeTruthy();
  });

  it("rejects a linked account with a recent ownership change", async () => {
    const memberId = await established();
    const sellerId = await identity(SELLER);
    await admin.playerLinkOwnershipEvent.deleteMany();
    await owned(MAIN, sellerId, ago(100));
    await owned(MAIN, memberId, ago(20));
    await membership();
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.ownershipNotEstablished));
  });

  it("marks a recorded violation ineligible, even when other evidence is missing", async () => {
    await established();
    const { evaluation } = await war();
    await violate(evaluation!.id);
    expect(await evaluate()).toEqual({ status: "ineligible", reason: ELIGIBILITY_REASONS.violation });
  });

  it("ignores a violation older than 30 days", async () => {
    await established();
    await membership();
    const old = await war({ daysAgo: 40 });
    await violate(old.evaluation!.id);
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("still counts a violation on an account unlinked during the month", async () => {
    const memberId = await established();
    await owned(ALT, memberId, ago(100));
    await owned(ALT, null, ago(2), false);
    await membership();
    await war();
    const dirty = await war({ playerTag: ALT, daysAgo: 8 });
    await violate(dirty.evaluation!.id, ALT);
    expect(await evaluate()).toMatchObject({ status: "ineligible" });
  });

  it.each([
    ["a pending compliance check", { evaluation: "PENDING" as const }, ELIGIBILITY_REASONS.compliancePending],
    ["no compliance check", { evaluation: null }, ELIGIBILITY_REASONS.compliancePending],
    ["a missed attack", { matchType: "BL" as const, attacksMissed: 1 }, ELIGIBILITY_REASONS.missedAttack],
    ["no war archive", { gap: "no archive" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
    ["no archived team size", { gap: "no team size" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
    ["an unsourced team size", { gap: "unknown team size" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
    ["fewer members than the team size", { gap: "short archive" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
    ["only one participation row", { gap: "one row" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
    ["no participation rows", { gap: "no rows" as const }, ELIGIBILITY_REASONS.rosterIncomplete],
  ])("stays unavailable with %s", async (_label, gap, reason) => {
    await established();
    await membership();
    await war();
    await war({ ...gap, daysAgo: 9 });
    expect(await evaluate()).toEqual(unavailable(reason));
  });

  it.each([
    ["no sync from before the window", () => admin.syncCycle.deleteMany({ where: { syncTime: { lte: ago(30) } } })],
    ["a skipped sync number", () => admin.syncCycle.updateMany({
      where: { syncTime: { lte: ago(30) } },
      data: { syncNumber: 100 },
    })],
    ["a sync with no recorded war", () => admin.clanWarHistory.updateMany({
      where: { warEndTime: ago(9) },
      data: { syncNumber: null },
    })],
  ])("stays unavailable with %s", async (_label, damage) => {
    await established();
    await membership();
    await war();
    await war({ daysAgo: 9 });
    await recordSyncs();
    await damage();
    expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.timelineIncomplete));
  });

  it("stays unavailable when the newest sync is too old to rule out later wars", async () => {
    await established();
    await membership();
    await war({ daysAgo: 14 });
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.timelineIncomplete));
  });

  it("stays unavailable when no finished war is recorded at all", async () => {
    await established();
    await membership();
    await recordSyncs();
    await admin.syncCycle.create({
      data: {
        guildId: GUILD,
        syncNumber: 501,
        syncTime: ago(1),
        resolvedAt: ago(1),
        resolutionSource: "ACTIVE_WAR_CONFIRMED",
      },
    });
    expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.noWarEvidence));
  });

  it("accepts a complete CWL week with every attack used", async () => {
    await established();
    await membership();
    await war();
    await cwlWeek();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it.each([
    ["a missing round", { rounds: 6 }, ELIGIBILITY_REASONS.cwlIncomplete],
    ["a short lineup", { teamSize: 15 }, ELIGIBILITY_REASONS.cwlIncomplete],
    ["a missed attack", { attacksUsed: 0 }, ELIGIBILITY_REASONS.missedAttack],
  ])("stays unavailable after a CWL week with %s", async (_label, week, reason) => {
    await established();
    await membership();
    await war();
    await cwlWeek(week);
    expect(await evaluate()).toEqual(unavailable(reason));
  });

  it("stays unavailable when the season's CWL clans were never recorded", async () => {
    await established();
    await admin.cwlTrackedClan.deleteMany();
    await membership();
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.cwlIncomplete));
  });

  describe("guild-configured requirements and mixed clan types", () => {
    const OTHER_CLAN = "#2QG2C08UR";

    afterEach(() => vi.restoreAllMocks());

    const configure = (eligibility: economySettings.DuskEligibilityRules) => {
      const config = economySettings.defaultDuskGuildEconomyConfig(GUILD);
      vi.spyOn(economySettings, "getDuskGuildEconomyAuthority").mockResolvedValue({
        source: "database",
        config: { ...config, market: { ...config.market, eligibility } },
      });
    };

    /** The member's only clan is a non-FWA server clan with one finished war. */
    async function competitiveMember(input: { attacks?: number; state?: string } = {}) {
      await established();
      await admin.guildClan.create({ data: { guildId: GUILD, clanTag: OTHER_CLAN, type: "COMPETITIVE" } });
      await membership({ clanTag: OTHER_CLAN });
      const key = { clanTag: OTHER_CLAN, warStartTime: ago(6) };
      await admin.guildClanWar.create({ data: { ...key, warEndTime: ago(5), state: input.state ?? "warEnded", teamSize: 1, attacksPerMember: 2 } });
      await admin.guildClanWarMember.create({ data: { ...key, playerTag: MAIN } });
      for (let attackOrder = 1; attackOrder <= (input.attacks ?? 2); attackOrder += 1) {
        await admin.guildClanWarAttack.create({ data: { ...key, playerTag: MAIN, attackOrder, stars: 2, destruction: 80 } });
      }
    }

    it("does not apply FWA requirements to a member proven to be only in other clans", async () => {
      await competitiveMember();
      await prompt();
      expect(await judge()).toEqual({ status: "eligible" });
    });

    it("requires every attack in a non-FWA clan war", async () => {
      await competitiveMember({ attacks: 1 });
      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.missedAttack));
    });

    it("does not pass a non-FWA war whose end was never observed", async () => {
      await competitiveMember({ state: "inWar" });
      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.compliancePending));
    });

    it("skips a non-FWA attack requirement the guild turned off", async () => {
      await competitiveMember({ attacks: 0 });
      configure({ "other-attacks": { enabled: false, days: null } });
      expect(await judge()).toEqual({ status: "eligible" });
    });

    it("keeps FWA requirements for a member with no clan evidence in a mixed guild", async () => {
      await established();
      await admin.guildClan.create({ data: { guildId: GUILD, clanTag: OTHER_CLAN, type: "COMPETITIVE" } });
      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.tenure));
    });

    it("stops blocking on a war plan violation once that requirement is off", async () => {
      await established();
      await membership();
      const fought = await war();
      await violate(fought.evaluation!.id);
      configure({ "fwa-compliance": { enabled: false, days: null } });
      expect(await evaluate()).toEqual({ status: "eligible" });
    });

    it("looks back only as far as the configured number of days", async () => {
      await established();
      await membership();
      const fought = await war({ daysAgo: 10 });
      await violate(fought.evaluation!.id);
      await war();
      configure({ "fwa-compliance": { enabled: true, days: 7 } });
      expect(await evaluate()).toEqual({ status: "eligible" });
    });

    it("applies a longer tenure requirement and names it", async () => {
      await established();
      await membership({ from: ago(90) });
      await war();
      configure({ "fwa-tenure": { enabled: true, days: 120 } });
      expect(await evaluate()).toEqual(unavailable("120 days of continuous alliance membership cannot be confirmed yet."));
    });
  });

  describe("member exceptions", () => {
    const except = (ruleId: economySettings.DuskEligibilityRuleId, action: "GRANT" | "REMOVE" = "GRANT", requestId = `${ruleId}-${action}`) =>
      setDuskEligibilityException({
        guildId: GUILD,
        discordUserId: MEMBER,
        ruleId,
        action,
        reason: "leadership excused",
        actorDiscordUserId: SELLER,
        requestId,
      });

    /** Tenured, with a recorded violation in one completed war. */
    async function violator() {
      await established();
      await membership();
      const fought = await war();
      await violate(fought.evaluation!.id);
      await recordSyncs();
    }

    it("waives exactly the excepted rule and still reports actual compliance", async () => {
      await violator();
      expect(await except("fwa-compliance")).toBe("saved");

      expect(await judge()).toEqual({ status: "eligible" });
      const review = await reviewDuskMemberEligibility({ guildId: GUILD, discordUserId: MEMBER }, NOW);
      expect(review.verdict).toEqual({ status: "eligible" });
      expect(review.actual.map((blocker) => blocker.ruleIds)).toEqual([["fwa-compliance"]]);
      expect(review.remaining).toEqual([]);
      expect([...review.exceptions.keys()]).toEqual(["fwa-compliance"]);
    });

    it("never lets one rule's exception hide another rule's missing evidence", async () => {
      await established();
      await membership();
      await war({ attacksMissed: 1, evaluation: "PENDING" });
      await recordSyncs();
      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.missedAttack));

      await except("fwa-attacks");

      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.compliancePending));
    });

    it("cannot except an account or enrollment safeguard", async () => {
      await violator();
      for (const ruleId of economySettings.DUSK_ELIGIBILITY_RULE_IDS) await except(ruleId);
      await admin.playerLink.deleteMany({});
      expect(await judge()).toEqual(unavailable(ELIGIBILITY_REASONS.ownershipNotEstablished));
    });

    it("stays within its guild, removes cleanly and keeps every change", async () => {
      await violator();
      await except("fwa-compliance");
      expect((await activeDuskEligibilityExceptions(OTHER_GUILD, MEMBER)).size).toBe(0);
      expect(await except("fwa-compliance", "GRANT", "again")).toBe("unchanged");
      expect(await except("fwa-compliance", "REMOVE")).toBe("saved");
      // A replay of the first request must not restore what was since removed.
      expect(await except("fwa-compliance")).toBe("unchanged");

      expect(await judge()).toMatchObject({ status: "ineligible" });
      expect((await listDuskEligibilityExceptionEvents(GUILD, MEMBER)).map((event) => event.action)).toEqual(["REMOVE", "GRANT"]);
    });

    it("records nothing for a member who never enrolled", async () => {
      expect(await except("fwa-tenure")).toBe("not_enrolled");
      expect(await admin.duskEligibilityExceptionEvent.count()).toBe(0);
    });
  });

  describe("base-swap requests", () => {
    beforeEach(async () => {
      await established();
      await membership();
      await war();
    });

    const blocked = unavailable(ELIGIBILITY_REASONS.swapUnacknowledged);
    const eligible = { status: "eligible" };
    const WAR_A = ago(4).toISOString();
    const WAR_B = ago(2).toISOString();

    /** The durable first-reaction record, which survives a failed Discord edit. */
    const acknowledgment = (
      post: { messageId: string },
      input: Partial<{ guildId: string; discordUserId: string; playerTag: string; section: string; postKey: string }> = {},
    ) =>
      admin.fwaBaseSwapAcknowledgment.create({
        data: {
          guildId: input.guildId ?? GUILD,
          clanTag: CLAN,
          postKey: input.postKey ?? post.messageId,
          playerTag: input.playerTag ?? MAIN,
          section: input.section ?? "war_bases",
          discordUserId: input.discordUserId ?? MEMBER,
          acknowledgedAt: ago(2),
        },
      });

    it.each(["war_bases", "fwa_bases", "base_errors"] as const)(
      "blocks a %s request that named the member and was never acknowledged",
      async (section) => {
        await prompt({ section });
        expect(await evaluate()).toEqual(blocked);
      },
    );

    it.each(["war_bases", "fwa_bases", "base_errors"] as const)(
      "does not block for a %s request the member acknowledged",
      async (section) => {
        await prompt({ section, acknowledged: true });
        expect(await evaluate()).toEqual(eligible);
      },
    );

    it.each(["EXPIRED", "REPLACED", "DELETED"] as const)("still counts an unacknowledged %s post", async (status) => {
      await prompt({ status });
      expect(await evaluate()).toEqual(blocked);
    });

    it("accepts the stored first reaction when the post itself never got the flag", async () => {
      await acknowledgment(await prompt());
      expect(await evaluate()).toEqual(eligible);
    });

    it.each([
      ["another server's", { guildId: OTHER_GUILD }],
      ["another member's", { discordUserId: SELLER }],
      ["another account's", { playerTag: ALT }],
      ["another section's", { section: "base_errors" }],
      ["another post's", { postKey: "400000000000000999" }],
    ])("does not accept %s stored reaction", async (_name, other) => {
      await acknowledgment(await prompt(), other);
      expect(await evaluate()).toEqual(blocked);
    });

    it("treats a repost for the same war as the same request", async () => {
      await prompt({ status: "REPLACED", warStartTimeIso: WAR_A });
      await prompt({ acknowledged: true, warStartTimeIso: WAR_A, daysAgo: 2 });
      expect(await evaluate()).toEqual(eligible);
    });

    it.each([
      ["another war", { warStartTimeIso: WAR_B }],
      ["another kind of request", { warStartTimeIso: WAR_A, section: "base_errors" as const }],
      ["a post with no war identity", {}],
    ])("does not let a reaction on %s answer an ignored request", async (_name, other) => {
      await prompt({ warStartTimeIso: WAR_A });
      await prompt({ acknowledged: true, ...other });
      expect(await evaluate()).toEqual(blocked);
    });

    it("never matches two posts that both lack a war identity", async () => {
      await prompt();
      await prompt({ acknowledged: true });
      expect(await evaluate()).toEqual(blocked);
    });

    it("blocks when a post naming the member cannot be read", async () => {
      const post = await prompt({ acknowledged: true });
      const { clanName: _dropped, ...unreadable } = post.metadata as Record<string, unknown>;
      await admin.trackedMessage.update({ where: { id: post.id }, data: { metadata: unreadable as object } });
      expect(await evaluate()).toEqual(blocked);
    });

    it("blocks when one of the member's entries on a post cannot be read", async () => {
      const post = await prompt({ acknowledged: true });
      const metadata = post.metadata as { entries: object[] };
      metadata.entries.push({ position: 2, playerTag: "", discordUserId: MEMBER, section: "war_bases" });
      await admin.trackedMessage.update({ where: { id: post.id }, data: { metadata } });
      expect(await evaluate()).toEqual(blocked);
    });

    it("passes after the member reacts through the real reaction handler", async () => {
      const post = await prompt();
      expect(await evaluate()).toEqual(blocked);
      const handled = await trackedMessageService.handleFwaBaseSwapReaction({
        messageId: post.messageId,
        reactorUserId: MEMBER,
        message: { id: post.messageId, channelId: post.channelId, edit: vi.fn() },
        render: () => "synthetic",
      });
      expect(handled).toBe(true);
      expect(await judge()).toEqual(eligible);
    });

    it("ignores posts that did not name the member, another server's and ones older than 30 days", async () => {
      await prompt({ discordUserId: SELLER });
      await prompt({ discordUserId: null });
      await prompt({ guildId: OTHER_GUILD });
      await prompt({ daysAgo: 31 });
      expect(await evaluate()).toEqual(eligible);
    });

    describe("through /duskit", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"], now: NOW });
        vi.stubEnv("GUILD_ID", GUILD);
        vi.stubEnv("DUSK_MARKET_TEST_GUILD_IDS", GUILD);
        vi.stubEnv("DUSK_MARKET_PURCHASE_GUILD_IDS", GUILD);
        vi.stubEnv("DUSK_MARKET_ROLE_IDS", `${GUILD}:500000000000000001`);
        vi.stubEnv("POLLING_MODE", "active");
        vi.stubEnv("POLLING_ENV", "prod");
      });
      afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });

      /** Open `/duskit` as the member and return a button presser that reports what Discord was shown. */
      async function openDusk() {
        const collector = { on: vi.fn() };
        const interaction = {
          id: "interaction-1",
          commandName: "duskit",
          guildId: GUILD,
          user: { id: MEMBER },
          reply: vi.fn(),
          deferReply: vi.fn(),
          editReply: vi.fn(),
          fetchReply: vi.fn().mockResolvedValue({ createMessageComponentCollector: () => collector }),
        };
        await Duskit.run({} as any, interaction as any, {} as any);
        const collect = collector.on.mock.calls.find(([event]) => event === "collect")![1];
        const press = async (action: string) => {
          const button = {
            customId: `dusk:interaction-1:${action}`,
            guildId: GUILD,
            guild: {},
            user: { id: MEMBER },
            isStringSelectMenu: () => false,
            deferUpdate: vi.fn(),
            reply: vi.fn(),
            update: vi.fn(),
            editReply: vi.fn(),
            followUp: vi.fn(),
          };
          await collect(button);
          return JSON.stringify([button.update.mock.calls, button.editReply.mock.calls]);
        };
        return press;
      }

      it("shows why and refuses a forged confirmation without holding or granting anything", async () => {
        await prompt();
        const press = await openDusk();

        const market = await press("market");
        expect(market).toContain(`Unavailable — ${ELIGIBILITY_REASONS.swapUnacknowledged}`);
        expect(market).not.toContain("dusk:interaction-1:buy");
        expect(await press("confirm")).toContain(ELIGIBILITY_REASONS.swapUnacknowledged);
        expect(await admin.duskEntitlement.count()).toBe(0);
        expect(await admin.duskWalletReservation.count()).toBe(0);
      });

      it("no longer shows a request the member acknowledged as a reason", async () => {
        await prompt({ acknowledged: true });
        await recordSyncs();
        const market = await (await openDusk())("market");
        expect(market).toContain('"name":"Eligibility","value":"Eligible"');
      });
    });
  });
});
