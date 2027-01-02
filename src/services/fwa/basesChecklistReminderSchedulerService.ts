import { platformGuildAccess } from "../PlatformGuildAccess";
import { runtimeLifecycle } from "../RuntimeLifecycle";
import { warStartupReconciliationGate } from "../WarStartupReconciliationGate";
import { type Client } from "discord.js";
import { resolveFwaBasesCheckDecision } from "./FwaBasesCarryoverService";
import { dozzleLog } from "../../helper/dozzleLogger";
import { formatError } from "../../helper/formatError";
import {
  isMirrorPollingMode,
  resolveRuntimeEnvironment,
} from "../PollingModeService";
import {
  TRACKED_MESSAGE_STATUS,
  trackedMessageService,
  type FwaMatchChecklistBasesCompletionSnapshot,
} from "../TrackedMessageService";
import { resolveRepRoleNotificationTarget } from "../TrackedClanRepRoleSyncService";
import {
  buildFwaBasesChecklistReminderContent,
  findPendingFwaBasesChecklistReminderCandidates,
  type FwaBasesChecklistReminderCandidate,
} from "./basesChecklistReminderService";

export const DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS = 60 * 1000;
export const FWA_BASES_CHECKLIST_REMINDER_SCHEDULER_JOB_KEY =
  "fwa_bases_checklist_reminder_scheduler";
export const FWA_BASES_CHECKLIST_REMINDER_SCHEDULER_DISPLAY_NAME =
  "FWA bases checklist reminder scheduler";

export type FwaBasesChecklistReminderSchedulerStartResult =
  | { started: true }
  | { started: false; reason: "already_started" | "mirror" | "staging" };

export type FwaBasesChecklistReminderSchedulerCounts = {
  evaluated: number;
  sent: number;
  deduped: number;
  skipped: number;
  failed: number;
};

function createZeroCounts(): FwaBasesChecklistReminderSchedulerCounts {
  return {
    evaluated: 0,
    sent: 0,
    deduped: 0,
    skipped: 0,
    failed: 0,
  };
}

function buildReminderTimeLeftLabel(battleDayStart: Date, nowMs: number): string {
  const battleDayStartMs = battleDayStart.getTime();
  const durationMs = Math.max(0, battleDayStartMs - nowMs);
  const totalMinutes = Math.max(0, Math.floor(durationMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (minutes === 0) return `${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function resolveReminderContent(input: {
  candidate: FwaBasesChecklistReminderCandidate;
  nowMs: number;
  /** Validated clan rep role, or null to send without any role ping. */
  pingRoleId: string | null;
}): { content: string; allowedMentions: { parse: []; roles?: string[] } } {
  const clanLabel =
    input.candidate.clanShortName?.trim() ||
    input.candidate.clanName?.trim() ||
    input.candidate.clanTag;
  return {
    content: buildFwaBasesChecklistReminderContent({
      clanLabel,
      clanTag: input.candidate.clanTag,
      timeLeftLabel: buildReminderTimeLeftLabel(
        input.candidate.battleDayStart,
        input.nowMs,
      ),
      pingRoleId: input.pingRoleId,
    }),
    allowedMentions: input.pingRoleId
      ? { roles: [input.pingRoleId], parse: [] }
      : { parse: [] },
  };
}

/** Purpose: re-validate the configured clan rep role at send time; unusable roles mean "no ping", never a fallback role. */
async function resolveReminderPingRole(
  client: Client,
  candidate: FwaBasesChecklistReminderCandidate,
  channel: unknown,
): Promise<{ roleId: string | null; reason: string }> {
  try {
    const target = await resolveRepRoleNotificationTarget(client, {
      clanTag: candidate.clanTag,
      repRoleId: candidate.repRoleId,
      guildId: candidate.guildId,
      channel: channel as Parameters<typeof resolveRepRoleNotificationTarget>[1]["channel"],
    });
    if (target.ok) return { roleId: target.roleId, reason: "ok" };
    const message = `[fwa bases-check reminder] rep_role_ping_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} roleId=${candidate.repRoleId ?? "none"} reason=${target.reason}${target.detail ? ` detail=${target.detail}` : ""}`;
    if (target.reason === "rep_role_not_configured") dozzleLog.info(message);
    else dozzleLog.warn(message);
    return { roleId: null, reason: target.reason };
  } catch (err) {
    dozzleLog.warn(
      `[fwa bases-check reminder] rep_role_ping_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} roleId=${candidate.repRoleId ?? "none"} reason=validation_failed error=${formatError(err)}`,
    );
    return { roleId: null, reason: "validation_failed" };
  }
}

function isMatchTypeMm(matchType: string | null | undefined): boolean {
  return String(matchType ?? "").trim().toUpperCase() === "MM";
}

function isSendableTextChannel(channel: unknown): channel is {
  isTextBased: () => boolean;
  send: (payload: {
    content: string;
    allowedMentions: { parse: []; roles?: string[] };
  }) => Promise<{ id: string; url?: string | null }>;
} {
  if (!channel || typeof channel !== "object") return false;
  const candidate = channel as {
    isTextBased?: unknown;
    send?: unknown;
  };
  return (
    typeof candidate.isTextBased === "function" &&
    candidate.isTextBased() &&
    typeof candidate.send === "function"
  );
}

function classifySendFailureReason(err: unknown): string {
  const code = String((err as { code?: string | number } | null | undefined)?.code ?? "").trim();
  if (code === "50013" || code === "50001") return "missing_permissions";
  if (code === "10003" || code === "10008") return "unavailable_channel";
  return "send_failed";
}

async function lookupBasesCompletion(input: {
  candidate: FwaBasesChecklistReminderCandidate;
  syncMessageId: string | null;
}): Promise<
  | { completion: FwaMatchChecklistBasesCompletionSnapshot | null; failed: false }
  | { completion: null; failed: true }
> {
  try {
    return {
      completion: await trackedMessageService.findLatestActiveFwaMatchChecklistBasesCompletionForClan({
        guildId: input.candidate.guildId,
        clanTag: input.candidate.clanTag,
        warId: input.candidate.warId,
        warStartTime: input.candidate.battleDayStart,
        opponentTag: input.candidate.opponentTag,
        syncMessageId: input.syncMessageId,
        syncReferenceId: input.syncMessageId,
      }),
      failed: false,
    };
  } catch (err) {
    dozzleLog.warn(
      `[fwa bases-check reminder] completion_lookup_failed guild=${input.candidate.guildId} clan=${input.candidate.clanTag} bucketHours=${input.candidate.dueBucketHours} reason=database_read_failed error=${formatError(err)}`,
    );
    return { completion: null, failed: true };
  }
}

/** Purpose: re-run the shared eligibility decision so delivery never contradicts the checklist. */
async function evaluateReminderEligibility(
  candidate: FwaBasesChecklistReminderCandidate,
  completion: FwaMatchChecklistBasesCompletionSnapshot | null,
): Promise<{ outcome: "send" | "covered" | "error"; reason: string }> {
  const decision = await resolveFwaBasesCheckDecision(
    {
      guildId: candidate.guildId,
      clanTag: candidate.clanTag,
      warId: candidate.warId,
      opponentTag: candidate.opponentTag,
      prepStartTime: candidate.prepStartTime,
      startTime: candidate.battleDayStart,
      matchType: candidate.matchType,
    },
    completion,
  );
  if (decision.status === "evidence_error") return { outcome: "error", reason: decision.reason };
  if (decision.status === "carried_forward") return { outcome: "covered", reason: "bases_check_carried_forward" };
  if (decision.status === "confirmed") return { outcome: "covered", reason: "bases_completion_exists" };
  return { outcome: "send", reason: decision.status };
}

async function releaseClaimedReminderMarker(input: {
  candidate: FwaBasesChecklistReminderCandidate;
  claimCreatedAtIso: string;
}): Promise<void> {
  try {
    const released = await trackedMessageService.releaseFwaBasesChecklistReminderMarker({
      guildId: input.candidate.guildId,
      clanTag: input.candidate.clanTag,
      warId: input.candidate.warId,
      opponentTag: input.candidate.opponentTag,
      warStartTime: input.candidate.battleDayStart,
      bucketHours: input.candidate.dueBucketHours,
      claimCreatedAtIso: input.claimCreatedAtIso,
    });
    if (!released) {
      dozzleLog.warn(
        `[fwa bases-check reminder] marker_release_skipped guild=${input.candidate.guildId} clan=${input.candidate.clanTag} bucketHours=${input.candidate.dueBucketHours} reason=marker_changed_or_missing`,
      );
    }
  } catch (err) {
    dozzleLog.error(
      `[fwa bases-check reminder] marker_release_failed guild=${input.candidate.guildId} clan=${input.candidate.clanTag} bucketHours=${input.candidate.dueBucketHours} error=${formatError(err)}`,
    );
  }
}

/** Purpose: run the Bases checklist reminder loop safely without changing public checklist output. */
export class FwaBasesChecklistReminderSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(
    private readonly client: Client,
    private readonly intervalMs: number = DEFAULT_FWA_BASES_CHECKLIST_REMINDER_INTERVAL_MS,
  ) {}

  start(): FwaBasesChecklistReminderSchedulerStartResult {
    const pollingMode = isMirrorPollingMode(process.env) ? "mirror" : "active";
    const runtimeEnvironment = resolveRuntimeEnvironment(process.env);
    dozzleLog.info(
      `[fwa bases-check reminder] scheduler_start_requested interval_ms=${this.intervalMs} has_timer=${Boolean(this.timer)} polling_mode=${pollingMode} runtime=${runtimeEnvironment}`,
    );

    if (isMirrorPollingMode(process.env)) {
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=fwa_bases_checklist_reminder_scheduler mode=mirror",
      );
      return { started: false, reason: "mirror" };
    }
    if (runtimeEnvironment === "staging") {
      dozzleLog.info(
        "[polling-mode] event=poller_skipped job=fwa_bases_checklist_reminder_scheduler mode=staging",
      );
      return { started: false, reason: "staging" };
    }
    if (this.timer) {
      dozzleLog.debug(
        `[fwa bases-check reminder] scheduler_start_skipped reason=already_started interval_ms=${this.intervalMs}`,
      );
      return { started: false, reason: "already_started" };
    }

    void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
      dozzleLog.error(
        `[fwa bases-check reminder] immediate_cycle_failed error=${formatError(err)}`,
      );
    });
    this.timer = runtimeLifecycle.setInterval(() => {
      void runtimeLifecycle.run(() => this.runCycle()).catch((err) => {
        dozzleLog.error(
          `[fwa bases-check reminder] interval_cycle_failed error=${formatError(err)}`,
        );
      });
    }, this.intervalMs);

    dozzleLog.info(
      `[fwa bases-check reminder] scheduler_started interval_ms=${this.intervalMs}`,
    );
    return { started: true };
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runCycle(nowMs: number = Date.now()): Promise<FwaBasesChecklistReminderSchedulerCounts> {
    if (this.inFlight) {
      dozzleLog.debug("[fwa bases-check reminder] cycle_skipped reason=in_flight");
      return createZeroCounts();
    }
    if (isMirrorPollingMode(process.env) || resolveRuntimeEnvironment(process.env) === "staging") {
      dozzleLog.debug(
        `[fwa bases-check reminder] cycle_skipped reason=${isMirrorPollingMode(process.env) ? "mirror" : "staging"}`,
      );
      return createZeroCounts();
    }

    this.inFlight = true;
    try {
      const startupFence = warStartupReconciliationGate.capture();
      const candidates = await findPendingFwaBasesChecklistReminderCandidates({
        now: new Date(nowMs),
      });
      let evaluated = candidates.length;
      let sent = 0;
      let deduped = 0;
      let skipped = 0;
      let failed = 0;

      for (const candidate of candidates) {
        if (!platformGuildAccess.allows(candidate.guildId)) continue;
        dozzleLog.debug(
          `[fwa bases-check reminder] candidate_evaluated guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"} destinationChannelKind=${candidate.destinationChannelKind ?? "missing"}`,
        );

        if (!startupFence.isWarReconciled(candidate.clanTag, candidate.guildId)) {
          skipped += 1;
          dozzleLog.debug(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} reason=war_not_reconciled`,
          );
          continue;
        }

        if (isMatchTypeMm(candidate.matchType)) {
          skipped += 1;
          dozzleLog.info(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"} reason=mm_match_type`,
          );
          continue;
        }

        const currentSyncIdentity = candidate.syncMessageId ?? null;
        const currentSyncIdentitySource = candidate.syncIdentitySource ?? "none";
        const currentBaseSwap = await trackedMessageService
          .findLatestActiveFwaBaseSwapTrackedMessageForClan({
            guildId: candidate.guildId,
            clanTag: candidate.clanTag,
            syncMessageId: currentSyncIdentity,
            ...(!currentSyncIdentity
              ? {
                  currentWar: {
                    warId: candidate.warId,
                    opponentTag: candidate.opponentTag,
                    prepStartTime: candidate.prepStartTime,
                    startTime: candidate.battleDayStart,
                    endTime: candidate.endTime,
                  },
                }
              : {}),
          })
          .catch(() => null);
        const currentBaseSwapStatus = currentBaseSwap?.status ?? null;
        const currentBaseSwapCompleted =
          Boolean(currentBaseSwap) &&
          currentBaseSwapStatus === TRACKED_MESSAGE_STATUS.COMPLETED;
        const activeCompletionLookup = await lookupBasesCompletion({
          candidate,
          syncMessageId: currentSyncIdentity,
        });
        if (activeCompletionLookup.failed) {
          failed += 1;
          skipped += 1;
          continue;
        }
        const activeCompletion = activeCompletionLookup.completion;
        const eligibility = currentBaseSwap
          ? null
          : await evaluateReminderEligibility(candidate, activeCompletion);
        if (eligibility?.outcome === "error") {
          failed += 1;
          skipped += 1;
          dozzleLog.warn(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} reason=${eligibility.reason}`,
          );
          continue;
        }
        if (currentBaseSwap || eligibility?.outcome === "covered") {
          skipped += 1;
          const suppressionReason = currentBaseSwap
            ? currentBaseSwapCompleted
              ? "base_swap_completed"
              : "base_swap_active_issues"
            : eligibility?.reason ?? "bases_completion_exists";
          dozzleLog.info(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"} reason=${suppressionReason} syncIdentitySource=${currentSyncIdentitySource} syncMessageId=${currentSyncIdentity ?? "missing"} baseSwapMessageId=${currentBaseSwap?.messageId ?? "missing"} completionMessageId=${activeCompletion?.messageId ?? "missing"}`,
          );
          continue;
        }

        const claimed = await trackedMessageService
          .claimFwaBasesChecklistReminderMarker({
            guildId: candidate.guildId,
            channelId: candidate.destinationChannelId ?? "missing-channel",
            clanTag: candidate.clanTag,
            clanName: candidate.clanName,
            warId: candidate.warId,
            opponentTag: candidate.opponentTag,
            warStartTime: candidate.battleDayStart,
            bucketHours: candidate.dueBucketHours,
            destinationChannelId: candidate.destinationChannelId,
            destinationChannelKind: candidate.destinationChannelKind,
            createdByUserId: "system",
            createdAtIso: new Date(nowMs).toISOString(),
          })
          .catch((err) => {
            failed += 1;
            dozzleLog.error(
              `[fwa bases-check reminder] marker_claim_failed guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"} error=${formatError(err)}`,
            );
            return false;
          });
        if (!claimed) {
          deduped += 1;
          dozzleLog.debug(
            `[fwa bases-check reminder] candidate_deduped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"}`,
          );
          continue;
        }

        const claimCreatedAtIso = new Date(nowMs).toISOString();
        const completionAfterClaimLookup = await lookupBasesCompletion({
          candidate,
          syncMessageId: currentSyncIdentity,
        });
        if (completionAfterClaimLookup.failed) {
          failed += 1;
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          continue;
        }
        const completionAfterClaim = completionAfterClaimLookup.completion;
        const eligibilityAfterClaim = await evaluateReminderEligibility(candidate, completionAfterClaim);
        if (eligibilityAfterClaim.outcome === "error") {
          failed += 1;
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          continue;
        }
        if (eligibilityAfterClaim.outcome === "covered") {
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          dozzleLog.info(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId ?? "missing"} reason=${eligibilityAfterClaim.reason}_after_claim syncIdentitySource=${currentSyncIdentitySource} syncMessageId=${currentSyncIdentity ?? "missing"} completionMessageId=${completionAfterClaim?.messageId ?? "missing"}`,
          );
          continue;
        }

        if (!candidate.destinationChannelId) {
          skipped += 1;
          dozzleLog.warn(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=missing reason=missing_channel`,
          );
          continue;
        }

        const channel = await this.client.channels.fetch(candidate.destinationChannelId).catch((err) => {
          dozzleLog.warn(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} reason=unavailable_channel error=${formatError(err)}`,
          );
          return null;
        });
        if (!isSendableTextChannel(channel)) {
          skipped += 1;
          dozzleLog.warn(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} reason=unavailable_channel`,
          );
          continue;
        }
        const destinationGuildId = String((channel as { guildId?: string | null }).guildId ?? "").trim();
        if (!destinationGuildId || destinationGuildId !== candidate.guildId) {
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          dozzleLog.warn(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} reason=destination_guild_mismatch actualGuildId=${destinationGuildId || "unknown"}`,
          );
          continue;
        }

        // Resolve the ping target first: role validation is async, so the final completion/carryover
        // recheck below must run after it and immediately before send.
        const pingRole = await resolveReminderPingRole(this.client, candidate, channel);

        const completionBeforeSendLookup = await lookupBasesCompletion({
          candidate,
          syncMessageId: currentSyncIdentity,
        });
        if (completionBeforeSendLookup.failed) {
          failed += 1;
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          continue;
        }
        const completionBeforeSend = completionBeforeSendLookup.completion;
        const eligibilityBeforeSend = await evaluateReminderEligibility(candidate, completionBeforeSend);
        if (eligibilityBeforeSend.outcome === "error") {
          failed += 1;
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          continue;
        }
        if (eligibilityBeforeSend.outcome === "covered") {
          skipped += 1;
          await releaseClaimedReminderMarker({ candidate, claimCreatedAtIso });
          dozzleLog.info(
            `[fwa bases-check reminder] reminder_skipped guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} reason=${eligibilityBeforeSend.reason}_before_send syncIdentitySource=${currentSyncIdentitySource} syncMessageId=${currentSyncIdentity ?? "missing"} completionMessageId=${completionBeforeSend?.messageId ?? "missing"}`,
          );
          continue;
        }

        const payload = resolveReminderContent({
          candidate,
          nowMs,
          pingRoleId: pingRole.roleId,
        });
        try {
          await channel.send(payload);
          sent += 1;
          dozzleLog.info(
            `[fwa bases-check reminder] reminder_sent guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} role_ping=${pingRole.roleId ? "yes" : "no"} role_ping_reason=${pingRole.reason}`,
          );
        } catch (err) {
          failed += 1;
          dozzleLog.error(
            `[fwa bases-check reminder] reminder_failed guild=${candidate.guildId} clan=${candidate.clanTag} bucketHours=${candidate.dueBucketHours} destinationChannelId=${candidate.destinationChannelId} reason=${classifySendFailureReason(err)} error=${formatError(err)}`,
          );
        }
      }

      dozzleLog.debug(
        `[fwa bases-check reminder] cycle_complete evaluated=${evaluated} sent=${sent} deduped=${deduped} skipped=${skipped} failed=${failed}`,
      );
      return { evaluated, sent, deduped, skipped, failed };
    } catch (err) {
      dozzleLog.error(
        `[fwa bases-check reminder] cycle_failed error=${formatError(err)}`,
      );
      throw err;
    } finally {
      this.inFlight = false;
    }
  }
}
