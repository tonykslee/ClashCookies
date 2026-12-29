import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getPrismaClient } from "../src/prisma";
import type { RaidDashboardAttackSection } from "../src/services/RaidDashboardService";
import { persistRaidDistrictHitHistoryFromAttackSections } from "../src/services/RaidDistrictHitHistoryService";
import { RaidFinalCaptureService } from "../src/services/RaidFinalCaptureService";
import { setJoinedGuildSource } from "../src/services/GuildCollectionAccess";
import { persistRaidMemberWeekendRecords } from "../src/services/RaidMemberWeekendRecordService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

const databaseUrl = process.env.RAID_EVIDENCE_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "raid_evidence_test");
  process.env.DATABASE_URL = databaseUrl;
}
const client = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const season = {
  guildId: "raid-evidence-guild",
  sourceClanTag: "2QG2C08UP",
  raidSeasonStartTime: new Date("2026-12-11T07:00:00Z"),
};
const finalAt = new Date("2026-12-14T08:00:00Z");
const replayAt = new Date("2026-12-15T08:00:00Z");
const defenderTag = "2RVGJYLC0";
const districtName = "Capital Peak";
const first = "PYPYQ0R2";
const second = "2YL8R0QP";

function oneDistrict(attackerTags: string[]): RaidDashboardAttackSection[] {
  return [{
    defenderTag,
    defenderName: "Defender",
    attackCount: attackerTags.length,
    districts: [{
      id: 1,
      name: districtName,
      districtHallLevel: 5,
      attackCount: attackerTags.length,
      destructionPercent: 45,
      stars: 1,
      totalLooted: null,
      attacks: attackerTags.map((attackerTag, index) => ({
        attackerTag,
        attackerName: null,
        destructionPercent: 45,
        stars: 1,
        order: index + 1,
      })),
    }],
  }];
}

/** Hold the real per-season lock and commit final evidence while the application partial writer waits. */
async function finalizeWhilePartialWaits<T>(
  namespace: string,
  writePartial: () => Promise<T>,
  insertFinal: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<T> {
  const scope = JSON.stringify([namespace, season.guildId, season.sourceClanTag, season.raidSeasonStartTime.getTime()]);
  const pending: { write?: Promise<T> } = {};
  try {
    await client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`;
      pending.write = writePartial();
      // Handle any early rejection while checking the wait condition.
      void pending.write.catch(() => undefined);
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const [{ waiting }] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          ) AS waiting`;
        if (waiting) {
          await insertFinal(tx);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("The overlapping write never waited on the per-season lock");
    }, { isolationLevel: "ReadCommitted", timeout: 10_000 });
  } finally {
    await pending.write?.catch(() => undefined);
  }
  return pending.write!;
}

describe.skipIf(!databaseUrl)("concurrent raid evidence writers on PostgreSQL", () => {
  beforeEach(async () => {
    process.env.GUILD_ID = season.guildId;
    delete process.env.RAID_CLAN_GUILDS;
    await resetDisposableDatabase(client, databaseUrl!, ["RaidDistrictHitHistory", "RaidMemberWeekendRecord", "RaidTrackedClan", "BotSetting"], "raid_evidence_test");
  });
  afterAll(async () => {
    await client.$disconnect();
    await getPrismaClient().$disconnect();
  });

  it("does not overwrite or extend a final hit snapshot after waiting on the season lock", async () => {
    const result = await finalizeWhilePartialWaits(
      "raid-hit-evidence",
      () => persistRaidDistrictHitHistoryFromAttackSections({
        ...season,
        attackSections: oneDistrict([first, second]),
        observedAt: replayAt,
      }),
      (tx) => tx.raidDistrictHitHistory.create({ data: {
        ...season, defenderTag, districtName, attackOrder: 1, attackerTag: first,
        observedAt: finalAt, evidenceFinal: true, destructionPercent: 100, stars: 3,
      } }),
    );
    expect(result).toEqual({ upsertedCount: 0, skippedCount: 2 });
    const rows = await client.raidDistrictHitHistory.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attackerTag: first, evidenceFinal: true, destructionPercent: 100, observedAt: finalAt });
  });

  it("does not overwrite or extend finalized member evidence after waiting on the season lock", async () => {
    const result = await finalizeWhilePartialWaits(
      "raid-member-evidence",
      () => persistRaidMemberWeekendRecords({
        ...season,
        season: { members: [{ tag: first, capitalResourcesLooted: 10 }, { tag: second, capitalResourcesLooted: 20 }] },
        observedAt: replayAt,
      }),
      (tx) => tx.raidMemberWeekendRecord.create({ data: {
        ...season, playerTag: first, observedAt: finalAt, evidenceFinal: true, capitalResourcesLooted: 9000,
      } }),
    );
    expect(result).toEqual({ upsertedCount: 0, skippedCount: 2 });
    const rows = await client.raidMemberWeekendRecord.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ playerTag: first, evidenceFinal: true, capitalResourcesLooted: 9000, observedAt: finalAt });
  });

  it("upgrades partial rows once and stays duplicate-free across restarts", async () => {
    await client.raidTrackedClan.create({ data: { clanTag: season.sourceClanTag } });
    const hit = { attacker: { tag: `#${first}` }, destructionPercent: 100, stars: 3 };
    const payload = (attacks: unknown[]) => [{
      state: "ended",
      startTime: "20261211T070000.000Z",
      endTime: "20261214T070000.000Z",
      totalAttacks: 2,
      members: [{ tag: `#${first}`, attacks: 2, capitalResourcesLooted: 21000 }],
      attackLog: [{
        defender: { tag: `#${defenderTag}` },
        districts: [{ name: districtName, attackCount: 2, destructionPercent: 100, stars: 3, attacks }],
      }],
    }];
    let seasons = payload([hit]);
    setJoinedGuildSource(() => [season.guildId]);
    const capture = () => new RaidFinalCaptureService(
      { getClanCapitalRaidSeasons: async () => seasons },
      undefined,
      { POLLING_MODE: "active", DEPLOY_ENV: "prod", GUILD_ID: season.guildId },
    ).runCycle(finalAt.getTime() + (seasons[0].attackLog[0].districts[0].attacks.length - 1) * 3_600_000);

    expect(await capture()).toMatchObject({ incomplete: 1 });
    expect((await client.raidDistrictHitHistory.findMany()).map((row) => row.evidenceFinal)).toEqual([false]);

    seasons = payload([hit, hit]);
    expect(await capture()).toMatchObject({ captured: 1 });
    expect(await capture()).toMatchObject({ fetched: 0 });

    const hits = await client.raidDistrictHitHistory.findMany();
    expect(hits.map((row) => row.evidenceFinal)).toEqual([true, true]);
    const members = await client.raidMemberWeekendRecord.findMany();
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ evidenceFinal: true, capitalResourcesLooted: 21000 });
  });
});
