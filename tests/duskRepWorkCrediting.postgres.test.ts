import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { duskLedgerService, DuskLedgerEventAlreadyClaimedError } from "../src/services/DuskLedgerService";
import { repWorkActivityService } from "../src/services/RepWorkActivityService";
import {
  applyVerifiedRepWorkCorrection,
  creditVerifiedRepWork,
  DUSK_REP_WORK_CREDITING_POLICY_ENV,
  DUSK_REP_WORK_CREDITING_POLICY_KIND,
  type DuskRepWorkCreditingRun,
} from "../src/services/DuskRepWorkCreditingService";
import { repWorkCreditIdempotencyKey } from "../src/services/DuskRewardReconciliationPreview";

/** Real PostgreSQL scenarios for M2a Part 3. All amounts and policy names are synthetic. */
const databaseUrl = process.env.DUSK_REP_WORK_CREDITING_PG_TEST_URL;
const BASE = "dusk_rep_work_crediting_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "RepWorkActivityEvent",
  "DuskLedgerReversalResolution",
  "DuskLedgerReversalRequest",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskIdentityErasure",
  "DuskIdentity",
  "DuskRewardPolicyVersion",
];

const GUILD_A = "crediting-guild-a";
const GUILD_B = "crediting-guild-b";
const USER_1 = "100000000000000001";
const USER_2 = "100000000000000002";
const REVIEWER = "100000000000000009";
const POLICY = "synthetic-rep-mail-v1";
const AMOUNT = 3;
const ACTIVE_PROD = { POLLING_MODE: "active", NODE_ENV: "production", [DUSK_REP_WORK_CREDITING_POLICY_ENV]: POLICY } as NodeJS.ProcessEnv;
const scope = (guildId: string) => ({
  guildId,
  from: new Date("2026-12-07T00:00:00.000Z"),
  to: new Date("2026-12-14T00:00:00.000Z"),
  snapshotAt: new Date("2026-12-14T00:00:00.000Z"),
});

async function seedPolicy(overrides: { policyKey?: string; definition?: unknown; version?: string } = {}) {
  await admin.duskRewardPolicyVersion.create({
    data: {
      version: overrides.version ?? POLICY,
      policyKey: overrides.policyKey ?? DUSK_REP_WORK_CREDITING_POLICY_KIND,
      definition: (overrides.definition ?? {
        schemaVersion: 1,
        activityType: "MAIL_SENT",
        source: "fwa_match_mail_send",
        duskitsPerEvent: AMOUNT,
      }) as object,
    },
  });
}

/** Records a mail exactly as the /fwa mail writer does, so duplicate delivery uses the real dedupe key. */
function sendMail(guildId: string, discordUserId: string, mailMessageId: string, clanTag = "#CLAN1") {
  return repWorkActivityService.recordMailSent({
    guildId,
    discordUserId,
    clanTag,
    sourceMessageId: mailMessageId,
    warId: "5001",
    warStartTime: new Date("2026-12-08T10:00:00.000Z"),
    opponentTag: "#OPP1",
    eventAt: new Date("2026-12-09T10:00:00.000Z"),
    metadata: { source: "fwa_match_mail_send", mailChannelId: "mail-channel-1", mailMessageId },
  });
}

const eventIdFor = async (guildId: string, mailMessageId: string) =>
  (await admin.repWorkActivityEvent.findFirstOrThrow({ where: { guildId, sourceMessageId: mailMessageId } })).id;
const entries = (guildId: string) => admin.duskLedgerEntry.findMany({ where: { guildId }, orderBy: { createdAt: "asc" } });
const counts = (run: DuskRepWorkCreditingRun) => Object.fromEntries(Object.entries(run.counts).filter(([, value]) => value > 0));

describe.skipIf(!databaseUrl)("M2a Part 3 verified mail-sent crediting on PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await admin.$disconnect();
  });

  it("stays off, and writes nothing, unless an explicit valid policy is selected on the active production runtime", async () => {
    await sendMail(GUILD_A, USER_1, "200000000000000001");
    const withoutSelection = { POLLING_MODE: "active", NODE_ENV: "production" } as NodeJS.ProcessEnv;
    expect((await creditVerifiedRepWork(scope(GUILD_A), { env: withoutSelection })).reasonCode).toBe("POLICY_NOT_CONFIGURED");
    expect((await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD })).reasonCode).toBe("POLICY_NOT_FOUND");

    for (const bad of [
      { policyKey: "something-else" },
      { definition: { schemaVersion: 1, activityType: "MAIL_SENT", source: "fwa_match_mail_send", duskitsPerEvent: 0 } },
      { definition: { schemaVersion: 1, activityType: "MAIL_SENT", source: "fwa_match_mail_send", duskitsPerEvent: 1.5 } },
      { definition: { schemaVersion: 1, activityType: "BASES_CHECKED", source: "fwa_match_mail_send", duskitsPerEvent: 2 } },
      { definition: "not an object" },
    ]) {
      await admin.duskRewardPolicyVersion.deleteMany({});
      await seedPolicy(bad);
      expect((await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD })).reasonCode).toBe("POLICY_INVALID");
    }

    await admin.duskRewardPolicyVersion.deleteMany({});
    await seedPolicy();
    for (const env of [
      { ...ACTIVE_PROD, POLLING_MODE: "mirror" },
      { ...ACTIVE_PROD, NODE_ENV: "development" },
      { ...ACTIVE_PROD, NODE_ENV: undefined },
    ] as NodeJS.ProcessEnv[]) {
      expect((await creditVerifiedRepWork(scope(GUILD_A), { env })).status).toBe("NOT_ACTIVE_PRODUCTION_RUNTIME");
    }
    expect(await admin.duskLedgerEntry.count()).toBe(0);
    expect(await admin.duskWallet.count()).toBe(0);
    expect(await admin.duskIdentity.count()).toBe(0);
  });

  it("credits one verified mail once, and a duplicate delivery or repeat run cannot credit it again", async () => {
    await seedPolicy();
    await sendMail(GUILD_A, USER_1, "200000000000000001");
    await sendMail(GUILD_A, USER_1, "200000000000000001"); // duplicate delivery of the same event
    expect(await admin.repWorkActivityEvent.count()).toBe(1);
    const eventId = await eventIdFor(GUILD_A, "200000000000000001");

    const first = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(counts(first)).toEqual({ CREDITED: 1 });
    const second = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(counts(second)).toEqual({ ALREADY_CREDITED: 1 });

    const [entry, ...rest] = await entries(GUILD_A);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      amount: AMOUNT,
      transactionType: "EARNING",
      sourceEventType: "rep-work-activity",
      sourceEventId: eventId,
      idempotencyKey: repWorkCreditIdempotencyKey(eventId),
      policyVersion: POLICY,
    });
    expect(await admin.duskLedgerSourceEventClaim.count()).toBe(1);
    expect(await duskLedgerService.getBalance(GUILD_A, USER_1)).toBe(AMOUNT);
  });

  it("credits exactly once when many runs overlap, then settles to the same single credit per event", async () => {
    await seedPolicy();
    for (const id of ["200000000000000011", "200000000000000012", "200000000000000013"]) await sendMail(GUILD_A, USER_1, id);

    const runs = await Promise.all(Array.from({ length: 8 }, () => creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD })));
    let settled: DuskRepWorkCreditingRun | null = null;
    for (let attempt = 0; attempt < 5 && settled?.status !== "COMPLETED"; attempt += 1) {
      settled = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    }
    expect(settled?.status).toBe("COMPLETED");
    // Contention may stop a run as AMBIGUOUS, but never produces a second credit.
    const credited = [...runs, settled!].reduce((sum, run) => sum + run.counts.CREDITED, 0);
    expect(credited).toBe(3);
    const stored = await entries(GUILD_A);
    expect(stored).toHaveLength(3);
    expect(new Set(stored.map((entry) => entry.sourceEventId)).size).toBe(3);
    expect(await duskLedgerService.getBalance(GUILD_A, USER_1)).toBe(AMOUNT * 3);
    expect(await admin.duskLedgerSourceEventClaim.count()).toBe(3);
  });

  it("does not double-credit after a restart: a fresh process image resumes against the same database", async () => {
    await seedPolicy();
    await sendMail(GUILD_A, USER_1, "200000000000000021");
    expect(counts(await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD }))).toEqual({ CREDITED: 1 });

    await prisma.$disconnect();
    vi.resetModules();
    const restarted = await import("../src/services/DuskRepWorkCreditingService");
    const afterRestart = await restarted.creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(counts(afterRestart)).toEqual({ ALREADY_CREDITED: 1 });
    expect(await entries(GUILD_A)).toHaveLength(1);
    const freshLedger = (await import("../src/services/DuskLedgerService")).duskLedgerService;
    expect(await freshLedger.getBalance(GUILD_A, USER_1)).toBe(AMOUNT);
    await (await import("../src/prisma")).prisma.$disconnect();
  });

  it("earns nothing for missing, ambiguous, changed or unrecognized evidence", async () => {
    await seedPolicy();
    const base = {
      guildId: GUILD_A,
      discordUserId: USER_1,
      clanTag: "#CLAN1",
      warId: "5001",
      warStartTime: new Date("2026-12-08T10:00:00.000Z"),
      opponentTag: "#OPP1",
      eventAt: new Date("2026-12-09T10:00:00.000Z"),
    };
    const mailMeta = (mailMessageId: string | null, extra: object = {}) => ({
      source: "fwa_match_mail_send",
      mailChannelId: "mail-channel-1",
      ...(mailMessageId ? { mailMessageId } : {}),
      ...extra,
    });
    const row = (n: number, overrides: Record<string, unknown>) =>
      admin.repWorkActivityEvent.create({
        data: {
          ...base,
          activityType: "MAIL_SENT",
          sourceMessageId: `3000000000000000${n}`,
          dedupeKey: `synthetic-dedupe-${n}`,
          metadata: mailMeta(`3000000000000000${n}`),
          ...overrides,
        } as never,
      });
    await row(1, { metadata: mailMeta(null) });
    await row(2, { metadata: mailMeta("not-the-sent-message") });
    await row(3, { metadata: { source: "fwa_match_mail_send", mailMessageId: "30000000000000003" } });
    await row(4, { warId: null });
    await row(5, { metadata: mailMeta("300000000000000005", { clanKind: "CWL" }) });
    await row(6, { metadata: { source: "unrecognized_source", mailChannelId: "c", mailMessageId: "300000000000000006" } });
    await row(7, { activityType: "BASES_CHECKED", metadata: { source: "bases_checklist", viewType: "Bases" } });
    await row(8, { discordUserId: "not-a-discord-user" });
    const changed = await row(9, {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await admin.repWorkActivityEvent.update({ where: { id: changed.id }, data: { opponentTag: "#OPP2" } });

    const run = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(run.status).toBe("COMPLETED");
    expect(run.counts.CREDITED).toBe(0);
    expect(run.events).toHaveLength(9);
    expect(counts(run)).toEqual({
      SKIPPED_UNPROVEN_EVIDENCE: 7,
      SKIPPED_SOURCE_NOT_ENABLED: 1,
      SKIPPED_SOURCE_EVIDENCE_CHANGED: 1,
    });
    expect(await admin.duskLedgerEntry.count()).toBe(0);
    expect(await admin.duskWallet.count()).toBe(0);
  });

  it("keeps every credit in its own guild", async () => {
    await seedPolicy();
    await sendMail(GUILD_A, USER_1, "200000000000000031");
    await sendMail(GUILD_B, USER_1, "200000000000000032");

    expect(counts(await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD }))).toEqual({ CREDITED: 1 });
    expect(await duskLedgerService.getBalance(GUILD_A, USER_1)).toBe(AMOUNT);
    expect(await duskLedgerService.getBalance(GUILD_B, USER_1)).toBe(0);
    expect(await admin.duskWallet.count({ where: { guildId: GUILD_B } })).toBe(0);

    expect(counts(await creditVerifiedRepWork(scope(GUILD_B), { env: ACTIVE_PROD }))).toEqual({ CREDITED: 1 });
    const wallets = await admin.duskWallet.findMany({ orderBy: { guildId: "asc" } });
    expect(wallets.map((wallet) => [wallet.guildId, wallet.balance])).toEqual([[GUILD_A, AMOUNT], [GUILD_B, AMOUNT]]);
    expect(new Set(wallets.map((wallet) => wallet.walletId)).size).toBe(2);

    // Another guild cannot claim a source event that guild A already owns.
    const eventA = await eventIdFor(GUILD_A, "200000000000000031");
    await expect(
      duskLedgerService.recordEarning({
        guildId: GUILD_B,
        discordUserId: USER_1,
        amount: AMOUNT,
        sourceEventType: "rep-work-activity",
        sourceEventId: eventA,
        idempotencyKey: "rep-work-credit:cross-guild-attempt",
        reason: "Synthetic cross-guild attempt",
        policyVersion: POLICY,
      }),
    ).rejects.toBeInstanceOf(DuskLedgerEventAlreadyClaimedError);
    expect(await duskLedgerService.getBalance(GUILD_B, USER_1)).toBe(AMOUNT);
    expect(await entries(GUILD_B)).toHaveLength(1);
  });

  it("corrects a verified mistake with a compensating entry and never rewrites the original", async () => {
    await seedPolicy();
    await sendMail(GUILD_A, USER_1, "200000000000000041");
    await sendMail(GUILD_A, USER_2, "200000000000000042");
    await sendMail(GUILD_A, USER_2, "200000000000000043");
    await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    const eventId = await eventIdFor(GUILD_A, "200000000000000041");
    const [originalBefore] = await admin.duskLedgerEntry.findMany({ where: { sourceEventId: eventId } });
    const correction = {
      guildId: GUILD_A,
      sourceEventId: eventId,
      correctionId: "correction-0001",
      actorDiscordUserId: REVIEWER,
      reason: "Verified that the mail was not posted",
    };

    // A correction in another guild is refused and changes nothing.
    expect(await applyVerifiedRepWorkCorrection({ ...correction, guildId: GUILD_B }, { env: ACTIVE_PROD })).toMatchObject({ outcome: "NOT_CREDITED" });
    expect(await entries(GUILD_B)).toHaveLength(0);

    const applied = await applyVerifiedRepWorkCorrection(correction, { env: ACTIVE_PROD });
    expect(applied.outcome).toBe("CORRECTION_APPLIED");
    const afterCorrection = await admin.duskLedgerEntry.findMany({ where: { guildId: GUILD_A, walletId: originalBefore.walletId }, orderBy: { createdAt: "asc" } });
    expect(afterCorrection).toHaveLength(2);
    expect(afterCorrection[0]).toEqual(originalBefore);
    expect(afterCorrection[1]).toMatchObject({
      amount: -AMOUNT,
      transactionType: "REVERSAL",
      reversalOfId: originalBefore.id,
      sourceEventType: "rep-work-correction",
      sourceEventId: "correction-0001",
    });
    expect(await duskLedgerService.getBalance(GUILD_A, USER_1)).toBe(0);

    // Replays and later runs cannot apply it twice or credit the corrected event again.
    expect((await applyVerifiedRepWorkCorrection(correction, { env: ACTIVE_PROD })).outcome).toBe("CORRECTION_ALREADY_APPLIED");
    expect((await applyVerifiedRepWorkCorrection({ ...correction, correctionId: "correction-0002" }, { env: ACTIVE_PROD })).outcome).toBe("ALREADY_REVERSED");
    const rerun = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(rerun.counts.ALREADY_CREDITED_REVERSED).toBe(1);
    expect(rerun.counts.CREDITED).toBe(0);
    expect(await admin.duskLedgerEntry.count({ where: { walletId: originalBefore.walletId } })).toBe(2);

    // A bare source update is not a correction: it earns and reverses nothing.
    const otherId = await eventIdFor(GUILD_A, "200000000000000042");
    await admin.repWorkActivityEvent.update({ where: { id: otherId }, data: { opponentTag: "#OPP9" } });
    const afterUpdate = await creditVerifiedRepWork(scope(GUILD_A), { env: ACTIVE_PROD });
    expect(afterUpdate.events.find((event) => event.sourceEventId === otherId)?.outcome).toBe("SKIPPED_SOURCE_EVIDENCE_CHANGED");
    expect(await admin.duskLedgerEntry.count({ where: { transactionType: "REVERSAL" } })).toBe(1);

    // A wallet that cannot cover the reversal gets a pending review, not an overdraft or an edit.
    const thirdId = await eventIdFor(GUILD_A, "200000000000000043");
    await duskLedgerService.spend({
      guildId: GUILD_A,
      discordUserId: USER_2,
      amount: AMOUNT * 2 - 1,
      sourceEventType: "synthetic-spend",
      sourceEventId: "spend-0001",
      idempotencyKey: "spend-0001",
      reason: "Synthetic spend",
    });
    const before = await duskLedgerService.getBalance(GUILD_A, USER_2);
    const pending = await applyVerifiedRepWorkCorrection({ ...correction, sourceEventId: thirdId, correctionId: "correction-0003" }, { env: ACTIVE_PROD });
    expect(pending.outcome).toBe("CORRECTION_PENDING_REVIEW");
    expect(await duskLedgerService.getBalance(GUILD_A, USER_2)).toBe(before);
    expect(await admin.duskLedgerReversalRequest.count()).toBe(1);
    expect(await admin.duskLedgerEntry.count({ where: { transactionType: "REVERSAL" } })).toBe(1);
  });
});
