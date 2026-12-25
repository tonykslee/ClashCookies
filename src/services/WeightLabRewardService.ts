import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { normalizeClashTagWithHash } from "../helper/clashTag";
import { prisma } from "../prisma";
import {
  duskLedgerService,
  DuskEarningCapReachedError,
  DuskLedgerEventAlreadyClaimedError,
  DuskLedgerIdempotencyConflictError,
  DuskLedgerValidationError,
  type DuskLedgerService,
} from "./DuskLedgerService";
import { DUSK_EARNING_POLICY, duskEarningBucketPrefix, duskEarningWeekStart, findDuskEarningProgram, isDuskEarningRuntime } from "./DuskEarningPolicy";
import { isTokenOwnershipProof, resolveVerifiedOwner, type VerifiedOwnerResult } from "./PlayerLinkOwnershipService";
import { createWeightLabEvidenceAdmissionPort, verifyWeightLabEvidenceClaim } from "./WeightLabEvidenceAdmissionClient";
import { readDuskEarningControlLocked, readDuskEarningControlStatus } from "./DuskEarningRuntimeControl";

const MAX_CAPTURE_AGE_MS = 24 * 60 * 60 * 1000;
const NONCE_LIFETIME_MS = 10 * 60 * 1000;
const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000;
const CAPTURE_FUTURE_SKEW_MS = 5 * 60 * 1000;
const SOURCE_EVENT_TYPE = "weight-lab-verified-reward";
const PENDING_CLAIM_BATCH_SIZE = 10;

export type WeightLabStaffAcceptedReceipt = {
  receiptId: string;
  evidenceId: string;
  captureMethod: "friendlyChallenge" | "battleDayWar";
  nonce?: string;
  playerTag: string;
  capturedAt: string;
  submittedAt: string;
  staffAcceptedAt: string;
  measuredWeight: number;
  researchConsent: boolean;
  rewardLinkConsent: boolean;
  evidenceStatus: "STAFF_ACCEPTED";
  correctionOfReceiptId: string | null;
};

export type WeightLabReceiptAssociation = {
  receiptId: string;
  evidenceId: string;
  nonce: string;
  playerTag: string;
  capturedAt: string;
  submittedAt: string;
  researchConsent: boolean;
  rewardLinkConsent: boolean;
};

/** Intake-side admission is an atomic, authenticated claim under its receipt/evidence lifecycle lock. */
export type WeightLabEvidenceAdmission = {
  receiptId: string;
  evidenceId: string;
  idempotencyKey: string;
};
export type WeightLabEvidenceClaim = {
  protocol: "dusk-weight-lab-evidence-claim-v1";
  claimId: string;
  receiptId: string;
  evidenceId: string;
  visibleWeight: number;
  captureAt: string;
  submittedAt: string;
  captureMethod: "friendlyChallenge" | "battleDayWar";
  acceptedAt: string;
  evidenceFingerprint: string;
  claimAttestation: string;
};
export type WeightLabEvidenceAdmissionResult = "REFUSED" | "DISABLED" | "PENDING" | "UNAVAILABLE" | WeightLabEvidenceClaim;
export type WeightLabEvidenceAdmissionPort = { admitForReward(input: WeightLabEvidenceAdmission): Promise<WeightLabEvidenceAdmissionResult> };

export type WeightLabRewardOutcome = "GRANTED" | "DUPLICATE" | "NOT_REWARDED" | "PENDING" | "UNAVAILABLE" | "REFUSED" | "DISABLED";
export type WeightLabRewardResult = { outcome: WeightLabRewardOutcome; ledgerEntryId?: string };

export type WeightLabRewardServiceOptions = {
  env?: NodeJS.ProcessEnv;
  ledger?: Pick<DuskLedgerService, "ensureIdentity" | "recordCappedEarning">;
  resolveOwner?: (input: { playerTag: string; from: Date; to: Date }) => Promise<VerifiedOwnerResult>;
  runtimeAllowed?: (env: NodeJS.ProcessEnv) => boolean;
  admission?: WeightLabEvidenceAdmissionPort;
  now?: () => Date;
};

/** Signs the exact allowlisted accepted-receipt payload used by the private intake adapter. */
export function signWeightLabReceipt(
  secret: string,
  signedAt: string,
  receipt: WeightLabStaffAcceptedReceipt,
): string {
  return createHmac("sha256", secret).update(`${signedAt}\n${canonicalReceipt(receipt)}`).digest("hex");
}

/** Signs the exact allowlisted submission-association payload used by the private intake adapter. */
export function signWeightLabAssociation(secret: string, signedAt: string, association: WeightLabReceiptAssociation): string {
  const canonical = JSON.stringify({
    receiptId: association.receiptId, evidenceId: association.evidenceId, nonce: association.nonce, playerTag: association.playerTag,
    capturedAt: association.capturedAt, submittedAt: association.submittedAt,
    researchConsent: association.researchConsent, rewardLinkConsent: association.rewardLinkConsent,
  });
  return createHmac("sha256", secret).update(`${signedAt}\n${canonical}`).digest("hex");
}

/** Produces the stable accepted-receipt payload whose byte form is authenticated. */
function canonicalReceipt(receipt: WeightLabStaffAcceptedReceipt): string {
  return JSON.stringify({
    receiptId: receipt.receiptId,
    evidenceId: receipt.evidenceId,
    captureMethod: receipt.captureMethod,
    nonce: receipt.nonce,
    playerTag: receipt.playerTag,
    capturedAt: receipt.capturedAt,
    submittedAt: receipt.submittedAt,
    staffAcceptedAt: receipt.staffAcceptedAt,
    measuredWeight: receipt.measuredWeight,
    researchConsent: receipt.researchConsent,
    rewardLinkConsent: receipt.rewardLinkConsent,
    evidenceStatus: receipt.evidenceStatus,
    correctionOfReceiptId: receipt.correctionOfReceiptId ?? null,
  });
}

/** Hashes a short-lived nonce before persistence. */
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Parses only explicit-zone ISO instants so host timezone cannot move a sample between weeks. */
function parseIsoInstant(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/** Compares fixed-length HMAC values without a timing-sensitive string comparison. */
function secureEqualHex(actual: string, expected: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(actual) || !/^[a-f0-9]{64}$/i.test(expected)) return false;
  return timingSafeEqual(Uint8Array.from(Buffer.from(actual, "hex")), Uint8Array.from(Buffer.from(expected, "hex")));
}

/** Rejects fields outside the versioned service contract before any trust-boundary work. */
function hasExactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  return Object.keys(record).every((key) => allowed.has(key)) &&
    required.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

class WeightLabSkipRewardError extends Error {}
class WeightLabRefusedError extends Error {}

/** The trusted, authenticated bot boundary for receipt linkage and RD-only reward evaluation. */
export class WeightLabRewardService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly ledger: NonNullable<WeightLabRewardServiceOptions["ledger"]>;
  private readonly owner: NonNullable<WeightLabRewardServiceOptions["resolveOwner"]>;
  private readonly runtimeAllowed: NonNullable<WeightLabRewardServiceOptions["runtimeAllowed"]>;
  private readonly admission?: WeightLabEvidenceAdmissionPort;
  private readonly now: () => Date;
  private pendingClaimsRunning = false;

  constructor(options: WeightLabRewardServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.ledger = options.ledger ?? duskLedgerService;
    this.owner = options.resolveOwner ?? resolveVerifiedOwner;
    this.runtimeAllowed = options.runtimeAllowed ?? isDuskEarningRuntime;
    this.admission = options.admission === null
      ? undefined
      : options.admission ?? createWeightLabEvidenceAdmissionPort(this.env);
    this.now = options.now ?? (() => new Date());
  }

  /** Returns true only for the configured primary RD production runtime with all service secrets present. */
  isEnabled(guildId: string): boolean {
    const target = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    return Boolean(
      this.env.DUSK_WEIGHT_LAB_REWARD_ENABLED === "true" &&
        this.admission &&
        (this.env.DUSK_WEIGHT_LAB_INTERNAL_SECRET ?? "").length >= 32 &&
        (this.env.DUSK_WEIGHT_LAB_PLAYER_REF_SECRET ?? "").length >= 32 &&
        target && guildId === target && guildId === (this.env.GUILD_ID ?? "").trim() &&
        findDuskEarningProgram(guildId, this.env) && this.runtimeAllowed(this.env),
    );
  }

  /** Checks the durable control and start boundary before issuing a new user challenge. */
  async isLinkageAvailable(guildId: string): Promise<boolean> {
    if (!this.isEnabled(guildId)) return false;
    const program = findDuskEarningProgram(guildId, this.env);
    if (!program || this.now().getTime() < program.startsAt.getTime()) return false;
    const control = await readDuskEarningControlStatus(guildId, this.env, this.now());
    return control.enabled;
  }

  /** Issues a private, one-use challenge. The database stores only its SHA-256 digest. */
  async issueNonce(discordUserId: string): Promise<{ nonce: string; expiresAt: Date }> {
    const guildId = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    if (!(await this.isLinkageAvailable(guildId))) throw new Error("Weight Lab reward linkage is disabled.");
    const nonce = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now().getTime() + NONCE_LIFETIME_MS);
    const identityId = await this.ledger.ensureIdentity(discordUserId);
    await prisma.weightLabRewardNonce.create({ data: { nonceHash: hash(nonce), identityId, expiresAt } });
    return { nonce, expiresAt };
  }

  /** Persists an explicit Discord-confirmed link; the only stored player value is its keyed reference. */
  async confirmReceiptLink(input: {
    discordUserId: string;
    receiptId: string;
    evidenceId: string;
    playerTag: string;
    nonce: string;
  }): Promise<"LINKED" | "DUPLICATE" | "REFUSED" | "DISABLED"> {
    const guildId = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    if (!(await this.isLinkageAvailable(guildId))) return "DISABLED";
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.receiptId) || !/^[A-Za-z0-9_-]{8,128}$/.test(input.evidenceId) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(input.nonce)) return "REFUSED";
    const secret = this.env.DUSK_WEIGHT_LAB_PLAYER_REF_SECRET ?? "";
    if (secret.length < 32) return "DISABLED";
    const playerTag = normalizeClashTagWithHash(input.playerTag);
    if (!playerTag) return "REFUSED";
    const now = this.now();
    const nonceHash = hash(input.nonce);
    const nonce = await prisma.weightLabRewardNonce.findUnique({ where: { nonceHash } });
    if (!nonce || nonce.consumedAt || nonce.expiresAt <= now) return "REFUSED";
    const owner = await this.owner({ playerTag, from: now, to: now });
    if (owner.status !== "KNOWN" || owner.identityId !== nonce.identityId) return "REFUSED";
    const playerRef = createHmac("sha256", secret).update(playerTag).digest("hex");
    const current = await prisma.weightLabRewardLink.findUnique({ where: { receiptId: input.receiptId } });
    if (current) return !current.revokedAt && current.identityId === owner.identityId &&
      current.playerRef === playerRef && current.evidenceId === input.evidenceId ? "DUPLICATE" : "REFUSED";
    try {
      await prisma.$transaction(async (tx) => {
        await this.assertCurrentOwner(tx, playerTag, owner.identityId);
        const consumed = await tx.weightLabRewardNonce.updateMany({
          where: { nonceHash, identityId: owner.identityId, consumedAt: null, expiresAt: { gt: now } },
          data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw new WeightLabRefusedError();
        await tx.weightLabRewardLink.create({ data: {
          receiptId: input.receiptId, evidenceId: input.evidenceId, identityId: owner.identityId,
          playerRef, nonceHash, consentedAt: now,
        } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return "LINKED";
    } catch (error) {
      if (error instanceof WeightLabRefusedError || (error as { code?: string } | null)?.code === "P2002") return "REFUSED";
      throw error;
    }
  }

  /** Bounded default-off worker: retries linked opaque claims until staff accepts or the intake closes them. */
  async processPendingClaims(
    limit = PENDING_CLAIM_BATCH_SIZE,
    onGranted?: (discordUserId: string) => Promise<void>,
  ): Promise<{ checked: number; granted: number; pending: number; unavailable: number }> {
    const guildId = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    const empty = { checked: 0, granted: 0, pending: 0, unavailable: 0 };
    if (!this.isEnabled(guildId) || this.pendingClaimsRunning || !this.admission) return empty;
    const control = await readDuskEarningControlStatus(guildId, this.env, this.now());
    if (!control.enabled) return empty;
    this.pendingClaimsRunning = true;
    const counts = { ...empty };
    try {
      const links = await prisma.weightLabRewardLink.findMany({
        where: { revokedAt: null, claimClosedAt: null, observations: { none: {} } },
        orderBy: [{ lastAttemptAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
        take: Math.max(1, Math.min(PENDING_CLAIM_BATCH_SIZE, Math.trunc(limit))),
      });
      for (const link of links) {
        counts.checked += 1;
        try {
          const attemptedAt = this.now();
          const touched = await prisma.weightLabRewardLink.updateMany({
            where: { receiptId: link.receiptId, revokedAt: null, claimClosedAt: null },
            data: { lastAttemptAt: attemptedAt },
          });
          if (touched.count !== 1) continue;
          const binding = await prisma.duskIdentityBinding.findUnique({ where: { identityId: link.identityId }, select: { discordUserId: true } });
          if (!binding) {
            await this.closePendingClaim(link.receiptId, attemptedAt);
            continue;
          }
          const candidates = await prisma.playerLink.findMany({
            where: { discordUserId: binding.discordUserId, verificationStatus: "VERIFIED", verificationMethod: "PLAYER_API_TOKEN" },
            select: { playerTag: true },
          });
          let playerTag: string | null = null;
          const playerRefKey = this.env.DUSK_WEIGHT_LAB_PLAYER_REF_SECRET ?? "";
          for (const candidate of candidates) {
            const normalized = normalizeClashTagWithHash(candidate.playerTag);
            if (!normalized) continue;
            const candidateRef = createHmac("sha256", playerRefKey).update(normalized).digest("hex");
            if (secureEqualHex(candidateRef, link.playerRef)) {
              playerTag = normalized;
              break;
            }
          }
          if (!playerTag) {
            await this.closePendingClaim(link.receiptId, this.now());
            continue;
          }
          const owner = await this.owner({ playerTag, from: link.consentedAt, to: this.now() });
          if (owner.status === "UNKNOWN") {
            if (owner.reason === "INVALID_INPUT" || owner.reason === "OWNER_CHANGED" || owner.reason === "NOT_PROVEN") {
              await this.closePendingClaim(link.receiptId, this.now());
            }
            continue;
          }
          if (owner.identityId !== link.identityId) {
            await this.closePendingClaim(link.receiptId, this.now());
            continue;
          }
          const admissionRequest = {
            receiptId: link.receiptId,
            evidenceId: link.evidenceId,
            idempotencyKey: createHash("sha256").update(`dusk-weight-lab-claim-v1\n${link.receiptId}\n${link.evidenceId}`).digest("base64url"),
          };
          const admissionSecret = this.env.DUSK_WEIGHT_LAB_ADMISSION_SECRET ?? "";
          let admission = link.admittedClaim
            ? verifyWeightLabEvidenceClaim(link.admittedClaim, admissionRequest, admissionSecret) ?? "REFUSED"
            : await this.admission.admitForReward(admissionRequest);
          if (admission === "PENDING") {
            counts.pending += 1;
            continue;
          }
          if (admission === "UNAVAILABLE") {
            counts.unavailable += 1;
            continue;
          }
          if (admission === "REFUSED") {
            await this.closePendingClaim(link.receiptId, this.now());
            continue;
          }
          if (admission === "DISABLED") continue;
          if (!link.admittedClaim) {
            const stored = await prisma.weightLabRewardLink.updateMany({
              where: { receiptId: link.receiptId, claimClosedAt: null, revokedAt: null, admittedClaim: { equals: Prisma.DbNull } },
              data: { admittedClaim: admission as Prisma.InputJsonValue },
            });
            if (stored.count !== 1) {
              const current = await prisma.weightLabRewardLink.findUnique({ where: { receiptId: link.receiptId }, select: { admittedClaim: true } });
              const racedClaim = current?.admittedClaim
                ? verifyWeightLabEvidenceClaim(current.admittedClaim, admissionRequest, admissionSecret)
                : null;
              if (!racedClaim || racedClaim.claimId !== admission.claimId) {
                await this.closePendingClaim(link.receiptId, this.now());
                continue;
              }
              admission = racedClaim;
            }
          }
          const signedAt = this.now().toISOString();
          const receipt: WeightLabStaffAcceptedReceipt = {
            receiptId: link.receiptId,
            evidenceId: link.evidenceId,
            captureMethod: admission.captureMethod,
            playerTag,
            capturedAt: admission.captureAt,
            submittedAt: admission.submittedAt,
            staffAcceptedAt: admission.acceptedAt,
            measuredWeight: admission.visibleWeight,
            researchConsent: true,
            rewardLinkConsent: true,
            evidenceStatus: "STAFF_ACCEPTED",
            correctionOfReceiptId: null,
          };
          const result = await this.acceptStaffAcceptedReceipt({
            receipt,
            signedAt,
            signature: signWeightLabReceipt(this.env.DUSK_WEIGHT_LAB_INTERNAL_SECRET ?? "", signedAt, receipt),
            admittedClaim: admission,
          });
          if (result.outcome === "GRANTED") {
            counts.granted += 1;
            if (onGranted) await onGranted(binding.discordUserId).catch(() => undefined);
          }
          if (result.outcome === "REFUSED" || result.outcome === "DISABLED" || result.outcome === "DUPLICATE") {
            await this.closePendingClaim(link.receiptId, this.now());
          }
        } catch {
          counts.unavailable += 1;
        }
      }
      return counts;
    } finally {
      this.pendingClaimsRunning = false;
    }
  }

  /** Closes a claim that can no longer settle and erases any richer private admission proof. */
  private async closePendingClaim(receiptId: string, at: Date): Promise<void> {
    await prisma.weightLabRewardLink.updateMany({
      where: { receiptId, revokedAt: null, claimClosedAt: null },
      data: { claimClosedAt: at, admittedClaim: Prisma.DbNull },
    });
  }

  /** Verifies an authenticated staff-accepted receipt and atomically applies the eligible ledger reward. */
  async acceptStaffAcceptedReceipt(input: {
    receipt: WeightLabStaffAcceptedReceipt;
    signedAt: string;
    signature: string;
    admittedClaim?: unknown;
  }): Promise<WeightLabRewardResult> {
    const guildId = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    if (!this.isEnabled(guildId)) return { outcome: "DISABLED" };
    const secret = this.env.DUSK_WEIGHT_LAB_INTERNAL_SECRET ?? "";
    const playerRefKey = this.env.DUSK_WEIGHT_LAB_PLAYER_REF_SECRET ?? "";
    if (secret.length < 32 || playerRefKey.length < 32) return { outcome: "DISABLED" };
    const now = this.now();
    if (!this.validEnvelope(input, secret, now)) return { outcome: "REFUSED" };
    const receipt = input.receipt;
    if (receipt.correctionOfReceiptId) return { outcome: "NOT_REWARDED" };
    const playerTag = normalizeClashTagWithHash(receipt.playerTag);
    if (!playerTag) return { outcome: "REFUSED" };
    const playerRef = createHmac("sha256", playerRefKey).update(playerTag).digest("hex");
    const capturedAt = parseIsoInstant(receipt.capturedAt);
    const submittedAt = parseIsoInstant(receipt.submittedAt);
    const staffAcceptedAt = parseIsoInstant(receipt.staffAcceptedAt);
    if (
      !Number.isSafeInteger(receipt.measuredWeight) || receipt.measuredWeight <= 0 ||
      !capturedAt || !submittedAt || !staffAcceptedAt ||
      capturedAt.getTime() > submittedAt.getTime() + CAPTURE_FUTURE_SKEW_MS || submittedAt > staffAcceptedAt || staffAcceptedAt > now ||
      submittedAt.getTime() - capturedAt.getTime() > MAX_CAPTURE_AGE_MS
    ) return { outcome: "REFUSED" };

    const existing = await prisma.weightLabRewardObservation.findFirst({
      where: { receiptId: receipt.receiptId }, select: { measuredWeight: true, capturedAt: true, playerRef: true, ledgerEntryId: true },
    });
    if (existing) {
      const link = await prisma.weightLabRewardLink.findUnique({ where: { receiptId: receipt.receiptId }, select: { revokedAt: true, evidenceId: true } });
      if (!link || link.revokedAt || link.evidenceId !== receipt.evidenceId) return { outcome: "REFUSED" };
      const matches = existing.playerRef === playerRef &&
        existing.measuredWeight === receipt.measuredWeight && existing.capturedAt.getTime() === capturedAt.getTime()
      if (!matches) return { outcome: "REFUSED" };
      await prisma.weightLabRewardLink.updateMany({ where: { receiptId: receipt.receiptId }, data: { admittedClaim: Prisma.DbNull } });
      return { outcome: "DUPLICATE", ...(existing.ledgerEntryId ? { ledgerEntryId: existing.ledgerEntryId } : {}) };
    }

    const owner = await this.owner({ playerTag, from: capturedAt, to: now });
    if (owner.status !== "KNOWN") return { outcome: "REFUSED" };
    const existingLink = await prisma.weightLabRewardLink.findUnique({ where: { receiptId: receipt.receiptId } });
    let nonceHash: string | null = null;
    if (existingLink) {
      if (existingLink.revokedAt || existingLink.identityId !== owner.identityId || existingLink.playerRef !== playerRef || existingLink.evidenceId !== receipt.evidenceId) return { outcome: "REFUSED" };
    } else {
      if (!receipt.nonce) return { outcome: "REFUSED" };
      nonceHash = hash(receipt.nonce);
      const nonce = await prisma.weightLabRewardNonce.findUnique({ where: { nonceHash } });
      if (!nonce || nonce.consumedAt || nonce.expiresAt <= now || owner.identityId !== nonce.identityId) return { outcome: "REFUSED" };
    }
    const binding = await prisma.duskIdentityBinding.findUnique({ where: { identityId: owner.identityId }, select: { discordUserId: true } });
    if (!binding) return { outcome: "REFUSED" };
    const weekStart = duskEarningWeekStart(capturedAt);
    const idPart = hash(receipt.receiptId).slice(0, 40);
    const prefix = duskEarningBucketPrefix("routine", weekStart);
    const sourceEventId = idPart;
    const idempotencyKey = `${prefix}weight-lab:${idPart}`;

    try {
      await prisma.$transaction(async (tx) => this.assertCurrentOwner(tx, playerTag, owner.identityId), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (error instanceof WeightLabRefusedError) return { outcome: "REFUSED" };
      throw error;
    }

    // The intake adapter must atomically confirm active receipt + accepted evidence and
    // persist the idempotency claim under the same lifecycle lock used by deletion.
    // Without that trusted adapter, this bot-only slice fails closed.
    if (!this.admission) return { outcome: "DISABLED" };
    const admissionIdempotencyKey = createHash("sha256")
      .update(`dusk-weight-lab-claim-v1\n${receipt.receiptId}\n${receipt.evidenceId}`)
      .digest("base64url");
    const admissionRequest = {
      receiptId: receipt.receiptId,
      evidenceId: receipt.evidenceId,
      idempotencyKey: admissionIdempotencyKey,
    };
    const admission = input.admittedClaim === undefined
      ? await this.admission.admitForReward(admissionRequest)
      : verifyWeightLabEvidenceClaim(input.admittedClaim, admissionRequest, this.env.DUSK_WEIGHT_LAB_ADMISSION_SECRET ?? "") ?? "REFUSED";
    if (admission === "REFUSED") return { outcome: "REFUSED" };
    if (admission === "DISABLED") return { outcome: "DISABLED" };
    if (admission === "PENDING") return { outcome: "PENDING" };
    if (admission === "UNAVAILABLE") return { outcome: "UNAVAILABLE" };
    const claimedCaptureAt = parseIsoInstant(admission.captureAt);
    const claimedAcceptedAt = parseIsoInstant(admission.acceptedAt);
    if (admission.protocol !== "dusk-weight-lab-evidence-claim-v1" || admission.receiptId !== receipt.receiptId ||
      admission.evidenceId !== receipt.evidenceId || admission.visibleWeight !== receipt.measuredWeight ||
      admission.captureMethod !== receipt.captureMethod || !claimedCaptureAt || !claimedAcceptedAt ||
      claimedCaptureAt.getTime() !== capturedAt.getTime() || claimedAcceptedAt.getTime() !== staffAcceptedAt.getTime() ||
      admission.submittedAt !== receipt.submittedAt ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(admission.claimId) || !/^[a-f0-9]{64}$/.test(admission.evidenceFingerprint) ||
      !/^[a-f0-9]{64}$/.test(admission.claimAttestation)) return { outcome: "REFUSED" };
    const privateEvidenceDigest = createHmac("sha256", playerRefKey).update(admission.evidenceFingerprint).digest("hex");
    const context = {
      receipt: { ...receipt, evidenceDigest: privateEvidenceDigest }, playerRef, admissionClaimId: admission.claimId,
      ownerIdentityId: owner.identityId, nonceHash, capturedAt, weekStart, guildId,
      linkedReceipt: Boolean(existingLink),
    };
    const transactionNow = this.now();

    try {
      const result = await this.ledger.recordCappedEarning(
        {
          guildId,
          discordUserId: binding.discordUserId,
          amount: 1,
          sourceEventType: SOURCE_EVENT_TYPE,
          sourceEventId,
          idempotencyKey,
          reason: "Weight Lab verified evidence contribution",
          policyVersion: DUSK_EARNING_POLICY.version,
        },
        { bucketPrefix: prefix, limit: DUSK_EARNING_POLICY.definition.weeklyCaps.routine },
        {
          admit: async (tx) => {
            const program = findDuskEarningProgram(guildId, this.env);
            const control = await readDuskEarningControlLocked(tx, guildId, this.env, transactionNow);
            const effectiveStart = Math.max(
              program?.startsAt.getTime() ?? Number.POSITIVE_INFINITY,
              control.effectiveStartsAt ? Date.parse(control.effectiveStartsAt) : Number.NEGATIVE_INFINITY,
            );
            return control.enabled && Number.isFinite(effectiveStart) && capturedAt.getTime() >= effectiveStart;
          },
          beforeApply: async (tx, wallet) => {
            if (wallet.identityId !== owner.identityId) throw new WeightLabRefusedError();
            await this.lockIdentityWeek(tx, owner.identityId, weekStart);
            await this.assertCurrentOwner(tx, playerTag, owner.identityId);
            await this.consumeAndLink(tx, context, transactionNow);
            if (!(await this.rewardable(tx, context))) throw new WeightLabSkipRewardError();
          },
          afterApply: async (tx, entry) => {
            await tx.weightLabRewardObservation.create({ data: {
              receiptId: receipt.receiptId, identityId: owner.identityId, playerRef,
              evidenceDigest: context.receipt.evidenceDigest, capturedAt, measuredWeight: receipt.measuredWeight,
              rewardWeek: weekStart, rewarded: true, ledgerEntryId: entry.id, admissionClaimId: context.admissionClaimId,
            } });
            await tx.weightLabRewardLink.updateMany({
              where: { receiptId: receipt.receiptId, revokedAt: null },
              data: { admittedClaim: Prisma.DbNull },
            });
          },
        },
      );
      if (result.outcome !== "applied") return { outcome: "REFUSED" };
      return result.duplicate ? { outcome: "DUPLICATE", ledgerEntryId: result.entry.id } : { outcome: "GRANTED", ledgerEntryId: result.entry.id };
    } catch (error) {
      if (error instanceof WeightLabSkipRewardError || error instanceof DuskEarningCapReachedError) {
        return await this.recordNonRewarded(context, transactionNow);
      }
      if (error instanceof DuskLedgerEventAlreadyClaimedError || error instanceof DuskLedgerIdempotencyConflictError) return { outcome: "DUPLICATE" };
      if (error instanceof DuskLedgerValidationError) return { outcome: "REFUSED" };
      if (error instanceof WeightLabRefusedError) return { outcome: "REFUSED" };
      throw error;
    }
  }

  /** Links a receipt immediately after consent, before staff evidence review can take longer than nonce expiry. */
  async associateReceipt(input: {
    association: WeightLabReceiptAssociation;
    signedAt: string;
    signature: string;
  }): Promise<"ASSOCIATED" | "DUPLICATE" | "REFUSED" | "DISABLED"> {
    const guildId = (this.env.DUSK_WEIGHT_LAB_REWARD_GUILD_ID ?? "").trim();
    if (!(await this.isLinkageAvailable(guildId))) return "DISABLED";
    const secret = this.env.DUSK_WEIGHT_LAB_INTERNAL_SECRET ?? "";
    const playerRefKey = this.env.DUSK_WEIGHT_LAB_PLAYER_REF_SECRET ?? "";
    const now = this.now();
    const association = input.association;
    const signedAt = parseIsoInstant(input.signedAt);
    if (!hasExactKeys(association, ["receiptId", "evidenceId", "nonce", "playerTag", "capturedAt", "submittedAt", "researchConsent", "rewardLinkConsent"]) ||
      typeof association.receiptId !== "string" || typeof association.evidenceId !== "string" || typeof association.nonce !== "string" || typeof association.playerTag !== "string" ||
      typeof association.capturedAt !== "string" || typeof association.submittedAt !== "string" ||
      secret.length < 32 || playerRefKey.length < 32 || !signedAt ||
      Math.abs(now.getTime() - signedAt.getTime()) > SIGNATURE_MAX_AGE_MS ||
      !secureEqualHex(input.signature, signWeightLabAssociation(secret, input.signedAt, association)) ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(association.receiptId) ||
      !/^[a-zA-Z0-9_-]{8,128}$/.test(association.evidenceId) ||
      association.researchConsent !== true || association.rewardLinkConsent !== true) return "REFUSED";

    const playerTag = normalizeClashTagWithHash(association.playerTag);
    const capturedAt = parseIsoInstant(association.capturedAt);
    const submittedAt = parseIsoInstant(association.submittedAt);
    if (!playerTag || !capturedAt || !submittedAt ||
      capturedAt.getTime() > submittedAt.getTime() + CAPTURE_FUTURE_SKEW_MS || submittedAt > signedAt || signedAt > now || submittedAt.getTime() - capturedAt.getTime() > MAX_CAPTURE_AGE_MS) return "REFUSED";
    const nonceHash = hash(association.nonce);
    const owner = await this.owner({ playerTag, from: capturedAt, to: now });
    if (owner.status !== "KNOWN") return "REFUSED";
    const playerRef = createHmac("sha256", playerRefKey).update(playerTag).digest("hex");
    const current = await prisma.weightLabRewardLink.findUnique({ where: { receiptId: association.receiptId } });
    if (current) return !current.revokedAt && current.identityId === owner.identityId && current.playerRef === playerRef && current.nonceHash === nonceHash ? "DUPLICATE" : "REFUSED";
    const nonce = await prisma.weightLabRewardNonce.findUnique({ where: { nonceHash } });
    if (!nonce || nonce.consumedAt || nonce.expiresAt <= now || owner.identityId !== nonce.identityId) return "REFUSED";
    try {
      await prisma.$transaction(async (tx) => {
        await this.assertCurrentOwner(tx, playerTag, owner.identityId);
        const consumed = await tx.weightLabRewardNonce.updateMany({
          where: { nonceHash, identityId: owner.identityId, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw new WeightLabRefusedError();
        await tx.weightLabRewardLink.create({
          data: { receiptId: association.receiptId, evidenceId: association.evidenceId, identityId: owner.identityId, playerRef, nonceHash, consentedAt: now },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return "ASSOCIATED";
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "P2002") return "DUPLICATE";
      if (error instanceof WeightLabRefusedError) return "REFUSED";
      throw error;
    }
  }

  /** Revokes one user's private receipt linkage under serializable isolation. */
  async revokeConsent(receiptId: string, discordUserId: string): Promise<boolean> {
    const binding = await prisma.duskIdentityBinding.findUnique({ where: { discordUserId }, select: { identityId: true } });
    if (!binding) return false;
    return prisma.$transaction(async (tx) => {
      const result = await tx.weightLabRewardLink.updateMany({
        where: { receiptId, identityId: binding.identityId, revokedAt: null },
        data: { revokedAt: this.now(), admittedClaim: Prisma.DbNull },
      });
      return result.count === 1;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  /** Validates service authentication, freshness, consent flags and staff-accepted status. */
  private validEnvelope(input: { receipt: WeightLabStaffAcceptedReceipt; signedAt: string; signature: string }, secret: string, now: Date): boolean {
    const receipt = input.receipt;
    if (!hasExactKeys(
      receipt,
      ["receiptId", "evidenceId", "captureMethod", "playerTag", "capturedAt", "submittedAt", "staffAcceptedAt", "measuredWeight", "researchConsent", "rewardLinkConsent", "evidenceStatus", "correctionOfReceiptId"],
      ["nonce"],
    ) || typeof receipt.receiptId !== "string" || typeof receipt.evidenceId !== "string" || typeof receipt.playerTag !== "string" ||
      (receipt.captureMethod !== "friendlyChallenge" && receipt.captureMethod !== "battleDayWar") ||
      typeof receipt.capturedAt !== "string" || typeof receipt.submittedAt !== "string" || typeof receipt.staffAcceptedAt !== "string" ||
      (receipt.nonce !== undefined && typeof receipt.nonce !== "string") ||
      (receipt.correctionOfReceiptId !== null && typeof receipt.correctionOfReceiptId !== "string")) return false;
    const signedAt = parseIsoInstant(input.signedAt);
    const staffAcceptedAt = parseIsoInstant(receipt.staffAcceptedAt);
    if (!signedAt || !staffAcceptedAt || signedAt < staffAcceptedAt || Math.abs(now.getTime() - signedAt.getTime()) > SIGNATURE_MAX_AGE_MS) return false;
    const expected = signWeightLabReceipt(secret, input.signedAt, receipt as unknown as WeightLabStaffAcceptedReceipt);
    return secureEqualHex(input.signature, expected) &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(receipt.receiptId) &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(receipt.evidenceId) &&
      input.signature.length === 64 && receipt.researchConsent === true && receipt.rewardLinkConsent === true &&
      receipt.evidenceStatus === "STAFF_ACCEPTED" && Number.isSafeInteger(receipt.measuredWeight) &&
      receipt.measuredWeight > 0 && (receipt.correctionOfReceiptId == null || /^[a-zA-Z0-9_-]{8,128}$/.test(receipt.correctionOfReceiptId));
  }

  /** Serializes all player claims for a global Dusk identity within one UTC week. */
  private async lockIdentityWeek(tx: Prisma.TransactionClient, identityId: string, weekStart: Date) {
    await tx.$queryRaw<Array<{ locked: string }>>`SELECT pg_advisory_xact_lock(hashtextextended(${`weight-lab:${identityId}:${weekStart.toISOString().slice(0, 10)}`}, 0))::text AS "locked"`;
  }

  /** Rechecks live token proof, current binding, history projection and erasure state in the write transaction. */
  private async assertCurrentOwner(tx: Prisma.TransactionClient, playerTag: string, identityId: string) {
    const link = await tx.playerLink.findUnique({ where: { playerTag } });
    if (!link || !isTokenOwnershipProof(link)) throw new WeightLabRefusedError();
    const [[clock], [epoch], binding, latest, erasure] = await Promise.all([
      tx.$queryRaw<Array<{ relationOid: bigint | null; databaseOid: bigint }>>`
        SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint AS "relationOid",
          (SELECT oid::bigint FROM pg_database WHERE datname = current_database()) AS "databaseOid"`,
      tx.playerLinkOwnershipEpoch.findMany({ orderBy: { id: "desc" }, take: 1 }),
      tx.duskIdentityBinding.findUnique({ where: { discordUserId: link.discordUserId! }, select: { identityId: true } }),
      tx.playerLinkOwnershipEvent.findFirst({ where: { playerTag }, orderBy: { id: "desc" } }),
      tx.duskIdentityErasure.findUnique({ where: { identityId }, select: { identityId: true } }),
    ]);
    if (!clock || !epoch || epoch.historyRelationOid !== clock.relationOid || epoch.databaseOid !== clock.databaseOid ||
      !binding || binding.identityId !== identityId || !latest || latest.ownerIdentityId !== identityId || !latest.ownerProven || erasure) {
      throw new WeightLabRefusedError();
    }
  }

  /** Consumes a nonce exactly once and creates the private receipt link when association was not already done. */
  private async consumeAndLink(
    tx: Prisma.TransactionClient,
    context: { receipt: WeightLabStaffAcceptedReceipt & { evidenceDigest: string }; playerRef: string; ownerIdentityId: string; nonceHash: string | null; capturedAt: Date; weekStart: Date; linkedReceipt: boolean; admissionClaimId: string | null },
    now: Date,
  ) {
    const linked = await tx.weightLabRewardLink.findUnique({ where: { receiptId: context.receipt.receiptId } });
    if (linked) {
      if (linked.revokedAt || linked.identityId !== context.ownerIdentityId || linked.playerRef !== context.playerRef) throw new WeightLabRefusedError();
      return;
    }
    if (context.linkedReceipt || !context.nonceHash) throw new WeightLabRefusedError();
    const consumed = await tx.weightLabRewardNonce.updateMany({
      where: { nonceHash: context.nonceHash, identityId: context.ownerIdentityId, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) throw new WeightLabRefusedError();
    await tx.weightLabRewardLink.create({ data: {
      receiptId: context.receipt.receiptId, evidenceId: context.receipt.evidenceId, identityId: context.ownerIdentityId, playerRef: context.playerRef,
      nonceHash: context.nonceHash, consentedAt: now,
    } });
  }

  /** Checks first baseline, strict observation order, value history and both Weight Lab weekly caps. */
  private async rewardable(
    tx: Prisma.TransactionClient,
    context: { receipt: WeightLabStaffAcceptedReceipt & { evidenceDigest: string }; playerRef: string; ownerIdentityId: string; capturedAt: Date; weekStart: Date },
  ): Promise<boolean> {
    const duplicate = await tx.weightLabRewardObservation.findFirst({ where: { playerRef: context.playerRef, evidenceDigest: context.receipt.evidenceDigest } });
    if (duplicate) return false;
    const [latest, sameWeight, playerWeek, identityWeek] = await Promise.all([
      tx.weightLabRewardObservation.findFirst({ where: { playerRef: context.playerRef }, orderBy: [{ capturedAt: "desc" }, { id: "desc" }] }),
      tx.weightLabRewardObservation.findFirst({ where: { playerRef: context.playerRef, measuredWeight: context.receipt.measuredWeight } }),
      tx.weightLabRewardObservation.findFirst({ where: { playerRef: context.playerRef, rewardWeek: context.weekStart, rewarded: true } }),
      tx.weightLabRewardObservation.findMany({ where: { identityId: context.ownerIdentityId, rewardWeek: context.weekStart, rewarded: true }, distinct: ["playerRef"], select: { playerRef: true } }),
    ]);
    if (latest && context.capturedAt <= latest.capturedAt) throw new WeightLabRefusedError();
    if (sameWeight || playerWeek || identityWeek.length >= 5) return false;
    return true;
  }

  /** Persists an accepted but nonrewardable observation without a ledger write. */
  private async recordNonRewarded(
    context: { receipt: WeightLabStaffAcceptedReceipt & { evidenceDigest: string }; playerRef: string; ownerIdentityId: string; nonceHash: string | null; capturedAt: Date; weekStart: Date; linkedReceipt: boolean; admissionClaimId: string | null },
    now: Date,
  ): Promise<WeightLabRewardResult> {
    try {
      await prisma.$transaction(async (tx) => {
        await this.lockIdentityWeek(tx, context.ownerIdentityId, context.weekStart);
        await this.assertCurrentOwner(tx, context.receipt.playerTag, context.ownerIdentityId);
        await this.consumeAndLink(tx, context, now);
        if (!(await this.rewardable(tx, context))) {
          const duplicate = await tx.weightLabRewardObservation.findFirst({ where: { playerRef: context.playerRef, evidenceDigest: context.receipt.evidenceDigest } });
          if (duplicate) throw new WeightLabSkipRewardError("duplicate evidence");
        }
        await tx.weightLabRewardObservation.create({ data: {
          receiptId: context.receipt.receiptId, identityId: context.ownerIdentityId, playerRef: context.playerRef,
          evidenceDigest: context.receipt.evidenceDigest, capturedAt: context.capturedAt,
          measuredWeight: context.receipt.measuredWeight, rewardWeek: context.weekStart, rewarded: false,
          admissionClaimId: context.admissionClaimId,
        } });
        await tx.weightLabRewardLink.updateMany({
          where: { receiptId: context.receipt.receiptId, revokedAt: null },
          data: { admittedClaim: Prisma.DbNull },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return { outcome: "NOT_REWARDED" };
    } catch (error) {
      if (error instanceof WeightLabSkipRewardError) return { outcome: "DUPLICATE" };
      if (error instanceof WeightLabRefusedError) return { outcome: "REFUSED" };
      if ((error as { code?: string } | null)?.code === "P2002") return { outcome: "DUPLICATE" };
      throw error;
    }
  }
}

export const weightLabRewardService = new WeightLabRewardService();
