import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { prisma } from "../src/prisma";
import { PlayerLinkSyncService } from "../src/services/PlayerLinkSyncService";
import { PlayerLinkVerificationService } from "../src/services/PlayerLinkVerificationService";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

/**
 * Sheet import against stored links in real PostgreSQL. Skipped unless PLAYER_LINK_IMPORT_PG_TEST_URL is set.
 * It EMPTIES PlayerLink, so it refuses anything but a loopback database named player_link_import_test (or a
 * suffixed one), without URL parameters, that an operator marked as disposable.
 */
const databaseUrl = process.env.PLAYER_LINK_IMPORT_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "player_link_import_test");
  process.env.DATABASE_URL = databaseUrl;
}

vi.mock("axios");

const OWNER = "111111111111111111";
const INTRUDER = "222222222222222222";
const TAG = "#PYL0289";

/** Purpose: run the real import with only the sheet download replaced. */
async function importSheet(rows: Array<[tag: string, discordUserId: string]>) {
  vi.mocked(axios, true).get.mockResolvedValueOnce({
    data: ["Name\tUsername\tID\tTag", ...rows.map(([tag, id]) => `Sheet Name\tsheet-user\t${id}\t${tag}`)].join("\n"),
  } as never);
  return new PlayerLinkSyncService().syncFromPublicGoogleSheet(
    "https://docs.google.com/spreadsheets/d/test-sheet/edit#gid=0",
  );
}

/** Purpose: create a token-proven link through the real verification path. */
async function verify(playerTag: string, discordUserId: string) {
  const coc = { verifyPlayerToken: async () => ({ status: "ok", tag: playerTag }) };
  const result = await new PlayerLinkVerificationService(coc as never).verifyPlayerToken({
    playerTag,
    discordUserId,
    token: "test-token",
  });
  expect(result.outcome).toBe("verified");
}

const stored = (playerTag = TAG) => prisma.playerLink.findUnique({ where: { playerTag } });

describe.skipIf(!databaseUrl)("sheet import against stored links (PostgreSQL)", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(prisma, databaseUrl!, ["PlayerLink"], "player_link_import_test");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("leaves a token-verified link with its owner and reports a conflict", async () => {
    await verify(TAG, OWNER);
    const before = await stored();

    const result = await importSheet([[TAG, INTRUDER]]);

    expect(await stored()).toEqual(before);
    expect(result).toMatchObject({ insertedCount: 0, updatedCount: 0, conflictCount: 1 });
  });

  it.each([
    ["REVOKED", { verificationStatus: "REVOKED", linkSource: "LEGACY" }],
    ["admin-verified", { verificationStatus: "VERIFIED", verificationMethod: "ADMIN_OVERRIDE", linkSource: "ADMIN_CREATE" }],
    ["self-service", { linkSource: "SELF_SERVICE" }],
    ["embed self-service", { linkSource: "EMBED_SELF_SERVICE" }],
  ] as const)("leaves a %s link unchanged and reports a conflict", async (_label, state) => {
    await prisma.playerLink.create({ data: { playerTag: TAG, discordUserId: OWNER, ...state } });
    const before = await stored();

    const result = await importSheet([[TAG, INTRUDER]]);

    expect(await stored()).toEqual(before);
    expect(result).toMatchObject({ updatedCount: 0, conflictCount: 1 });
  });

  it("does not assign an owner to a revoked link that has none", async () => {
    await prisma.playerLink.create({ data: { playerTag: TAG, verificationStatus: "REVOKED" } });

    const result = await importSheet([[TAG, INTRUDER]]);

    expect((await stored())?.discordUserId).toBeNull();
    expect(result.conflictCount).toBe(1);
  });

  it("keeps verification while refreshing names for the same owner", async () => {
    await verify(TAG, OWNER);

    const result = await importSheet([[TAG, OWNER]]);

    expect(await stored()).toMatchObject({
      discordUserId: OWNER,
      discordUsername: "sheet-user",
      playerName: "Sheet Name",
      linkSource: "SELF_SERVICE",
      verificationStatus: "VERIFIED",
      verifiedByDiscordUserId: OWNER,
    });
    expect(result).toMatchObject({ updatedCount: 1, conflictCount: 0 });
  });

  it("still inserts new tags and reassigns unprotected imported, legacy and admin-created links", async () => {
    await prisma.playerLink.createMany({
      data: [
        { playerTag: "#QGRJ2222", discordUserId: OWNER, linkSource: "IMPORT_CLASHPERK" },
        { playerTag: "#QGRJ8888", discordUserId: OWNER, linkSource: "LEGACY", verificationMethod: "LEGACY" },
        { playerTag: "#QGRJ9999", discordUserId: OWNER, linkSource: "ADMIN_CREATE" },
      ],
    });

    const result = await importSheet([
      [TAG, INTRUDER],
      ["#QGRJ2222", INTRUDER],
      ["#QGRJ8888", INTRUDER],
      ["#QGRJ9999", INTRUDER],
    ]);

    const rows = await prisma.playerLink.findMany();
    expect(rows.map((row) => row.discordUserId)).toEqual([INTRUDER, INTRUDER, INTRUDER, INTRUDER]);
    expect(result).toMatchObject({ insertedCount: 1, updatedCount: 3, conflictCount: 0 });
  });

  it("does not overwrite a verification that lands after the import read the row", async () => {
    await prisma.playerLink.create({ data: { playerTag: TAG, discordUserId: OWNER, linkSource: "IMPORT_CLASHPERK" } });
    const read = prisma.playerLink.findMany.bind(prisma.playerLink);
    const spy = vi.spyOn(prisma.playerLink, "findMany").mockImplementationOnce((async (args: never) => {
      const rows = await read(args);
      await verify(TAG, OWNER);
      return rows;
    }) as never);

    const result = await importSheet([[TAG, INTRUDER]]);

    spy.mockRestore();
    expect(await stored()).toMatchObject({ discordUserId: OWNER, verificationStatus: "VERIFIED" });
    expect(result).toMatchObject({ updatedCount: 0, conflictCount: 1 });
  });
});
