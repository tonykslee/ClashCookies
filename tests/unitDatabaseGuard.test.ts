import { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { getPrismaClient, prisma } from "../src/prisma";
import { DISPOSABLE_DATABASE_MARKER } from "./helpers/disposableDatabase";
import {
  BLOCKED_DATABASE_URL,
  OPT_IN_SUITES,
  UnstubbedDatabaseOperationError,
  verifyOptInDatabase,
} from "./helpers/unitDatabaseGuard";

const SUITE = "/repo/tests/playerCurrent.postgres.test.ts";
const URL_VALUE = "postgresql://user:secret@127.0.0.1:5432/disposable";
const env = { PLAYER_CURRENT_PG_TEST_URL: URL_VALUE };

const identityClient = (row: Record<string, unknown>) => () => ({
  $queryRawUnsafe: vi.fn(async () => [row]),
  $disconnect: vi.fn(async () => undefined),
});

describe("unit test database guard", () => {
  it("overrides any configured database URL", () => {
    expect(process.env.DATABASE_URL).toBe(BLOCKED_DATABASE_URL);
  });

  // Negative control: these calls are deliberately left unstubbed.
  it("rejects an unstubbed call through src/prisma and names it", async () => {
    await expect(prisma.currentWar.findMany()).rejects.toThrow(UnstubbedDatabaseOperationError);
    await expect(prisma.currentWar.findMany()).rejects.toThrow("prisma.currentWar.findMany");
    await expect(prisma.$queryRaw`SELECT 1`).rejects.toThrow("prisma.$queryRaw");
    await expect(prisma.$transaction(async () => 1)).rejects.toThrow("prisma.$transaction");
  });

  it("rejects a directly constructed client even when it is given a URL", async () => {
    const client = new PrismaClient({ datasources: { db: { url: URL_VALUE } } });
    await expect(client.playerLink.create({ data: {} as never })).rejects.toThrow("prisma.playerLink.create");
    await expect(client.$executeRawUnsafe("DELETE FROM x")).rejects.toThrow("prisma.$executeRawUnsafe");
    await expect(client.$disconnect()).resolves.toBeUndefined();
    await expect(getPrismaClient().$connect()).resolves.toBeUndefined();
  });

  // A reused worker keeps the first file's ESM binding of PrismaClient; re-running the setup stands in for the next file.
  it("applies the latest setup to a PrismaClient imported before it", async () => {
    vi.resetModules();
    await import("./setup/databaseGuard");
    const current = await import("./helpers/unitDatabaseGuard");
    await expect(new PrismaClient().currentWar.findMany()).rejects.toThrow(current.UnstubbedDatabaseOperationError);
  });

  it("keeps stubs working and lets a caller's own error handling run", async () => {
    await expect(prisma.playerLink.count().catch(() => -1)).resolves.toBe(-1);
    const spy = vi.spyOn(prisma.playerLink, "count").mockResolvedValue(3);
    await expect(prisma.playerLink.count()).resolves.toBe(3);
    spy.mockRestore();
  });

  it("opts in only a listed suite, by its own variable, for a marked database", async () => {
    const marked = identityClient({ database: "disposable", marker: DISPOSABLE_DATABASE_MARKER });
    await expect(verifyOptInDatabase(SUITE, env, marked)).resolves.toBe(URL_VALUE);

    const never = () => {
      throw new Error("must not connect");
    };
    await expect(verifyOptInDatabase("/repo/tests/playerCurrent.service.test.ts", env, never)).resolves.toBeNull();
    await expect(verifyOptInDatabase("/repo/tests/blacklistClan.postgres.test.ts", env, never)).resolves.toBeNull();
    await expect(verifyOptInDatabase(SUITE, {}, never)).resolves.toBeNull();
    expect(Object.keys(OPT_IN_SUITES).every((file) => file.startsWith("tests/"))).toBe(true);
  });

  it("needs the war-archive enable flag as well as its URL", async () => {
    const suite = "/repo/tests/warArchiveReconciliation.postgres.integration.test.ts";
    const marked = identityClient({ database: "disposable", marker: DISPOSABLE_DATABASE_MARKER });
    const urlOnly = { WAR_ARCHIVE_TEST_DATABASE_URL: URL_VALUE };
    await expect(verifyOptInDatabase(suite, urlOnly, marked)).resolves.toBeNull();
    await expect(verifyOptInDatabase(suite, { ...urlOnly, CC_ENABLE_WAR_ARCHIVE_POSTGRES: "1" }, marked)).resolves.toBe(URL_VALUE);
  });

  it.each([
    ["a remote host", "postgresql://u:secret@db.example.com/disposable", "disposable", DISPOSABLE_DATABASE_MARKER],
    ["URL parameters", `${URL_VALUE}?host=db.example.com`, "disposable", DISPOSABLE_DATABASE_MARKER],
    ["an unmarked database", URL_VALUE, "disposable", null],
    ["a different database", URL_VALUE, "clashcookies", DISPOSABLE_DATABASE_MARKER],
  ])("refuses %s without quoting the URL", async (_label, url, database, marker) => {
    const attempt = verifyOptInDatabase(SUITE, { PLAYER_CURRENT_PG_TEST_URL: url }, identityClient({ database, marker }));
    await expect(attempt).rejects.toThrow("Refusing the database in PLAYER_CURRENT_PG_TEST_URL");
    await expect(attempt).rejects.not.toThrow("secret");
  });
});
