import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { TransferHubService } from "../src/services/TransferHubService";

/**
 * Real PostgreSQL concurrency checks for transfer opt-in against PlayerLink ownership changes. Skipped unless
 * TRANSFER_HUB_PG_TEST_URL names a disposable loopback database (see tests/helpers/unitDatabaseGuard.ts and
 * scripts/verify-postgres-suites.sh).
 */
const databaseUrl = process.env.TRANSFER_HUB_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

const GUILD = "333333333333333333";
const OLD_OWNER = "111111111111111111";
const NEW_OWNER = "222222222222222222";
const TAG = "#2PPP";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `work` in its own transaction and keeps it open until `release` is called. */
async function holdTransaction(work: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  const done = prisma.$transaction(
    async (tx) => {
      await work(tx);
      ready();
      await gate;
    },
    { timeout: 20_000 },
  );
  await Promise.race([started, done]);
  return { commit: () => (release(), done) };
}

function watch(promise: Promise<unknown>) {
  const state = { settled: false };
  const done = promise.finally(() => (state.settled = true));
  return { state, done };
}

const storedOwners = async () =>
  (await prisma.transferPreference.findMany({ where: { guildId: GUILD } })).map((row) => row.discordUserId);

describe.skipIf(!databaseUrl)("transfer opt-in against real PostgreSQL", () => {
  const service = new TransferHubService();

  beforeEach(async () => {
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", `${GUILD}=#2QQQ,#2LLL`);
    await prisma.transferPreference.deleteMany({ where: { guildId: GUILD } });
    await prisma.duskGuildEnrollment.deleteMany({ where: { guildId: GUILD } });
    await prisma.playerLink.deleteMany({ where: { playerTag: TAG } });
    let owner = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId: OLD_OWNER } });
    if (!owner) {
      const identity = await prisma.duskIdentity.create({ data: {} });
      owner = await prisma.duskIdentityBinding.create({ data: { discordUserId: OLD_OWNER, identityId: identity.id } });
    }
    await prisma.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId: owner.identityId } });
    await prisma.playerLink.create({ data: { playerTag: TAG, discordUserId: OLD_OWNER } });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.$disconnect();
  });

  it("does not let a stale opt-in overwrite the new owner's preference during a relink", async () => {
    const relink = await holdTransaction(async (tx) => {
      await tx.playerLink.update({ where: { playerTag: TAG }, data: { discordUserId: NEW_OWNER } });
      await tx.transferPreference.create({ data: { guildId: GUILD, playerTag: TAG, discordUserId: NEW_OWNER } });
    });

    const stale = watch(service.setOptedInAccounts(GUILD, OLD_OWNER, [TAG]));
    await delay(500);
    expect(stale.state.settled).toBe(false);
    await relink.commit();
    await stale.done;

    expect(await storedOwners()).toEqual([NEW_OWNER]);
  });

  it("makes a relink wait until an opt-in already under way has committed", async () => {
    // Stalls the opt-in at its first preference write, after it has read ownership.
    const stall = await holdTransaction((tx) => tx.$executeRawUnsafe('LOCK TABLE "TransferPreference" IN SHARE MODE'));
    const optIn = watch(service.setOptedInAccounts(GUILD, OLD_OWNER, [TAG]));
    await delay(500);

    const relink = watch(prisma.playerLink.update({ where: { playerTag: TAG }, data: { discordUserId: NEW_OWNER } }));
    await delay(500);
    expect(optIn.state.settled).toBe(false);
    expect(relink.state.settled).toBe(false);
    await stall.commit();
    await Promise.all([optIn.done, relink.done]);

    expect(await storedOwners()).toEqual([OLD_OWNER]);
  });
});
