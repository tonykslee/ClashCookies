import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getPrismaClient } from "../src/prisma";
import { WarPlanViolationHistoryService } from "../src/services/WarPlanViolationHistoryService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Real PostgreSQL scenarios for the evidence the violation-history reports are built from: guild isolation,
 * completed-only evaluations, the inclusive cutoff, and clan scoping. Skipped unless
 * VIOLATION_HISTORY_PG_TEST_URL names a loopback `violation_history_test[_suffix]` database that has the
 * Prisma schema and carries the disposable marker:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   VIOLATION_HISTORY_PG_TEST_URL=<url> npx vitest run tests/warPlanViolationHistory.postgres.test.ts
 */
const databaseUrl = process.env.VIOLATION_HISTORY_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "violation_history_test");
  process.env.DATABASE_URL = databaseUrl;
}
const db = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const service = new WarPlanViolationHistoryService(db as never);

const GUILD = "guild-1";
const OTHER_GUILD = "guild-2";
const CLAN_A = "#2QG2C08UP";
const CLAN_B = "#G2R9RQLJQ";
const NOW = new Date("2026-06-01T00:00:00.000Z");
const CUTOFF = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000);

let nextWar = 1;

async function war(input: { clanTag?: string; endedAt: Date }) {
  const warId = nextWar++;
  await db.clanWarHistory.create({
    data: {
      warId,
      matchType: "FWA",
      clanTag: input.clanTag ?? CLAN_A,
      clanName: "Clan",
      opponentTag: `#OPP${warId}`,
      warStartTime: new Date(input.endedAt.getTime() - 24 * 60 * 60 * 1000),
      warEndTime: input.endedAt,
    },
  });
  return warId;
}

async function evaluate(input: {
  warId: number;
  guildId?: string;
  status?: "COMPLETED" | "PENDING" | "FAILED";
  violators?: string[];
}) {
  const evaluation = await db.warPlanComplianceEvaluation.create({
    data: { guildId: input.guildId ?? GUILD, warId: input.warId, status: input.status ?? "COMPLETED" },
  });
  for (const playerTag of input.violators ?? []) {
    await db.warPlanViolation.create({
      data: {
        evaluationId: evaluation.id,
        playerTag,
        playerNameSnapshot: `Player ${playerTag}`,
        violationType: "EARLY_NON_MIRROR_TRIPLE",
        expectedBehavior: "mirror",
        actualBehavior: "triple",
        attackDetails: {},
      },
    });
  }
}

const overview = (guildId = GUILD, period: "30d" | "lifetime" = "lifetime") =>
  service.getAllianceOverview({ guildId, period, now: NOW });

describe.skipIf(!databaseUrl)("war-plan violation history evidence on disposable PostgreSQL", () => {
  beforeEach(async () => {
    nextWar = 1;
    await resetDisposableDatabase(
      db,
      databaseUrl!,
      ["WarPlanViolation", "WarPlanComplianceEvaluation", "ClanWarHistory", "PlayerLink"],
      "violation_history_test",
    );
  });
  afterAll(async () => {
    await db.$disconnect();
    await getPrismaClient().$disconnect();
  });

  it("isolates guilds that evaluated the same war", async () => {
    const shared = await war({ endedAt: new Date("2026-05-10T00:00:00.000Z") });
    await evaluate({ warId: shared, guildId: GUILD, violators: ["#AAA111"] });
    await evaluate({ warId: shared, guildId: OTHER_GUILD, violators: ["#BBB222", "#CCC333"] });

    const mine = await overview(GUILD);
    const theirs = await overview(OTHER_GUILD);
    const stranger = await overview("guild-3");

    expect([mine.evaluatedWarCount, mine.violationCount, mine.topPlayers.map((p) => p.playerTag)]).toEqual([1, 1, ["#AAA111"]]);
    expect([theirs.evaluatedWarCount, theirs.violationCount]).toEqual([1, 2]);
    expect([stranger.evaluatedWarCount, stranger.violationCount, stranger.hasCompletedEvaluations]).toEqual([0, 0, false]);
  });

  it("counts only completed evaluations", async () => {
    const done = await war({ endedAt: new Date("2026-05-10T00:00:00.000Z") });
    const pending = await war({ endedAt: new Date("2026-05-11T00:00:00.000Z") });
    const failed = await war({ endedAt: new Date("2026-05-12T00:00:00.000Z") });
    await evaluate({ warId: done, violators: ["#AAA111"] });
    await evaluate({ warId: pending, status: "PENDING", violators: ["#BBB222"] });
    await evaluate({ warId: failed, status: "FAILED", violators: ["#CCC333"] });

    const result = await overview();

    expect([result.evaluatedWarCount, result.violationCount]).toEqual([1, 1]);
  });

  it("includes a war ending exactly at the 30-day cutoff and excludes one a millisecond earlier", async () => {
    const atCutoff = await war({ endedAt: CUTOFF });
    const justBefore = await war({ endedAt: new Date(CUTOFF.getTime() - 1) });
    await evaluate({ warId: atCutoff, violators: ["#AAA111"] });
    await evaluate({ warId: justBefore, violators: ["#BBB222"] });

    const windowed = await overview(GUILD, "30d");
    const lifetime = await overview(GUILD, "lifetime");

    expect([windowed.evaluatedWarCount, windowed.topPlayers.map((p) => p.playerTag)]).toEqual([1, ["#AAA111"]]);
    expect(lifetime.evaluatedWarCount).toBe(2);
  });

  it("scopes a clan leaderboard to one clan within the guild", async () => {
    const a = await war({ clanTag: CLAN_A, endedAt: new Date("2026-05-10T00:00:00.000Z") });
    const b = await war({ clanTag: CLAN_B, endedAt: new Date("2026-05-11T00:00:00.000Z") });
    await evaluate({ warId: a, violators: ["#AAA111"] });
    await evaluate({ warId: b, violators: ["#BBB222"] });

    const result = await service.getClanLeaderboard({ guildId: GUILD, clanTag: CLAN_A, period: "lifetime", now: NOW });

    expect(result.outcome).toBe("success");
    if (result.outcome === "success") expect(result.players.map((p) => p.playerTag)).toEqual(["#AAA111"]);
  });
});
