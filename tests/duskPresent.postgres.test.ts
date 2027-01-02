import { Prisma, PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import {
  DuskLedgerAmbiguousOutcomeError,
  DuskEarningCapReachedError,
  DuskLedgerValidationError,
  DuskLedgerService,
} from "../src/services/DuskLedgerService";
import { DuskEarningControlClosedError } from "../src/services/DuskEarningRuntimeControl";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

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
  onApply?: Parameters<typeof ledger.recordDiscordLevelPresent>[0]["onApply"];
}) {
  const presentId = input.presentId;
  return ledger.recordDiscordLevelPresent({
    guildId: input.guildId ?? GUILD,
    identityId: input.identityId ?? identityId,
    presentId,
    amount: input.amount ?? 4,
    idempotencyKey: `discord-level-present:${presentId}`,
    onApply: input.onApply ?? (async (tx, entry) => {
      const opened = await tx.duskLevelPresent.updateMany({
        where: { id: presentId, state: "UNOPENED", ledgerEntryId: null },
        data: { state: "OPENED", openedAt: new Date(), ledgerEntryId: entry.id },
      });
      if (opened.count !== 1) throw new Error("present update did not claim one unopened gift");
    }),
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
    let applied = 0;
    const input = {
      guildId: GUILD,
      identityId,
      presentId,
      amount: 7,
    };
    /** Count successful new claims and transition only the matching unopened inventory row. */
    const open = async (tx: Prisma.TransactionClient, entry: { id: string }) => {
      applied += 1;
      const opened = await tx.duskLevelPresent.updateMany({
        where: { id: presentId, state: "UNOPENED", ledgerEntryId: null },
        data: { state: "OPENED", openedAt: new Date(), ledgerEntryId: entry.id },
      });
      if (opened.count !== 1) throw new Error("present update did not claim one unopened gift");
    };
    const results = await Promise.all([
      credit({ ...input, onApply: open }),
      credit({ ...input, onApply: open }),
    ]);
    const replay = await credit({ ...input, onApply: open });
    const entries = await admin.duskLedgerEntry.findMany({
      where: { guildId: GUILD, sourceEventType: "discord-level-present", sourceEventId: presentId },
    });
    const wallet = await admin.duskWallet.findUnique({ where: { guildId_identityId: { guildId: GUILD, identityId } } });

    expect(results.map((result) => result.outcome)).toEqual(["applied", "applied"]);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(replay.duplicate).toBe(true);
    expect(applied).toBe(1);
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
    await expect(credit({
      presentId,
      amount: 9,
      onApply: async () => { throw new Error("simulated present state write failure"); },
    })).rejects.toBeInstanceOf(DuskLedgerAmbiguousOutcomeError);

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
});

afterAll(async () => {
  await admin.$disconnect();
});
