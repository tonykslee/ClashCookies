import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrismaClient } from "../src/prisma";
import { WarComplianceService } from "../src/services/WarComplianceService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Real PostgreSQL scenarios for the evidence war-plan compliance is judged on: guild isolation of the active
 * war, war plans and participation, the active and ended war filters, clan scoping, and clan tags stored with
 * or without `#`. Skipped unless WAR_COMPLIANCE_PG_TEST_URL names a loopback `war_compliance_test[_suffix]`
 * database that has the Prisma schema and carries the disposable marker:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   WAR_COMPLIANCE_PG_TEST_URL=<url> npx vitest run tests/warCompliance.postgres.test.ts
 */
const databaseUrl = process.env.WAR_COMPLIANCE_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "war_compliance_test");
  process.env.DATABASE_URL = databaseUrl;
}
const db = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const service = new WarComplianceService();

const GUILD = "guild-1";
const OTHER_GUILD = "guild-2";
const CLAN = "#2QG2C08UP";
const BARE_CLAN = "2QG2C08UP";
const OTHER_CLAN = "#G2R9RQLJQ";
const START = new Date("2026-05-10T00:00:00.000Z");
const END = new Date("2026-05-11T00:00:00.000Z");

/** One participant who attacked (#AAA) and one who did not; the idle player's name identifies the war. */
async function warRows(input: { warId: number; idle: string; clanTag?: string; startTime?: Date; endTime?: Date | null }) {
  const startTime = input.startTime ?? START;
  const endTime = input.endTime === undefined ? END : input.endTime;
  const base = {
    warId: input.warId,
    clanTag: input.clanTag ?? CLAN,
    warStartTime: startTime,
    warEndTime: endTime,
    stars: 0,
    trueStars: 0,
    destruction: 0,
    attackSeenAt: new Date(startTime.getTime() + 60 * 60 * 1000),
  };
  await db.warAttacks.createMany({
    data: [
      { ...base, playerTag: "#AAA", playerName: "Active", playerPosition: 1, attacksUsed: 1, attackOrder: 0, attackNumber: 0 },
      { ...base, playerTag: "#BBB", playerName: input.idle, playerPosition: 2, attacksUsed: 0, attackOrder: 0, attackNumber: 0 },
      { ...base, playerTag: "#AAA", playerName: "Active", playerPosition: 1, defenderPosition: 1, attacksUsed: 1, attackOrder: 1, attackNumber: 1, stars: 3, trueStars: 3 },
    ],
  });
}

/** Purpose: seed one active-war row for a guild. */
async function currentWar(input: { guildId?: string; warId?: number; state?: string; clanTag?: string; opponentName?: string }) {
  await db.currentWar.create({
    data: {
      guildId: input.guildId ?? GUILD,
      clanTag: input.clanTag ?? CLAN,
      channelId: "channel",
      warId: input.warId ?? 100,
      state: input.state ?? "inWar",
      matchType: "FWA",
      outcome: "WIN",
      startTime: START,
      endTime: END,
      opponentName: input.opponentName ?? "Opponent",
    },
  });
}

/** Purpose: seed one FWA WIN plan whose star threshold identifies it. */
async function winPlan(input: { guildId?: string; scope: "CUSTOM" | "DEFAULT"; stars: number; clanTag?: string }) {
  await db.clanWarPlan.create({
    data: {
      guildId: input.guildId ?? GUILD,
      clanTag: input.scope === "DEFAULT" ? "" : (input.clanTag ?? CLAN),
      scope: input.scope,
      matchType: "FWA",
      outcome: "WIN",
      planText: "plan",
      nonMirrorTripleMinClanStars: input.stars,
      allBasesOpenHoursLeft: 6,
    },
  });
}

const current = (guildId = GUILD, warId = 100) =>
  service.evaluateComplianceForCommand({ guildId, clanTag: CLAN, scope: "current", warId });
const historical = (guildId: string, warId: number) =>
  service.evaluateComplianceForCommand({ guildId, clanTag: CLAN, scope: "war_id", warId });
const ended = (warId?: number) =>
  service.getComplianceReport({ clanTag: CLAN, warId: warId ?? null, matchType: "FWA", expectedOutcome: "WIN" });
const idleNames = (report: { missedBoth: Array<{ playerName: string }> } | null) => report?.missedBoth.map((row) => row.playerName);

describe.skipIf(!databaseUrl)("war compliance evidence on disposable PostgreSQL", () => {
  beforeEach(async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await resetDisposableDatabase(
      db,
      databaseUrl!,
      ["WarAttacks", "CurrentWar", "ClanWarPlan", "ClanWarHistory", "ClanWarParticipation", "WarLookup", "TrackedClan", "PlayerLink"],
      "war_compliance_test",
    );
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.$disconnect();
    await getPrismaClient().$disconnect();
  });

  it("reads the active war of the asking guild only", async () => {
    await currentWar({ guildId: OTHER_GUILD, opponentName: "Theirs" });
    await warRows({ warId: 100, idle: "Idle" });

    expect((await current(GUILD)).status).toBe("no_active_war");

    await currentWar({ guildId: GUILD, opponentName: "Ours" });
    const mine = await current(GUILD);

    expect([mine.status, mine.report?.opponentName, idleNames(mine.report)]).toEqual(["ok", "Ours", ["Idle"]]);
  });

  it("treats only preparation and inWar as active, in any letter case", async () => {
    await warRows({ warId: 100, idle: "Idle" });
    await currentWar({ state: "warEnded" });

    expect((await current()).status).toBe("no_active_war");

    await db.currentWar.updateMany({ data: { state: "INWAR" } });
    expect((await current()).status).toBe("ok");
    await db.currentWar.updateMany({ data: { state: "preparation" } });
    expect((await current()).status).toBe("ok");
  });

  it("applies the guild's own custom plan ahead of its default, and never another guild's", async () => {
    await currentWar({});
    await warRows({ warId: 100, idle: "Idle" });
    await winPlan({ guildId: OTHER_GUILD, scope: "CUSTOM", stars: 111 });
    await winPlan({ guildId: OTHER_GUILD, scope: "DEFAULT", stars: 112 });
    await winPlan({ scope: "CUSTOM", clanTag: OTHER_CLAN, stars: 113 });
    await winPlan({ scope: "DEFAULT", stars: 120 });

    expect((await current()).report?.fwaWinGateConfig?.nonMirrorTripleMinClanStars).toBe(120);

    await winPlan({ scope: "CUSTOM", clanTag: BARE_CLAN, stars: 130 });
    expect((await current()).report?.fwaWinGateConfig?.nonMirrorTripleMinClanStars).toBe(130);
  });

  it("builds an archived war from the asking guild's participation rows", async () => {
    await db.clanWarHistory.create({
      data: { warId: 100, matchType: "FWA", expectedOutcome: "WIN", clanTag: BARE_CLAN, warStartTime: START, warEndTime: END },
    });
    await db.warLookup.create({ data: { warId: "100", clanTag: CLAN, startTime: START, payload: {} } });
    const row = {
      warId: "100",
      clanTag: CLAN,
      attacksUsed: 0,
      attacksMissed: 2,
      starsEarned: 0,
      trueStars: 0,
      missedBoth: true,
      matchType: "FWA",
      warStartTime: START,
    };
    await db.clanWarParticipation.createMany({
      data: [
        { ...row, guildId: GUILD, playerTag: "#AAA", playerName: "Ours", playerPosition: 1 },
        { ...row, guildId: OTHER_GUILD, playerTag: "#BBB", playerName: "Theirs", playerPosition: 2 },
      ],
    });

    const mine = await historical(GUILD, 100);
    const theirs = await historical(OTHER_GUILD, 100);
    const stranger = await historical("guild-3", 100);

    expect([mine.status, mine.participantsCount, idleNames(mine.report)]).toEqual(["ok", 1, ["Ours"]]);
    expect([theirs.participantsCount, idleNames(theirs.report)]).toEqual([1, ["Theirs"]]);
    expect([stranger.status, stranger.participantsCount]).toEqual(["insufficient_data", 0]);
  });

  it("reports the latest ended war of the clan, or the requested one", async () => {
    const day = 24 * 60 * 60 * 1000;
    const at = (offset: number) => ({ startTime: new Date(START.getTime() + offset * day), endTime: new Date(END.getTime() + offset * day) });
    await warRows({ warId: 1, idle: "Older", ...at(0) });
    await warRows({ warId: 2, idle: "Latest ended", clanTag: BARE_CLAN, ...at(2) });
    await warRows({ warId: 3, idle: "Still running", startTime: at(4).startTime, endTime: null });
    await warRows({ warId: 4, idle: "Other clan", clanTag: OTHER_CLAN, ...at(3) });

    expect(idleNames(await ended())).toEqual(["Latest ended"]);
    expect(idleNames(await ended(1))).toEqual(["Older"]);
    expect(await ended(3)).toBeNull();
    expect(await ended(4)).toBeNull();
  });

  it("uses the tracked clan's lose style, whichever way its tag is stored", async () => {
    await warRows({ warId: 1, idle: "Idle" });
    await db.trackedClan.create({ data: { tag: BARE_CLAN.toLowerCase(), loseStyle: "TRADITIONAL" } });

    expect((await ended())?.loseStyle).toBe("TRADITIONAL");
  });
});
