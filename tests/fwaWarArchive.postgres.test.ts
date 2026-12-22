import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getPrismaClient } from "../src/prisma";
import {
  buildFwaWarArchiveList, buildFwaWarArchiveRoster, parseFwaWarArchiveListQuery,
} from "../src/services/api/fwaWarArchiveResource";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  ARCHIVE_GUILD, ARCHIVE_NOW, ARCHIVE_OTHER_CLAN, ARCHIVE_TEST_PLAYERS, FOREIGN_ARCHIVE_GUILD,
  SECOND_ARCHIVE_GUILD, archiveLookup, archiveParticipation, archiveWar,
} from "./fwaWarArchive.fixture";

const databaseUrl = process.env.FWA_WAR_ARCHIVE_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "fwa_war_archive_test");
  process.env.DATABASE_URL = databaseUrl;
}
const db = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const scope = { guildIds: [ARCHIVE_GUILD, SECOND_ARCHIVE_GUILD], asOf: ARCHIVE_NOW };
const list = (query = "") => buildFwaWarArchiveList(scope, parseFwaWarArchiveListQuery(new URLSearchParams(query)));
const roster = (id: number) => buildFwaWarArchiveRoster(scope, String(id));

async function ownWar(warId: number, guildId = ARCHIVE_GUILD) {
  await db.warPlanComplianceEvaluation.create({ data: { guildId, warId } });
}

async function persistParticipants(warId: number, guildId = ARCHIVE_GUILD, count = 2, wrongOpponent = false) {
  const war = archiveWar(warId);
  await db.clanWarParticipation.createMany({ data: archiveParticipation(guildId).slice(0, count).map((row) => ({
    ...row,
    warId: String(warId), clanTag: war.clanTag, opponentTag: wrongOpponent ? ARCHIVE_OTHER_CLAN : war.opponentTag,
    warStartTime: war.warStartTime, warEndTime: war.warEndTime, attacksUsed: 0, attacksMissed: 2,
    starsEarned: 0, trueStars: 0, missedBoth: true, matchType: "FWA",
  })) });
}

describe.skipIf(!databaseUrl)("FWA war archive query on disposable PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(db, databaseUrl!, [
      "ClanWarHistory", "WarPlanComplianceEvaluation", "ClanWarParticipation", "WarLookup",
    ], "fwa_war_archive_test");
  });
  afterAll(async () => {
    await db.$disconnect();
    await getPrismaClient().$disconnect();
  });

  it("uses exact guild ownership before paging, with no ten-war cutoff and no unfinished/non-FWA matches", async () => {
    const duplicateTime = archiveWar().warEndTime;
    await db.clanWarHistory.createMany({ data: [
      ...Array.from({ length: 15 }, (_, i) => ({
        ...archiveWar(100 + i), matchType: "FWA" as const,
        // Two clan views can legitimately share battle end time. Only each exact canonical identity is distinct.
        warStartTime: new Date(archiveWar().warStartTime.getTime() - i * 1_000),
        ... (i === 14 ? { clanTag: ARCHIVE_OTHER_CLAN, warStartTime: archiveWar().warStartTime } : {}),
      })),
      { ...archiveWar(201), matchType: "BL", warEndTime: duplicateTime, warStartTime: new Date("2026-10-10T12:00:00Z") },
      { ...archiveWar(202), matchType: "FWA", warEndTime: null, warStartTime: new Date("2026-10-09T12:00:00Z") },
      { ...archiveWar(203), matchType: "FWA", warEndTime: new Date("2026-12-23T00:00:00Z"), warStartTime: new Date("2026-12-22T00:00:00Z") },
      { ...archiveWar(204), matchType: "FWA", warEndTime: duplicateTime, warStartTime: new Date("2026-10-08T12:00:00Z") },
      { ...archiveWar(205), matchType: "FWA", warEndTime: duplicateTime, clanTag: "#BAD", warStartTime: new Date("2026-10-07T12:00:00Z") },
    ] });
    for (let i = 100; i < 115; i++) await ownWar(i, i === 114 ? SECOND_ARCHIVE_GUILD : ARCHIVE_GUILD);
    await ownWar(100, SECOND_ARCHIVE_GUILD);
    for (const id of [201, 202, 203, 205]) await ownWar(id);
    await ownWar(204, FOREIGN_ARCHIVE_GUILD);
    const first = await list("limit=10");
    const last = await list("limit=10&cursor=" + first.nextCursor);
    expect([...first.wars, ...last.wars].map((row) => Number(row.warId))).toEqual(Array.from({ length: 15 }, (_, i) => 114 - i));
    expect(last.nextCursor).toBeNull();
    expect((await list("clanTag=" + encodeURIComponent(ARCHIVE_OTHER_CLAN))).wars.map((row) => row.warId)).toEqual(["114"]);
    await expect(roster(204)).rejects.toMatchObject({ status: 404 });
  });

  it("uses exact archived participation for ownership and offers only a verified own-clan roster", async () => {
    const war = archiveWar();
    await db.clanWarHistory.create({ data: { ...war, matchType: "FWA" } });
    await persistParticipants(war.warId, ARCHIVE_GUILD, 2, true);
    const lookup = archiveLookup(war);
    await db.warLookup.create({ data: { ...lookup, warId: String(war.warId), payload: lookup.payload as object } });
    await persistParticipants(war.warId, FOREIGN_ARCHIVE_GUILD);
    expect((await list()).wars).toEqual([]);
    await expect(roster(war.warId)).rejects.toMatchObject({ status: 404 });
    await ownWar(war.warId);
    expect((await roster(war.warId)).roster).toEqual({ status: "unavailable", size: null, players: null });
    await db.clanWarParticipation.deleteMany({ where: { guildId: ARCHIVE_GUILD, warId: String(war.warId) } });
    await persistParticipants(war.warId, ARCHIVE_GUILD, 1);
    await persistParticipants(war.warId, SECOND_ARCHIVE_GUILD, 0);
    expect((await roster(war.warId)).roster.status).toBe("incomplete");
    await db.clanWarParticipation.deleteMany({ where: { guildId: ARCHIVE_GUILD, warId: String(war.warId) } });
    await persistParticipants(war.warId);
    await db.warPlanComplianceEvaluation.deleteMany({ where: { guildId: ARCHIVE_GUILD, warId: war.warId } });
    expect((await list()).wars[0]?.warId).toBe(String(war.warId));
    const result = await roster(war.warId);
    expect(result.roster.status).toBe("complete");
    expect(result.roster.players?.map((player) => player.tag)).toEqual(ARCHIVE_TEST_PLAYERS);
    expect(result.roster.players?.map((player) => player.mapPosition)).toEqual([1, null]);
    expect(JSON.stringify(result)).not.toMatch(/private-raw|private-planned|discordUserId|100000000000000[123]/);
  });
});
