import { createHash } from "node:crypto";
import { ChannelType, GatewayIntentBits, type Message } from "discord.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma";
import { duskLedgerService } from "../DuskLedgerService";
import { readDuskEarningControlLocked } from "../DuskEarningRuntimeControl";
import { platformGuildAccess } from "../PlatformGuildAccess";
import { isDuskEarningRuntime } from "../DuskEarningPolicy";
import {
  DEFAULT_DISCORD_LEVEL_CONFIG,
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  evaluateLevelProgressAdmission,
  type DiscordLevelActivityCommit,
  type DiscordLevelMessageCandidate,
  type DiscordLevelMilestoneSnapshot,
  type LevelProgressAdmission,
} from "./contracts";
import { levelFromXp, levelThreshold } from "./levelCurve";

export const DISCORD_LEVEL_MESSAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DISCORD_LEVEL_MESSAGE_MAX_FUTURE_MS = 5_000;
export const DISCORD_LEVEL_RECEIPT_TTL_MS = 48 * 60 * 60 * 1000;
const MIN_MESSAGE_COOLDOWN_SECONDS = 60;
const MAX_MESSAGE_COOLDOWN_SECONDS = 600;

type ActivityDb = Pick<PrismaClient, "$transaction">;

type ActivityTransaction = Pick<
  Prisma.TransactionClient,
  "discordActivityReceipt" | "discordLevelProgress" | "discordLevelMilestone" | "duskGuildEnrollment" | "$queryRaw" | "$executeRaw"
>;

type MessageEnvelope = {
  guildId: string | null;
  discordUserId: string;
  messageId: string;
  messageAt: Date;
  receivedAt: Date;
  bot: boolean;
  webhook: boolean;
  system: boolean;
  interaction: boolean;
  channelType: ChannelType | null;
  commandText: string | null;
  contentIntentAvailable: boolean;
};

/** Purpose: apply the approved event-time window without retaining any message content. */
export function isFreshDiscordLevelMessage(messageAt: Date, receivedAt: Date): boolean {
  const eventMs = messageAt.getTime();
  const receiveMs = receivedAt.getTime();
  return Number.isFinite(eventMs) && Number.isFinite(receiveMs) &&
    eventMs >= receiveMs - DISCORD_LEVEL_MESSAGE_MAX_AGE_MS &&
    eventMs <= receiveMs + DISCORD_LEVEL_MESSAGE_MAX_FUTURE_MS;
}

/** Purpose: accept only supported human guild text messages after content-dependent filters are available. */
export function evaluateDiscordLevelMessageEnvelope(
  envelope: MessageEnvelope,
  channelPolicyAvailable: boolean,
): { accepted: true; messageDigest: string } | { accepted: false } {
  if (!envelope.guildId || envelope.bot || envelope.webhook || envelope.system || envelope.interaction) {
    return { accepted: false };
  }
  if (envelope.channelType !== ChannelType.GuildText || !channelPolicyAvailable || !envelope.contentIntentAvailable) {
    return { accepted: false };
  }
  if (envelope.commandText === null || envelope.commandText.trimStart().startsWith("!")) {
    return { accepted: false };
  }
  if (!envelope.messageId || !envelope.discordUserId) return { accepted: false };
  return {
    accepted: true,
    messageDigest: createHash("sha256").update(envelope.messageId).digest("hex"),
  };
}

/** Purpose: clamp persisted guild settings to the approved 60–600 second range. */
export function normalizeDiscordLevelCooldownSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DISCORD_LEVEL_CONFIG.messageCooldownSeconds;
  return Math.min(MAX_MESSAGE_COOLDOWN_SECONDS, Math.max(MIN_MESSAGE_COOLDOWN_SECONDS, Math.trunc(value)));
}

/** Purpose: require both monotone event time and the inclusive cooldown boundary. */
export function isDiscordLevelCooldownElapsed(
  lastQualifiedAt: Date | null,
  messageAt: Date,
  cooldownSeconds: number,
): boolean {
  if (!lastQualifiedAt) return Number.isFinite(messageAt.getTime());
  const previousMs = lastQualifiedAt.getTime();
  const eventMs = messageAt.getTime();
  return Number.isFinite(previousMs) && Number.isFinite(eventMs) && eventMs > previousMs &&
    eventMs - previousMs >= normalizeDiscordLevelCooldownSeconds(cooldownSeconds) * 1000;
}

/** Purpose: own one-message receipts, the guild/member cooldown, XP and durable crossing writes. */
export class DiscordActivityService {
  constructor(
    private readonly db: ActivityDb = prisma,
    private readonly ensureIdentity: (discordUserId: string) => Promise<string> = (discordUserId) =>
      duskLedgerService.ensureIdentity(discordUserId),
    private readonly channelPolicyAvailable: () => boolean = () => false,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Purpose: reject the default-off/privacy-blocked path before identity or activity database access. */
  async receiveMessage(message: Message): Promise<DiscordLevelActivityCommit | null> {
    const receivedAt = this.now();
    const messageAt = message.createdAt;
    const channelType = message.channel.type;
    const envelope: MessageEnvelope = {
      guildId: message.guildId,
      discordUserId: message.author.id,
      messageId: message.id,
      messageAt,
      receivedAt,
      bot: message.author.bot,
      webhook: Boolean(message.webhookId),
      system: message.system,
      interaction: Boolean(message.interactionMetadata),
      channelType,
      commandText: message.content,
      contentIntentAvailable: message.client.options.intents.has(GatewayIntentBits.MessageContent),
    };
    const filtered = evaluateDiscordLevelMessageEnvelope(envelope, this.channelPolicyAvailable());
    if (!filtered.accepted || !isFreshDiscordLevelMessage(messageAt, receivedAt)) return null;

    const admission = this.admissionFor(message.guildId, filtered.accepted);
    if (!admission.allowed) return null;

    const identityId = await this.ensureIdentity(message.author.id);
    const candidate: DiscordLevelMessageCandidate = {
      guildId: message.guildId!,
      identityId,
      messageDigest: filtered.messageDigest,
      messageAt,
      receivedAt,
      channelAllowed: true,
      humanAuthored: true,
      nonCommand: true,
      repeatFilterPassed: true,
    };
    return this.commit(candidate, admission);
  }

  /** Purpose: apply immutable L1 admission before any receipt, progress, or milestone write. */
  admissionFor(
    guildId: string | null,
    requiredFiltersAvailable: boolean,
    featureEnabled = DEFAULT_DISCORD_LEVEL_CONFIG.levelingEnabled,
  ): LevelProgressAdmission {
    return evaluateLevelProgressAdmission({
      guildAllowed: Boolean(guildId && platformGuildAccess.allows(guildId)),
      featureEnabled,
      runtimeCanWrite: isDuskEarningRuntime(),
      privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
      requiredFiltersAvailable,
    });
  }

  /** Purpose: atomically deduplicate an event and update accepted progress at one XP per message. */
  async commit(
    candidate: DiscordLevelMessageCandidate,
    admission: LevelProgressAdmission,
    configuredCooldownSeconds = DEFAULT_DISCORD_LEVEL_CONFIG.messageCooldownSeconds,
  ): Promise<DiscordLevelActivityCommit | null> {
    if (!admission.allowed || !DUSK_DISCORD_LEVEL_PRIVACY_READY || !candidate.channelAllowed ||
      !candidate.humanAuthored || !candidate.nonCommand || !candidate.repeatFilterPassed ||
      !isFreshDiscordLevelMessage(candidate.messageAt, candidate.receivedAt) ||
      !/^[a-f\d]{64}$/i.test(candidate.messageDigest)) return null;

    const cooldownSeconds = normalizeDiscordLevelCooldownSeconds(configuredCooldownSeconds);
    try {
      return await this.db.$transaction(async (tx) => this.commitInTransaction(
        tx as ActivityTransaction,
        candidate,
        cooldownSeconds,
      ));
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "P2002") {
        return this.duplicateCommit(candidate);
      }
      throw error;
    }
  }

  /** Purpose: serialize same-member events and leave cooldown timestamps untouched on rejection. */
  private async commitInTransaction(
    tx: ActivityTransaction,
    candidate: DiscordLevelMessageCandidate,
    cooldownSeconds: number,
  ): Promise<DiscordLevelActivityCommit> {
    const earningControl = await readDuskEarningControlLocked(
      tx as Prisma.TransactionClient,
      candidate.guildId,
      process.env,
      candidate.receivedAt,
    );
    if (earningControl.controlled && !earningControl.enabled) {
      return this.progressCommit(tx, candidate, false, false, null);
    }
    const lockKey = `${candidate.guildId}:${candidate.identityId}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const duplicate = await tx.discordActivityReceipt.findUnique({
      where: { guildId_messageDigest: { guildId: candidate.guildId, messageDigest: candidate.messageDigest } },
      select: { id: true },
    });
    if (duplicate) return this.progressCommit(tx, candidate, true, false, null);

    await tx.discordActivityReceipt.create({
      data: {
        guildId: candidate.guildId,
        identityId: candidate.identityId,
        messageDigest: candidate.messageDigest,
        messageAt: candidate.messageAt,
        expiresAt: new Date(candidate.receivedAt.getTime() + DISCORD_LEVEL_RECEIPT_TTL_MS),
      },
      select: { id: true },
    });
    await this.deleteExpiredReceipts(tx, candidate.receivedAt);

    const current = await tx.discordLevelProgress.findUnique({
      where: { guildId_identityId: { guildId: candidate.guildId, identityId: candidate.identityId } },
      select: { totalXp: true, lastQualifiedAt: true },
    });
    const lastQualifiedAt = current?.lastQualifiedAt ?? null;
    if (!isDiscordLevelCooldownElapsed(lastQualifiedAt, candidate.messageAt, cooldownSeconds)) {
      return this.progressCommit(tx, candidate, false, false, null);
    }

    const oldXp = current?.totalXp ?? 0n;
    const totalXp = oldXp + 1n;
    const level = levelFromXp(totalXp);
    await tx.discordLevelProgress.upsert({
      where: { guildId_identityId: { guildId: candidate.guildId, identityId: candidate.identityId } },
      create: { guildId: candidate.guildId, identityId: candidate.identityId, totalXp, lastQualifiedAt: candidate.messageAt },
      update: { totalXp, lastQualifiedAt: candidate.messageAt },
      select: { totalXp: true },
    });

    let milestone: DiscordLevelMilestoneSnapshot | null = null;
    const previousLevel = levelFromXp(oldXp);
    if (level > previousLevel) {
      const enrollment = await tx.duskGuildEnrollment.findUnique({
        where: { guildId_identityId: { guildId: candidate.guildId, identityId: candidate.identityId } },
        select: { enrolledAt: true },
      });
      const enrolledAtCrossing = Boolean(enrollment && enrollment.enrolledAt.getTime() <= candidate.messageAt.getTime());
      milestone = {
        guildId: candidate.guildId,
        identityId: candidate.identityId,
        level,
        crossingXp: levelThreshold(level),
        reachedAt: candidate.messageAt,
        curveVersion: "discord-level-v1",
      };
      await tx.discordLevelMilestone.create({
        data: {
          ...milestone,
          presentOutcome: enrolledAtCrossing ? "PRESENTS_DISABLED" : "MEMBER_NOT_ENROLLED",
          presentWeekStart: null,
          presentCapSnapshot: null,
          presentPolicyVersion: null,
        },
        select: { id: true },
      });
    }
    return this.commitResult(totalXp, false, true, milestone);
  }

  /** Purpose: remove a bounded batch of expired message receipts without storing message content. */
  private async deleteExpiredReceipts(tx: ActivityTransaction, now: Date): Promise<void> {
    await tx.$queryRaw`
      WITH expired AS (
        SELECT "id" FROM "DiscordActivityReceipt"
        WHERE "expiresAt" < ${now}
        ORDER BY "expiresAt"
        LIMIT 100
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM "DiscordActivityReceipt" receipt
      USING expired
      WHERE receipt."id" = expired."id"
    `;
  }

  /** Purpose: return an idempotent duplicate result without changing progress. */
  private async duplicateCommit(candidate: DiscordLevelMessageCandidate): Promise<DiscordLevelActivityCommit> {
    return this.db.$transaction(async (tx) => this.progressCommit(
      tx as ActivityTransaction,
      candidate,
      true,
      false,
      null,
    ));
  }

  /** Purpose: read the current state for duplicate and cooldown-rejected outcomes. */
  private async progressCommit(
    tx: ActivityTransaction,
    candidate: DiscordLevelMessageCandidate,
    duplicate: boolean,
    qualified: boolean,
    milestone: DiscordLevelMilestoneSnapshot | null,
  ): Promise<DiscordLevelActivityCommit> {
    const row = await tx.discordLevelProgress.findUnique({
      where: { guildId_identityId: { guildId: candidate.guildId, identityId: candidate.identityId } },
      select: { totalXp: true },
    });
    return this.commitResult(row?.totalXp ?? 0n, duplicate, qualified, milestone);
  }

  /** Purpose: derive level and within-level progress from the sole stored XP authority. */
  private commitResult(
    totalXp: bigint,
    duplicate: boolean,
    qualified: boolean,
    milestone: DiscordLevelMilestoneSnapshot | null,
  ): DiscordLevelActivityCommit {
    const level = levelFromXp(totalXp);
    return {
      duplicate,
      qualified,
      totalXp,
      level,
      progressXp: totalXp - levelThreshold(level),
      nextLevelXp: levelThreshold(level + 1),
      milestone,
    };
  }
}

export const discordActivityService = new DiscordActivityService();
