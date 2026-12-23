/**
 * Purpose: once-per-sync-cycle native HeatMapRef regeneration (#2296 Phase 2B). One authoritative guild's persisted
 * sync posts define the cycle, a durable fenced claim precedes any evaluation, and publication reuses the existing
 * fenced publication service. Disabled unless an explicit mode is persisted.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import { formatError } from "../helper/formatError";
import {
  decideNativeRegenClaim,
  evaluateNativeRegenPopulationGates,
  NATIVE_HEATMAPREF_REGEN_ALERT_KEY,
  NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY,
  NATIVE_HEATMAPREF_REGEN_MODE_KEY,
  NATIVE_HEATMAPREF_REGEN_STATE_KEY,
  NATIVE_REGEN_ALERT_SLOT_MS,
  nativeRegenAttemptWindowMs,
  nativeRegenReviewId,
  NATIVE_REGEN_APPROVAL_WINDOW_MS,
  NATIVE_REGEN_FEED_MAX_AGE_MS,
  NATIVE_REGEN_GATE_POLICY,
  NATIVE_REGEN_MAX_ATTEMPTS,
  NATIVE_REGEN_MINIMUM_FRESH_FEED_SHARE,
  NATIVE_REGEN_RETRY_DELAYS_MS,
  NATIVE_REGEN_RETRY_WINDOW_MS,
  parseNativeRegenMode,
  parseNativeRegenState,
  selectDueNativeRegenCycle,
  summarizeNativeReferenceCoverage,
  type NativeRegenCycle,
  type NativeRegenGatePolicy,
  type NativeRegenMode,
  type NativeRegenReview,
  type NativeRegenState,
  type NativeRegenStatus,
} from "../helper/nativeHeatMapRefLifecycle";
import { HEAT_MAP_REF_REBUILD_DELAY_HOURS } from "../helper/heatMapRefRebuild";
import { DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY } from "../helper/nativeHeatMapRefBands";
import {
  NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
  NATIVE_REFERENCE_ERA_POLICY_VERSION,
  NATIVE_REFERENCE_PROFILE_ID,
} from "../helper/nativeHeatMapRefCandidate";
import { selectActiveNativeReferencePopulation } from "../helper/nativeReferenceCoverage";
import { normalizeFwaTag } from "./fwa-feeds/normalize";
import { NativeHeatMapRefObservationCandidateService } from "./NativeHeatMapRefObservationCandidateService";
import {
  buildNativeHeatMapReferencePreview,
  NATIVE_REFERENCE_POLICY_VERSION,
  NATIVE_REFERENCE_PUBLICATION_WINDOW_MS,
  NativeHeatMapReferencePublicationService,
  validatePersistedNativeGenerationTargets,
  validatePublishableCandidate,
} from "./NativeHeatMapReferencePublicationService";
import { OperatorAlertNotSentError } from "./OperatorAlertDelivery";
import { SettingsService } from "./SettingsService";
import { parseSyncTimeMetadata } from "./TrackedMessageService";

const SYNC_POST_SCAN_LIMIT = 20;
const DUE_DELAY_MS = HEAT_MAP_REF_REBUILD_DELAY_HOURS * 60 * 60 * 1000;
const TERMINAL: ReadonlySet<NativeRegenStatus> = new Set(["published", "evaluated", "held", "rejected", "failed"]);
/** Publication outcomes that a later attempt at the same cutoff can legitimately resolve. */
const TRANSIENT_PUBLICATION_REASONS: ReadonlySet<string> = new Set([
  "retained_observation_revalidation_failed",
  "retained_observation_revalidation_mismatch",
]);

export type NativeRegenTickResult = {
  status: NativeRegenStatus | "skipped" | "waiting" | "abandoned";
  reason: string | null;
  cycleId: string | null;
};

type Outcome =
  | { status: "published" | "evaluated" | "rejected" | "failed"; reasonCodes: string[] }
  | { status: "held"; reasonCodes: string[]; review: NativeRegenReview }
  | { status: "transient"; reasonCodes: string[] }
  | { status: "abandoned"; reasonCodes: string[] };

export type NativeHeatMapRefRegenerationDeps = {
  db?: PrismaClient;
  settings?: Pick<SettingsService, "get" | "set">;
  candidates?: Pick<NativeHeatMapRefObservationCandidateService, "generate">;
  publication?: Pick<NativeHeatMapReferencePublicationService, "publish" | "readCurrent">;
  gatePolicy?: NativeRegenGatePolicy;
  notify?: (message: string) => Promise<void>;
  clock?: () => Date;
  createClaimToken?: () => string;
};

const APPROVAL_AUDIT_LIMIT = 20;

function parseNativeRegenAlert(raw: string | null): { status: string; repeated: boolean; notBeforeIso: string } | null {
  try {
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value.notBeforeIso === "string" ? value : null;
  } catch {
    return null;
  }
}

const skipped = (reason: string, cycleId: string | null = null): NativeRegenTickResult => ({ status: "skipped", reason, cycleId });

export class NativeHeatMapRefRegenerationService {
  private readonly db: PrismaClient;
  private readonly settings: Pick<SettingsService, "get" | "set">;
  private readonly candidates: Pick<NativeHeatMapRefObservationCandidateService, "generate">;
  private readonly publication: Pick<NativeHeatMapReferencePublicationService, "publish" | "readCurrent">;
  private readonly policy: NativeRegenGatePolicy;
  private readonly notify: (message: string) => Promise<void>;
  private readonly clock: () => Date;
  private readonly createClaimToken: () => string;

  constructor(deps: NativeHeatMapRefRegenerationDeps = {}) {
    this.db = deps.db ?? prisma;
    this.settings = deps.settings ?? new SettingsService();
    this.clock = deps.clock ?? (() => new Date());
    this.candidates = deps.candidates ?? new NativeHeatMapRefObservationCandidateService(this.db, undefined, { now: this.clock });
    this.publication = deps.publication ?? new NativeHeatMapReferencePublicationService(this.db);
    this.policy = deps.gatePolicy ?? NATIVE_REGEN_GATE_POLICY;
    this.notify = deps.notify ?? (async () => undefined);
    this.createClaimToken = deps.createClaimToken ?? randomUUID;
  }

  async getMode(client?: Prisma.TransactionClient): Promise<NativeRegenMode> {
    return parseNativeRegenMode(await this.settings.get(NATIVE_HEATMAPREF_REGEN_MODE_KEY, client));
  }

  /** Serialized with claims and with the final publication commit: once it returns, that mode is in force. */
  async setMode(mode: NativeRegenMode): Promise<void> {
    await this.withStateLock((tx) => this.settings.set(NATIVE_HEATMAPREF_REGEN_MODE_KEY, mode, tx));
  }

  async readStatus(): Promise<{ mode: NativeRegenMode; state: NativeRegenState | null }> {
    return { mode: await this.getMode(), state: await this.readState() };
  }

  /**
   * Owner resolution of a hold, bound to the reviewed candidate, cutoff, head/fence and gate policy. It waives only
   * the reviewed reasons for exactly that candidate; integrity checks still apply.
   */
  async approveHold(input: { cycleId: string; reviewId: string; actorDiscordUserId?: string | null }): Promise<{ approved: boolean; reason: string | null }> {
    return this.withStateLock(async (tx) => {
      const state = await this.readState(tx);
      if (!state || state.cycleId !== input.cycleId) return { approved: false, reason: "cycle_not_current" };
      if (state.status !== "held" || !state.review) return { approved: false, reason: `cycle_is_${state.status}` };
      const review = state.review;
      if (nativeRegenReviewId(review) !== input.reviewId) return { approved: false, reason: "review_changed" };

      const now = this.clock();
      const head = await this.readHead(tx);
      const stale = now.getTime() - Date.parse(review.cutoffIso) > NATIVE_REGEN_APPROVAL_WINDOW_MS
        ? "review_expired"
        : head.generationId !== review.expectedGenerationId || head.fenceToken.toString() !== review.expectedFenceToken
          ? "reference_head_changed"
          : review.gatePolicyVersion !== this.policy.version
            ? "gate_policy_changed"
            : null;
      if (stale) {
        // The reviewed evidence can no longer be published: evaluate again so a new review is produced.
        await this.writeState({ ...state, status: "refresh", attempts: 0, review: null, approval: null }, tx);
        return { approved: false, reason: `${stale}_reevaluation_scheduled` };
      }
      const approval = { reviewId: input.reviewId, actorDiscordUserId: input.actorDiscordUserId ?? null, approvedAtIso: now.toISOString() };
      await this.writeState({ ...state, status: "approved", attempts: 0, approval }, tx);
      await this.appendApprovalAudit({ cycleId: state.cycleId, ...approval, ...review }, tx);
      return { approved: true, reason: null };
    });
  }

  /** One scheduler tick. Cheap unless it wins the claim for a due, unhandled cycle. */
  async runTick(input: { guildId: string; pollingMode: "active" | "mirror" }): Promise<NativeRegenTickResult> {
    if (input.pollingMode === "mirror") return skipped("mirror_mode");
    const mode = await this.getMode();
    if (mode === "disabled") return skipped("disabled");
    await this.flushAlert();

    const now = this.clock();
    const cycle = await this.resolveDueCycle(input.guildId, now);
    if (!cycle) return skipped("no_due_cycle");

    const known = await this.readState();
    if (known && known.cycleId === cycle.cycleId && TERMINAL.has(known.status)) return skipped(`already_${known.status}`, cycle.cycleId);

    let sourceMissing = false;
    // Readiness is judged whenever this tick would fix a new cutoff.
    const needsFreshCutoff = !known || known.cycleId !== cycle.cycleId || known.status === "refresh" ||
      (known.status === "approved" && now.getTime() - Date.parse(known.review?.cutoffIso ?? "") > NATIVE_REGEN_APPROVAL_WINDOW_MS);
    if (needsFreshCutoff && !(await this.isSourceReady(cycle, now))) {
      if (now.getTime() - (cycle.syncEpochSeconds * 1000 + DUE_DELAY_MS) <= NATIVE_REGEN_RETRY_WINDOW_MS) {
        return { status: "waiting", reason: "source_evidence_not_ready", cycleId: cycle.cycleId };
      }
      sourceMissing = true;
    }

    const claim = await this.claim(cycle, now);
    if (claim.kind === "skip") return skipped(claim.reason, cycle.cycleId);
    if (claim.kind === "exhausted") {
      this.logTransition(mode, claim.state, 0);
      return { status: "failed", reason: claim.state.reasonCodes.join(",") || null, cycleId: cycle.cycleId };
    }

    const startedAt = Date.now();
    let outcome: Outcome;
    try {
      outcome = sourceMissing
        ? { status: "failed", reasonCodes: ["source_evidence_unavailable"] }
        : await this.evaluate(input.guildId, mode, claim.state);
    } catch (error) {
      console.error(`[heatmapref-native] evaluation_error cycle=${cycle.cycleId} error=${formatError(error)}`);
      outcome = { status: "transient", reasonCodes: ["transient_error"] };
    }
    if (outcome.status === "abandoned") return { status: "abandoned", reason: outcome.reasonCodes.join(","), cycleId: cycle.cycleId };

    const finished = await this.finish(claim.state, outcome);
    if (!finished) return { status: "abandoned", reason: "claim_lost", cycleId: cycle.cycleId };
    this.logTransition(mode, finished, Date.now() - startedAt);
    return { status: finished.status, reason: finished.reasonCodes.join(",") || null, cycleId: cycle.cycleId };
  }

  /** Enough of the active catalog must have a recent successful WarMembers fetch made after this sync. */
  private async isSourceReady(cycle: NativeRegenCycle, now: Date): Promise<boolean> {
    const catalog = await this.db.fwaClanCatalog.findMany({ select: { clanTag: true, lastSeenAt: true } });
    const active = selectActiveNativeReferencePopulation(
      catalog.map((row) => ({ ...row, clanTag: normalizeFwaTag(row.clanTag) })),
    ).clanTags;
    if (active.size === 0) return false;
    const since = new Date(Math.max(cycle.syncEpochSeconds * 1000, now.getTime() - NATIVE_REGEN_FEED_MAX_AGE_MS));
    const fetched = await this.db.fwaFeedSyncState.findMany({
      where: { feedType: "WAR_MEMBERS", scopeType: "CLAN_TAG", lastSuccessAt: { gte: since } },
      select: { scopeKey: true },
    });
    const fresh = new Set(fetched.map((row) => normalizeFwaTag(row.scopeKey)).filter((tag) => active.has(tag)));
    return fresh.size / active.size >= NATIVE_REGEN_MINIMUM_FRESH_FEED_SHARE;
  }

  private async readHead(client: Prisma.TransactionClient): Promise<{ generationId: string | null; fenceToken: bigint }> {
    const head = await client.nativeHeatMapReferenceHead.findUnique({
      where: { profileId_policyVersion: { profileId: NATIVE_REFERENCE_PROFILE_ID, policyVersion: NATIVE_REFERENCE_POLICY_VERSION } },
    });
    return { generationId: head?.generationId ?? null, fenceToken: head?.fenceToken ?? 0n };
  }

  private async resolveDueCycle(
    guildId: string,
    now: Date,
    client: Pick<Prisma.TransactionClient, "trackedMessage"> = this.db,
  ): Promise<NativeRegenCycle | null> {
    const rows = await client.trackedMessage.findMany({
      where: {
        guildId,
        referenceId: null,
        featureType: "SYNC_TIME_POST",
        // Posts expire an hour after the sync, long before the evaluation is due, so expired posts still count.
        status: { in: ["ACTIVE", "EXPIRED", "REPLACED"] },
      },
      orderBy: [{ createdAt: "desc" }, { messageId: "desc" }],
      take: SYNC_POST_SCAN_LIMIT,
      select: { status: true, createdAt: true, updatedAt: true, metadata: true },
    });
    return selectDueNativeRegenCycle(
      rows.flatMap((row) => {
        const metadata = parseSyncTimeMetadata(row.metadata);
        return metadata ? [{ status: String(row.status), createdAt: row.createdAt, updatedAt: row.updatedAt, syncEpochSeconds: metadata.syncEpochSeconds }] : [];
      }),
      { now, delayMs: DUE_DELAY_MS },
    );
  }

  private async claim(cycle: NativeRegenCycle, now: Date) {
    const claimToken = this.createClaimToken();
    return this.withStateLock(async (tx) => {
      // The kill switch may have been set since the tick read it.
      if ((await this.getMode(tx)) === "disabled") return { kind: "skip" as const, reason: "disabled" };
      const decision = decideNativeRegenClaim({
        state: await this.readState(tx),
        cycle,
        now,
        claimToken,
        head: await this.readHead(tx),
      });
      if (decision.kind !== "skip") await this.writeState(decision.state, tx);
      if (decision.kind === "exhausted") await this.queueAlert(decision.state, tx);
      return decision;
    });
  }

  private async evaluate(guildId: string, mode: NativeRegenMode, state: NativeRegenState): Promise<Outcome> {
    const requestKey = `native-regen:${state.cycleId}:${Date.parse(state.cutoffIso)}`;
    // A crash after the publication commit must not evaluate or publish again.
    const alreadyPublished = await this.db.nativeHeatMapReferenceGeneration.findUnique({
      where: { profileId_policyVersion_requestKey: { profileId: NATIVE_REFERENCE_PROFILE_ID, policyVersion: NATIVE_REFERENCE_POLICY_VERSION, requestKey } },
      select: { generationId: true },
    });
    if (alreadyPublished) return { status: "published", reasonCodes: [] };

    const cutoff = new Date(state.cutoffIso);
    const candidate = await this.candidates.generate({
      evaluationAt: state.cutoffIso,
      eraPolicy: {
        policyId: "fwa-native-current-era",
        policyVersion: NATIVE_REFERENCE_ERA_POLICY_VERSION,
        eraStartIso: new Date(cutoff.getTime() - NATIVE_REFERENCE_PUBLICATION_WINDOW_MS).toISOString(),
        eraEndIso: state.cutoffIso,
      },
      sampleThreshold: NATIVE_REFERENCE_DEFAULT_SAMPLE_THRESHOLD,
      bandLayoutPolicy: DEFAULT_NATIVE_REFERENCE_BAND_LAYOUT_POLICY,
      // Re-creating a reviewed candidate keeps the catalog sync time it was reviewed with.
      recordedCatalogSyncedAtIso: state.review?.catalogSyncedAtIso ?? undefined,
    });
    const integrityReason = validatePublishableCandidate(candidate);
    if (integrityReason) return { status: "rejected", reasonCodes: [integrityReason] };
    const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey });
    const targetReason = validatePersistedNativeGenerationTargets({ ...preview, bands: preview.bands.map((band, ordinal) => ({ ...band, ordinal })) });
    if (targetReason) return { status: "rejected", reasonCodes: [targetReason] };

    const held = await this.holdForReview(state, candidate, preview);
    if (held) return held;
    if (mode !== "publish") return { status: "evaluated", reasonCodes: [] };

    const result = await this.publication.publish({
      candidate,
      preview,
      requestKey,
      actorDiscordUserId: state.approval?.actorDiscordUserId ?? null,
      expectedGenerationId: state.expectedGenerationId,
      expectedFenceToken: BigInt(state.expectedFenceToken),
      // Runs inside the publication transaction. Lock order: publication, lifecycle, guild sync posts.
      guard: (tx) => this.commitGuard(guildId, state, tx),
    });
    if (result.published) return { status: "published", reasonCodes: [] };
    const reason = result.reason ?? "publication_not_completed";
    if (reason === "regen_mode_changed") return { status: "evaluated", reasonCodes: [reason] };
    if (reason === "regen_claim_lost" || reason === "regen_cycle_superseded") return { status: "abandoned", reasonCodes: [reason] };
    return { status: TRANSIENT_PUBLICATION_REASONS.has(reason) ? "transient" : "rejected", reasonCodes: [reason] };
  }

  /** Held until commit, so mode changes, claims and a replacement sync post all wait for this publication. */
  private async commitGuard(guildId: string, state: NativeRegenState, tx: Prisma.TransactionClient): Promise<string | null> {
    await this.lockState(tx);
    if ((await this.getMode(tx)) !== "publish") return "regen_mode_changed";
    const latest = await this.readState(tx);
    const now = this.clock();
    if (latest?.status !== "running" || latest.claimToken !== state.claimToken || !(Date.parse(latest.leaseExpiresAtIso ?? "") > now.getTime())) {
      return "regen_claim_lost";
    }
    // The same lock sync-post replacement takes.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${guildId})::bigint)`;
    const current = await this.resolveDueCycle(guildId, now, tx);
    return current?.cycleId === state.cycleId ? null : "regen_cycle_superseded";
  }

  /** Null when the candidate may proceed: no holds, or exactly the reviewed candidate with its reviewed holds waived. */
  private async holdForReview(
    state: NativeRegenState,
    candidate: Awaited<ReturnType<NativeHeatMapRefObservationCandidateService["generate"]>>,
    preview: ReturnType<typeof buildNativeHeatMapReferencePreview>,
  ): Promise<Extract<Outcome, { status: "held" }> | null> {
    const head = await this.db.nativeHeatMapReferenceHead.findUnique({
      where: { profileId_policyVersion: { profileId: NATIVE_REFERENCE_PROFILE_ID, policyVersion: NATIVE_REFERENCE_POLICY_VERSION } },
    });
    const evidence = {
      candidateFingerprint: candidate.contentFingerprint,
      cutoffIso: state.cutoffIso,
      expectedGenerationId: head?.generationId ?? null,
      expectedFenceToken: (head?.fenceToken ?? 0n).toString(),
      gatePolicyVersion: this.policy.version,
      catalogSyncedAtIso: candidate.observationAggregation?.population.catalogSyncedAtIso ?? null,
    };
    const holds = await this.holdReasons(preview);
    let remaining = holds;
    if (state.approval && state.review) {
      const reviewed = state.review;
      const unchanged = (["candidateFingerprint", "cutoffIso", "expectedGenerationId", "expectedFenceToken", "gatePolicyVersion"] as const)
        .every((key) => evidence[key] === reviewed[key]);
      remaining = unchanged ? holds.filter((reason) => !reviewed.reasonCodes.includes(reason)) : [...holds, "approved_evidence_changed"];
    }
    if (remaining.length === 0) return null;
    // The new review lists every current hold, so approving it never relies on an earlier approval.
    const reasonCodes = [...new Set([...holds, ...remaining])];
    return { status: "held", reasonCodes, review: { ...evidence, reasonCodes } };
  }

  private async holdReasons(preview: ReturnType<typeof buildNativeHeatMapReferencePreview>): Promise<string[]> {
    const holds: string[] = [];
    if (summarizeNativeReferenceCoverage(preview).qualifiedClans < this.policy.minimumQualifiedClans) holds.push("qualified_clans_below_minimum");
    const lastHeadChange = await this.db.nativeHeatMapReferencePublicationEvent.findFirst({
      where: { profileId: NATIVE_REFERENCE_PROFILE_ID, policyVersion: NATIVE_REFERENCE_POLICY_VERSION, eventType: { in: ["PUBLISHED", "ROLLBACK"] } },
      orderBy: [{ createdAt: "desc" }, { eventId: "desc" }],
      select: { eventType: true },
    });
    // Never automatically undo an operator rollback.
    if (lastHeadChange?.eventType === "ROLLBACK") holds.push("rolled_back_pending_review");
    const previous = await this.publication.readCurrent();
    if (previous.status !== "CURRENT") {
      holds.push(previous.generationId ? "baseline_unreadable" : "no_baseline_generation");
      return holds;
    }
    return [...holds, ...evaluateNativeRegenPopulationGates({ previous, next: preview, policy: this.policy })];
  }

  /** Record the outcome only while this claim still owns the cycle. */
  private async finish(claimed: NativeRegenState, outcome: Exclude<Outcome, { status: "abandoned" }>): Promise<NativeRegenState | null> {
    return this.withStateLock(async (tx) => {
      const current = await this.readState(tx);
      if (!current || current.claimToken !== claimed.claimToken || current.status !== "running") return null;
      const now = this.clock().getTime();
      let status: NativeRegenStatus;
      let nextAttemptAtIso: string | null = null;
      let reasonCodes = outcome.reasonCodes;
      if (outcome.status === "transient") {
        const delay = NATIVE_REGEN_RETRY_DELAYS_MS[Math.min(current.attempts, NATIVE_REGEN_RETRY_DELAYS_MS.length) - 1] ?? 0;
        if (current.attempts >= NATIVE_REGEN_MAX_ATTEMPTS || now + delay - Date.parse(current.cutoffIso) > nativeRegenAttemptWindowMs(current)) {
          status = "failed";
          reasonCodes = [...reasonCodes, "retries_exhausted"];
        } else {
          status = "retry";
          nextAttemptAtIso = new Date(now + delay).toISOString();
        }
      } else {
        status = outcome.status;
      }
      const holdStreaks = status === "held"
        ? Object.fromEntries(reasonCodes.map((reason) => [reason, (current.holdStreaks[reason] ?? 0) + 1]))
        : status === "published" || status === "evaluated"
          ? {}
          : current.holdStreaks;
      const review = outcome.status === "held" ? outcome.review : current.review;
      const next: NativeRegenState = { ...current, status, reasonCodes, review, nextAttemptAtIso, claimToken: null, leaseExpiresAtIso: null, holdStreaks };
      await this.writeState(next, tx);
      if (status === "held" || status === "rejected" || status === "failed") await this.queueAlert(next, tx);
      else if (status === "published" || status === "evaluated") await this.settings.set(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, "", tx);
      return next;
    });
  }

  /** Private diagnostics stay in the runtime log. */
  private logTransition(mode: NativeRegenMode, state: NativeRegenState, durationMs: number): void {
    console.log(
      `[heatmapref-native] status=${state.status} cycle=${state.cycleId} mode=${mode} attempt=${state.attempts} reasons=${state.reasonCodes.join(",") || "none"} gate_policy=${this.policy.version} duration_ms=${durationMs}`,
    );
  }

  /**
   * Alerts wait for the next fixed UTC half-day so their timing says little about the sync, and carry no cycle
   * identity or reason detail.
   */
  private async queueAlert(state: NativeRegenState, tx: Prisma.TransactionClient): Promise<void> {
    if (state.alerted?.includes(state.status)) return;
    await this.writeState({ ...state, alerted: [...(state.alerted ?? []), state.status] }, tx);
    const pending = parseNativeRegenAlert(await this.settings.get(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, tx));
    const streak = Math.max(0, ...Object.values(state.holdStreaks));
    await this.settings.set(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, JSON.stringify({
      status: state.status,
      repeated: state.status === "held" && streak >= this.policy.holdEscalationCycles,
      notBeforeIso: pending?.notBeforeIso ?? new Date((Math.floor(this.clock().getTime() / NATIVE_REGEN_ALERT_SLOT_MS) + 1) * NATIVE_REGEN_ALERT_SLOT_MS).toISOString(),
    }), tx);
  }

  private async flushAlert(): Promise<void> {
    const due = (raw: string | null) => {
      const alert = parseNativeRegenAlert(raw);
      return alert && Date.parse(alert.notBeforeIso) <= this.clock().getTime() ? alert : null;
    };
    if (!due(await this.settings.get(NATIVE_HEATMAPREF_REGEN_ALERT_KEY))) return;
    // Cleared before sending: at most once.
    const alert = await this.withStateLock(async (tx) => {
      const current = due(await this.settings.get(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, tx));
      if (!current) return null;
      await this.settings.set(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, "", tx);
      // An alert that waited past a later publication is no longer true.
      if ((await this.readState(tx))?.status !== "published") return current;
      console.log("[heatmapref-native] alert_superseded");
      return null;
    });
    if (!alert) return;
    const held = alert.status === "held";
    const problem = held ? "is held for owner review" : "did not complete";
    const action = held
      ? "A review expires: operators should check `native-reference regen-status` soon, and again after approving."
      : "Operators can check `native-reference regen-status`.";
    try {
      await this.notify(
        `Native HeatMapRef automatic rebuild ${problem}.${alert.repeated ? " This has happened repeatedly." : ""} The previous reference is unchanged. ${action}`,
      );
    } catch (error) {
      if (!(error instanceof OperatorAlertNotSentError)) {
        console.error(`[heatmapref-native] alert_failed error=${formatError(error)}`);
        return;
      }
      console.error(`[heatmapref-native] alert_not_sent reason=${error.reason}`);
      await this.retainAlert(alert);
    }
  }

  /** Put back an alert that certainly was not sent, for a later half-day, unless a newer one is already waiting. */
  private async retainAlert(alert: { status: string; repeated: boolean; notBeforeIso: string }): Promise<void> {
    const due = Date.parse(alert.notBeforeIso);
    const notBefore = due + (Math.floor((this.clock().getTime() - due) / NATIVE_REGEN_ALERT_SLOT_MS) + 1) * NATIVE_REGEN_ALERT_SLOT_MS;
    await this.withStateLock(async (tx) => {
      if (parseNativeRegenAlert(await this.settings.get(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, tx))) return;
      await this.settings.set(NATIVE_HEATMAPREF_REGEN_ALERT_KEY, JSON.stringify({ ...alert, notBeforeIso: new Date(notBefore).toISOString() }), tx);
    });
  }

  private async appendApprovalAudit(entry: Record<string, unknown>, tx: Prisma.TransactionClient): Promise<void> {
    const raw = await this.settings.get(NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY, tx);
    let entries: unknown[] = [];
    try {
      const parsed = JSON.parse(raw || "[]");
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      console.error("[heatmapref-native] approval_audit_unreadable");
    }
    await this.settings.set(NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY, JSON.stringify([...entries, entry].slice(-APPROVAL_AUDIT_LIMIT)), tx);
  }

  private async readState(client?: Prisma.TransactionClient): Promise<NativeRegenState | null> {
    return parseNativeRegenState(await this.settings.get(NATIVE_HEATMAPREF_REGEN_STATE_KEY, client));
  }

  private async writeState(state: NativeRegenState, client: Prisma.TransactionClient): Promise<void> {
    await this.settings.set(NATIVE_HEATMAPREF_REGEN_STATE_KEY, JSON.stringify(state), client);
  }

  private async lockState(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${NATIVE_HEATMAPREF_REGEN_STATE_KEY}, 0))`;
  }

  private async withStateLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await this.lockState(tx);
      return work(tx);
    });
  }
}
