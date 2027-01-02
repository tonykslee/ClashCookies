import { createHash } from "node:crypto";
import { ChannelType, GatewayIntentBits, type Message } from "discord.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma";
import { duskLedgerService } from "../DuskLedgerService";
import { readDuskEarningControlLocked } from "../DuskEarningRuntimeControl";
import { duskEarningWeekStart, isDuskEarningRuntime } from "../DuskEarningPolicy";
import {
  DEFAULT_DISCORD_LEVEL_CONFIG,
  DISCORD_LEVEL_CURVE_VERSION,
  DISCORD_LEVEL_PRESENT_POLICY_VERSION,
  DUSK_DISCORD_LEVEL_PRIVACY_READY,
  admitLevelProgressWrite,
  isValidDiscordLevelProgressXp,
  type DiscordLevelActivityCommit,
  type DiscordLevelMessageCandidate,
  type DiscordLevelMilestoneSnapshot,
  type DiscordLevelPresentIssueRequest,
  type EffectiveDiscordLevelPresentSettingsSnapshot,
  type LevelProgressAdmission,
} from "./contracts";
import { levelFromXp, levelThreshold } from "./levelCurve";
import { issueDiscordLevelPresentAtCrossing } from "../duskPresent/DuskPresentIssuance";
import { DurableDiscordLevelActivityPolicyProvider } from "./effectiveSettings";

export const DISCORD_LEVEL_MESSAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DISCORD_LEVEL_MESSAGE_MAX_FUTURE_MS = 5_000;
export const DISCORD_LEVEL_RECEIPT_TTL_MS = 48 * 60 * 60 * 1000;
export const DISCORD_LEVEL_RECEIPT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const MIN_MESSAGE_COOLDOWN_SECONDS = 60;
const MAX_MESSAGE_COOLDOWN_SECONDS = 600;

type ActivityDb = Pick<PrismaClient, "$transaction">;

type ActivityTransaction = Pick<
  Prisma.TransactionClient,
  "discordActivityReceipt" | "discordLevelProgress" | "discordLevelMilestone" | "duskGuildEnrollment" | "$queryRaw" | "$executeRaw"
>;

export type DiscordLevelActivityChannelKind = "guild_text" | "public_thread" | "private_thread";

/** Explicit channel lineage used by the settings owner to evaluate local exclusions. */
export type DiscordLevelActivityChannelContext = {
  guildId: string;
  channelId: string;
  channelKind: DiscordLevelActivityChannelKind;
  parentChannelId: string | null;
  categoryId: string | null;
};

/** Minimal gateway channel shape used by the pure no-REST channel resolver. */
export type DiscordLevelChannelDescriptor = {
  id: string;
  type: ChannelType;
  parentId?: string | null;
};

export type DiscordLevelPolicyDecision = "allow" | "deny" | "unavailable";

/** Snapshot returned by the current guild-settings/platform policy owner. */
export type DiscordLevelActivityPolicySnapshot = {
  revision: number;
  guildDecision: DiscordLevelPolicyDecision;
  channelDecision: DiscordLevelPolicyDecision;
  levelingEnabled: boolean;
  activatedAt: Date | null;
  messageCooldownSeconds: number;
  presentsEnabled: boolean;
  weeklyPresentIssuanceCap: number;
  presentsActivatedAt: Date | null;
};

/**
 * Narrow L5 adapter. `resolve` is read-only and avoids identity work for denied input.
 * `revalidateInTransaction` must lock/re-read the authoritative guild and channel policy in `tx`,
 * return the current snapshot only when its revision equals `expectedRevision`, and fail closed
 * on unavailable policy. The service rechecks the activation timestamp against the Discord event
 * timestamp using that transactional snapshot before it writes any receipt or progress.
 */
export interface DiscordLevelActivityPolicyProvider {
  resolve(context: DiscordLevelActivityChannelContext): Promise<DiscordLevelActivityPolicySnapshot | null>;
  revalidateInTransaction(
    tx: Prisma.TransactionClient,
    context: DiscordLevelActivityChannelContext,
    expectedRevision: number,
  ): Promise<DiscordLevelActivityPolicySnapshot | null>;
}

export type DiscordLevelMilestonePresentOutcome =
  | "PRESENT_ISSUED"
  | "PRESENTS_DISABLED"
  | "MEMBER_NOT_ENROLLED"
  | "EARNING_HELD"
  | "WEEKLY_ISSUANCE_CAP";

export type DiscordLevelMilestonePersistence = {
  presentOutcome: DiscordLevelMilestonePresentOutcome;
  presentWeekStart: Date;
  presentCapSnapshot: number;
  presentPolicyVersion: string | null;
};

/**
 * L3/L5 same-transaction seam. It computes the issuance bucket and cap under its own row lock,
 * evaluates the frozen present eligibility contract, persists the final milestone through the
 * callback, and creates the present in this transaction only for PRESENT_ISSUED. It must never
 * enqueue a later award or turn a previously ineligible milestone into an award.
 */
export interface DiscordLevelPresentCrossingIssuer {
  completeCrossingInTransaction(
    tx: Prisma.TransactionClient,
    request: Omit<DiscordLevelPresentIssueRequest, "issuedThisWeek">,
    persistMilestone: (persistence: DiscordLevelMilestonePersistence) => Promise<string>,
  ): Promise<void>;
}

const durablePresentIssuer: DiscordLevelPresentCrossingIssuer = {
  async completeCrossingInTransaction(tx, request, persistMilestone) {
    const settings: EffectiveDiscordLevelPresentSettingsSnapshot = {
      guildId: request.milestone.guildId,
      revision: request.settingsRevision,
      levelingEnabled: true,
      presentsEnabled: request.presentsEnabled,
      weeklyPresentIssuanceCap: request.weeklyCap,
      levelingActivatedAt: request.levelingActivatedAt,
      presentsActivatedAt: request.presentsActivatedAt,
    };
    await issueDiscordLevelPresentAtCrossing(tx, {
      milestone: request.milestone,
      settings,
      persistMilestone,
    });
  },
};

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
  channelType: ChannelType;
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

/** Purpose: resolve only text-backed guild channels/threads and keep inherited policy IDs explicit. */
export function resolveDiscordLevelActivityChannelContext(input: {
  guildId: string | null;
  channel: DiscordLevelChannelDescriptor;
  resolveGuildChannel: (channelId: string) => DiscordLevelChannelDescriptor | null;
}): DiscordLevelActivityChannelContext | null {
  if (!input.guildId || !input.channel.id) return null;
  if (input.channel.type === ChannelType.GuildText) {
    return {
      guildId: input.guildId,
      channelId: input.channel.id,
      channelKind: "guild_text",
      parentChannelId: null,
      categoryId: input.channel.parentId ?? null,
    };
  }
  const channelKind = input.channel.type === ChannelType.PublicThread
    ? "public_thread"
    : input.channel.type === ChannelType.PrivateThread
      ? "private_thread"
      : null;
  const parentChannelId = input.channel.parentId ?? null;
  if (!channelKind || !parentChannelId) return null;
  const parent = input.resolveGuildChannel(parentChannelId);
  if (!parent || (parent.type !== ChannelType.GuildText && parent.type !== ChannelType.GuildAnnouncement)) {
    return null;
  }
  return {
    guildId: input.guildId,
    channelId: input.channel.id,
    channelKind,
    parentChannelId,
    categoryId: parent.parentId ?? null,
  };
}

/** Purpose: accept only non-command human message envelopes; channel decisions belong to the policy provider. */
export function evaluateDiscordLevelMessageEnvelope(
  envelope: MessageEnvelope,
): { accepted: true; messageDigest: string } | { accepted: false } {
  if (!envelope.guildId || envelope.bot || envelope.webhook || envelope.system || envelope.interaction) {
    return { accepted: false };
  }
  if (envelope.commandText === null || !envelope.contentIntentAvailable ||
    envelope.commandText.trimStart().startsWith("!")) return { accepted: false };
  if (!envelope.messageId || !envelope.discordUserId) return { accepted: false };
  return {
    accepted: true,
    messageDigest: createHash("sha256").update(envelope.messageId).digest("hex"),
  };
}

/** Purpose: reject stale policy, disabled features and pre-activation events from one policy snapshot. */
export function isAdmittedDiscordLevelActivityPolicy(
  policy: DiscordLevelActivityPolicySnapshot | null,
  expectedRevision: number,
  messageAt: Date,
): boolean {
  if (!policy || !Number.isSafeInteger(policy.revision) || policy.revision < 1 ||
    policy.revision !== expectedRevision || policy.guildDecision !== "allow" ||
    policy.channelDecision !== "allow" || !policy.levelingEnabled || !policy.activatedAt ||
    !Number.isFinite(policy.activatedAt.getTime()) || messageAt.getTime() < policy.activatedAt.getTime() ||
    !Number.isSafeInteger(policy.messageCooldownSeconds) ||
    policy.messageCooldownSeconds < MIN_MESSAGE_COOLDOWN_SECONDS ||
    policy.messageCooldownSeconds > MAX_MESSAGE_COOLDOWN_SECONDS ||
    typeof policy.presentsEnabled !== "boolean" ||
    !Number.isSafeInteger(policy.weeklyPresentIssuanceCap) || policy.weeklyPresentIssuanceCap < 0) return false;
  return true;
}

/** Purpose: clamp an independently validated guild cooldown to the approved range. */
export function normalizeDiscordLevelCooldownSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DISCORD_LEVEL_CONFIG.messageCooldownSeconds;
  return Math.min(MAX_MESSAGE_COOLDOWN_SECONDS, Math.max(MIN_MESSAGE_COOLDOWN_SECONDS, Math.trunc(value)));
}

/** Purpose: require monotone event time and the inclusive global guild/member cooldown boundary. */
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

/** Purpose: return only final non-issuance outcomes; null means L3 must issue/cap in this transaction. */
export function nonIssuableDiscordLevelPresentOutcome(input: {
  enrolledAt: Date | null;
  crossingAt: Date;
  presentsEnabled: boolean;
  earningHeld: boolean;
}): DiscordLevelMilestonePresentOutcome | null {
  if (!input.enrolledAt || !Number.isFinite(input.enrolledAt.getTime()) ||
    input.enrolledAt.getTime() > input.crossingAt.getTime()) return "MEMBER_NOT_ENROLLED";
  if (!input.presentsEnabled) return "PRESENTS_DISABLED";
  if (input.earningHeld) return "EARNING_HELD";
  return null;
}

/** Purpose: debounce the bounded receipt-retention query per active process. */
export function shouldRunExpiredDiscordLevelReceiptCleanup(lastCleanupAt: number, now: number): boolean {
  return Number.isFinite(now) && Number.isFinite(lastCleanupAt) &&
    (lastCleanupAt <= 0 || now - lastCleanupAt >= DISCORD_LEVEL_RECEIPT_CLEANUP_INTERVAL_MS);
}

/** Purpose: own policy admission, receipts, cooldown, XP and durable level-crossing writes. */
export class DiscordActivityService {
  private lastReceiptCleanupAt = 0;

  constructor(
    private readonly db: ActivityDb = prisma,
    private readonly ensureIdentity: (discordUserId: string) => Promise<string> = (discordUserId) =>
      duskLedgerService.ensureIdentity(discordUserId),
    private readonly policyProvider: DiscordLevelActivityPolicyProvider = new DurableDiscordLevelActivityPolicyProvider(),
    private readonly presentIssuer: DiscordLevelPresentCrossingIssuer = durablePresentIssuer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Purpose: apply filters and read policy before identity mapping or activity persistence. */
  async receiveMessage(message: Message): Promise<DiscordLevelActivityCommit | null> {
    if (!isDuskEarningRuntime()) return null;
    const receivedAt = this.now();
    const channel = message.channel;
    const guildChannels = message.guild?.channels.cache;
    const channelContext = resolveDiscordLevelActivityChannelContext({
      guildId: message.guildId,
      channel: {
        id: channel.id,
        type: channel.type,
        parentId: "parentId" in channel && typeof channel.parentId === "string" ? channel.parentId : null,
      },
      resolveGuildChannel: (channelId) => {
        const parent = guildChannels?.get(channelId);
        if (!parent) return null;
        return {
          id: parent.id,
          type: parent.type,
          parentId: "parentId" in parent && typeof parent.parentId === "string" ? parent.parentId : null,
        };
      },
    });
    if (!channelContext) return null;

    const messageAt = message.createdAt;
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
      channelType: channel.type,
      commandText: message.content,
      contentIntentAvailable: message.client.options.intents.has(GatewayIntentBits.MessageContent),
    };
    const filtered = evaluateDiscordLevelMessageEnvelope(envelope);
    if (!filtered.accepted || !isFreshDiscordLevelMessage(messageAt, receivedAt)) return null;
    const policy = await this.policyProvider.resolve(channelContext);
    if (!policy || !isAdmittedDiscordLevelActivityPolicy(policy, policy.revision, messageAt)) return null;
    if (!admitLevelProgressWrite({
      guildAllowed: policy.guildDecision === "allow",
      featureEnabled: policy.levelingEnabled,
      runtimeCanWrite: isDuskEarningRuntime(),
      privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
      requiredFiltersAvailable: policy.channelDecision === "allow",
    }).allowed) return null;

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
    return this.commit(candidate, channelContext, policy);
  }

  /** Purpose: revalidate current policy and atomically record an accepted activity message. */
  async commit(
    candidate: DiscordLevelMessageCandidate,
    channelContext: DiscordLevelActivityChannelContext,
    resolvedPolicy: DiscordLevelActivityPolicySnapshot,
  ): Promise<DiscordLevelActivityCommit | null> {
    if (!candidate.channelAllowed || !candidate.humanAuthored ||
      !candidate.nonCommand || !candidate.repeatFilterPassed ||
      !isFreshDiscordLevelMessage(candidate.messageAt, candidate.receivedAt) ||
      !/^[a-f\d]{64}$/i.test(candidate.messageDigest) ||
      !isAdmittedDiscordLevelActivityPolicy(resolvedPolicy, resolvedPolicy.revision, candidate.messageAt) ||
      !admitLevelProgressWrite({
        guildAllowed: resolvedPolicy.guildDecision === "allow",
        featureEnabled: resolvedPolicy.levelingEnabled,
        runtimeCanWrite: isDuskEarningRuntime(),
        privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
        requiredFiltersAvailable: resolvedPolicy.channelDecision === "allow",
      }).allowed) return null;

    try {
      return await this.db.$transaction(async (tx) => {
        const policy = await this.policyProvider.revalidateInTransaction(tx, channelContext, resolvedPolicy.revision);
        if (!policy || !isAdmittedDiscordLevelActivityPolicy(policy, resolvedPolicy.revision, candidate.messageAt)) return null;
        const admission: LevelProgressAdmission = admitLevelProgressWrite({
          guildAllowed: policy.guildDecision === "allow",
          featureEnabled: policy.levelingEnabled,
          runtimeCanWrite: isDuskEarningRuntime(),
          privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
          requiredFiltersAvailable: policy.channelDecision === "allow",
        });
        if (!admission.allowed) return null;
        const earningControl = await readDuskEarningControlLocked(
          tx,
          candidate.guildId,
          process.env,
          candidate.receivedAt,
        );
        const earningHeld = earningControl.controlled && !earningControl.enabled;
        return this.commitInTransaction(
          tx as ActivityTransaction,
          candidate,
          policy,
          earningHeld,
        );
      });
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "P2002") return this.duplicateCommit(candidate);
      throw error;
    }
  }

  /** Purpose: serialize same-member messages and commit receipts, XP and one milestone together. */
  private async commitInTransaction(
    tx: ActivityTransaction,
    candidate: DiscordLevelMessageCandidate,
    policy: DiscordLevelActivityPolicySnapshot,
    earningHeld: boolean,
  ): Promise<DiscordLevelActivityCommit> {
    const lockKey = `${candidate.guildId}:${candidate.identityId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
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
    if (!isDiscordLevelCooldownElapsed(lastQualifiedAt, candidate.messageAt, policy.messageCooldownSeconds)) {
      return this.progressCommit(tx, candidate, false, false, null);
    }

    const oldXp = current?.totalXp ?? 0n;
    if (!isValidDiscordLevelProgressXp(oldXp)) throw new Error("Stored Discord level progress violates its persistence invariants.");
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
      milestone = {
        guildId: candidate.guildId,
        identityId: candidate.identityId,
        level,
        crossingXp: levelThreshold(level),
        reachedAt: candidate.messageAt,
        curveVersion: DISCORD_LEVEL_CURVE_VERSION,
      };
      const enrollment = await tx.duskGuildEnrollment.findUnique({
        where: { guildId_identityId: { guildId: candidate.guildId, identityId: candidate.identityId } },
        select: { enrolledAt: true },
      });
      const enrolledAtCrossing = Boolean(enrollment && enrollment.enrolledAt.getTime() <= candidate.messageAt.getTime());
      const nonIssuableOutcome = nonIssuableDiscordLevelPresentOutcome({
        enrolledAt: enrolledAtCrossing ? enrollment!.enrolledAt : null,
        crossingAt: candidate.messageAt,
        presentsEnabled: policy.presentsEnabled,
        earningHeld,
      });
      if (!nonIssuableOutcome) {
        let persistedMilestoneId: string | null = null;
        await this.presentIssuer.completeCrossingInTransaction(
          tx as Prisma.TransactionClient,
          {
            milestone,
            enrolledAt: enrollment!.enrolledAt,
            presentsEnabled: policy.presentsEnabled,
            earningHeld,
            privacyLifecycleVerified: DUSK_DISCORD_LEVEL_PRIVACY_READY,
            weeklyCap: policy.weeklyPresentIssuanceCap,
            settingsRevision: policy.revision,
            levelingActivatedAt: policy.activatedAt?.toISOString() ?? null,
            presentsActivatedAt: policy.presentsActivatedAt?.toISOString() ?? null,
          },
          async (persistence) => {
            if (persistedMilestoneId) throw new Error("L3 crossing integration attempted to persist a milestone twice.");
            persistedMilestoneId = await this.createMilestone(tx, milestone!, persistence);
            return persistedMilestoneId;
          },
        );
        if (!persistedMilestoneId) throw new Error("L3 crossing integration returned without a durable milestone.");
      } else {
        await this.createMilestone(tx, milestone, {
          presentOutcome: nonIssuableOutcome,
          presentWeekStart: duskEarningWeekStart(candidate.messageAt),
          presentCapSnapshot: policy.weeklyPresentIssuanceCap,
          presentPolicyVersion: DISCORD_LEVEL_PRESENT_POLICY_VERSION,
        });
      }
    }
    return this.commitResult(totalXp, false, true, milestone);
  }

  /** Purpose: persist the final crossing disposition and return its ID to the same-transaction issuer. */
  private async createMilestone(
    tx: ActivityTransaction,
    milestone: DiscordLevelMilestoneSnapshot,
    persistence: DiscordLevelMilestonePersistence,
  ): Promise<string> {
    const row = await tx.discordLevelMilestone.create({
      data: {
        ...milestone,
        presentOutcome: persistence.presentOutcome,
        presentWeekStart: persistence.presentWeekStart,
        presentCapSnapshot: persistence.presentCapSnapshot,
        presentPolicyVersion: persistence.presentPolicyVersion,
      },
      select: { id: true },
    });
    return row.id;
  }

  /** Purpose: run one bounded expiry sweep per process interval rather than per message. */
  private async deleteExpiredReceipts(tx: ActivityTransaction, now: Date): Promise<void> {
    const nowMs = now.getTime();
    if (!shouldRunExpiredDiscordLevelReceiptCleanup(this.lastReceiptCleanupAt, nowMs)) return;
    this.lastReceiptCleanupAt = nowMs;
    await tx.$executeRaw`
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

  /** Purpose: read current progress for idempotent duplicates without modifying the row. */
  private async duplicateCommit(candidate: DiscordLevelMessageCandidate): Promise<DiscordLevelActivityCommit> {
    return this.db.$transaction(async (tx) => this.progressCommit(
      tx as ActivityTransaction,
      candidate,
      true,
      false,
      null,
    ));
  }

  /** Purpose: read the current XP authority for duplicate and cooldown-rejected outcomes. */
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
