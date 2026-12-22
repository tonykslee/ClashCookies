import { afterAll, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { PlatformGuildAccess } from "../src/services/PlatformGuildAccess";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

const url = process.env.PLATFORM_GUILD_PG_TEST_URL;
if (url) {
  assertDisposableDatabaseUrl(url, "platform_guild_test");
  process.env.DATABASE_URL = url;
  process.env.POLLING_MODE = "active";
}

afterAll(async () => { if (url) await prisma.$disconnect(); });

it.skipIf(!url)("serializes concurrent first bans and retains audit and reversal across reconnects", async () => {
  await resetDisposableDatabase(prisma, url!, ["BotSetting"], "platform_guild_test");
  const owner = "100000000000000001";
  const a = "100000000000000002";
  const b = "100000000000000003";
  const first = new PlatformGuildAccess();
  const second = new PlatformGuildAccess();
  // Hold the production lock until two independent writers are actually contending on an absent row.
  let edits: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(721598432)`;
    edits = Promise.all([
      first.control(owner, owner, `ban ${a} first decision`),
      second.control(owner, owner, `ban ${b} independent decision`),
    ]);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const [row] = await tx.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objid = 721598432
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      if (row.waiting === 2) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("Both guild edits must wait for the transaction lock");
  });
  await edits;
  await prisma.$disconnect();
  const restarted = new PlatformGuildAccess();
  await restarted.refresh();
  expect(restarted.allows(a)).toBe(false);
  expect(restarted.allows(b)).toBe(false);
  expect(await restarted.control(b, owner, `unban ${a} server admin`)).toBeNull();
  await restarted.control(owner, owner, `unban ${a} appeal`);
  await prisma.$disconnect();
  const restored = new PlatformGuildAccess();
  await restored.refresh();
  expect(restored.allows(a)).toBe(true);
  expect(restored.allows(b)).toBe(false);
  const audit = await restored.control(owner, owner, `inspect ${a}`);
  expect(audit).toContain("first decision");
  expect(audit).toContain("appeal");
  expect(audit).not.toContain("server admin");
  expect(audit).not.toContain("independent decision");
});
