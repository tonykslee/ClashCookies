import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";

/** Built from migration SQL (see scripts/setup-dusk-rewards-test-db.sh): one-open-effect is a partial index. */
const databaseUrl = process.env.DUSK_REWARD_GRANTS_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

describe.skipIf(!databaseUrl)("Dusk reward grants", () => {
  const GUILD = "500000000000000005";
  const USER = "600000000000000006";
  const NOW = new Date("2027-01-02T00:00:00Z");
  const later = (ms: number) => new Date(NOW.getTime() + ms);
  const store = () => import("../src/services/duskRewards/grantStore");
  const input = (sourceId: string, extra: Record<string, unknown> = {}) => ({
    guildId: GUILD, discordUserId: USER, sourceType: "shop" as const, sourceId,
    effectKey: "role:800000000000000008", roleId: "800000000000000008", durationSeconds: 60, ...extra,
  });

  beforeEach(async () => {
    await prisma.duskRewardGrant.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("admits one open effect under concurrent purchases", async () => {
    const { createDuskGrant } = await store();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) => createDuskGrant(prisma, input(`race-${index}`), NOW)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.duskRewardGrant.count()).toBe(1);
  });

  it("lets one caller send the request and proves non-delivery only when nothing can arrive", async () => {
    const grants = await store();
    const grant = await grants.createDuskGrant(prisma, input("a"), NOW);
    const claims = await Promise.all([grants.claimDuskGrantAttempt(grant.id), grants.claimDuskGrantAttempt(grant.id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await expect(grants.failDuskGrant(prisma, grant.id, "never_attempted", "x")).rejects.toThrow("not proven");
    await expect(grants.failDuskGrant(prisma, grant.id, "rejected", "x")).rejects.toThrow("not proven");
    await grants.recordDuskGrantRejected(grant.id);
    await grants.failDuskGrant(prisma, grant.id, "rejected", "Discord refused");
    await expect(grants.createDuskGrant(prisma, input("b"), NOW)).resolves.toMatchObject({ state: "PENDING" });
  });

  it("counts expiry from delivery, leases due grants once and keeps a failed removal retryable", async () => {
    const grants = await store();
    const { runDuskGrantPass } = await import("../src/services/duskRewards/grantScheduler");
    const grant = await grants.createDuskGrant(prisma, input("c"), NOW);
    await grants.activateDuskGrant(prisma, grant.id, later(1_000));
    expect(await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grant.id } })).toMatchObject({
      state: "ACTIVE", expiresAt: later(61_000), nextAttemptAt: later(61_000),
    });
    expect(await grants.claimDueDuskGrants(later(60_000))).toEqual([]);

    let removals = 0;
    const handlers = {
      shop: {
        reconcile: async () => ({ status: "done" as const }),
        expire: async () => {
          removals += 1;
          return { status: "retry" as const, problem: "missing permission" };
        },
      },
    };
    await Promise.all([runDuskGrantPass(handlers, later(61_000)), runDuskGrantPass(handlers, later(61_000))]);
    expect(removals).toBe(1);
    expect(await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grant.id } })).toMatchObject({
      state: "ACTIVE", attempts: 1, lastProblem: "missing permission", nextAttemptAt: later(121_000),
    });
    await expect(grants.createDuskGrant(prisma, input("d"), later(61_000))).rejects.toThrow();
    expect(await grants.endDuskGrant({ id: grant.id, outcome: "EXPIRED", reason: "removed", now: later(122_000) })).toBe(true);
    expect(await grants.claimDueDuskGrants(later(999_000_000))).toEqual([]);
  });

  it("never removes a grant that was delivered while the pass was reconciling it, or a permanent one", async () => {
    const grants = await store();
    const { runDuskGrantPass } = await import("../src/services/duskRewards/grantScheduler");
    const grant = await grants.createDuskGrant(prisma, input("f", { durationSeconds: null }), NOW);
    await prisma.duskRewardGrant.update({ where: { id: grant.id }, data: { nextAttemptAt: NOW } });
    let removals = 0;
    const handlers = {
      shop: {
        reconcile: async () => {
          await grants.activateDuskGrant(prisma, grant.id, later(1_000));
          return { status: "retry" as const, problem: "stale read" };
        },
        expire: async () => {
          removals += 1;
          return { status: "done" as const };
        },
      },
    };
    await runDuskGrantPass(handlers, later(500));
    expect(await prisma.duskRewardGrant.findUniqueOrThrow({ where: { id: grant.id } })).toMatchObject({
      state: "ACTIVE", nextAttemptAt: null, attempts: 0,
    });
    await prisma.duskRewardGrant.update({ where: { id: grant.id }, data: { nextAttemptAt: NOW } });
    await runDuskGrantPass(handlers, later(5_000));
    expect(removals).toBe(0);
  });

  it("holds a nickname only while its grant is open, and rejects a malformed effect", async () => {
    const grants = await store();
    await expect(grants.createDuskGrant(prisma, input("e", { sourceType: "nickname" }), NOW)).rejects.toThrow();
    const grant = await grants.createDuskGrant(prisma, {
      guildId: GUILD, discordUserId: USER, sourceType: "nickname", sourceId: "n", effectKey: "nickname",
      appliedNickname: "Tilo", reservationId: "reservation", durationSeconds: 60,
    }, NOW);
    expect(await grants.listDuskNicknameHolds(GUILD, [USER])).toEqual(new Set([USER]));
    await grants.failDuskGrant(prisma, grant.id, "never_attempted", "x");
    expect(await grants.listDuskNicknameHolds(GUILD)).toEqual(new Set());
  });
});
