import { BanTargetKind } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { BanService } from "../src/services/BanService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Real PostgreSQL scenarios for the stored evidence ban decisions read: guild isolation, expiry and removal,
 * linked-account fallback, list enrichment and clan context, all observed through BanService. Skipped unless
 * BAN_EVIDENCE_PG_TEST_URL names a loopback `ban_evidence_test[_suffix]` database that has the Prisma schema
 * and carries the disposable marker:
 *   psql -d <database> -c "COMMENT ON DATABASE <database> IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<url> npx prisma db push --skip-generate
 *   BAN_EVIDENCE_PG_TEST_URL=<url> npx vitest run tests/ban.evidence.postgres.test.ts
 */
const databaseUrl = process.env.BAN_EVIDENCE_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "ban_evidence_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const RESET_TABLES = ["BanRecord", "PlayerLink", "PlayerCurrent", "TrackedClan"];

const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const ADMIN = "200000000000000001";
const USER = "300000000000000001";
const OTHER_USER = "300000000000000002";
const TAG = "#QGRJ2222";
const ALT_TAG = "#GRJQ2222";
const OTHER_TAG = "#CJVU8899";
const CLAN = "#2QG2C08UP";
const NOW = new Date("2026-05-01T12:00:00.000Z");
const before = (ms: number) => new Date(NOW.getTime() - ms);
const after = (ms: number) => new Date(NOW.getTime() + ms);

describe.skipIf(!databaseUrl)("ban evidence on PostgreSQL", () => {
  const service = new BanService();

  beforeEach(async () => {
    await resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES, "ban_evidence_test");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  function seedBan(input: {
    id: string;
    guildId?: string;
    playerTag?: string;
    discordUserId?: string;
    expiresAt?: Date;
    removedAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
  }) {
    return prisma.banRecord.create({
      data: {
        guildId: GUILD,
        targetKind: input.discordUserId ? BanTargetKind.USER : BanTargetKind.PLAYER,
        bannedByDiscordUserId: ADMIN,
        createdAt: before(10_000),
        updatedAt: before(10_000),
        ...input,
      },
    });
  }

  const link = (playerTag: string, discordUserId: string, createdAt: Date, playerName?: string) =>
    prisma.playerLink.create({ data: { playerTag, discordUserId, createdAt, playerName } });

  const activeIdFor = async (playerTag: string, guildId = GUILD) =>
    (await service.findActiveBanForPlayer({ guildId, playerTag, now: NOW }))?.id ?? null;

  const listedIds = async (guildId = GUILD) =>
    (await service.listActiveBans({ guildId, now: NOW })).map((row) => row.id);

  it("keeps direct and linked-user bans inside the guild that issued them", async () => {
    await seedBan({ id: "other-direct", guildId: OTHER_GUILD, playerTag: TAG });
    await seedBan({ id: "other-user", guildId: OTHER_GUILD, discordUserId: USER });
    await link(TAG, USER, before(1_000));

    expect(await activeIdFor(TAG)).toBeNull();
    expect(await service.isPlayerBanned({ guildId: GUILD, playerTag: TAG, now: NOW })).toBe(false);
    expect(await listedIds()).toEqual([]);
    expect(await service.removePlayerBan({ guildId: GUILD, playerTag: TAG, removedByDiscordUserId: ADMIN, now: NOW })).toEqual(
      { outcome: "not_found", record: null },
    );
    expect(await activeIdFor(TAG, OTHER_GUILD)).toBe("other-direct");
  });

  it("treats a ban as active only while unremoved and before its expiry", async () => {
    await seedBan({ id: "expired", playerTag: TAG, expiresAt: before(1) });
    await seedBan({ id: "expires-now", playerTag: ALT_TAG, expiresAt: NOW });
    await seedBan({ id: "removed", playerTag: OTHER_TAG, removedAt: before(1) });
    await seedBan({ id: "future", discordUserId: USER, expiresAt: after(1), createdAt: before(5) });
    await seedBan({ id: "permanent", discordUserId: OTHER_USER, createdAt: before(6) });

    expect(await activeIdFor(TAG)).toBeNull();
    expect(await activeIdFor(ALT_TAG)).toBeNull();
    expect(await activeIdFor(OTHER_TAG)).toBeNull();
    expect(await listedIds()).toEqual(["future", "permanent"]);
  });

  it("prefers a direct player ban and otherwise follows the account's linked Discord user", async () => {
    await link(TAG, USER, before(1_000));
    await link(ALT_TAG, USER, before(900));
    await seedBan({ id: "user", discordUserId: USER });
    await seedBan({ id: "direct", playerTag: TAG });

    expect(await activeIdFor(TAG)).toBe("direct");
    expect(await activeIdFor(ALT_TAG)).toBe("user");
    expect(await activeIdFor(OTHER_TAG)).toBeNull();
  });

  it("acts on the most recently updated record when a target has more than one active ban", async () => {
    await seedBan({ id: "older", playerTag: TAG, updatedAt: before(2_000) });
    await seedBan({ id: "newer", playerTag: TAG, updatedAt: before(1_000) });

    expect(await activeIdFor(TAG)).toBe("newer");
  });

  it("lists bans newest first with current player names, link-name fallback and ordered linked accounts", async () => {
    await prisma.playerCurrent.create({ data: { playerTag: TAG, playerName: "Current Name" } });
    await link(TAG, OTHER_USER, before(1_000), "Stale Link Name");
    await link(ALT_TAG, USER, before(900), "Link Name");
    await link(OTHER_TAG, USER, before(500));
    await seedBan({ id: "current-name", playerTag: TAG, createdAt: before(3) });
    await seedBan({ id: "link-name", playerTag: ALT_TAG, createdAt: before(2) });
    await seedBan({ id: "user", discordUserId: USER, createdAt: before(1) });

    const rows = await service.listActiveBans({ guildId: GUILD, now: NOW });

    expect(rows.map((row) => [row.id, row.targetPlayerName, row.linkedPlayerTags])).toEqual([
      ["user", null, [ALT_TAG, OTHER_TAG]],
      ["link-name", "Link Name", []],
      ["current-name", "Current Name", []],
    ]);
  });

  it("updates the existing active ban instead of adding another, and records tracked-clan context", async () => {
    await prisma.trackedClan.create({ data: { tag: CLAN, name: "Alpha Clan" } });
    const ban = { guildId: GUILD, playerTag: TAG, bannedByDiscordUserId: ADMIN, now: NOW };

    const created = await service.addPlayerBan({ ...ban, reason: "first" });
    const updated = await service.addPlayerBan({ ...ban, reason: "second", clanTag: CLAN });
    const unknownClan = await service.addPlayerBan({ ...ban, clanTag: "#PYLQ0289" });

    expect([created.outcome, updated.outcome, unknownClan.outcome]).toEqual(["created", "updated", "invalid_clan"]);
    expect(updated.record).toMatchObject({ id: created.record!.id, reason: "second", clanTag: CLAN, clanName: "Alpha Clan" });
    expect(await prisma.banRecord.count()).toBe(1);
  });

  it.each([
    ["player", (s: BanService) => s.addPlayerBan({ guildId: GUILD, playerTag: TAG, bannedByDiscordUserId: ADMIN, now: NOW }), (s: BanService) => s.removePlayerBan({ guildId: GUILD, playerTag: TAG, removedByDiscordUserId: ADMIN, now: NOW })],
    ["user", (s: BanService) => s.addUserBan({ guildId: GUILD, discordUserId: USER, bannedByDiscordUserId: ADMIN, now: NOW }), (s: BanService) => s.removeUserBan({ guildId: GUILD, discordUserId: USER, removedByDiscordUserId: ADMIN, now: NOW })],
  ])("keeps one active %s ban when adds arrive at once, so one unban lifts it", async (_kind, add, remove) => {
    const results = await Promise.all(Array.from({ length: 8 }, () => add(service)));

    expect(results.map((result) => result.outcome).sort()).toEqual(["created", ...Array(7).fill("updated")]);
    expect(await listedIds()).toHaveLength(1);
    expect((await remove(service)).outcome).toBe("removed");
    expect(await listedIds()).toEqual([]);
  });

  it("lifts every active duplicate on one unban and touches nothing else", async () => {
    await seedBan({ id: "older", playerTag: TAG, updatedAt: before(2_000) });
    await seedBan({ id: "newer", playerTag: TAG, updatedAt: before(1_000) });
    await seedBan({ id: "expired", playerTag: TAG, expiresAt: before(1) });
    await seedBan({ id: "other-target", playerTag: ALT_TAG });
    await seedBan({ id: "other-guild", guildId: OTHER_GUILD, playerTag: TAG });
    await seedBan({ id: "user", discordUserId: USER });

    const result = await service.removePlayerBan({ guildId: GUILD, playerTag: TAG, removedByDiscordUserId: ADMIN, now: NOW });

    expect(result).toMatchObject({ outcome: "removed", record: { id: "newer" } });
    expect(await activeIdFor(TAG)).toBeNull();
    const removed = await prisma.banRecord.findMany({ where: { removedAt: { not: null } }, orderBy: { id: "asc" } });
    expect(removed.map((row) => [row.id, row.removedByDiscordUserId])).toEqual([["newer", ADMIN], ["older", ADMIN]]);
  });
});
