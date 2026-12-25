import { createHash, createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { DuskLedgerService, type DuskEarningTransactionHook, type DuskLedgerService as DuskLedgerServiceType } from "../src/services/DuskLedgerService";
import { duskEarningBucketPrefix, duskEarningWeekStart, DUSK_EARNING_POLICY } from "../src/services/DuskEarningPolicy";
import { ensureDuskEarningPolicy } from "../src/services/DuskEarningService";
import { WeightLabRewardService, signWeightLabAssociation, signWeightLabReceipt, type WeightLabEvidenceAdmissionPort, type WeightLabStaffAcceptedReceipt } from "../src/services/WeightLabRewardService";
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
  "BotSetting",
  "WeightLabRewardObservation", "WeightLabRewardLink", "WeightLabRewardNonce", "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent", "DuskLedgerEntry", "DuskWallet", "DuskIdentityBinding", "DuskIdentityErasure",
  "PlayerLinkOwnershipEvent", "PlayerLinkOwnershipEpoch", "PlayerLink", "DuskIdentity", "DuskRewardPolicyVersion",
];
const GUILD = "weight-lab-test-guild";
const OWNER = "800000000000000001";
const KEY = "weight-lab-internal-test-secret-which-is-long-enough";
const REF_KEY = "weight-lab-player-ref-test-key-which-is-long-enough";
const ADMISSION_KEY = "weight-lab-admission-test-key-which-is-long-enough";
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
  DUSK_WEIGHT_LAB_ADMISSION_SECRET: ADMISSION_KEY,
} as NodeJS.ProcessEnv;

function service(options: { at?: Date; identityId?: string; env?: NodeJS.ProcessEnv; admission?: WeightLabEvidenceAdmissionPort | null; ledger?: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> } = {}) {
  return new WeightLabRewardService({
    env: options.env ?? env,
    runtimeAllowed: () => true,
    ...(options.ledger ? { ledger: options.ledger } : {}),
    admission: options.admission === null ? undefined : options.admission ?? { admitForReward: async () => "REFUSED" },
    ...(options.at ? { now: () => options.at! } : {}),
    ...(options.identityId ? { resolveOwner: async () => ({ status: "KNOWN" as const, identityId: options.identityId! }) } : {}),
  });
}

function admissionFor(
  receipt: { receiptId: string; evidenceId: string; measuredWeight: number; capturedAt: string; staffAcceptedAt: string; captureMethod: "friendlyChallenge" | "battleDayWar" },
  evidenceFingerprint = createHash("sha256").update(receipt.evidenceId).digest("hex"),
): WeightLabEvidenceAdmissionPort {
  return {
    admitForReward: async () => ({
      protocol: "dusk-weight-lab-evidence-claim-v1",
      claimId: createHash("sha256").update(receipt.receiptId).digest("base64url"),
      receiptId: receipt.receiptId,
      evidenceId: receipt.evidenceId,
      visibleWeight: receipt.measuredWeight,
      captureAt: receipt.capturedAt,
      submittedAt: receipt.submittedAt,
      captureMethod: receipt.captureMethod,
      acceptedAt: receipt.staffAcceptedAt,
      evidenceFingerprint,
      claimAttestation: "b".repeat(64),
    }),
  };
}

function signedAdmissionFor(receipt: WeightLabStaffAcceptedReceipt) {
  const unsigned = {
    protocol: "dusk-weight-lab-evidence-claim-v1" as const,
    claimId: createHash("sha256").update(receipt.receiptId).digest("base64url"),
    receiptId: receipt.receiptId,
    evidenceId: receipt.evidenceId,
    visibleWeight: receipt.measuredWeight,
    captureAt: receipt.capturedAt,
    submittedAt: receipt.submittedAt,
    captureMethod: receipt.captureMethod,
    acceptedAt: receipt.staffAcceptedAt,
    evidenceFingerprint: createHash("sha256").update(receipt.evidenceId).digest("hex"),
  };
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(unsigned).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)));
  return { ...unsigned, claimAttestation: createHmac("sha256", ADMISSION_KEY).update(`attestation:${canonical}`).digest("hex") };
}

function attestClaim(unsigned: Record<string, unknown>, secret: string) {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(unsigned).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)));
  return createHmac("sha256", secret).update(`attestation:${canonical}`).digest("hex");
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

async function submit(input: { playerTag: string; weight: number; capture?: Date; receiptId?: string; evidenceId?: string; nonce?: string; at?: Date; identityId?: string; env?: NodeJS.ProcessEnv; correctionOfReceiptId?: string; captureMethod?: "friendlyChallenge" | "battleDayWar"; evidenceFingerprint?: string; admission?: WeightLabEvidenceAdmissionPort | null | ((receipt: WeightLabStaffAcceptedReceipt) => WeightLabEvidenceAdmissionPort); ledger?: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> }) {
  const at = input.at ?? now();
  const nonce = input.nonce ?? (await service({ at, ...(input.identityId ? { identityId: input.identityId } : {}) }).issueNonce(OWNER)).nonce;
  const signedAt = at.toISOString();
  const receiptId = input.receiptId ?? `receipt-${++sequence}`;
  const evidenceId = input.evidenceId ?? `evidence-${sequence}`;
  const receipt = {
    receiptId,
    evidenceId,
    captureMethod: input.captureMethod ?? "friendlyChallenge" as const,
    nonce,
    playerTag: input.playerTag,
    capturedAt: (input.capture ?? new Date(Date.now() - 5_000)).toISOString(),
    submittedAt: at.toISOString(),
    staffAcceptedAt: at.toISOString(),
    measuredWeight: input.weight,
    researchConsent: true,
    rewardLinkConsent: true,
    evidenceStatus: "STAFF_ACCEPTED" as const,
    correctionOfReceiptId: input.correctionOfReceiptId ?? null,
  };
  const admission = typeof input.admission === "function"
    ? input.admission(receipt)
    : input.admission === null ? null : input.admission ?? admissionFor(receipt, input.evidenceFingerprint);
  const activeService = service({
    at,
    ...(input.env ? { env: input.env } : {}),
    ...(input.identityId ? { identityId: input.identityId } : {}),
    ...(input.ledger ? { ledger: input.ledger } : {}),
    admission,
  });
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

  it("refuses contribution captures before the configured program start", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = new Date("2026-12-25T12:00:00.000Z");
    const futureStartEnv = { ...env, DUSK_EARNING_GUILDS: `${GUILD}=2027-01-01T00:00:00Z` } as NodeJS.ProcessEnv;
    const result = await submit({ playerTag, weight: 8800, at, capture: new Date(at.getTime() - 5_000), env: futureStartEnv });
    expect(result.outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses a claim while the durable earning hold is closed", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = new Date();
    const controlledEnv = {
      ...env,
      APP_ENV: "production",
      POLLING_MODE: "active",
      DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD,
    } as NodeJS.ProcessEnv;
    const effectiveStartsAt = new Date(at.getTime() - 60_000).toISOString();
    await admin.botSetting.upsert({
      where: { key: `dusk_earning_runtime_control:${GUILD}` },
      create: {
        key: `dusk_earning_runtime_control:${GUILD}`,
        value: JSON.stringify({
          version: 1, enabled: false, effectiveStartsAt, updatedAt: at.toISOString(), actor: "fixture", reason: "held test",
          audit: [{ action: "held", actor: "fixture", reason: "held test", at: at.toISOString(), effectiveStartsAt }],
        }),
      },
      update: { value: JSON.stringify({
        version: 1, enabled: false, effectiveStartsAt, updatedAt: at.toISOString(), actor: "fixture", reason: "held test",
        audit: [{ action: "held", actor: "fixture", reason: "held test", at: at.toISOString(), effectiveStartsAt }],
      }) },
    });
    const result = await submit({ playerTag, weight: 8800, at, capture: new Date(at.getTime() - 5_000), env: controlledEnv });
    expect(result.outcome).toBe("REFUSED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
    expect(await admin.weightLabRewardObservation.count()).toBe(0);
  });

  it("links through the real Discord command and rewards after delayed staff acceptance", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = new Date();
    const receiptId = "receipt-command-e2e-001";
    const evidenceId = "evidence-command-e2e-001";
    let staffAccepted = false;
    const admittedReceipt: WeightLabStaffAcceptedReceipt = {
      receiptId, evidenceId, captureMethod: "friendlyChallenge", playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8200, researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED", correctionOfReceiptId: null,
    };
    let attempts = 0;
    const admission: WeightLabEvidenceAdmissionPort = {
      admitForReward: async () => {
        attempts += 1;
        return staffAccepted ? signedAdmissionFor(admittedReceipt) : "PENDING";
      },
    };
    const active = service({ admission });
    const command = createWeightLabLinkCommand(active);
    let acceptedCustomId = "";
    const reply = vi.fn(async (payload: { components?: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> }) => {
      acceptedCustomId = payload.components?.[0]?.toJSON().components[0]?.custom_id ?? "";
      return {
        awaitMessageComponent: async ({ filter }: { filter: (button: { user: { id: string }; customId: string }) => boolean }) => {
          const button = { user: { id: OWNER }, customId: acceptedCustomId };
          expect(filter(button)).toBe(true);
          return { customId: acceptedCustomId, deferUpdate: vi.fn() };
        },
      };
    });
    const editReply = vi.fn();
    await command.run({} as never, {
      guildId: GUILD,
      user: { id: OWNER },
      options: { getString: (name: string) => ({ "receipt-id": receiptId, "evidence-id": evidenceId, "player-tag": playerTag }[name] ?? null) },
      reply,
      editReply,
    } as never, {} as never);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, components: expect.any(Array) }));
    expect(editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("The private link is saved") }));
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId }, select: { evidenceId: true, playerRef: true } })).toEqual({
      evidenceId,
      playerRef: createHmac("sha256", REF_KEY).update(playerTag).digest("hex"),
    });
    expect(attempts).toBe(0);
    expect(await admin.duskLedgerEntry.count()).toBe(0);

    staffAccepted = true;
    const processed = await active.processPendingClaims();
    expect(processed).toMatchObject({ checked: 1, granted: 1, pending: 0 });
    expect(attempts).toBe(1);
    expect(await admin.duskLedgerEntry.count()).toBe(1);
    expect((await admin.duskLedgerEntry.findFirst())?.amount).toBe(1);
    expect(await admin.weightLabRewardObservation.count({ where: { receiptId, rewarded: true } })).toBe(1);
  });

  it("keeps a received site claim durable across a ledger failure and worker restart", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = new Date();
    const receiptId = "receipt-held-claim-recovery-001";
    const evidenceId = "evidence-held-claim-recovery-001";
    const receipt: WeightLabStaffAcceptedReceipt = {
      receiptId, evidenceId, captureMethod: "friendlyChallenge", playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8250, researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED", correctionOfReceiptId: null,
    };
    const admitted = signedAdmissionFor(receipt);
    let admissionCalls = 0;
    const admission: WeightLabEvidenceAdmissionPort = {
      admitForReward: async () => {
        admissionCalls += 1;
        if (admissionCalls > 1) throw new Error("source was deleted after the first admitted response");
        return admitted;
      },
    };
    const linker = service({ at, admission });
    const nonce = await linker.issueNonce(OWNER);
    expect(await linker.confirmReceiptLink({ discordUserId: OWNER, receiptId, evidenceId, playerTag, nonce: nonce.nonce })).toBe("LINKED");

    const realLedger = new DuskLedgerService();
    const failingLedger: Pick<DuskLedgerServiceType, "ensureIdentity" | "recordCappedEarning"> = {
      ensureIdentity: (discordUserId) => realLedger.ensureIdentity(discordUserId),
      recordCappedEarning: async (..._args: Parameters<DuskLedgerServiceType["recordCappedEarning"]>) => {
        throw new Error("simulated transient ledger outage after evidence admission");
      },
    };
    const firstWorker = service({ at, admission, ledger: failingLedger });
    expect(await firstWorker.processPendingClaims()).toMatchObject({ unavailable: 1, granted: 0 });
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId }, select: { admittedClaim: true } })).toMatchObject({ admittedClaim: admitted });

    const restartedWorker = service({ at, admission });
    expect(await restartedWorker.processPendingClaims()).toMatchObject({ granted: 1, unavailable: 0 });
    expect(admissionCalls).toBe(1);
    expect(await admin.duskLedgerEntry.count()).toBe(1);
    expect((await admin.duskLedgerEntry.findFirst())?.amount).toBe(1);
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId }, select: { admittedClaim: true } })).toEqual({ admittedClaim: null });
  });

  it("closes duplicate-evidence claims without a current observation or a repeated retry", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const earlierAt = new Date(Date.now() - 10 * 60_000);
    const evidenceId = "evidence-duplicate-claim-001";
    const prior = await submit({
      playerTag, weight: 8500, at: earlierAt, capture: new Date(earlierAt.getTime() - 5_000),
      receiptId: "receipt-duplicate-source-001", evidenceId,
    });
    expect(prior.outcome).toBe("GRANTED");
    const receiptId = "receipt-duplicate-target-001";
    const at = new Date();
    const receipt: WeightLabStaffAcceptedReceipt = {
      receiptId, evidenceId, captureMethod: "friendlyChallenge", playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8500, researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED", correctionOfReceiptId: null,
    };
    const active = service({ at, admission: { admitForReward: async () => signedAdmissionFor(receipt) } });
    const nonce = await active.issueNonce(OWNER);
    expect(await active.confirmReceiptLink({
      discordUserId: OWNER, receiptId, evidenceId, playerTag, nonce: nonce.nonce,
    })).toBe("LINKED");

    const processed = await active.processPendingClaims();
    expect(processed).toMatchObject({ checked: 1, granted: 0, pending: 0, unavailable: 0 });
    expect(await admin.duskLedgerEntry.count()).toBe(1);
    expect(await admin.weightLabRewardObservation.count({ where: { receiptId } })).toBe(0);
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId }, select: { claimClosedAt: true, admittedClaim: true } })).toMatchObject({
      claimClosedAt: expect.any(Date), admittedClaim: null,
    });
    expect(await active.processPendingClaims()).toMatchObject({ checked: 0, granted: 0, pending: 0, unavailable: 0 });
  });

  it("closes unbound claims and advances past a full stale first batch", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const deadIdentities: string[] = [];
    const ledger = new DuskLedgerService();
    const at = new Date();
    const staleReceipt: WeightLabStaffAcceptedReceipt = {
      receiptId: "receipt-unbound-0", evidenceId: "evidence-unbound-0", captureMethod: "friendlyChallenge", playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8400, researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED", correctionOfReceiptId: null,
    };
    for (let index = 0; index < 10; index += 1) {
      const discordUserId = String(900_000_000_000_000_000n + BigInt(index));
      const identityId = await ledger.ensureIdentity(discordUserId);
      deadIdentities.push(identityId);
      await admin.weightLabRewardLink.create({ data: {
        receiptId: `receipt-unbound-${index}`, evidenceId: `evidence-unbound-${index}`, identityId,
        playerRef: "a".repeat(64), nonceHash: createHash("sha256").update(`unbound-${index}`).digest("hex"),
        consentedAt: at, createdAt: new Date(at.getTime() - 60_000 + index * 1000),
        ...(index === 0 ? { admittedClaim: signedAdmissionFor(staleReceipt) as never } : {}),
      } });
    }
    await admin.duskIdentityBinding.deleteMany({ where: { identityId: { in: deadIdentities } } });

    const validReceiptId = "receipt-after-unbound-batch";
    const admissionCalls = vi.fn(async () => "PENDING" as const);
    const active = service({ admission: { admitForReward: admissionCalls } });
    const nonce = await active.issueNonce(OWNER);
    expect(await active.confirmReceiptLink({
      discordUserId: OWNER, receiptId: validReceiptId, evidenceId: "evidence-after-unbound-batch", playerTag, nonce: nonce.nonce,
    })).toBe("LINKED");

    expect(await active.processPendingClaims(10)).toMatchObject({ checked: 10, pending: 0 });
    const staleLinks = await admin.weightLabRewardLink.findMany({ where: { receiptId: { startsWith: "receipt-unbound-" } } });
    expect(staleLinks).toHaveLength(10);
    expect(staleLinks.every((link) => link.claimClosedAt !== null && link.lastAttemptAt !== null)).toBe(true);
    expect(staleLinks.find((link) => link.receiptId === "receipt-unbound-0")?.admittedClaim).toBeNull();

    const temporarilyUnknown = new WeightLabRewardService({
      env,
      runtimeAllowed: () => true,
      admission: { admitForReward: admissionCalls },
      resolveOwner: async () => ({ status: "UNKNOWN", reason: "HISTORY_UNAVAILABLE" }),
    });
    expect(await temporarilyUnknown.processPendingClaims(10)).toMatchObject({ checked: 1, pending: 0 });
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId: validReceiptId }, select: { lastAttemptAt: true, claimClosedAt: true } })).toMatchObject({
      lastAttemptAt: expect.any(Date), claimClosedAt: null,
    });
    expect(await active.processPendingClaims(10)).toMatchObject({ checked: 1, pending: 1 });
    expect(admissionCalls).toHaveBeenCalledTimes(1);
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId: validReceiptId }, select: { lastAttemptAt: true, claimClosedAt: true } })).toMatchObject({
      lastAttemptAt: expect.any(Date), claimClosedAt: null,
    });
  });

  it("clears a stored admission proof when reward-link consent is revoked", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const receiptId = "receipt-revoke-proof-001";
    const evidenceId = "evidence-revoke-proof-001";
    const at = new Date();
    const active = service();
    const nonce = await active.issueNonce(OWNER);
    expect(await active.confirmReceiptLink({ discordUserId: OWNER, receiptId, evidenceId, playerTag, nonce: nonce.nonce })).toBe("LINKED");
    const proofReceipt: WeightLabStaffAcceptedReceipt = {
      receiptId, evidenceId, captureMethod: "friendlyChallenge", playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8450, researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED", correctionOfReceiptId: null,
    };
    await admin.weightLabRewardLink.update({ where: { receiptId }, data: { admittedClaim: signedAdmissionFor(proofReceipt) as never } });

    expect(await active.revokeConsent(receiptId, OWNER)).toBe(true);
    expect(await admin.weightLabRewardLink.findUnique({ where: { receiptId }, select: { revokedAt: true, admittedClaim: true } })).toMatchObject({
      revokedAt: expect.any(Date), admittedClaim: null,
    });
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
      receiptId: "receipt-associated-1", evidenceId: "evidence-associated-1", nonce, playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(),
      researchConsent: true, rewardLinkConsent: true,
    };
    expect(await active.associateReceipt({ association, signedAt, signature: signWeightLabAssociation(KEY, signedAt, association) })).toBe("ASSOCIATED");
    expect(await active.associateReceipt({ association, signedAt, signature: signWeightLabAssociation(KEY, signedAt, association) })).toBe("DUPLICATE");
    const receipt = {
      receiptId: association.receiptId, evidenceId: association.evidenceId, captureMethod: "friendlyChallenge" as const, playerTag, capturedAt: association.capturedAt, submittedAt: at.toISOString(),
      staffAcceptedAt: at.toISOString(), measuredWeight: 8000,
      researchConsent: true, rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    const accepted = service({ admission: admissionFor(receipt) });
    expect((await accepted.acceptStaffAcceptedReceipt({ receipt, signedAt, signature: signWeightLabReceipt(KEY, signedAt, receipt) })).outcome).toBe("GRANTED");
    expect(await admin.weightLabRewardNonce.count({ where: { consumedAt: { not: null } } })).toBe(1);
  });

  it("refuses a stale observation and never rewards a replayed evidence digest", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const base = Date.now() - 10 * 60_000;
    const originalEvidenceFingerprint = "f".repeat(64);
    expect((await submit({ playerTag, weight: 8000, capture: new Date(base), evidenceId: "evidence-original-0001", evidenceFingerprint: originalEvidenceFingerprint })).outcome).toBe("GRANTED");
    const duplicateNonce = (await service().issueNonce(OWNER)).nonce;
    const signedAt = now().toISOString();
    const replayedEvidence = {
      receiptId: "receipt-evidence-replay", evidenceId: "evidence-replay-1", captureMethod: "friendlyChallenge" as const, nonce: duplicateNonce, playerTag,
      capturedAt: new Date(base + 60_000).toISOString(), submittedAt: signedAt, staffAcceptedAt: signedAt,
      measuredWeight: 8100, researchConsent: true, rewardLinkConsent: true,
      evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    const duplicate = service({ admission: admissionFor(replayedEvidence, originalEvidenceFingerprint) });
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
    const mismatchedAdmission = (receipt: WeightLabStaffAcceptedReceipt): WeightLabEvidenceAdmissionPort => ({
      admitForReward: async () => ({
        protocol: "dusk-weight-lab-evidence-claim-v1",
        claimId: createHash("sha256").update(receipt.receiptId).digest("base64url"),
        receiptId: receipt.receiptId, evidenceId: receipt.evidenceId, visibleWeight: receipt.measuredWeight + 1,
        captureAt: receipt.capturedAt, submittedAt: receipt.submittedAt, captureMethod: receipt.captureMethod, acceptedAt: receipt.staffAcceptedAt,
        evidenceFingerprint: "a".repeat(64), claimAttestation: "b".repeat(64),
      }),
    });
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
      receiptId: "receipt-no-adapter", evidenceId: "evidence-no-adapter", captureMethod: "friendlyChallenge" as const, nonce, playerTag,
      capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
      measuredWeight: 8000, researchConsent: true, rewardLinkConsent: true,
      evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    expect((await active.acceptStaffAcceptedReceipt({ receipt, signedAt: at.toISOString(), signature: signWeightLabReceipt(KEY, at.toISOString(), receipt) })).outcome).toBe("DISABLED");
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("uses the fixed authenticated private transport and persists its claim with the ledger grant", async () => {
    const playerTag = nextTag();
    await verifiedPlayer(playerTag);
    const at = now();
    const admissionSecret = "weight-lab-private-admission-integration-secret-long";
    const transportEnv = {
      ...env,
      DUSK_WEIGHT_LAB_ADMISSION_TRANSPORT: "private-network",
      DUSK_WEIGHT_LAB_ADMISSION_SECRET: admissionSecret,
    } as NodeJS.ProcessEnv;
    const oldFetch = globalThis.fetch;
    let requestBody: Record<string, unknown> | null = null;
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("http://weight-research-intake:8767/_internal/dusk/weight-lab/evidence-claims/v1");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeDefined();
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const headers = init?.headers as Record<string, string>;
      const timestamp = headers["X-Dusk-Timestamp"];
      const nonceHeader = headers["X-Dusk-Nonce"];
      const bodyHash = createHash("sha256").update(String(init?.body)).digest("hex");
      const canonical = ["v1", "weight-reward-worker", "POST", "/_internal/dusk/weight-lab/evidence-claims/v1", timestamp, nonceHeader, bodyHash].join("\n");
      expect(headers["X-Dusk-Client"]).toBe("weight-reward-worker");
      expect(timestamp).toMatch(/^\d{10}$/);
      expect(nonceHeader).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
      expect(headers["X-Dusk-Signature"]).toBe(createHmac("sha256", admissionSecret).update(canonical).digest("hex"));
      expect(Object.keys(requestBody!).sort()).toEqual(["evidenceId", "idempotencyKey", "receiptId"]);
      expect(String(requestBody!.idempotencyKey)).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
      const claim = {
        protocol: "dusk-weight-lab-evidence-claim-v1",
        claimId: createHash("sha256").update(String(requestBody!.receiptId)).digest("base64url"),
        receiptId: requestBody!.receiptId,
        evidenceId: requestBody!.evidenceId,
        visibleWeight: 8000,
        captureAt: new Date(at.getTime() - 5_000).toISOString().replace(".000", ""),
        submittedAt: at.toISOString().replace(".000", ""),
        captureMethod: "friendlyChallenge",
        acceptedAt: at.toISOString().replace(".000", ""),
        evidenceFingerprint: "d".repeat(64),
      };
      const responseBody = JSON.stringify({ ...claim, claimAttestation: attestClaim(claim, admissionSecret) });
      return new Response(responseBody, { status: 200, headers: {
        "Content-Type": "application/json; charset=utf-8",
      } });
    });
    try {
      const active = new WeightLabRewardService({ env: transportEnv, runtimeAllowed: () => true, now: () => at });
      const nonce = (await active.issueNonce(OWNER)).nonce;
      const receipt = {
        receiptId: "r".repeat(32), evidenceId: "e".repeat(32), captureMethod: "friendlyChallenge" as const, nonce, playerTag,
        capturedAt: new Date(at.getTime() - 5_000).toISOString(), submittedAt: at.toISOString(), staffAcceptedAt: at.toISOString(),
        measuredWeight: 8000, researchConsent: true, rewardLinkConsent: true,
        evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
      };
      const result = await active.acceptStaffAcceptedReceipt({
        receipt, signedAt: at.toISOString(), signature: signWeightLabReceipt(KEY, at.toISOString(), receipt),
      });
      expect(result.outcome).toBe("GRANTED");
      expect(requestBody).not.toHaveProperty("playerTag");
      expect(await admin.weightLabRewardObservation.findFirst({ where: { receiptId: receipt.receiptId }, select: { admissionClaimId: true } })).toEqual({
        admissionClaimId: createHash("sha256").update(receipt.receiptId).digest("base64url"),
      });
    } finally {
      globalThis.fetch = oldFetch;
    }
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
      receiptId: "bad-receipt", evidenceId: "bad-evidence-1", captureMethod: "friendlyChallenge" as const, nonce: challenge.nonce, playerTag, capturedAt: signedAt, submittedAt: signedAt,
      staffAcceptedAt: signedAt, measuredWeight: 7000, researchConsent: true,
      rewardLinkConsent: true, evidenceStatus: "STAFF_ACCEPTED" as const, correctionOfReceiptId: null,
    };
    await expect(service().acceptStaffAcceptedReceipt({ receipt, signedAt, signature: "0".repeat(64) })).resolves.toMatchObject({ outcome: "REFUSED" });
    const disabled = new WeightLabRewardService({ env: { ...env, DUSK_WEIGHT_LAB_REWARD_ENABLED: "false" }, runtimeAllowed: () => true });
    await expect(disabled.acceptStaffAcceptedReceipt({ receipt, signedAt, signature: signWeightLabReceipt(KEY, signedAt, receipt) })).resolves.toMatchObject({ outcome: "DISABLED" });
    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("refuses missing required site-flow inputs privately without issuing a nonce", async () => {
    const variables = ["DUSK_WEIGHT_LAB_REWARD_ENABLED", "DUSK_WEIGHT_LAB_REWARD_GUILD_ID", "DUSK_WEIGHT_LAB_INTERNAL_SECRET", "DUSK_WEIGHT_LAB_PLAYER_REF_SECRET", "DUSK_EARNING_GUILDS", "GUILD_ID", "POLLING_MODE", "POLLING_ENV"] as const;
    const previous = new Map(variables.map((key) => [key, process.env[key]]));
    Object.assign(process.env, { ...env, POLLING_MODE: "active", POLLING_ENV: "prod" });
    const replies: Array<{ content: string; ephemeral: boolean }> = [];
    const command = createWeightLabLinkCommand(service());
    try {
      await command.run({} as never, {
        guildId: GUILD,
        user: { id: OWNER },
        options: { getString: () => null },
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
    expect(replies[0]?.content).toContain("Provide receipt-id, evidence-id, and player-tag together.");
    expect(await admin.weightLabRewardNonce.count()).toBe(0);
  });
});
