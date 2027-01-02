import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import type { DuskNicknameGateway, DuskNicknameRead } from "../src/services/duskRewards/contracts";

/** Built from migration SQL (see scripts/setup-dusk-rewards-test-db.sh): holds and one-open-effect are database rules. */
const databaseUrl = process.env.DUSK_CLEAN_NICKNAME_PG_TEST_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

describe.skipIf(!databaseUrl)("Dusk clean nickname purchase and restore", () => {
  const ENV = { POLLING_ENV: "prod", POLLING_MODE: "active", DUSK_REWARD_SALES: "clean-nickname" } as NodeJS.ProcessEnv;
  const NOW = new Date("2027-01-02T00:00:00Z");
  const DAY = 86_400_000;
  let sequence = 0;
  let guildId = "";
  let userId = "";

  type Fake = DuskNicknameGateway & {
    nickname: string | null;
    sent: Array<string | null>;
    mode: "accept" | "reject" | "lost" | "applied_but_unknown";
    absent: boolean;
    unreadable: boolean;
    blocked: string | null;
  };

  function member(nickname: string | null = "Tilo | RD", globalName = "Tilo Global"): Fake {
    const fake: Fake = {
      nickname,
      sent: [],
      mode: "accept",
      absent: false,
      unreadable: false,
      blocked: null,
      problem: async () => fake.blocked,
      read: async (): Promise<DuskNicknameRead> => {
        if (fake.unreadable) return { status: "unknown" };
        if (fake.absent) return { status: "member_absent" };
        return { status: "present", nickname: fake.nickname, displayName: fake.nickname ?? globalName };
      },
      set: async (_userId, value) => {
        fake.sent.push(value);
        if (fake.mode === "reject") return "rejected";
        if (fake.mode === "lost") return "unknown";
        fake.nickname = value;
        return fake.mode === "applied_but_unknown" ? "unknown" : "accepted";
      },
    };
    return fake;
  }

  const service = () => import("../src/services/duskRewards/nicknameService");
  const ledger = async () => (await import("../src/services/DuskLedgerService")).duskLedgerService;
  let memberClans: string[] | null = ["#2CGG9GGRV"];
  const deps = {
    env: ENV,
    listTrackedClans: async () => [
      { tag: "#2CGG9GGRV", name: "Rising Dawn", shortName: "RD" },
      { tag: "#2QVGPQ9C", name: "Dusk Two", shortName: "D2" },
    ],
    listMemberClanTags: async () => memberClans,
  };

  async function settings(patch: { mode?: string; enabled?: boolean; priceDuskits?: number | null; revision?: number } = {}) {
    const { defaultDuskGuildEconomyConfig } = await import("../src/services/DuskGuildEconomySettings");
    const config = defaultDuskGuildEconomyConfig(guildId);
    config.revision = patch.revision ?? 1;
    config.market.mode = (patch.mode ?? "open") as "open";
    config.market.cleanNickname = {
      enabled: patch.enabled ?? true,
      priceDuskits: patch.priceDuskits === undefined ? 30 : patch.priceDuskits,
    };
    const key = `dusk_guild_economy:${guildId}`;
    const value = JSON.stringify(config);
    await prisma.botSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  async function fund(amount: number) {
    const fundRef = `fund-${Date.now()}-${sequence}`;
    await (await ledger()).recordEarning({
      guildId, discordUserId: userId, amount,
      sourceEventType: "test-earning", sourceEventId: fundRef, idempotencyKey: fundRef, reason: "test",
    });
  }
  const balance = async () => (await ledger()).getBalanceSummary(guildId, userId);
  const grant = () => prisma.duskRewardGrant.findFirstOrThrow({ where: { guildId, discordUserId: userId } });

  async function buy(gateway: Fake, requestId = `request-${++sequence}`) {
    const { quoteDuskNickname, purchaseDuskNickname } = await service();
    const quote = await quoteDuskNickname({ guildId, discordUserId: userId, gateway, ...deps });
    if (quote.status !== "ready") throw new Error(`not quotable: ${JSON.stringify(quote)}`);
    return purchaseDuskNickname({
      guildId, discordUserId: userId, gateway, requestId, revision: quote.revision, key: quote.key, now: NOW, ...deps,
    });
  }

  beforeEach(async () => {
    sequence += 1;
    memberClans = ["#2CGG9GGRV"];
    const suffix = `${Date.now()}${sequence}`.slice(-14);
    guildId = `51${suffix}00`;
    userId = `61${suffix}00`;
    await prisma.duskRewardGrant.deleteMany();
    await (await import("../src/services/DuskGuildEnrollmentService")).enrollDuskMember({ guildId, discordUserId: userId });
    await settings();
    await fund(100);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("charges only for a verified clean nickname and snapshots the approved terms", async () => {
    const gateway = member();
    await expect(buy(gateway)).resolves.toMatchObject({ status: "applied" });
    expect(gateway.nickname).toBe("Tilo");
    expect(await balance()).toEqual({ balance: 70, reserved: 0, available: 70 });
    const row = await grant();
    expect(row).toMatchObject({
      state: "ACTIVE", previousNickname: "Tilo | RD", appliedNickname: "Tilo",
      priceDuskits: 30, configRevision: 1, durationSeconds: 7 * 86_400,
    });
    expect(row.expiresAt!.getTime() - row.activatedAt!.getTime()).toBe(7 * DAY);
  });

  it("admits one nickname under concurrent confirmations and sends one request", async () => {
    const gateway = member();
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => buy(gateway, `double-${index}`)));
    expect(gateway.sent).toEqual(["Tilo"]);
    expect(await prisma.duskRewardGrant.count()).toBe(1);
    expect(results.filter((result) => result.status === "applied").length).toBeGreaterThanOrEqual(1);
    await (await service()).reconcileDuskNicknameGrant(await grant(), gateway, NOW);
    expect(await balance()).toEqual({ balance: 70, reserved: 0, available: 70 });
  });

  it("returns the hold when Discord refuses the only request", async () => {
    const gateway = member();
    gateway.mode = "reject";
    await expect(buy(gateway)).resolves.toMatchObject({ status: "not_applied" });
    expect((await grant()).state).toBe("FAILED");
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
  });

  it("keeps an unknown outcome held, never sends it again and settles once it is seen", async () => {
    const gateway = member();
    gateway.mode = "lost";
    await expect(buy(gateway)).resolves.toMatchObject({ status: "pending" });
    await expect(buy(gateway)).rejects.toThrow("not quotable");
    const { reconcileDuskNicknameGrant } = await service();
    await expect(reconcileDuskNicknameGrant(await grant(), gateway, NOW)).resolves.toMatchObject({ status: "retry" });
    expect(await balance()).toEqual({ balance: 100, reserved: 30, available: 70 });

    gateway.nickname = "Tilo";
    await expect(reconcileDuskNicknameGrant(await grant(), gateway, NOW)).resolves.toEqual({ status: "done" });
    expect(gateway.sent).toHaveLength(1);
    expect(await balance()).toEqual({ balance: 70, reserved: 0, available: 70 });
  });

  it("returns the hold of a purchase that was reserved but never sent", async () => {
    const gateway = member();
    const { reconcileDuskNicknameGrant } = await service();
    gateway.mode = "lost";
    await buy(gateway);
    await prisma.duskRewardGrant.updateMany({ data: { grantAttemptedAt: null } });
    await expect(reconcileDuskNicknameGrant(await grant(), gateway, NOW)).resolves.toEqual({ status: "done" });
    expect((await grant()).state).toBe("FAILED");
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
  });

  it.each([
    ["an unset price", { priceDuskits: null }],
    ["a disabled item", { enabled: false }],
    ["a closed Market", { mode: "closed" }],
    ["a held Market", { mode: "held" }],
  ])("sells nothing with %s", async (_label, patch) => {
    await settings(patch);
    const { quoteDuskNickname } = await service();
    await expect(quoteDuskNickname({ guildId, discordUserId: userId, gateway: member(), ...deps }))
      .resolves.toMatchObject({ status: "unavailable" });
    expect(await prisma.duskRewardGrant.count()).toBe(0);
  });

  it.each([
    ["the settings revision", async () => settings({ revision: 2, priceDuskits: 45 }), () => undefined],
    ["the shown nickname", async () => undefined, (gateway: Fake) => { gateway.nickname = "Other | RD"; }],
    ["a purchase hold", async () => {
      const key = `dusk_market_purchase_control:${guildId}`;
      await prisma.botSetting.create({ data: { key, value: JSON.stringify({ mode: "held", actor: "a", reason: "r", at: "now" }) } });
    }, () => undefined],
  ])("refuses a confirmation after %s changed", async (_label, change, changeMember) => {
    const { quoteDuskNickname, purchaseDuskNickname } = await service();
    const gateway = member();
    const quote = await quoteDuskNickname({ guildId, discordUserId: userId, gateway, ...deps });
    if (quote.status !== "ready") throw new Error("not quotable");
    await change();
    changeMember(gateway);
    await expect(purchaseDuskNickname({
      guildId, discordUserId: userId, gateway, requestId: "stale", revision: quote.revision, key: quote.key, ...deps,
    })).resolves.toMatchObject({ status: "unavailable" });
    expect(gateway.sent).toEqual([]);
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
  });

  it("rechecks the settings inside the reservation, after the quote", async () => {
    const { quoteDuskNickname, purchaseDuskNickname } = await service();
    const gateway = member();
    const quote = await quoteDuskNickname({ guildId, discordUserId: userId, gateway, ...deps });
    if (quote.status !== "ready") throw new Error("not quotable");
    await expect(purchaseDuskNickname({
      guildId, discordUserId: userId, gateway, requestId: "late", revision: quote.revision, key: quote.key, env: ENV,
      listTrackedClans: async () => {
        await settings({ revision: 2, priceDuskits: 45 });
        return deps.listTrackedClans();
      },
    })).resolves.toMatchObject({ status: "unavailable" });
    expect(gateway.sent).toEqual([]);
    expect(await balance()).toEqual({ balance: 100, reserved: 0, available: 100 });
    expect(await prisma.duskRewardGrant.count()).toBe(0);
  });

  it("is not buyable with nothing to remove, too few Duskits, no enrollment or no permission", async () => {
    const { quoteDuskNickname } = await service();
    const quote = (gateway: Fake, discordUserId = userId) => quoteDuskNickname({ guildId, discordUserId, gateway, ...deps });
    await expect(quote(member("Tilo"))).resolves.toMatchObject({ status: "unavailable" });
    await expect(quote(member("RD"))).resolves.toMatchObject({ status: "unavailable" });
    await expect(quote(member(), "999999999999999999")).resolves.toMatchObject({ status: "unavailable" });
    const blocked = member();
    blocked.blocked = "Dusk lacks the Manage Nicknames permission.";
    await expect(quote(blocked)).resolves.toMatchObject({ status: "unavailable", reason: blocked.blocked });

    await settings({ priceDuskits: 101 });
    await expect(buy(member())).resolves.toMatchObject({ status: "insufficient" });
    expect(await prisma.duskRewardGrant.count()).toBe(0);
  });

  it.each([
    ["Tilo | RD", "Tilo"],
    ["Tilo - Rising Dawn", "Tilo"],
    ["Tilo | RD | RD", "Tilo"],
    ["RD | Tilo | RD", "RD | Tilo"],
    [`${"a".repeat(27)} | RD`, "a".repeat(27)],
  ])("offers %s as %s", async (current, proposed) => {
    const { quoteDuskNickname } = await service();
    await expect(quoteDuskNickname({ guildId, discordUserId: userId, gateway: member(current), ...deps }))
      .resolves.toMatchObject({ status: "ready", proposed });
  });

  it.each(["Tilo", "Tilo RD", "Tilo | Other Clan", "RD | RD", ""])("offers nothing for '%s'", async (current) => {
    const { quoteDuskNickname } = await service();
    await expect(quoteDuskNickname({ guildId, discordUserId: userId, gateway: member(current, current), ...deps }))
      .resolves.toMatchObject({ status: "unavailable" });
  });

  it("counts other holds against the price and replays one request without a second charge", async () => {
    const { reservation } = await (await ledger()).reserve({
      guildId, discordUserId: userId, amount: 80, sourceEventType: "test-hold",
      sourceEventId: `hold-${sequence}`, idempotencyKey: `hold-${sequence}`, reason: "test",
    });
    const gateway = member();
    await expect(buy(gateway)).resolves.toMatchObject({ status: "insufficient" });
    await (await ledger()).release({ guildId, reservationId: reservation.id, reason: "test" });

    await expect(buy(gateway, `replay-${sequence}`)).resolves.toMatchObject({ status: "applied" });
    await expect((await service()).purchaseDuskNickname({
      guildId, discordUserId: userId, gateway, requestId: `replay-${sequence}`, revision: 1, key: "old", ...deps,
    })).resolves.toMatchObject({ status: "already_active" });
    expect(gateway.sent).toEqual(["Tilo"]);
    expect(await balance()).toEqual({ balance: 70, reserved: 0, available: 70 });
  });

  it("keeps each server's nickname grant and hold to itself", async () => {
    await buy(member());
    const { listDuskNicknameHolds } = await import("../src/services/duskRewards/grantStore");
    expect(await listDuskNicknameHolds(guildId, [userId])).toEqual(new Set([userId]));
    expect(await listDuskNicknameHolds(`${guildId.slice(0, -1)}9`, [userId])).toEqual(new Set());
  });

  it("restores at expiry and not before, through the shared scheduler pass", async () => {
    const gateway = member();
    await buy(gateway);
    const { runDuskGrantPass } = await import("../src/services/duskRewards/grantScheduler");
    const { expireDuskNicknameGrant, reconcileDuskNicknameGrant } = await service();
    const handlers = {
      nickname: {
        reconcile: (row: any, now: Date) => reconcileDuskNicknameGrant(row, gateway, now),
        expire: (row: any, now: Date) => expireDuskNicknameGrant(row, gateway, now, deps),
      },
    };
    const expiresAt = (await grant()).expiresAt!;
    await runDuskGrantPass(handlers, new Date(expiresAt.getTime() - 1));
    expect(gateway.nickname).toBe("Tilo");
    await runDuskGrantPass(handlers, expiresAt);
    expect(gateway.nickname).toBe("Tilo | RD");
    expect((await grant()).state).toBe("EXPIRED");
  });

  it("does not resurrect the old suffix for a member who left and rejoined", async () => {
    const gateway = member();
    await buy(gateway);
    const { expireDuskNicknameGrant } = await service();
    gateway.absent = true;
    await expireDuskNicknameGrant(await grant(), gateway, NOW, deps);
    gateway.absent = false;
    gateway.nickname = null;
    await expect(expireDuskNicknameGrant(await grant(), gateway, NOW, deps)).resolves.toEqual({ status: "done" });
    expect(gateway.nickname).toBeNull();
    expect(gateway.sent).toEqual(["Tilo"]);
  });

  it("restores the earlier server nickname, including none, only after expiry is verified", async () => {
    const gateway = member(null, "Tilo | RD");
    await buy(gateway);
    const { expireDuskNicknameGrant } = await service();
    await expect(expireDuskNicknameGrant(await grant(), gateway, NOW, deps)).resolves.toEqual({ status: "done" });
    expect(gateway.sent).toEqual(["Tilo", null]);
    expect(gateway.nickname).toBeNull();
    expect((await grant()).state).toBe("EXPIRED");
  });

  it("does not bring back the suffix of a clan the member has left", async () => {
    const gateway = member();
    await buy(gateway);
    memberClans = [];
    await expect((await service()).expireDuskNicknameGrant(await grant(), gateway, NOW, deps)).resolves.toEqual({ status: "done" });
    expect(gateway.nickname).toBe("Tilo");
    expect(gateway.sent).toEqual(["Tilo"]);
    expect((await grant()).state).toBe("EXPIRED");
  });

  it("restores only the suffixes of clans the member is still in", async () => {
    memberClans = ["#2CGG9GGRV", "#2QVGPQ9C"];
    const gateway = member("Tilo | RD | D2");
    await buy(gateway);
    memberClans = ["#2QVGPQ9C"];
    await (await service()).expireDuskNicknameGrant(await grant(), gateway, NOW, deps);
    expect(gateway.nickname).toBe("Tilo | D2");
  });

  it("waits to restore while the member's clan cannot be confirmed", async () => {
    const gateway = member();
    await buy(gateway);
    memberClans = null;
    await expect((await service()).expireDuskNicknameGrant(await grant(), gateway, NOW, deps))
      .resolves.toMatchObject({ status: "retry" });
    expect(gateway.nickname).toBe("Tilo");
    expect((await grant()).state).toBe("ACTIVE");
  });

  it("sells nothing without operator approval but still finishes what was sold", async () => {
    const gateway = member();
    await buy(gateway);
    const closed = { ...deps, env: { ...ENV, DUSK_REWARD_SALES: "" } };
    const { expireDuskNicknameGrant, quoteDuskNickname } = await service();
    await expireDuskNicknameGrant(await grant(), gateway, NOW, closed);
    expect(gateway.nickname).toBe("Tilo | RD");
    await expect(quoteDuskNickname({ guildId, discordUserId: userId, gateway, ...closed }))
      .resolves.toMatchObject({ status: "unavailable" });
  });

  it("lets an administrator settle a stuck purchase only from what a fresh read shows", async () => {
    const gateway = member();
    gateway.mode = "lost";
    await buy(gateway);
    const { reconcileDuskNicknamePurchase } = await service();
    const run = () => reconcileDuskNicknamePurchase({ guildId, discordUserId: userId, gateway });
    await expect(run()).resolves.toBe("held");
    gateway.nickname = "Tilo";
    await expect(run()).resolves.toBe("settled");
    await expect(run()).resolves.toBe("none");
    expect(gateway.sent).toHaveLength(1);
  });

  it("leaves a nickname the member changed and ends the grant", async () => {
    const gateway = member();
    await buy(gateway);
    gateway.nickname = "Chosen by me";
    await (await service()).expireDuskNicknameGrant(await grant(), gateway, NOW, deps);
    expect(gateway.nickname).toBe("Chosen by me");
    expect(gateway.sent).toEqual(["Tilo"]);
    expect((await grant()).state).toBe("EXPIRED");
  });

  it.each([
    ["the member left", (gateway: Fake) => { gateway.absent = true; }],
    ["Discord cannot be read", (gateway: Fake) => { gateway.unreadable = true; }],
    ["permission is missing", (gateway: Fake) => { gateway.blocked = "missing"; }],
    ["Discord refuses the restore", (gateway: Fake) => { gateway.mode = "reject"; }],
    ["the restore outcome is unknown", (gateway: Fake) => { gateway.mode = "lost"; }],
  ])("stays active and retryable when %s", async (_label, fail) => {
    const gateway = member();
    await buy(gateway);
    fail(gateway);
    await expect((await service()).expireDuskNicknameGrant(await grant(), gateway, NOW, deps))
      .resolves.toMatchObject({ status: "retry" });
    expect((await grant()).state).toBe("ACTIVE");
  });
});
