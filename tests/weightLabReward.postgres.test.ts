import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { DuskLedgerService, type DuskEarningTransactionHook, type DuskLedgerService as DuskLedgerServiceType } from "../src/services/DuskLedgerService";
import { duskEarningBucketPrefix, duskEarningWeekStart, DUSK_EARNING_POLICY } from "../src/services/DuskEarningPolicy";
import { ensureDuskEarningPolicy } from "../src/services/DuskEarningService";
import { WeightLabRewardService, signWeightLabAssociation, signWeightLabReceipt, type WeightLabEvidenceAdmissionPort } from "../src/services/WeightLabRewardService";
import { createWeightLabLinkCommand } from "../src/commands/WeightLabLink";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";

const databaseUrl = process.env.WEIGHT_LAB_REWARD_PG_TEST_URL;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, "weight_lab_reward_test");
  process.env.DATABASE_URL = databaseUrl;
}
vi.mock("../src/helper/dozzleLogger", () => ({
  dozzleLog: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "WeightLabRewardObservation", "WeightLabRewardLink", "WeightLabRewardNonce", "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent", "DuskLedgerEntry", "DuskWallet", "DuskIdentityBinding", "DuskIdentityErasure",
  "PlayerLinkOwnershipEvent", "PlayerLinkOwnershipEpoch", "PlayerLink", "DuskIdentity", "DuskRewardPolicyVersion",
];
const GUILD = "weight-lab-test-guild";
const OWNER = "800000000000000001";
const KEY = "weight-lab-internal-test-secret-which-is-long-enough";
const REF_KEY = "weight-lab-player-ref-test-key-which-is-long-enough";
const ALPHABET = "0289PYLQGRJCUV";
let sequence = 100;
function nextTag() {
  let value = ++sequence;
  let body = "";
  for (let i = 0; i < 5; i += 1, value = Math.floor(value / ALPHABET.length)) body += ALPHABET[value % ALPHABET.length];
  return `#${body}`;
}
const now = () => new Date();

const env = {
  DUSK_WEIGHT_LAB_REWARD_ENABLED: "true",
  DUSK_WEIGHT_LAB_REWARD_GUILD_ID: GUILD,
  GUILD_ID: GUILD,
  DUSK_EARNING_GUILDS: `${GUILD}=2026-01-01T00:00:00Z`,
  DUSK_WEIGHT_LAB_INTERNAL_SECRET: KEY,
  DUSK_WEIGHT_LAB_PLAYER_REF_SECRET: REF_KEY,
} as NodeJS.ProcessEnv;

function service(options: { at?: Date; identityId?: string; admission?: WeightLabEvidenceAdmissionPort | null; ledger?: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> } = {}) {
  return new WeightLabRewardService({
    env,
    runtimeAllowed: () => true,
    ...(options.ledger ? { ledger: options.ledger } : {}),
    admission: options.admission === null ? undefined : options.admission ?? {
      admitForReward: async ({ receiptId, evidenceId, idempotencyKey }) => ({
        outcome: "ADMITTED", claimId: `claim-${receiptId}`, receiptId, evidenceId, idempotencyKey,
      }),
    },
    ...(options.at ? { now: () => options.at! } : {}),
    ...(options.identityId ? { resolveOwner: async () => ({ status: "KNOWN" as const, identityId: options.identityId! }) } : {}),
  });
}

async function verifiedPlayer(playerTag: string) {
  const t = new Date(Date.now() - 3_600_000);
  const identityId = await new DuskLedgerService().ensureIdentity(OWNER);
  await prisma.playerLink.create({
    data: {
      playerTag,
      discordUserId: OWNER,
      verificationStatus: "VERIFIED",
      verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: t,
      verifiedByDiscordUserId: OWNER,
    },
  });
  await prisma.playerLinkOwnershipEvent.create({
    data: { playerTag, kind: "BASELINE", ownerIdentityId: identityId, ownerProven: true, recordedAt: t },
  });
  return t;
}

async function setupOwnershipHistory() {
  const [row] = await prisma.$queryRaw<Array<{ relationOid: bigint; databaseOid: bigint }>>`
    SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint AS "relationOid",
      (SELECT oid::bigint FROM pg_database WHERE datname = current_database()) AS "databaseOid"`;
  await prisma.playerLinkOwnershipEpoch.create({
    data: { historyRelationOid: row!.relationOid, databaseOid: row!.databaseOid, validFrom: new Date(Date.now() - 86_400_000) },
  });
}

async function submit(input: { playerTag: string; weight: number; capture?: Date; receiptId?: string; nonce?: string; at?: Date; identityId?: string; correctionOfReceiptId?: string; admission?: WeightLabEvidenceAdmissionPort | null; ledger?: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> }) {
  const at = input.at ?? now();
  const activeService = service({ at, ...(input.identityId ? { identityId: input.identityId } : {}), ...(input.admission !== undefined ? { admission: input.admission } : {}), ...(input.ledger ? { ledger: input.ledger } : {}) });
  const nonce = input.nonce ?? (await activeService.issueNonce(OWNER)).nonce;
  const signedAt = at.toISOString();
  const receipt = {
    receiptId: input.receiptId ?? `receipt-${++sequence}`,
    evidenceId: `evidence-${sequence}`,
    nonce,
    playerTag: input.playerTag,
    capturedAt: (input.capture ?? new Date(Date.now() - 5_000)).toISOString(),
    submittedAt: at.toISOString(),
    staffAcceptedAt: at.toISOString(),
    measuredWeight: input.weight,
    evidenceDigest: `${String(sequence).padStart(64, "0")}`,
    researchConsent: true,
    rewardLinkConsent: true,
    evidenceStatus: "STAFF_ACCEPTED" as const,
    correctionOfReceiptId: input.correctionOfReceiptId ?? null,
  };
  return activeService.acceptStaffAcceptedReceipt({ receipt, signedAt, signature: signWeightLabReceipt(KEY, signedAt, receipt) });
}

describe.skipIf(!databaseUrl)("Weight Lab reward path on disposable PostgreSQL", () => {
  beforeEach(async () => {
    await resetDisposableDatabase(prisma, databaseUrl!, TABLES, "weight_lab_reward_test");
    await setupOwnershipHistory();
    await ensureDuskEarningPolicy();
    sequence = 100;
  });
  afterAll(async () => { await prisma.$disconnect(); await admin.$disconnect(); });

  it("grants a baseline once and rejects unchanged or same-week changed measurements", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const base = Date.now() - 5 * 60_000;
    expect((await submit({ playerTag, weight: 9000, capture: new Date(base) })).outcome).toBe("GRANTED");
    expect((await submit({ playerTag, weight: 9000, capture: new Date(base + 60_000) })).outcome).toBe("NOT_REWARDED");
    expect((await submit({ playerTag, weight: 9100, capture: new Date(base + 120_000) })).outcome).toBe("NOT_REWARDED");
    expect((await admin.duskLedgerEntry.findMany()).map((entry) => entry.amount)).toEqual([1]);
  });

  it("rewards a later genuine delta in the next Monday UTC week", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const identityId = await new DuskLedgerService().ensureIdentity(OWNER);
    const firstAt = new Date("2026-12-28T12:00:00.000Z");
    const nextWeekAt = new Date("2027-01-05T12:00:00.000Z");
    expect((await submit({ playerTag, weight: 9000, capture: new Date(firstAt.getTime() - 5 * 60_000), at: firstAt, identityId })).outcome).toBe("GRANTED");
    expect((await submit({ playerTag, weight: 9100, capture: new Date(nextWeekAt.getTime() - 5 * 60_000), at: nextWeekAt, identityId })).outcome).toBe("GRANTED");
    expect(await admin.duskLedgerEntry.count()).toBe(2);
  });

  it("returns the same result on a receipt replay without consuming a second reward", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const receiptId = "receipt-replay-1";
    const nonce = (await service().issueNonce(OWNER)).nonce;
    const capture = new Date(Date.now() - 5_000);
    const first = await submit({ playerTag, weight: 8000, receiptId, nonce, capture });
    const replay = await submit({ playerTag, weight: 8000, receiptId, nonce, capture });
    expect(first.outcome).toBe("GRANTED");
    expect(replay.outcome).toBe("DUPLICATE");
    expect(await admin.duskLedgerEntry.count()).toBe(1);
  });

  it("consumes the Discord nonce at receipt association, before delayed staff acceptance", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const active = service();
    const nonce = (await active.issueNonce(OWNER)).nonce;
    const at = now();
    const signedAt = at.toISOString();
    const association = {
      receiptId: "receipt-associated-1", nonce, playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(),
      researchConsent: true, rewardLinkConsent: true,
    };
    expect(await active.associateReceipt({ association, signedAt, signature: signWeightLabAssociation(KEY, signedAt, association) })).toBe("ASSOCIATED");
    expect(await active.associateReceipt({ association, signedAt, signature: signWeightLabAssociation(KEY, signedAt, association) })).toBe("DUPLICATE");
    const receipt = {
      receiptId: association.receiptId, evidenceId: "evidence-associated-1", playerTag, capturedAt: association.capturedAt, submittedAt: at.toISOString(),
      staffAcceptedAt: at.toISOString(), measuredWeight: 8000, evidenceDigest: "b".repeat(64),
      researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    expect((await active.acceptStaffAcceptedReceipt({ receipt, signedAt, signature: signWeightLabReceipt(KEY, signedAt, receipt) })).outcome).toBe("GRANTED");
    expect(await admin.weightLabRewardNonce.count({ where: { consumedAt: { not: null } } })).toBe(1);
  });

  it("refuses a stale observation and never rewards a replayed evidence digest", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const base = Date.now() - 10 * 60_000;
    expect((await submit({ playerTag, weight: 8000, capture: new Date(base) })).outcome).toBe("GRANTED");
    const duplicateNonce = (await service().issueNonce(OWNER)).nonce;
    const originalDigest = `${String(sequence).padStart(64, "0")}`;
    const duplicate = await service();
    const signedAt = now().toISOString();
    const replayedEvidence = {
      receiptId: "receipt-evidence-replay", evidenceId: "evidence-replay-1", nonce: duplicateNonce, playerTag,
      capturedAt: new Date(base + 60_000).toISOString(), submittedAt: signedAt, staffAcceptedAt: signedAt,
      measuredWeight: 8100, evidenceDigest: originalDigest, researchConsent: true, rewardLinkConsent: true,
      evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    expect((await duplicate.acceptStaffAcceptedReceipt({ receipt: replayedEvidence, signedAt, signature: signWeightLabReceipt(KEY, signedAt, replayedEvidence) })).outcome).toBe("DUPLICATE");
    expect((await submit({ playerTag, weight: 8200, capture: new Date(base - 60_000) })).outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(1);
  });

  it("never rewards a reviewer correction", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    expect((await submit({ playerTag, weight: 8100, correctionOfReceiptId: "receipt-prior-0001" })).outcome).toBe("NOT_REWARDED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("fails closed when deletion or evidence lifecycle denies the atomic admission claim", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const refusedAdmission: WeightLabEvidenceAdmissionPort = {
      admitForReward: async () => "REFUSED",
    };
    expect((await submit({ playerTag, weight: 8000, receiptId: "receipt-deleted-before-admission", admission: refusedAdmission })).outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
    expect(await admin.weightLabRewardObservation.count()).toBe(0);
  });

  it("refuses an admission attestation bound to another receipt, evidence, or ledger key", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const mismatchedAdmission: WeightLabEvidenceAdmissionPort = {
      admitForReward: async ({ receiptId, evidenceId, idempotencyKey }) => ({
        outcome: "ADMITTED", claimId: `claim-${receiptId}`, receiptId, evidenceId: `${evidenceId}-other`, idempotencyKey,
      }),
    };
    expect((await submit({ playerTag, weight: 8000, admission: mismatchedAdmission })).outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses to credit a wallet whose global identity differs from the verified owner", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const realLedger = new DuskLedgerService();
    const mismatchedLedger: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> = {
      ensureIdentity: realLedger.ensureIdentity.bind(realLedger),
      recordCappedEarning: (input, cap, hook) => realLedger.recordCappedEarning(input, cap, {
        beforeApply: async (tx, wallet) => hook?.beforeApply?.(tx, { ...wallet, identityId: "10000000-0000-4000-a000-000000000000" }),
        ...(hook?.afterApply ? { afterApply: hook.afterApply } : {}),
      } satisfies DuskEarningTransactionHook),
    };
    expect((await submit({ playerTag, weight: 8000, ledger: mismatchedLedger })).outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("keeps the bot disabled until an authenticated lifecycle admission adapter is wired", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = now();
    const nonce = (await service().issueNonce(OWNER)).nonce;
    const active = service({ at, admission: null });
    const receipt = {
      receiptId: "receipt-no-adapter", evidenceId: "evidence-no-adapter", nonce, playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8000, evidenceDigest: "c".repeat(64), researchConsent: true, rewardLinkConsent: true,
      evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    expect((await active.acceptStaffAcceptedReceipt({ receipt, signedAt: at.toISOString(), signature: signWeightLabReceipt(KEY, at.toISOString(), receipt) })).outcome).toBe("DISABLED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses a signed tag whose verified owner does not match the nonce identity", async () => {
    const playerTag = nextTag();
    const otherUser = "800000000000000002";
    const t = new Date(Date.now() - 3_600_000);
    const otherIdentity = await new DuskLedgerService().ensureIdentity(otherUser);
    await prisma.playerLink.create({ data: {
      playerTag, discordUserId: otherUser, verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: t, verifiedByDiscordUserId: otherUser,
    } });
    await prisma.playerLinkOwnershipEvent.create({ data: { playerTag, kind: "BASELINE", ownerIdentityId: otherIdentity, ownerProven: true, recordedAt: t } });
    const result = await submit({ playerTag, weight: 7800 });
    expect(result.outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses attribution when verified ownership changes after capture", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const nonce = (await service().issueNonce(OWNER)).nonce;
    const newOwner = "800000000000000003";
    const newIdentity = await new DuskLedgerService().ensureIdentity(newOwner);
    const changedAt = new Date(Date.now() - 30_000);
    await prisma.playerLink.update({ where: { playerTag }, data: {
      discordUserId: newOwner, verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: changedAt, verifiedByDiscordUserId: newOwner,
    } });
    await prisma.playerLinkOwnershipEvent.create({ data: {
      playerTag, kind: "SET", ownerIdentityId: newIdentity, ownerProven: true, recordedAt: changedAt,
    } });
    const result = await submit({ playerTag, weight: 7800, nonce, capture: new Date(changedAt.getTime() - 60_000) });
    expect(result.outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses a replay after explicit reward-link consent revocation", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const receiptId = "receipt-revoked-1";
    const nonce = (await service().issueNonce(OWNER)).nonce;
    expect((await submit({ playerTag, weight: 7900, receiptId, nonce })).outcome).toBe("GRANTED");
    expect(await service().revokeConsent(receiptId, OWNER)).toBe(true);
    expect((await submit({ playerTag, weight: 7900, receiptId, nonce })).outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(1);
  });

  it("preserves the existing routine earning cap", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const capture = new Date(Date.now() - 5_000);
    const bucketPrefix = duskEarningBucketPrefix("routine", duskEarningWeekStart(capture));
    const ledger = new DuskLedgerService();
    for (let index = 0; index < DUSK_EARNING_POLICY.definition.weeklyCaps.routine; index += 1) {
      const id = `routine-cap-${index}`;
      await ledger.recordCappedEarning({
        guildId: GUILD, discordUserId: OWNER, amount: 1, sourceEventType: "test-weight-lab-cap",
        sourceEventId: id, idempotencyKey: `${bucketPrefix}${id}`, reason: "synthetic cap fixture",
      }, { bucketPrefix, limit: DUSK_EARNING_POLICY.definition.weeklyCaps.routine });
    }
    expect((await submit({ playerTag, weight: 7800, capture })).outcome).toBe("NOT_REWARDED");
    expect(await admin.duskLedgerEntry.count()).toBe(DUSK_EARNING_POLICY.definition.weeklyCaps.routine);
  });

  it("allows five distinct linked players and atomically refuses the sixth for one identity-week", async () => {
    const tags = Array.from({ length: 6 }, nextTag);
    for (const playerTag of tags) await verifiedPlayer(playerTag);
    const results = await Promise.all(tags.map((playerTag) => submit({ playerTag, weight: 7000 })));
    expect(results.filter((result) => result.outcome === "GRANTED")).toHaveLength(5);
    expect(results.filter((result) => result.outcome === "NOT_REWARDED")).toHaveLength(1);
    expect(await admin.duskLedgerEntry.count()).toBe(5);
    expect(await admin.weightLabRewardObservation.count({ where: { rewarded: true } })).toBe(5);
  });

  it("refuses a caller-supplied unverified player, an unauthenticated receipt and disabled gates", async () => {
    const playerTag = nextTag();
    const challenge = await service().issueNonce(OWNER);
    const signedAt = now().toISOString();
    const receipt = {
      receiptId: "bad-receipt", evidenceId: "bad-evidence-1", nonce: challenge.nonce, playerTag, capturedAt: signedAt, submittedAt: signedAt,
      staffAcceptedAt: signedAt, measuredWeight: 7000, evidenceDigest: "a".repeat(64), researchConsent: true,
      rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    await expect(service().acceptStaffAcceptedReceipt({ receipt, signedAt, signature: "0".repeat(64) })).resolves.toMatchObject({ outcome: "REFUSED" });
    const disabled = new WeightLabRewardService({ env: { ...env, DUSK_WEIGHT_LAB_REWARD_ENABLED: "false" }, runtimeAllowed: () => true });
    await expect(disabled.acceptStaffAcceptedReceipt({ receipt, signedAt, signature: signWeightLabReceipt(KEY, signedAt, receipt) })).resolves.toMatchObject({ outcome: "DISABLED" });
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("issues the single-use code through the actual Discord command with a private reply", async () => {
    const variables = ["DUSK_WEIGHT_LAB_REWARD_ENABLED", "DUSK_WEIGHT_LAB_REWARD_GUILD_ID", "DUSK_WEIGHT_LAB_INTERNAL_SECRET", "DUSK_WEIGHT_LAB_PLAYER_REF_SECRET", "DUSK_EARNING_GUILDS", "GUILD_ID", "POLLING_MODE", "POLLING_ENV"] as const;
    const previous = new Map(variables.map((key) => [key, process.env[key]]));
    Object.assign(process.env, { ...env, POLLING_MODE: "active", POLLING_ENV: "prod" });
    const replies: Array<{ content: string; ephemeral: boolean }> = [];
    const command = createWeightLabLinkCommand(service());
    try {
      await command.run({} as never, {
        guildId: GUILD,
        user: { id: OWNER },
        reply: async (payload: { content: string; ephemeral: boolean }) => { replies.push(payload); return {} as never; },
      } as never, {} as never);
    } finally {
      for (const key of variables) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    expect(replies).toHaveLength(1);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replies[0]?.content).toContain("One-time private link code");
    expect(await admin.weightLabRewardNonce.count()).toBe(1);
  });
});
