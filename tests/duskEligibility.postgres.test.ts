import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import {
  createDuskMarketEligibilityProvider,
  ELIGIBILITY_REASONS,
} from "../src/services/DuskMarketEligibilityService";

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
  "PlayerLink",
  "PlayerLinkOwnershipEvent",
  "PlayerLinkOwnershipEpoch",
  "DuskIdentityBinding",
  "DuskIdentity",
  "AllianceClanMembershipInterval",
  "ClanWarHistory",
  "ClanWarParticipation",
  "WarPlanComplianceEvaluation",
  "WarPlanViolation",
  "CwlEventInstance",
];

const GUILD = "eligibility-guild-a";
const OTHER_GUILD = "eligibility-guild-b";
const MEMBER = "200000000000000001";
const SELLER = "200000000000000002";
const MAIN = "#PYLQ0";
const ALT = "#PYLQ2";
const CLAN = "#2QG2C08UP";
const SECOND_CLAN = "#2QG2C08UQ";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const ago = (days: number, hours = 0) => new Date(Date.now() - days * DAY - hours * HOUR);

const provider = createDuskMarketEligibilityProvider();
const evaluate = (guildId = GUILD) => provider.evaluate({ guildId, discordUserId: MEMBER });
const unavailable = (reason: string) => ({ status: "unavailable", reason });

async function identity(discordUserId: string): Promise<string> {
  const created = await admin.duskIdentity.create({ data: {} });
  await admin.duskIdentityBinding.create({ data: { discordUserId, identityId: created.id } });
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

let warSequence = 0;
async function war(input: Partial<{
  matchType: "FWA" | "BL";
  daysAgo: number;
  evaluation: "COMPLETED" | "PENDING" | null;
  playerTag: string;
  attacksMissed: number;
  rostered: boolean;
}> = {}) {
  const start = ago((input.daysAgo ?? 5) + 1);
  const end = ago(input.daysAgo ?? 5);
  const matchType = input.matchType ?? "FWA";
  const opponentTag = `#OPP${++warSequence}`;
  const history = await admin.clanWarHistory.create({
    data: { clanTag: CLAN, opponentTag, matchType, warStartTime: start, warEndTime: end },
  });
  if (input.rostered ?? true) {
    await admin.clanWarParticipation.create({
      data: {
        guildId: GUILD,
        warId: String(history.warId),
        clanTag: CLAN,
        playerTag: input.playerTag ?? MAIN,
        attacksUsed: 2 - (input.attacksMissed ?? 0),
        attacksMissed: input.attacksMissed ?? 0,
        starsEarned: 4,
        trueStars: 4,
        missedBoth: input.attacksMissed === 2,
        matchType,
        warStartTime: start,
        warEndTime: end,
      },
    });
  }
  const status = input.evaluation === undefined ? (matchType === "FWA" ? "COMPLETED" : null) : input.evaluation;
  const evaluation = status
    ? await admin.warPlanComplianceEvaluation.create({
        data: { guildId: GUILD, warId: history.warId, status },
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

/** A member whose account, ownership, tenure and recent war are all proven. */
async function established() {
  const [clock] = await admin.$queryRaw<{ relationOid: bigint; databaseOid: bigint }[]>`
    SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint AS "relationOid",
      (SELECT oid::bigint FROM pg_database WHERE datname = current_database()) AS "databaseOid"`;
  await admin.playerLinkOwnershipEpoch.create({
    data: { historyRelationOid: clock.relationOid, databaseOid: clock.databaseOid, validFrom: ago(120) },
  });
  const memberId = await identity(MEMBER);
  await link(MAIN);
  await owned(MAIN, memberId, ago(100));
  return memberId;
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

  it("counts a transfer between alliance clans as continuous membership", async () => {
    await established();
    await membership({ clanTag: SECOND_CLAN, endedAt: ago(20), seen: ago(20, 1), endReason: "TRANSFERRED" });
    await membership({ from: ago(20) });
    await war();
    expect(await evaluate()).toEqual({ status: "eligible" });
  });

  it("does not use another guild's evidence", async () => {
    await established();
    await membership();
    await war();
    expect(await evaluate(OTHER_GUILD)).toEqual(unavailable(ELIGIBILITY_REASONS.tenure));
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

  it.each([
    ["was never token-proven", false, 100],
    ["was acquired during the two months", true, 20],
  ])("rejects an account that %s", async (_label, proven, daysAgo) => {
    const memberId = await established();
    const sellerId = await identity(SELLER);
    await admin.playerLinkOwnershipEvent.deleteMany();
    await owned(MAIN, sellerId, ago(100));
    await owned(MAIN, memberId, ago(daysAgo), proven);
    await membership();
    await war();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.noVerifiedAccount));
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
    ["no roster for a war", { rostered: false }, ELIGIBILITY_REASONS.compliancePending],
    ["a missed attack", { matchType: "BL" as const, attacksMissed: 1 }, ELIGIBILITY_REASONS.missedAttack],
  ])("stays unavailable with %s", async (_label, gap, reason) => {
    await established();
    await membership();
    await war();
    await war({ ...gap, daysAgo: 9 });
    expect(await evaluate()).toEqual(unavailable(reason));
  });

  it("stays unavailable when no finished war is recorded at all", async () => {
    await established();
    await membership();
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.noWarEvidence));
  });

  it("stays unavailable after a missed CWL attack", async () => {
    await established();
    await membership();
    await war();
    const event = await admin.cwlEventInstance.create({
      data: { season: "2026-12", anchorWarTag: "#WAR1", firstObservedAt: ago(8), lastObservedAt: ago(5) },
    });
    await admin.cwlRoundHistory.create({
      data: {
        eventInstanceId: event.id,
        season: "2026-12",
        clanTag: CLAN,
        roundDay: 1,
        roundState: "warEnded",
        endTime: ago(6),
        sourceUpdatedAt: ago(6),
        members: {
          create: [{ season: "2026-12", playerTag: MAIN, playerName: "synthetic", attacksUsed: 0 }],
        },
      },
    });
    expect(await evaluate()).toEqual(unavailable(ELIGIBILITY_REASONS.missedAttack));
  });
});
