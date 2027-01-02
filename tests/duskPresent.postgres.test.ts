import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { issueDiscordLevelPresentAtCrossing } from "../src/services/duskPresent/DuskPresentIssuance";
import { DuskPresentService } from "../src/services/duskPresent/DuskPresentService";
import {
  DuskLedgerAmbiguousOutcomeError,
  DuskEarningCapReachedError,
  DuskLedgerValidationError,
  DuskLedgerService,
} from "../src/services/DuskLedgerService";
import { DuskEarningControlClosedError } from "../src/services/DuskEarningRuntimeControl";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

// Isolated disposable-database seam: production privacy/platform/runtime admission remains fail-closed.
vi.mock("../src/services/duskPresent/admission", () => ({
  admitLevelPresentIssuance: vi.fn(async (guildId: string, settings?: unknown) => ({
    allowed: true,
    settings: settings ?? { guildId, revision: 1, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
  })),
  readEffectiveLevelPresentSettings: vi.fn(async () => null),
}));

const databaseUrl = process.env.DUSK_LEVEL_PRESENT_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "dusk_level_present_test");
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "DuskLevelPresent",
  "DuskLevelPresentWeek",
  "DiscordLevelMilestone",
  "DuskGuildEnrollment",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskIdentityErasure",
  "DuskIdentity",
  "BotSetting",
  "DuskRewardPolicyVersion",
];
const GUILD = "present-guild-a";
const OTHER_GUILD = "present-guild-b";
const ledger = new DuskLedgerService();
let identityId = "";
let otherIdentityId = "";
let serial = 0;

/** Build one synthetic milestone and unopened gift in the disposable database. */
async function seedPresent(input: { guildId?: string; identityId?: string; amount?: number } = {}) {
  const guildId = input.guildId ?? GUILD;
  const ownerIdentityId = input.identityId ?? identityId;
  const presentId = randomUUID();
  const level = ++serial;
  const milestone = await admin.discordLevelMilestone.create({
    data: {
      guildId,
      identityId: ownerIdentityId,
      level,
      crossingXp: BigInt(level * 10),
      reachedAt: new Date("2027-01-05T12:00:00.000Z"),
      presentWeekStart: new Date("2027-01-04T00:00:00.000Z"),
      presentCapSnapshot: 3,
      presentOutcome: "PRESENT_ISSUED",
      curveVersion: "discord-level-v1",
      presentPolicyVersion: "discord-level-present-v1",
    },
  });
  await admin.duskLevelPresent.create({
    data: {
      id: presentId,
      guildId,
      identityId: ownerIdentityId,
      level,
      milestoneId: milestone.id,
      rewardAmount: input.amount ?? 4,
      policyVersion: "discord-level-present-v1",
      issuedWeekStart: new Date("2027-01-04T00:00:00.000Z"),
    },
  });
  return presentId;
}

/** Invoke the ledger's present source claim with a same-transaction gift-open transition. */
async function credit(input: {
  guildId?: string;
  identityId?: string;
  presentId: string;
  amount?: number;
}) {
  const presentId = input.presentId;
  return ledger.recordDiscordLevelPresent({
    guildId: input.guildId ?? GUILD,
    identityId: input.identityId ?? identityId,
    presentId,
    amount: input.amount ?? 4,
    idempotencyKey: `discord-level-present:${presentId}`,
  });
}

describe.skipIf(!databaseUrl)("Dusk level present ledger settlement (disposable PostgreSQL)", () => {
  beforeEach(async () => {
    vi.stubEnv("POLLING_MODE", "active");
    vi.stubEnv("POLLING_ENV", "prod");
    await resetDisposableDatabase(prisma, databaseUrl!, TABLES, "dusk_level_present_test");
    const identity = await admin.duskIdentity.create({ data: {} });
    const otherIdentity = await admin.duskIdentity.create({ data: {} });
    identityId = identity.id;
    otherIdentityId = otherIdentity.id;
    serial = 0;
  });

  afterEach(() => vi.unstubAllEnvs());

  it("claims one matching ledger source under concurrent open retries and replay", async () => {
    const presentId = await seedPresent({ amount: 7 });
    const input = {
      guildId: GUILD,
      identityId,
      presentId,
      amount: 7,
    };
    const results = await Promise.all([
      credit(input),
      credit(input),
    ]);
    const replay = await credit(input);
    const entries = await admin.duskLedgerEntry.findMany({
      where: { guildId: GUILD, sourceEventType: "discord-level-present", sourceEventId: presentId },
    });
    const wallet = await admin.duskWallet.findUnique({ where: { guildId_identityId: { guildId: GUILD, identityId } } });

    expect(results.map((result) => result.outcome)).toEqual(["applied", "applied"]);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(replay.duplicate).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ amount: 7, beneficiaryIdentityId: identityId, sourceEventType: "discord-level-present" });
    expect(wallet?.balance).toBe(7);
  });

  it("keeps identity and guild wallets isolated and does not require a Discord or Clash binding", async () => {
    await credit({ guildId: GUILD, identityId, presentId: await seedPresent({ guildId: GUILD, identityId, amount: 3 }), amount: 3 });
    await credit({ guildId: OTHER_GUILD, identityId, presentId: await seedPresent({ guildId: OTHER_GUILD, identityId, amount: 6 }), amount: 6 });
    await credit({ guildId: GUILD, identityId: otherIdentityId, presentId: await seedPresent({ guildId: GUILD, identityId: otherIdentityId, amount: 8 }), amount: 8 });

    expect(await admin.duskIdentityBinding.count()).toBe(0);
    await expect(admin.duskWallet.findUniqueOrThrow({ where: { guildId_identityId: { guildId: GUILD, identityId } } }))
      .resolves.toMatchObject({ balance: 3 });
    await expect(admin.duskWallet.findUniqueOrThrow({ where: { guildId_identityId: { guildId: OTHER_GUILD, identityId } } }))
      .resolves.toMatchObject({ balance: 6 });
    await expect(admin.duskWallet.findUniqueOrThrow({ where: { guildId_identityId: { guildId: GUILD, identityId: otherIdentityId } } }))
      .resolves.toMatchObject({ balance: 8 });
  });

  it("rolls back the wallet credit and source claim if the atomic present transition fails", async () => {
    const presentId = await seedPresent({ amount: 9 });
    await admin.$executeRawUnsafe(`DROP TRIGGER IF EXISTS fail_present_open ON "DuskLevelPresent"`);
    await admin.$executeRawUnsafe(`DROP FUNCTION IF EXISTS fail_present_open()`);
    try {
      await admin.$executeRawUnsafe(`CREATE FUNCTION fail_present_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated present state write failure'; END $$`);
      await admin.$executeRawUnsafe(`CREATE TRIGGER fail_present_open BEFORE UPDATE ON "DuskLevelPresent" FOR EACH ROW EXECUTE FUNCTION fail_present_open()`);
      await expect(credit({ presentId, amount: 9 })).rejects.toBeInstanceOf(DuskLedgerAmbiguousOutcomeError);
    } finally {
      await admin.$executeRawUnsafe(`DROP TRIGGER IF EXISTS fail_present_open ON "DuskLevelPresent"`);
      await admin.$executeRawUnsafe(`DROP FUNCTION IF EXISTS fail_present_open()`);
    }

    expect(await admin.duskLedgerEntry.count({ where: { sourceEventType: "discord-level-present", sourceEventId: presentId } })).toBe(0);
    expect(await admin.duskLedgerSourceEvent.count({ where: { sourceEventType: "discord-level-present", sourceEventId: presentId } })).toBe(0);
    expect(await admin.duskWallet.count({ where: { guildId: GUILD, identityId } })).toBe(0);
    expect(await admin.duskLevelPresent.findUniqueOrThrow({ where: { id: presentId } }))
      .toMatchObject({ state: "UNOPENED", ledgerEntryId: null, openedAt: null });
  });

  it("blocks an earning hold before ledger credit and preserves the unopened present", async () => {
    vi.stubEnv("GUILD_ID", GUILD);
    vi.stubEnv("DUSK_EARNING_RUNTIME_CONTROL_GUILDS", GUILD);
    const heldAt = "2027-01-05T12:00:00.000Z";
    await admin.botSetting.create({
      data: {
        key: `dusk_earning_runtime_control:${GUILD}`,
        value: JSON.stringify({
          version: 1,
          enabled: false,
          effectiveStartsAt: heldAt,
          updatedAt: heldAt,
          actor: "synthetic-test",
          reason: "synthetic earning hold",
          audit: [],
        }),
      },
    });
    const presentId = await seedPresent({ amount: 5 });

    await expect(credit({ presentId, amount: 5 })).rejects.toBeInstanceOf(DuskEarningControlClosedError);
    expect(await admin.duskLedgerEntry.count({ where: { sourceEventType: "discord-level-present", sourceEventId: presentId } })).toBe(0);
    expect(await admin.duskLevelPresent.findUniqueOrThrow({ where: { id: presentId } }))
      .toMatchObject({ state: "UNOPENED", ledgerEntryId: null, openedAt: null });
  });

  it("rejects a conflicting retry without changing the fixed reward", async () => {
    const presentId = await seedPresent({ amount: 2 });
    await credit({ presentId, amount: 2 });
    await expect(credit({ presentId, amount: 9 })).rejects.toBeInstanceOf(DuskLedgerValidationError);
    expect(await admin.duskWallet.findUniqueOrThrow({ where: { guildId_identityId: { guildId: GUILD, identityId } } }))
      .toMatchObject({ balance: 2 });
  });

  it("leaves the ordinary 30-Duskit cap independent of present settlement", async () => {
    const discordUserId = "200000000000000001";
    await admin.duskIdentityBinding.create({ data: { discordUserId, identityId } });
    await credit({ presentId: await seedPresent({ amount: 10 }), amount: 10 });
    await ledger.recordCappedEarning({
      guildId: GUILD,
      discordUserId,
      amount: 30,
      sourceEventType: "ordinary-test",
      sourceEventId: "ordinary-at-cap",
      idempotencyKey: "regular:ordinary-at-cap",
      reason: "synthetic ordinary capped earning",
    }, { bucketPrefix: "regular:", limit: 30 });

    await expect(ledger.recordCappedEarning({
      guildId: GUILD,
      discordUserId,
      amount: 1,
      sourceEventType: "ordinary-test",
      sourceEventId: "ordinary-over-cap",
      idempotencyKey: "regular:ordinary-over-cap",
      reason: "synthetic ordinary capped earning",
    }, { bucketPrefix: "regular:", limit: 30 })).rejects.toBeInstanceOf(DuskEarningCapReachedError);
    expect(await admin.duskWallet.findUniqueOrThrow({ where: { guildId_identityId: { guildId: GUILD, identityId } } }))
      .toMatchObject({ balance: 40 });
  });

  it("commits the milestone, one fixed gift, and weekly bucket increment at the crossing transaction", async () => {
    const reachedAt = new Date("2027-01-05T12:00:00.000Z");
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId, enrolledAt: new Date("2027-01-01T00:00:00.000Z") } });
    const result = await admin.$transaction(async (tx) => issueDiscordLevelPresentAtCrossing(tx, {
      milestone: { guildId: GUILD, identityId, level: 1, crossingXp: 10n, reachedAt, curveVersion: "discord-level-v1" },
      settings: { guildId: GUILD, revision: 4, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
    }));

    expect(result.outcome).toBe("PRESENT_ISSUED");
    expect(result.present).toMatchObject({ guildId: GUILD, identityId, level: 1, state: "UNOPENED" });
    expect(result.present?.rewardAmount).toBeGreaterThanOrEqual(1);
    expect(result.present?.rewardAmount).toBeLessThanOrEqual(10);
    expect(await admin.duskLevelPresentWeek.findUniqueOrThrow({
      where: { guildId_identityId_weekStart: { guildId: GUILD, identityId, weekStart: new Date("2027-01-04T00:00:00.000Z") } },
    })).toMatchObject({ issuedCount: 1 });
    expect(await admin.discordLevelMilestone.findUniqueOrThrow({
      where: { guildId_identityId_level: { guildId: GUILD, identityId, level: 1 } },
    })).toMatchObject({
      presentOutcome: "PRESENT_ISSUED",
      presentCapSnapshot: 3,
      presentWeekStart: new Date("2027-01-04T00:00:00.000Z"),
      presentPolicyVersion: "discord-level-present-v1:r4:l1:p1:c3",
    });
    const replay = await admin.$transaction(async (tx) => issueDiscordLevelPresentAtCrossing(tx, {
      milestone: { guildId: GUILD, identityId, level: 1, crossingXp: 10n, reachedAt, curveVersion: "discord-level-v1" },
      settings: { guildId: GUILD, revision: 4, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
    }));
    expect(replay.duplicate).toBe(true);
    expect(replay.present?.id).toBe(result.present?.id);
    expect(await admin.duskLevelPresentWeek.findUniqueOrThrow({
      where: { guildId_identityId_weekStart: { guildId: GUILD, identityId, weekStart: new Date("2027-01-04T00:00:00.000Z") } },
    })).toMatchObject({ issuedCount: 1 });
    const opened = await new DuskPresentService().openPresent({
      presentId: result.present!.id,
      guildId: GUILD,
      identityId,
      earningHeld: false,
      ledgerSourceEventType: "discord-level-present",
      idempotencyKey: `discord-level-present:${result.present!.id}`,
    });
    expect(opened.status).toBe("opened");
    const entry = await admin.duskLedgerEntry.findFirstOrThrow({ where: { sourceEventType: "discord-level-present", sourceEventId: result.present!.id } });
    expect(entry.amount).toBe(result.present?.rewardAmount);
    expect(await admin.duskLevelPresent.findUniqueOrThrow({ where: { id: result.present!.id } }))
      .toMatchObject({ state: "OPENED", ledgerEntryId: entry.id });
  });

  it("atomically caps the fourth same-week crossing and never rerolls or backfills", async () => {
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId, enrolledAt: new Date("2027-01-01T00:00:00.000Z") } });
    const crossed = await Promise.all([1, 2, 3, 4].map((level) => admin.$transaction(async (tx) =>
      issueDiscordLevelPresentAtCrossing(tx, {
        milestone: {
          guildId: GUILD,
          identityId,
          level,
          crossingXp: BigInt(level * 10),
          reachedAt: new Date("2027-01-05T12:00:00.000Z"),
          curveVersion: "discord-level-v1",
        },
        settings: { guildId: GUILD, revision: 5, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
      }), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })));
    expect(crossed.filter((result) => result.outcome === "PRESENT_ISSUED")).toHaveLength(3);
    expect(crossed.filter((result) => result.outcome === "WEEKLY_ISSUANCE_CAP")).toHaveLength(1);
    expect(await admin.duskLevelPresent.count({ where: { guildId: GUILD, identityId } })).toBe(3);
    expect(await admin.duskLevelPresentWeek.findUniqueOrThrow({
      where: { guildId_identityId_weekStart: { guildId: GUILD, identityId, weekStart: new Date("2027-01-04T00:00:00.000Z") } },
    })).toMatchObject({ issuedCount: 3 });
    const issued = crossed.filter((result) => result.present !== null);
    expect(issued.every((result) => result.present?.rewardAmount && result.present.rewardAmount >= 1 && result.present.rewardAmount <= 10)).toBe(true);
    expect(new Set(issued.map((result) => result.present?.id)).size).toBe(3);
  });

  it("rolls back milestone, fixed gift, and bucket when crossing transaction fails", async () => {
    const reachedAt = new Date("2027-01-05T12:00:00.000Z");
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId, enrolledAt: new Date("2027-01-01T00:00:00.000Z") } });
    await expect(admin.$transaction(async (tx) => {
      const issued = await issueDiscordLevelPresentAtCrossing(tx, {
        milestone: { guildId: GUILD, identityId, level: 1, crossingXp: 10n, reachedAt, curveVersion: "discord-level-v1" },
        settings: { guildId: GUILD, revision: 4, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
      });
      expect(issued.outcome).toBe("PRESENT_ISSUED");
      throw new Error("simulated XP transaction rollback");
    })).rejects.toThrow("simulated XP transaction rollback");
    expect(await admin.discordLevelMilestone.count({ where: { guildId: GUILD, identityId, level: 1 } })).toBe(0);
    expect(await admin.duskLevelPresent.count({ where: { guildId: GUILD, identityId, level: 1 } })).toBe(0);
    expect(await admin.duskLevelPresentWeek.count({ where: { guildId: GUILD, identityId } })).toBe(0);
  });

  it("keeps pre-enrollment crossings terminal and does not backfill after later enrollment", async () => {
    const milestone = {
      guildId: GUILD,
      identityId,
      level: 1,
      crossingXp: 10n,
      reachedAt: new Date("2027-01-05T12:00:00.000Z"),
      curveVersion: "discord-level-v1" as const,
    };
    const settings = { guildId: GUILD, revision: 6, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 };
    const first = await admin.$transaction(async (tx) => issueDiscordLevelPresentAtCrossing(tx, { milestone, settings }));
    expect(first.outcome).toBe("MEMBER_NOT_ENROLLED");
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId, enrolledAt: new Date("2027-01-06T00:00:00.000Z") } });
    const retry = await admin.$transaction(async (tx) => issueDiscordLevelPresentAtCrossing(tx, { milestone, settings }));
    expect(retry).toMatchObject({ duplicate: true, outcome: "MEMBER_NOT_ENROLLED", present: null });
    expect(await admin.duskLevelPresent.count({ where: { guildId: GUILD, identityId } })).toBe(0);
  });

  it("records an earning hold at the crossing as terminal and issues no present", async () => {
    vi.stubEnv("GUILD_ID", GUILD);
    vi.stubEnv("DUSK_EARNING_RUNTIME_CONTROL_GUILDS", GUILD);
    const heldAt = "2027-01-05T12:00:00.000Z";
    await admin.botSetting.create({
      data: {
        key: `dusk_earning_runtime_control:${GUILD}`,
        value: JSON.stringify({ version: 1, enabled: false, effectiveStartsAt: heldAt, updatedAt: heldAt, actor: "synthetic-test", reason: "synthetic earning hold", audit: [] }),
      },
    });
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId, enrolledAt: new Date("2027-01-01T00:00:00.000Z") } });
    const result = await admin.$transaction(async (tx) => issueDiscordLevelPresentAtCrossing(tx, {
      milestone: { guildId: GUILD, identityId, level: 1, crossingXp: 10n, reachedAt: new Date(heldAt), curveVersion: "discord-level-v1" },
      settings: { guildId: GUILD, revision: 7, levelingEnabled: true, presentsEnabled: true, weeklyPresentIssuanceCap: 3 },
    }));
    expect(result.outcome).toBe("EARNING_HELD");
    expect(result.snapshot?.earningHeld).toBe(true);
    expect(result.present).toBeNull();
  });
});

afterAll(async () => {
  await admin.$disconnect();
});
