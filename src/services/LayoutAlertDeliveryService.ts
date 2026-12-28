import { platformGuildAccess } from "./PlatformGuildAccess";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  type Client,
} from "discord.js";
import { LayoutAlertDeliveryStatus, LayoutAlertMode } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { formatError } from "../helper/formatError";
import { dozzleLog } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { buildDiscordJumpUrl } from "./LayoutPostPublicationService";
import { deriveLayoutFreshnessTimestamp } from "./LayoutService";
import { BotLogChannelService } from "./BotLogChannelService";
import {
  LAYOUT_ALERT_TARGET_INCLUDE,
  resolveEffectiveLayoutAlert,
  type EffectiveLayoutAlert,
  type LayoutAlertConfigRow,
  type LayoutAlertSettings,
  type LayoutAlertTarget,
  type LayoutCollectionAlertRow,
} from "./LayoutAlertPolicy";
import { SHARED_FWA_COLLECTIONS } from "./LayoutCollectionService";
import { LAYOUT_ESTIMATED_LIFETIME_DAYS } from "./LayoutFreshness";
import { parseClashLayoutLink } from "./ClashLayoutLinkService";
import {
  resolvePollingMode,
  resolveRuntimeEnvironment,
  type PollingMode,
  type RuntimeEnvironment,
} from "./PollingModeService";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALE_CLAIM_MS = 5 * 60 * 1000;
const DEFAULT_FAILED_RETRY_MS = 6 * 60 * 60 * 1000;
const MAX_FAILURE_REASON_LENGTH = 300;
const MAX_MESSAGE_LENGTH = 1_900;

type LayoutAlertRecord = LayoutAlertTarget & {
  id: string;
  layoutLink: string;
  title: string | null;
  lastConfirmedAt: Date | null;
  submittedAt: Date | null;
  brokenAt?: Date | null;
  postedByDiscordUserId: string | null;
};

type LayoutAlertCandidate = { layout: LayoutAlertRecord; config: LayoutAlertConfigRow | null };

type ActiveAlert = Extract<EffectiveLayoutAlert, { source: "own" | "default" }>;

type LayoutAlertDeliveryRow = {
  id: string;
  status: LayoutAlertDeliveryStatus;
  claimToken: string | null;
  claimedAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
};

type LayoutAlertDeliveryDb = {
  layoutAlertConfig: {
    findMany: (args?: unknown) => Promise<(LayoutAlertConfigRow & { layout: LayoutAlertRecord })[]>;
    findUnique: (args: unknown) => Promise<LayoutAlertConfigRow | null>;
  };
  layoutCollectionAlert: {
    findMany: (args?: unknown) => Promise<LayoutCollectionAlertRow[]>;
  };
  layoutRecord: {
    findUnique: (args: unknown) => Promise<LayoutAlertRecord | null>;
    findMany: (args: unknown) => Promise<(LayoutAlertRecord & { alertConfig: LayoutAlertConfigRow | null })[]>;
  };
  layoutAlertDelivery: {
    findUnique: (args: unknown) => Promise<LayoutAlertDeliveryRow | null>;
    create: (args: unknown) => Promise<LayoutAlertDeliveryRow>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
  };
  $transaction: <T>(callback: (tx: LayoutAlertDeliveryDb) => Promise<T>) => Promise<T>;
};

type AlertPayload = {
  content: string;
  components: ActionRowBuilder<ButtonBuilder>[];
  allowedMentions: { parse: []; users?: string[]; roles?: string[] };
};

type SendableChannel = {
  guildId?: string | null;
  guild?: { roles?: { cache?: { has: (id: string) => boolean } } };
  isTextBased?: () => boolean;
  isThread?: () => boolean;
  permissionsFor?: (user: unknown) => { has: (flags: bigint[]) => boolean } | null;
  send?: (payload: AlertPayload) => Promise<{ id?: string | null }>;
};

type SendableUser = {
  send?: (payload: AlertPayload) => Promise<{ id?: string | null }>;
};

export type LayoutAlertDeliveryClient = Pick<Client, "channels" | "users"> & { user?: Client["user"] };

export type LayoutAlertDeliveryCounts = {
  configs: number;
  eligibleLayouts: number;
  eligibleTargets: number;
  claimed: number;
  sent: number;
  failed: number;
  deduped: number;
  retryDeferred: number;
  recentClaims: number;
  superseded: number;
  unknownFreshness: number;
  notDue: number;
  missingRouting: number;
  skipped: number;
};

export type LayoutAlertDeliveryResult = {
  counts: LayoutAlertDeliveryCounts;
  durationMs: number;
  skippedReason?: "mirror" | "staging" | "non_production";
};

type LayoutAlertDeliveryDependencies = {
  db?: LayoutAlertDeliveryDb;
  botLogChannelService?: Pick<BotLogChannelService, "getChannelIdForType">;
  clock?: () => Date;
  randomUUID?: () => string;
  staleClaimMs?: number;
  failedRetryMs?: number;
  homeGuildId?: string | null;
};

type ClaimResult =
  | { kind: "claimed"; id: string; claimToken: string; retry: boolean; attempt: number }
  | { kind: "deduped" }
  | { kind: "retry_deferred" }
  | { kind: "recent_claim" }
  | { kind: "superseded" }
  | { kind: "contended" };

type DeliveryTarget = "DM" | "CHANNEL";

function emptyCounts(): LayoutAlertDeliveryCounts {
  return {
    configs: 0,
    eligibleLayouts: 0,
    eligibleTargets: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    deduped: 0,
    retryDeferred: 0,
    recentClaims: 0,
    superseded: 0,
    unknownFreshness: 0,
    notDue: 0,
    missingRouting: 0,
    skipped: 0,
  };
}

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function isP2002(error: unknown): boolean {
  return String((error as { code?: unknown } | null | undefined)?.code ?? "") === "P2002";
}

function boundedFailureReason(error: unknown): string {
  return formatError(error).replace(/https?:\/\/\S+/gi, "[url]").slice(0, MAX_FAILURE_REASON_LENGTH);
}

function failureCode(error: unknown): string {
  const code = String((error as { code?: unknown } | null | undefined)?.code ?? "").trim();
  return (code || "DELIVERY_FAILED").slice(0, 100);
}

function destinationIdFromError(error: unknown): string | null {
  const value = (error as { destinationId?: unknown } | null | undefined)?.destinationId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function completeProvenance(layout: LayoutAlertTarget): boolean {
  return Boolean(
    layout.discordGuildId?.trim() &&
      layout.discordChannelId?.trim() &&
      layout.discordMessageId?.trim(),
  );
}

function targetsForMode(mode: LayoutAlertMode): DeliveryTarget[] {
  if (mode === LayoutAlertMode.DM) return ["DM"];
  if (mode === LayoutAlertMode.BOTH) return ["DM", "CHANNEL"];
  return ["CHANNEL"];
}

function modeIncludesTarget(mode: LayoutAlertMode, target: DeliveryTarget): boolean {
  return targetsForMode(mode).includes(target);
}

export function buildLayoutAlertMessage(input: {
  layout: Pick<LayoutAlertRecord, "id" | "layoutLink" | "title" | "lastConfirmedAt"> & LayoutAlertTarget;
  collectionName: string | null;
  days: number;
  freshnessAnchor: Date;
  mentions: string[];
}): Pick<AlertPayload, "content" | "components"> {
  const { layout, collectionName } = input;
  const parsed = parseClashLayoutLink(layout.layoutLink);
  const kind = parsed.layoutKind.replace(/[-_]+/g, " ").toUpperCase();
  const name = collectionName
    ? `${collectionName}, TH${parsed.townHall}`
    : (layout.title?.trim() || `TH${parsed.townHall} ${kind}`).slice(0, 200);
  const anchor = Math.floor(input.freshnessAnchor.getTime() / 1000);
  const expires = anchor + (LAYOUT_ESTIMATED_LIFETIME_DAYS * DAY_MS) / 1000;
  const content = [
    [`⚠️ **${name} may expire soon**`, ...input.mentions].join(" "),
    `Not confirmed for ${input.days} days. ${layout.lastConfirmedAt ? "Last confirmed" : "Added"} <t:${anchor}:R>. It is expected to expire around <t:${expires}:D>.`,
    "If it still works, mark it refreshed in `/layout-admin`. If the game says the link is invalid, replace it there.",
    ...(completeProvenance(layout)
      ? [`[View canonical post](${buildDiscordJumpUrl(layout.discordGuildId!, layout.discordChannelId!, layout.discordMessageId!)})`]
      : []),
  ].join("\n").slice(0, MAX_MESSAGE_LENGTH);
  const open = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open Layout").setURL(layout.layoutLink);
  return { content, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(open)] };
}

function botMaySend(channel: SendableChannel, botUser: unknown): boolean {
  if (!botUser || typeof channel.permissionsFor !== "function") return true;
  const send = channel.isThread?.()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  return channel.permissionsFor(botUser)?.has([PermissionFlagsBits.ViewChannel, send]) === true;
}

/** Purpose: durably claim and deliver one independent alert per layout freshness episode and target. */
export class LayoutAlertDeliveryService {
  private readonly db: LayoutAlertDeliveryDb;
  private readonly botLogChannelService: Pick<BotLogChannelService, "getChannelIdForType">;
  private readonly clock: () => Date;
  private readonly randomUUID: () => string;
  private readonly staleClaimMs: number;
  private readonly failedRetryMs: number;
  private readonly homeGuildId: string;

  constructor(dependencies: LayoutAlertDeliveryDependencies = {}) {
    this.db = dependencies.db ?? (prisma as unknown as LayoutAlertDeliveryDb);
    this.botLogChannelService = dependencies.botLogChannelService ?? new BotLogChannelService();
    this.clock = dependencies.clock ?? (() => new Date());
    this.randomUUID = dependencies.randomUUID ?? randomUUID;
    this.staleClaimMs = Math.max(1, dependencies.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS);
    this.failedRetryMs = Math.max(1, dependencies.failedRetryMs ?? DEFAULT_FAILED_RETRY_MS);
    this.homeGuildId = String(dependencies.homeGuildId ?? process.env.GUILD_ID ?? "").trim();
  }

  async evaluateAndDeliver(input: {
    client: LayoutAlertDeliveryClient;
    now?: Date;
    pollingMode?: PollingMode;
    runtimeEnvironment?: RuntimeEnvironment;
  }): Promise<LayoutAlertDeliveryResult> {
    const startedAt = Date.now();
    const counts = emptyCounts();
    const now = input.now ?? this.clock();
    const pollingMode = input.pollingMode ?? resolvePollingMode();
    const runtimeEnvironment = input.runtimeEnvironment ?? resolveRuntimeEnvironment();
    const configuredPollingMode = resolvePollingMode();
    if (pollingMode !== "active" || configuredPollingMode !== "active") {
      counts.skipped = 1;
      dozzleLog.debug("[layout-alert] cycle_skipped reason=mirror");
      return {
        counts,
        durationMs: Date.now() - startedAt,
        skippedReason: "mirror",
      };
    }
    if (runtimeEnvironment !== "prod") {
      counts.skipped = 1;
      const skippedReason = runtimeEnvironment === "staging" ? "staging" : "non_production";
      dozzleLog.debug(`[layout-alert] cycle_skipped reason=${skippedReason}`);
      return { counts, durationMs: Date.now() - startedAt, skippedReason };
    }
    if (!isValidDate(now)) {
      counts.skipped = 1;
      dozzleLog.warn("[layout-alert] cycle_skipped reason=invalid_clock");
      return { counts, durationMs: Date.now() - startedAt };
    }

    const { candidates, defaults } = await this.loadCandidates();
    counts.configs = candidates.filter((candidate) => candidate.config).length;

    for (const candidate of candidates) {
      try {
        await this.evaluateCandidate({ candidate, defaults, client: input.client, now, counts });
      } catch (error) {
        counts.skipped += 1;
        dozzleLog.warn(`[layout-alert] config_skipped layout_id=${candidate.layout.id} reason=${failureCode(error)}`);
      }
    }

    this.logCycle(counts, startedAt);
    return { counts, durationMs: Date.now() - startedAt };
  }

  /** Purpose: every layout with its own alert, plus those a collection default may cover. */
  private async loadCandidates(): Promise<{ candidates: LayoutAlertCandidate[]; defaults: LayoutCollectionAlertRow[] }> {
    const [configs, defaults] = await Promise.all([
      this.db.layoutAlertConfig.findMany({
        include: { layout: { include: LAYOUT_ALERT_TARGET_INCLUDE } },
      }),
      this.db.layoutCollectionAlert.findMany(),
    ]);
    const candidates = new Map<string, LayoutAlertCandidate>(
      configs.map(({ layout, ...config }) => [layout.id, { layout, config }]),
    );
    if (defaults.length > 0) {
      const keys = defaults.map((row) => row.collectionKey);
      const fwaTypes = SHARED_FWA_COLLECTIONS.filter((c) => keys.includes(c.id)).map((c) => c.fwaType);
      const covered = await this.db.layoutRecord.findMany({
        where: {
          OR: [
            { collectionEntries: { some: { collectionId: { in: keys } } } },
            { fwaLayouts: { some: { Type: { in: fwaTypes } } } },
          ],
        },
        include: { ...LAYOUT_ALERT_TARGET_INCLUDE, alertConfig: true },
      });
      for (const { alertConfig, ...layout } of covered) {
        candidates.set(layout.id, { layout, config: alertConfig });
      }
    }
    return { candidates: [...candidates.values()], defaults };
  }

  private async evaluateCandidate(input: {
    candidate: LayoutAlertCandidate;
    defaults: LayoutCollectionAlertRow[];
    client: LayoutAlertDeliveryClient;
    now: Date;
    counts: LayoutAlertDeliveryCounts;
  }): Promise<void> {
    const { layout, config } = input.candidate;
    const alert = resolveEffectiveLayoutAlert({
      layout,
      config,
      defaults: input.defaults,
      homeGuildId: this.homeGuildId,
    });
    if (alert.source !== "own" && alert.source !== "default") return;
    if (!alert.guildId) {
      input.counts.missingRouting += 1;
      return;
    }
    if (!platformGuildAccess.allows(alert.guildId)) return;
    const freshnessAnchor = deriveLayoutFreshnessTimestamp(layout);
    if (!freshnessAnchor || !isValidDate(freshnessAnchor)) {
      input.counts.unknownFreshness += 1;
      return;
    }
    if (freshnessAnchor.getTime() > input.now.getTime()) {
      input.counts.unknownFreshness += 1;
      return;
    }
    // A link already marked not working needs no warning that it may stop working.
    if (layout.brokenAt || input.now.getTime() < freshnessAnchor.getTime() + alert.settings.days * DAY_MS) {
      input.counts.notDue += 1;
      return;
    }
    const targets = targetsForMode(alert.settings.mode);
    if (alert.settings.mode === LayoutAlertMode.CUSTOM_CHANNEL && !alert.settings.customChannelId?.trim()) {
      input.counts.missingRouting += 1;
      dozzleLog.warn(`[layout-alert] routing_missing layout_id=${layout.id} target=CHANNEL reason=missing_custom_channel`);
      return;
    }
    input.counts.eligibleLayouts += 1;
    input.counts.eligibleTargets += targets.length;

    for (const target of targets) {
      const claim = await this.claim({ layoutId: layout.id, freshnessAnchor, target, now: input.now });
      if (claim.kind === "deduped") {
        input.counts.deduped += 1;
        continue;
      }
      if (claim.kind === "retry_deferred") {
        input.counts.retryDeferred += 1;
        continue;
      }
      if (claim.kind === "recent_claim") {
        input.counts.recentClaims += 1;
        continue;
      }
      if (claim.kind === "superseded") {
        input.counts.superseded += 1;
        continue;
      }
      if (claim.kind === "contended") continue;
      input.counts.claimed += 1;
      await this.deliver({
        claim,
        target,
        layoutId: layout.id,
        freshnessAnchor,
        client: input.client,
        now: input.now,
        counts: input.counts,
      });
    }
  }

  private async claim(input: {
    layoutId: string;
    freshnessAnchor: Date;
    target: DeliveryTarget;
    now: Date;
  }): Promise<ClaimResult> {
    try {
      return await this.db.$transaction(async (tx) => {
        const existing = await tx.layoutAlertDelivery.findUnique({
          where: {
            layoutId_freshnessAnchorAt_target: {
              layoutId: input.layoutId,
              freshnessAnchorAt: input.freshnessAnchor,
              target: input.target,
            },
          },
        });
        if (existing?.status === LayoutAlertDeliveryStatus.SENT) return { kind: "deduped" };
        if (existing?.status === LayoutAlertDeliveryStatus.SUPERSEDED) return { kind: "superseded" };
        if (
          existing?.status === LayoutAlertDeliveryStatus.CLAIMED &&
          existing.claimedAt instanceof Date &&
          existing.claimedAt.getTime() > input.now.getTime() - this.staleClaimMs
        ) {
          return { kind: "recent_claim" };
        }
        if (
          existing?.status === LayoutAlertDeliveryStatus.FAILED &&
          existing.lastAttemptAt instanceof Date &&
          existing.lastAttemptAt.getTime() > input.now.getTime() - this.failedRetryMs
        ) {
          return { kind: "retry_deferred" };
        }

        const claimToken = this.randomUUID();
        if (!existing) {
          const created = await tx.layoutAlertDelivery.create({
            data: {
              layoutId: input.layoutId,
              freshnessAnchorAt: input.freshnessAnchor,
              target: input.target,
              status: LayoutAlertDeliveryStatus.CLAIMED,
              claimToken,
              claimedAt: input.now,
              lastAttemptAt: input.now,
              attemptCount: 1,
            },
          });
          return { kind: "claimed", id: created.id, claimToken, retry: false, attempt: 1 };
        }
        const update = await tx.layoutAlertDelivery.updateMany({
          where: {
            id: existing.id,
            OR: [
              { status: LayoutAlertDeliveryStatus.FAILED, lastAttemptAt: null },
              {
                status: LayoutAlertDeliveryStatus.FAILED,
                lastAttemptAt: { lte: new Date(input.now.getTime() - this.failedRetryMs) },
              },
              { status: LayoutAlertDeliveryStatus.CLAIMED, claimedAt: null },
              {
                status: LayoutAlertDeliveryStatus.CLAIMED,
                claimedAt: { lte: new Date(input.now.getTime() - this.staleClaimMs) },
              },
            ],
          },
          data: {
            status: LayoutAlertDeliveryStatus.CLAIMED,
            claimToken,
            claimedAt: input.now,
            lastAttemptAt: input.now,
            attemptCount: { increment: 1 },
            failureCode: null,
            failureReason: null,
          },
        });
        return update.count === 1
          ? { kind: "claimed", id: existing.id, claimToken, retry: true, attempt: existing.attemptCount + 1 }
          : { kind: "contended" };
      });
    } catch (error) {
      if (isP2002(error)) return { kind: "contended" };
      throw error;
    }
  }

  private async deliver(input: {
    claim: Extract<ClaimResult, { kind: "claimed" }>;
    target: DeliveryTarget;
    layoutId: string;
    freshnessAnchor: Date;
    client: LayoutAlertDeliveryClient;
    now: Date;
    counts: LayoutAlertDeliveryCounts;
  }): Promise<void> {
    let destinationId: string | null = null;
    try {
      const source = await this.revalidateSource(input);
      if (source.kind === "superseded") {
        input.counts.superseded += 1;
        return;
      }
      if (source.kind === "policy_changed") {
        await this.markFailed(input, source.code, source.reason, null);
        input.counts.failed += 1;
        dozzleLog.warn(
          `[layout-alert] delivery_failed delivery_id=${input.claim.id} layout_id=${input.layoutId} target=${input.target} attempt=${input.claim.attempt} failure_code=${source.code}`,
        );
        return;
      }

      const route = await this.resolveDestination({
        target: input.target,
        alert: source.alert,
        layout: source.layout,
        client: input.client,
      });
      destinationId = route.destinationId;
      const message = buildLayoutAlertMessage({
        layout: source.layout,
        collectionName: source.alert.collectionName,
        days: source.alert.settings.days,
        freshnessAnchor: input.freshnessAnchor,
        mentions: route.mentions,
      });
      if (!platformGuildAccess.allows(source.alert.guildId)) throw new Error("Guild delivery unavailable");
      const sent = await route.send(message);
      const finalized = await this.db.layoutAlertDelivery.updateMany({
        where: { id: input.claim.id, status: LayoutAlertDeliveryStatus.CLAIMED, claimToken: input.claim.claimToken },
        data: {
          status: LayoutAlertDeliveryStatus.SENT,
          sentAt: input.now,
          destinationId,
          discordMessageId: sent?.id ?? null,
          claimToken: null,
          claimedAt: null,
          failureCode: null,
          failureReason: null,
        },
      });
      if (finalized.count !== 1) throw new Error("Alert sent but its delivery claim could not be finalized.");
      input.counts.sent += 1;
      dozzleLog.info(
        `[layout-alert] delivery_sent delivery_id=${input.claim.id} layout_id=${input.layoutId} target=${input.target} destination_id=${destinationId} message_id=${sent?.id ?? "none"}`,
      );
    } catch (error) {
      input.counts.failed += 1;
      destinationId = destinationId ?? destinationIdFromError(error);
      const code = failureCode(error);
      if (["MISSING_DEFAULT_CHANNEL", "MISSING_CUSTOM_CHANNEL", "INVALID_ALERT_CHANNEL"].includes(code)) {
        input.counts.missingRouting += 1;
        dozzleLog.warn(
          `[layout-alert] routing_missing layout_id=${input.layoutId} target=${input.target} failure_code=${code}`,
        );
      }
      await this.markFailed(input, code, boundedFailureReason(error), destinationId);
      dozzleLog.warn(
        `[layout-alert] delivery_failed delivery_id=${input.claim.id} layout_id=${input.layoutId} target=${input.target} attempt=${input.claim.attempt} failure_code=${code}`,
      );
    }
  }

  private async revalidateSource(input: {
    claim: Extract<ClaimResult, { kind: "claimed" }>;
    layoutId: string;
    freshnessAnchor: Date;
    target: DeliveryTarget;
  }): Promise<
    | { kind: "ready"; layout: LayoutAlertRecord; alert: ActiveAlert }
    | { kind: "superseded" }
    | { kind: "policy_changed"; code: string; reason: string }
  > {
    const [layout, config] = await Promise.all([
      this.db.layoutRecord.findUnique({ where: { id: input.layoutId }, include: LAYOUT_ALERT_TARGET_INCLUDE }),
      this.db.layoutAlertConfig.findUnique({ where: { layoutId: input.layoutId } }),
    ]);
    if (!layout) return { kind: "policy_changed", code: "LAYOUT_MISSING", reason: "Layout record no longer exists." };
    const currentAnchor = deriveLayoutFreshnessTimestamp(layout);
    if (!currentAnchor || !isValidDate(currentAnchor) || currentAnchor.getTime() !== input.freshnessAnchor.getTime()) {
      await this.markSuperseded(input);
      dozzleLog.warn(`[layout-alert] episode_superseded layout_id=${input.layoutId} delivery_id=${input.claim.id}`);
      return { kind: "superseded" };
    }
    const defaults = config ? [] : await this.db.layoutCollectionAlert.findMany();
    const alert = resolveEffectiveLayoutAlert({ layout, config, defaults, homeGuildId: this.homeGuildId });
    if (
      (alert.source !== "own" && alert.source !== "default") ||
      !modeIncludesTarget(alert.settings.mode, input.target) ||
      layout.brokenAt
    ) {
      return { kind: "policy_changed", code: "POLICY_CHANGED", reason: "Alert policy no longer includes this target." };
    }
    return { kind: "ready", layout, alert };
  }

  private async resolveDestination(input: {
    target: DeliveryTarget;
    alert: ActiveAlert;
    layout: LayoutAlertRecord;
    client: LayoutAlertDeliveryClient;
  }): Promise<{
    destinationId: string;
    mentions: string[];
    send: (message: Pick<AlertPayload, "content" | "components">) => Promise<{ id?: string | null }>;
  }> {
    const settings: LayoutAlertSettings = input.alert.settings;
    if (input.target === "DM") {
      const userId = input.layout.postedByDiscordUserId?.trim();
      if (!userId) throw Object.assign(new Error("No poster is recorded for this layout."), { code: "MISSING_POSTER" });
      const user = await input.client.users.fetch(userId).catch(() => null) as SendableUser | null;
      if (!user || typeof user.send !== "function") {
        throw Object.assign(new Error("The recorded poster cannot receive direct messages."), {
          code: "DM_UNAVAILABLE",
          destinationId: userId,
        });
      }
      return {
        destinationId: userId,
        mentions: [],
        send: (message) => user.send!({ ...message, allowedMentions: { parse: [] } }),
      };
    }

    const guildId = input.alert.guildId;
    const custom = settings.mode === LayoutAlertMode.CUSTOM_CHANNEL;
    const channelId = custom
      ? settings.customChannelId?.trim() ?? ""
      : await this.botLogChannelService.getChannelIdForType(guildId, "layout-alerts") ?? "";
    if (!channelId) {
      throw Object.assign(new Error("No layout-alerts channel is configured."), {
        code: custom ? "MISSING_CUSTOM_CHANNEL" : "MISSING_DEFAULT_CHANNEL",
      });
    }
    const channel = await input.client.channels.fetch(channelId).catch(() => null) as SendableChannel | null;
    if (
      !channel ||
      channel.guildId !== guildId ||
      channel.isTextBased?.() !== true ||
      typeof channel.send !== "function" ||
      !botMaySend(channel, input.client.user)
    ) {
      throw Object.assign(new Error("The configured alert channel is not text-sendable in the alert's server."), {
        code: "INVALID_ALERT_CHANNEL",
        destinationId: channelId,
      });
    }
    // Access is checked again here: @everyone and deleted roles are never mentioned.
    const poster = settings.pingPoster ? input.layout.postedByDiscordUserId?.trim() : null;
    const users = [...new Set([...(poster ? [poster] : []), ...settings.userIds])];
    const roles = settings.roleIds.filter(
      (roleId) => roleId !== guildId && (channel.guild?.roles?.cache?.has(roleId) ?? true),
    );
    return {
      destinationId: channelId,
      mentions: [...users.map((id) => `<@${id}>`), ...roles.map((id) => `<@&${id}>`)],
      send: (message) => channel.send!({
        ...message,
        allowedMentions: {
          parse: [],
          ...(users.length ? { users } : {}),
          ...(roles.length ? { roles } : {}),
        },
      }),
    };
  }

  private async markFailed(
    input: { claim: Extract<ClaimResult, { kind: "claimed" }> },
    code: string,
    reason: string,
    destinationId: string | null,
  ): Promise<void> {
    await this.db.layoutAlertDelivery.updateMany({
      where: { id: input.claim.id, status: LayoutAlertDeliveryStatus.CLAIMED, claimToken: input.claim.claimToken },
      data: {
        status: LayoutAlertDeliveryStatus.FAILED,
        destinationId,
        claimToken: null,
        claimedAt: null,
        failureCode: code.slice(0, 100),
        failureReason: reason.slice(0, MAX_FAILURE_REASON_LENGTH),
      },
    });
  }

  private async markSuperseded(input: {
    claim: Extract<ClaimResult, { kind: "claimed" }>;
  }): Promise<void> {
    await this.db.layoutAlertDelivery.updateMany({
      where: { id: input.claim.id, status: LayoutAlertDeliveryStatus.CLAIMED, claimToken: input.claim.claimToken },
      data: { status: LayoutAlertDeliveryStatus.SUPERSEDED, claimToken: null, claimedAt: null, failureCode: null, failureReason: null },
    });
  }

  private logCycle(counts: LayoutAlertDeliveryCounts, startedAt: number): void {
    dozzleLog.debug(
      `[layout-alert] cycle_complete configs=${counts.configs} eligibleLayouts=${counts.eligibleLayouts} eligibleTargets=${counts.eligibleTargets} claimed=${counts.claimed} sent=${counts.sent} failed=${counts.failed} deduped=${counts.deduped} retryDeferred=${counts.retryDeferred} recentClaims=${counts.recentClaims} superseded=${counts.superseded} unknownFreshness=${counts.unknownFreshness} notDue=${counts.notDue} missingRouting=${counts.missingRouting} skipped=${counts.skipped} duration_ms=${Date.now() - startedAt}`,
    );
  }
}

export const layoutAlertDeliveryService = new LayoutAlertDeliveryService();
