import { createHash } from "node:crypto";
import { platformGuildAccess } from "../PlatformGuildAccess";
import { Client, ChannelType } from "discord.js";
import { formatError } from "../../helper/formatError";
import { BotLogChannelService } from "../BotLogChannelService";
import { CoCService } from "../CoCService";
import {
  buildFwaMatchChecklistRenderStateForGuild,
  type FwaMatchChecklistRenderState,
} from "../FwaMatchChecklistStateService";
import { publishFwaMatchChecklistMessageToChannel } from "../FwaMatchChecklistService";
import { resolveFwaPreparationCountdown, renderFwaPreparationCountdown } from "./preparationCountdown";
import {
  resolveFwaMatchChecklistKindFromViewType,
  shouldApplyFwaMatchChecklistBadgeReaction,
  trackedMessageService,
  type FwaMatchChecklistTrackedRow,
} from "../TrackedMessageService";

type ChecklistViewType = "Mail" | "Bases";

type SyncTrackedMessageLike = {
  guildId: string;
  channelId: string;
  messageId: string;
  expiresAt?: Date | null;
  fallbackExpiresAt?: Date | null;
  checklistDueAt?: Date | null;
};

type ChecklistDestinationChannel = {
  id: string;
  type?: number;
  isTextBased?: () => boolean;
  send: (payload: any) => Promise<any>;
  messages: { fetch(messageIdOrOptions: any): Promise<any> };
};

type CoCServiceFactory = () => CoCService;

export type FwaMatchChecklistAutoPostContext = {
  cocService?: CoCService;
  warLookupCache?: Map<string, Promise<any> | any>;
};

const CHECKLIST_VIEW_TYPES: ChecklistViewType[] = ["Mail", "Bases"];
const BASES_CHECKLIST_READY_GRACE_MS = 15 * 60 * 1000;

function buildPreparationCountdownNonce(claimKey: string | null): string | null {
  const normalizedClaimKey = String(claimKey ?? "").trim();
  return normalizedClaimKey
    ? createHash("sha256").update(normalizedClaimKey).digest("hex").slice(0, 24)
    : null;
}

function countTrackedClans(rows: FwaMatchChecklistTrackedRow[]): number {
  return new Set(
    rows.map((row) => String(row.clanTag ?? "").trim()).filter((clanTag) => Boolean(clanTag)),
  ).size;
}

function countSkippedBasesRows(rows: FwaMatchChecklistTrackedRow[]): number {
  return rows.filter((row) => row.basesStatus === "skipped").length;
}

function countExpectedBasesReactions(rows: FwaMatchChecklistTrackedRow[]): number {
  return rows.filter((row) => shouldApplyFwaMatchChecklistBadgeReaction(row, "Bases")).length;
}

async function releaseChecklistPublicationClaim(params: {
  claim: {
    claimKey: string | null;
    sourceTrackedMessageId: string | null;
  };
}): Promise<void> {
  if (!params.claim.sourceTrackedMessageId || !params.claim.claimKey) return;
  await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
    sourceTrackedMessageId: params.claim.sourceTrackedMessageId,
    claimKey: params.claim.claimKey,
  }).catch(() => undefined);
}

function isSupportedChecklistDestination(
  channel: unknown,
): channel is ChecklistDestinationChannel {
  const candidate = channel as ChecklistDestinationChannel | null | undefined;
  if (!candidate || typeof candidate.send !== "function") return false;
  if (typeof candidate.isTextBased === "function" && !candidate.isTextBased()) return false;
  return (
    candidate.type === ChannelType.GuildText ||
    candidate.type === ChannelType.GuildAnnouncement
  );
}

export class FwaMatchChecklistAutoPostService {
  private readonly countdownLastAttemptAt = new Map<string, number>();
  private readonly cocServiceFactory: CoCServiceFactory;

  constructor(
    private readonly botLogChannelService = new BotLogChannelService(),
    cocServiceOrFactory?: CoCService | CoCServiceFactory,
  ) {
    this.cocServiceFactory =
      typeof cocServiceOrFactory === "function"
        ? cocServiceOrFactory
        : () => cocServiceOrFactory ?? new CoCService();
  }

  async postForSyncTrackedMessage(params: {
    client: Client;
    tracked: SyncTrackedMessageLike;
    createdByUserId?: string | null;
    viewType?: ChecklistViewType;
    nowMs?: number;
    context?: FwaMatchChecklistAutoPostContext;
  }): Promise<{ posted: number; skipped: number; failed: number }> {
    const guildId = String(params.tracked.guildId ?? "").trim();
    const syncMessageId = String(params.tracked.messageId ?? "").trim();
    const nowMs = params.nowMs ?? Date.now();
    if (!platformGuildAccess.allows(guildId) || !syncMessageId) {
      const emptyCount = params.viewType ? 1 : CHECKLIST_VIEW_TYPES.length;
      return { posted: 0, skipped: emptyCount, failed: 0 };
    }

    const viewTypes = params.viewType ? [params.viewType] : CHECKLIST_VIEW_TYPES;

    let posted = 0;
    let skipped = 0;
    let failed = 0;
    const pendingPublications: Array<{
      viewType: ChecklistViewType;
      claim: {
        claimed: boolean;
        claimKey: string | null;
        sourceTrackedMessageId: string | null;
      };
    }> = [];
    for (const viewType of viewTypes) {
      const kind = resolveFwaMatchChecklistKindFromViewType(viewType);
      const claim = await trackedMessageService.claimFwaMatchChecklistPublication({
        guildId,
        syncMessageId,
        viewType,
      });
      if (!claim.claimed) {
        if (!claim.sourceTrackedMessageId) {
          failed += 1;
          console.error(
            `[fwa match checklist auto-post] event=post_failed guild=${guildId} sync_message=${syncMessageId} kind=${kind} reason=missing_source`,
          );
          continue;
        }
        skipped += 1;
        console.info(
          `[fwa match checklist auto-post] event=skipped_duplicate_claimed guild=${guildId} sync_message=${syncMessageId} kind=${kind}`,
        );
        continue;
      }

      const existingMessage = await trackedMessageService.findFwaMatchChecklistPublicationBySyncReference({
        guildId,
        syncMessageId,
        viewType,
      });
      if (existingMessage) {
        skipped += 1;
        console.info(
          `[fwa match checklist auto-post] event=skipped_existing_message guild=${guildId} sync_message=${syncMessageId} kind=${kind} message=${existingMessage.messageId}`,
        );
        continue;
      }

      pendingPublications.push({ viewType, claim });
    }

    if (pendingPublications.length === 0) {
      return { posted, skipped, failed };
    }

    const configuredChannelId = await this.botLogChannelService.getChannelIdForType(
      guildId,
      "checklist",
    );
    if (!configuredChannelId) {
      for (const publication of pendingPublications) {
        if (publication.claim.sourceTrackedMessageId && publication.claim.claimKey) {
          await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
            sourceTrackedMessageId: publication.claim.sourceTrackedMessageId,
            claimKey: publication.claim.claimKey,
          }).catch(() => undefined);
        }
      }
      skipped += pendingPublications.length;
      console.info(
        `[fwa match checklist auto-post] event=skipped_no_channel guild=${guildId} sync_message=${syncMessageId}`,
      );
      return { posted, skipped, failed };
    }

    const guild = await params.client.guilds.fetch(guildId).catch((err) => {
      console.error(
        `[fwa match checklist auto-post] event=guild_fetch_failed guild=${guildId} sync_message=${syncMessageId} error=${formatError(err)}`,
      );
      return null;
    });
    if (!guild) {
      for (const publication of pendingPublications) {
        if (publication.claim.sourceTrackedMessageId && publication.claim.claimKey) {
          await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
            sourceTrackedMessageId: publication.claim.sourceTrackedMessageId,
            claimKey: publication.claim.claimKey,
          }).catch(() => undefined);
        }
      }
      failed += pendingPublications.length;
      return { posted, skipped, failed };
    }

    let channelFetchFailed = false;
    const channel = await guild.channels.fetch(configuredChannelId).catch(async (err) => {
      const code = (err as { code?: number } | null | undefined)?.code;
      if (code === 10003) {
        await this.botLogChannelService.clearChannelIdForType(guildId, "checklist");
        console.error(
          `[fwa match checklist auto-post] event=stale_channel_cleared guild=${guildId} configured_channel=${configuredChannelId} sync_message=${syncMessageId} error=${formatError(err)}`,
        );
      } else {
        channelFetchFailed = true;
        console.error(
          `[fwa match checklist auto-post] event=channel_fetch_failed guild=${guildId} configured_channel=${configuredChannelId} sync_message=${syncMessageId} error=${formatError(err)}`,
        );
      }
      return null;
    });
    if (!channel) {
      if (!channelFetchFailed) {
        await this.botLogChannelService.clearChannelIdForType(guildId, "checklist");
        console.error(
          `[fwa match checklist auto-post] event=stale_channel_cleared guild=${guildId} configured_channel=${configuredChannelId} sync_message=${syncMessageId}`,
        );
      }
      for (const publication of pendingPublications) {
        if (publication.claim.sourceTrackedMessageId && publication.claim.claimKey) {
          await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
            sourceTrackedMessageId: publication.claim.sourceTrackedMessageId,
            claimKey: publication.claim.claimKey,
          }).catch(() => undefined);
        }
      }
      failed += pendingPublications.length;
      return { posted, skipped, failed };
    }
    if (!isSupportedChecklistDestination(channel)) {
      console.error(
        `[fwa match checklist auto-post] event=channel_not_sendable guild=${guildId} configured_channel=${configuredChannelId} sync_message=${syncMessageId}`,
      );
      for (const publication of pendingPublications) {
        if (publication.claim.sourceTrackedMessageId && publication.claim.claimKey) {
          await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
            sourceTrackedMessageId: publication.claim.sourceTrackedMessageId,
            claimKey: publication.claim.claimKey,
          }).catch(() => undefined);
        }
      }
      failed += pendingPublications.length;
      return { posted, skipped, failed };
    }

    let cocService: CoCService | null = params.context?.cocService ?? null;
    const getCocService = (): CoCService => {
      cocService ??= this.cocServiceFactory();
      return cocService;
    };
    for (const publication of pendingPublications) {
      const { viewType, claim } = publication;
      const kind = resolveFwaMatchChecklistKindFromViewType(viewType);
      let state: FwaMatchChecklistRenderState;
      try {
        state = await buildFwaMatchChecklistRenderStateForGuild({
          cocService: getCocService(),
          guildId,
          client: params.client,
          warLookupCache: params.context?.warLookupCache ?? new Map(),
          viewType,
          syncMessageId,
          fallbackExpiresAt: params.tracked.fallbackExpiresAt ?? null,
          nowMs,
        });
      } catch (err) {
        await releaseChecklistPublicationClaim({ claim });
        failed += 1;
        console.error(
          `[fwa match checklist auto-post] event=state_failed guild=${guildId} sync_message=${syncMessageId} kind=${kind} error=${formatError(err)}`,
        );
        continue;
      }

      const rowCount = state.rows.length;
      const trackedClanCount = countTrackedClans(state.rows);
      const skippedCount = countSkippedBasesRows(state.rows);
      const expectedReactionCount = countExpectedBasesReactions(state.rows);
      const checklistDueAt = params.tracked.checklistDueAt ?? null;
      if (viewType === "Bases" && checklistDueAt instanceof Date && skippedCount > 0) {
        const readyGateExpiresAt = new Date(
          checklistDueAt.getTime() + BASES_CHECKLIST_READY_GRACE_MS,
        );
        const readyGateExpiresAtMs = readyGateExpiresAt.getTime();
        const shouldHoldPublication = Number.isFinite(readyGateExpiresAtMs) && nowMs <= readyGateExpiresAtMs;
        if (shouldHoldPublication) {
          await releaseChecklistPublicationClaim({ claim });
          skipped += 1;
          console.info(
            `[fwa match checklist auto-post] event=skipped_ready_gate guild=${guildId} syncMessageId=${syncMessageId} kind=${kind} rowCount=${rowCount} skippedCount=${skippedCount} expectedReactionCount=${expectedReactionCount} trackedClanCount=${trackedClanCount} reason=bases_not_ready dueAt=${checklistDueAt.toISOString()} gateExpiresAt=${readyGateExpiresAt.toISOString()}`,
          );
          continue;
        }
        console.info(
          `[fwa match checklist auto-post] event=ready_gate_expired guild=${guildId} syncMessageId=${syncMessageId} kind=${kind} rowCount=${rowCount} skippedCount=${skippedCount} expectedReactionCount=${expectedReactionCount} trackedClanCount=${trackedClanCount} reason=bases_ready_gate_expired dueAt=${checklistDueAt.toISOString()} gateExpiresAt=${readyGateExpiresAt.toISOString()}`,
        );
      }

      const publishResult = await publishFwaMatchChecklistMessageToChannel({
        viewType,
        channel,
        guildId,
        channelId: configuredChannelId,
        rows: state.rows,
        clanTag: null,
        scopeKey: state.scopeKey,
        checkedClanTags: state.checkedClanTags,
        expectedTrackedClanTags: state.expectedTrackedClanTags,
        createdByUserId: String(params.createdByUserId ?? "system").trim() || "system",
        referenceId: syncMessageId,
        syncNumber: state.syncNumber,
        expiresAt: state.expiresAt ?? params.tracked.expiresAt ?? null,
      });
      if (!publishResult.sent || !publishResult.messageId) {
        await releaseChecklistPublicationClaim({ claim });
        failed += 1;
        console.error(
          `[fwa match checklist auto-post] event=send_failed_claim_released guild=${guildId} sync_message=${syncMessageId} kind=${kind} channel=${configuredChannelId}`,
        );
        continue;
      }
      if (!publishResult.finalized) {
        failed += 1;
        console.error(
          `[fwa match checklist auto-post] event=send_failed_claim_retained guild=${guildId} sync_message=${syncMessageId} kind=${kind} channel=${configuredChannelId} message=${publishResult.messageId}`,
        );
        continue;
      }
      posted += 1;
      console.info(
        `[fwa match checklist auto-post] event=posted guild=${guildId} sync_message=${syncMessageId} kind=${kind} channel=${configuredChannelId} message=${publishResult.messageId}`,
      );
    }

    return { posted, skipped, failed };
  }

  /** Purpose: reconcile the one unpinned preparation countdown after its current-sync Bases checklist exists. */
  async postPreparationCountdownForSync(params: {
    client: Client;
    tracked: SyncTrackedMessageLike;
    nowMs: number;
    context?: FwaMatchChecklistAutoPostContext;
  }): Promise<{ posted: number; skipped: number; failed: number }> {
    const guildId = String(params.tracked.guildId ?? "").trim();
    const syncMessageId = String(params.tracked.messageId ?? "").trim();
    if (!guildId || !syncMessageId) return { posted: 0, skipped: 1, failed: 0 };
    const reconcileKey = `${guildId}|${syncMessageId}`;
    const previousAttemptAt = this.countdownLastAttemptAt.get(reconcileKey);
    if (previousAttemptAt !== undefined && params.nowMs - previousAttemptAt < 5 * 60_000) {
      return { posted: 0, skipped: 1, failed: 0 };
    }
    this.countdownLastAttemptAt.set(reconcileKey, params.nowMs);
    if (this.countdownLastAttemptAt.size > 500) {
      for (const [key, attemptedAt] of this.countdownLastAttemptAt) {
        if (params.nowMs - attemptedAt > 60 * 60_000) this.countdownLastAttemptAt.delete(key);
      }
    }
    const basesMessage = await trackedMessageService.findFwaMatchChecklistPublicationBySyncReference({
      guildId,
      syncMessageId,
      viewType: "Bases",
    }).catch(() => null);
    if (!basesMessage) return { posted: 0, skipped: 1, failed: 0 };

    const claim = await trackedMessageService.claimFwaMatchChecklistPublication({
      guildId,
      syncMessageId,
      viewType: "prep_countdown",
    });
    const recoveryNonce = buildPreparationCountdownNonce(claim.claimKey);
    const existing = await trackedMessageService.findFwaMatchChecklistPublicationBySyncReference({
      guildId,
      syncMessageId,
      viewType: "prep_countdown",
    }).catch(() => null);
    const channelId = existing?.channelId ?? await this.botLogChannelService.getChannelIdForType(guildId, "checklist");
    if (!channelId) {
      if (claim.claimed && claim.sourceTrackedMessageId && claim.claimKey) {
        await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
          sourceTrackedMessageId: claim.sourceTrackedMessageId,
          claimKey: claim.claimKey,
        }).catch(() => undefined);
      }
      return { posted: 0, skipped: 0, failed: 1 };
    }

    const state = await buildFwaMatchChecklistRenderStateForGuild({
      cocService: params.context?.cocService ?? this.cocServiceFactory(),
      guildId,
      client: params.client,
      warLookupCache: params.context?.warLookupCache ?? new Map(),
      viewType: "Bases",
      syncMessageId,
      nowMs: params.nowMs,
    }).catch((error) => {
      console.error(`[fwa prep countdown] state_failed guild=${guildId} sync=${syncMessageId} error=${formatError(error)}`);
      return null;
    });
    const countdown = state
      ? resolveFwaPreparationCountdown({
          candidates: state.preparationEndCandidates ?? [],
          rows: state.rows,
          syncMessageId,
          nowMs: params.nowMs,
          pinned: existing?.metadata && typeof existing.metadata === "object"
            ? {
                atIso: (existing.metadata as any).preparationCountdownAtIso ?? null,
                clanTag: (existing.metadata as any).preparationCountdownSourceClanTag ?? null,
              }
            : null,
        })
      : { status: "unavailable" as const };
    // A failed context read is transient. Keep an already verified Discord post
    // and its pin intact so the next scheduler tick cannot select a later clan.
    if (!state && existing) {
      if (claim.claimed && claim.sourceTrackedMessageId && claim.claimKey) {
        await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
          sourceTrackedMessageId: claim.sourceTrackedMessageId,
          claimKey: claim.claimKey,
        }).catch(() => undefined);
      }
      return { posted: 0, skipped: 1, failed: 0 };
    }
    const rendered = renderFwaPreparationCountdown(countdown);
    const content = `**Approximate preparation time remaining**\n${rendered}`;
    const channel = await params.client.channels.fetch(channelId).catch(() => null);
    if (!isSupportedChecklistDestination(channel) || channel.id !== channelId || (channel as any).guildId !== guildId) {
      if (claim.claimed && claim.sourceTrackedMessageId && claim.claimKey) {
        await trackedMessageService.releaseFwaMatchChecklistPublicationClaim({
          sourceTrackedMessageId: claim.sourceTrackedMessageId,
          claimKey: claim.claimKey,
        }).catch(() => undefined);
      }
      return { posted: 0, skipped: 0, failed: 1 };
    }

    if (claim.claimed && !recoveryNonce) {
      return { posted: 0, skipped: 0, failed: 1 };
    }

    if (existing) {
      const message = await channel.messages.fetch(existing.messageId).catch(() => null);
      if (!message) return { posted: 0, skipped: 1, failed: 1 };
      if (message.author?.id !== params.client.user?.id || message.channelId !== channelId || message.guildId !== guildId) {
        return { posted: 0, skipped: 1, failed: 1 };
      }
      if (message.content !== content) await message.edit(content);
      const metadata = existing.metadata && typeof existing.metadata === "object" ? existing.metadata as any : {};
      const pinnedAt = typeof metadata.preparationCountdownAtIso === "string" ? metadata.preparationCountdownAtIso : null;
      const pinnedClan = typeof metadata.preparationCountdownSourceClanTag === "string" ? metadata.preparationCountdownSourceClanTag : null;
      const preserveExpiredPin = countdown.status === "expired" && pinnedAt !== null && Number.isFinite(Date.parse(pinnedAt));
      const wantedAt = countdown.status === "available" ? countdown.at.toISOString() : preserveExpiredPin ? pinnedAt : null;
      const wantedClan = countdown.status === "available" ? countdown.clanTag : preserveExpiredPin ? pinnedClan : null;
      if (message.content !== content || metadata.preparationCountdownAtIso !== wantedAt || metadata.preparationCountdownSourceClanTag !== wantedClan) {
        await trackedMessageService.createFwaMatchChecklistTrackedMessage({
          guildId,
          channelId,
          messageId: existing.messageId,
          referenceId: syncMessageId,
          expiresAt: params.tracked.expiresAt ?? params.tracked.fallbackExpiresAt ?? null,
          metadata: {
            kind: "prep_countdown",
            createdByUserId: "system",
            createdAtIso: metadata.createdAtIso ?? new Date(params.nowMs).toISOString(),
            scopeKey: `fwa_prep_countdown|guild=${guildId}|sync=${syncMessageId}`,
            referenceId: syncMessageId,
            rows: [],
            preparationCountdownAtIso: wantedAt,
            preparationCountdownSourceClanTag: wantedClan,
          },
        });
      }
      return { posted: 0, skipped: 1, failed: 0 };
    }

    if (!claim.claimed) {
      // Recover the crash window after Discord accepted the send but before tracking persisted.
      const recent = await channel.messages.fetch({ limit: 100 }).catch(() => null);
      const claimAt = claim.claimCreatedAt instanceof Date ? claim.claimCreatedAt.getTime() : NaN;
      const recentMessages = recent && typeof recent.values === "function" ? Array.from(recent.values()) : [];
      const matches = Number.isFinite(claimAt) ? recentMessages.filter((message: any) =>
            typeof message?.content === "string" &&
            ((recoveryNonce !== null && message.nonce === recoveryNonce) || (
              message.content.startsWith("**Approximate preparation time remaining**\n") &&
              message.content.split("\n").includes(`Sync: https://discord.com/channels/${guildId}/${params.tracked.channelId}/${syncMessageId}`)
            )) &&
            message.author?.id === params.client.user?.id && message.channelId === channelId && message.guildId === guildId &&
            Number.isFinite(Number(message.createdTimestamp)) && Number(message.createdTimestamp) >= claimAt - 60_000 &&
            Number(message.createdTimestamp) <= claimAt + 5 * 60_000 && Number(message.createdTimestamp) <= params.nowMs + 60_000,
          ) : [];
      const recovered: any = matches.length === 1 ? matches[0] : null;
      if (!recovered?.id) {
        // The claim remains as a no-duplicate fence if history cannot establish the outcome.
        console.warn(`[fwa prep countdown] event=recovery_unconfirmed guild=${guildId} sync=${syncMessageId}`);
        return { posted: 0, skipped: 1, failed: 1 };
      }
      const recoveredTimestampSeconds = /Preparation ends <t:(\d+):R>/.exec(recovered.content)?.[1];
      const recoveredAtIso = recoveredTimestampSeconds
        ? new Date(Number(recoveredTimestampSeconds) * 1000).toISOString()
        : countdown.status === "available" ? countdown.at.toISOString() : null;
      const recoveredClan = countdown.status === "available" && countdown.at.toISOString() === recoveredAtIso
        ? countdown.clanTag
        : null;
      await trackedMessageService.createFwaMatchChecklistTrackedMessage({
        guildId,
        channelId,
        messageId: recovered.id,
        referenceId: syncMessageId,
        expiresAt: params.tracked.expiresAt ?? params.tracked.fallbackExpiresAt ?? null,
        metadata: {
          kind: "prep_countdown",
          createdByUserId: "system",
          createdAtIso: new Date(params.nowMs).toISOString(),
          scopeKey: `fwa_prep_countdown|guild=${guildId}|sync=${syncMessageId}`,
          referenceId: syncMessageId,
          rows: [],
          preparationCountdownAtIso: recoveredAtIso,
          preparationCountdownSourceClanTag: recoveredClan,
        },
      });
      return { posted: 0, skipped: 0, failed: 0 };
    }
    try {
      const message = await channel.send({ content, nonce: recoveryNonce!, enforceNonce: true });
      await trackedMessageService.createFwaMatchChecklistTrackedMessage({
        guildId,
        channelId,
        messageId: message.id,
        referenceId: syncMessageId,
        expiresAt: params.tracked.expiresAt ?? params.tracked.fallbackExpiresAt ?? null,
        metadata: {
          kind: "prep_countdown",
          createdByUserId: "system",
          createdAtIso: new Date(params.nowMs).toISOString(),
          scopeKey: `fwa_prep_countdown|guild=${guildId}|sync=${syncMessageId}`,
          referenceId: syncMessageId,
          rows: [],
          preparationCountdownAtIso: countdown.status === "available" ? countdown.at.toISOString() : null,
          preparationCountdownSourceClanTag: countdown.status === "available" ? countdown.clanTag : null,
        },
      });
      return { posted: 1, skipped: 0, failed: 0 };
    } catch (error) {
      // Keep the claim on uncertain Discord outcomes to avoid duplicate public posts.
      console.error(`[fwa prep countdown] send_or_track_failed guild=${guildId} sync=${syncMessageId} error=${formatError(error)}`);
      return { posted: 0, skipped: 0, failed: 1 };
    }
  }
}

export const fwaMatchChecklistAutoPostService = new FwaMatchChecklistAutoPostService();
