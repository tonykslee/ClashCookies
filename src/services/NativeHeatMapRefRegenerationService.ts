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
  NATIVE_HEATMAPREF_REGEN_MODE_KEY,
  NATIVE_HEATMAPREF_REGEN_STATE_KEY,
  NATIVE_REGEN_GATE_POLICY,
  NATIVE_REGEN_MAX_ATTEMPTS,
  NATIVE_REGEN_RETRY_DELAYS_MS,
  NATIVE_REGEN_RETRY_WINDOW_MS,
  parseNativeRegenMode,
  parseNativeRegenState,
  selectDueNativeRegenCycle,
  summarizeNativeReferenceCoverage,
  type NativeRegenCycle,
  type NativeRegenGatePolicy,
  type NativeRegenMode,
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
import { NativeHeatMapRefObservationCandidateService } from "./NativeHeatMapRefObservationCandidateService";
import {
  buildNativeHeatMapReferencePreview,
  NATIVE_REFERENCE_POLICY_VERSION,
  NATIVE_REFERENCE_PUBLICATION_WINDOW_MS,
  NativeHeatMapReferencePublicationService,
  validatePersistedNativeGenerationTargets,
  validatePublishableCandidate,
} from "./NativeHeatMapReferencePublicationService";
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
  | { status: "published" | "evaluated" | "held" | "rejected" | "failed"; reasonCodes: string[] }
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

  async setMode(mode: NativeRegenMode): Promise<void> {
    await this.settings.set(NATIVE_HEATMAPREF_REGEN_MODE_KEY, mode);
  }

  async readStatus(): Promise<{ mode: NativeRegenMode; state: NativeRegenState | null }> {
    return { mode: await this.getMode(), state: await this.readState() };
  }

  /** Owner resolution of a hold: waives exactly the held reasons for one re-evaluation; integrity checks still apply. */
  async approveHold(input: { cycleId: string; actorDiscordUserId?: string | null }): Promise<{ approved: boolean; reason: string | null }> {
    return this.withStateLock(async (tx) => {
      const state = await this.readState(tx);
      if (!state || state.cycleId !== input.cycleId) return { approved: false, reason: "cycle_not_current" };
      if (state.status !== "held") return { approved: false, reason: `cycle_is_${state.status}` };
      await this.writeState({
        ...state,
        status: "approved",
        attempts: 0,
        approvedReasonCodes: [...state.reasonCodes],
        approvedBy: input.actorDiscordUserId ?? null,
      }, tx);
      return { approved: true, reason: null };
    });
  }

  /** One scheduler tick. Cheap unless it wins the claim for a due, unhandled cycle. */
  async runTick(input: { guildId: string; pollingMode: "active" | "mirror" }): Promise<NativeRegenTickResult> {
    if (input.pollingMode === "mirror") return skipped("mirror_mode");
    const mode = await this.getMode();
    if (mode === "disabled") return skipped("disabled");

    const now = this.clock();
    const cycle = await this.resolveDueCycle(input.guildId, now);
    if (!cycle) return skipped("no_due_cycle");

    const known = await this.readState();
    if (known && known.cycleId === cycle.cycleId && TERMINAL.has(known.status)) return skipped(`already_${known.status}`, cycle.cycleId);

    let sourceMissing = false;
    if (!known || known.cycleId !== cycle.cycleId) {
      // Readiness from persisted evidence: at least one WarMembers fetch succeeded after this sync.
      const fetched = await this.db.fwaFeedSyncState.findFirst({
        where: { feedType: "WAR_MEMBERS", scopeType: "CLAN_TAG", lastSuccessAt: { gte: new Date(cycle.syncEpochSeconds * 1000) } },
        select: { id: true },
      });
      if (!fetched) {
        if (now.getTime() - (cycle.syncEpochSeconds * 1000 + DUE_DELAY_MS) <= NATIVE_REGEN_RETRY_WINDOW_MS) {
          return { status: "waiting", reason: "source_evidence_not_ready", cycleId: cycle.cycleId };
        }
        sourceMissing = true;
      }
    }

    const claim = await this.claim(cycle, now);
    if (claim.kind === "skip") return skipped(claim.reason, cycle.cycleId);
    if (claim.kind === "exhausted") {
      await this.announce(mode, claim.state, 0);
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
    await this.announce(mode, finished, Date.now() - startedAt);
    return { status: finished.status, reason: finished.reasonCodes.join(",") || null, cycleId: cycle.cycleId };
  }

  private async resolveDueCycle(guildId: string, now: Date): Promise<NativeRegenCycle | null> {
    const rows = await this.db.trackedMessage.findMany({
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
      const head = await tx.nativeHeatMapReferenceHead.findUnique({
        where: { profileId_policyVersion: { profileId: NATIVE_REFERENCE_PROFILE_ID, policyVersion: NATIVE_REFERENCE_POLICY_VERSION } },
      });
      const decision = decideNativeRegenClaim({
        state: await this.readState(tx),
        cycle,
        now,
        claimToken,
        head: { generationId: head?.generationId ?? null, fenceToken: head?.fenceToken ?? 0n },
      });
      if (decision.kind !== "skip") await this.writeState(decision.state, tx);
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
    });
    const integrityReason = validatePublishableCandidate(candidate);
    if (integrityReason) return { status: "rejected", reasonCodes: [integrityReason] };
    const preview = buildNativeHeatMapReferencePreview(candidate, { requestKey });
    const targetReason = validatePersistedNativeGenerationTargets({ ...preview, bands: preview.bands.map((band, ordinal) => ({ ...band, ordinal })) });
    if (targetReason) return { status: "rejected", reasonCodes: [targetReason] };

    const holds = (await this.holdReasons(preview)).filter((reason) => !state.approvedReasonCodes.includes(reason));
    if (holds.length > 0) return { status: "held", reasonCodes: holds };
    if (mode !== "publish") return { status: "evaluated", reasonCodes: [] };

    const current = await this.resolveDueCycle(guildId, this.clock());
    if (current?.cycleId !== state.cycleId) return { status: "abandoned", reasonCodes: ["cycle_superseded"] };

    const result = await this.publication.publish({
      candidate,
      preview,
      requestKey,
      actorDiscordUserId: state.approvedBy,
      expectedGenerationId: state.expectedGenerationId,
      expectedFenceToken: BigInt(state.expectedFenceToken),
      // Fences the kill switch and a superseded claimant inside the publication transaction.
      guard: async (tx) => {
        if ((await this.getMode(tx)) !== "publish") return "regen_mode_changed";
        const latest = await this.readState(tx);
        return latest?.status === "running" && latest.claimToken === state.claimToken ? null : "regen_claim_lost";
      },
    });
    if (result.published) return { status: "published", reasonCodes: [] };
    const reason = result.reason ?? "publication_not_completed";
    if (reason === "regen_mode_changed") return { status: "evaluated", reasonCodes: [reason] };
    if (reason === "regen_claim_lost") return { status: "abandoned", reasonCodes: [reason] };
    return { status: TRANSIENT_PUBLICATION_REASONS.has(reason) ? "transient" : "rejected", reasonCodes: [reason] };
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
        if (current.attempts >= NATIVE_REGEN_MAX_ATTEMPTS || now + delay - Date.parse(current.cutoffIso) > NATIVE_REGEN_RETRY_WINDOW_MS) {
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
      const next: NativeRegenState = { ...current, status, reasonCodes, nextAttemptAtIso, claimToken: null, leaseExpiresAtIso: null, holdStreaks };
      await this.writeState(next, tx);
      return next;
    });
  }

  /** One log line per transition; one alert only when a cycle ends without a usable result. */
  private async announce(mode: NativeRegenMode, state: NativeRegenState, durationMs: number): Promise<void> {
    console.log(
      `[heatmapref-native] status=${state.status} cycle=${state.cycleId} mode=${mode} attempt=${state.attempts} reasons=${state.reasonCodes.join(",") || "none"} gate_policy=${this.policy.version} duration_ms=${durationMs}`,
    );
    if (state.status !== "held" && state.status !== "rejected" && state.status !== "failed") return;
    const streak = Math.max(0, ...Object.values(state.holdStreaks));
    const escalation = state.status === "held" && streak >= this.policy.holdEscalationCycles ? `Escalation: held ${streak} cycles in a row. ` : "";
    const label = state.status === "held" ? "held for owner review" : state.status;
    try {
      await this.notify(
        `${escalation}Native HeatMapRef regeneration ${label} (mode ${mode}, cycle ${state.cycleId}). Reasons: ${state.reasonCodes.join(", ") || "none"}. The previous reference is unchanged.`,
      );
    } catch (error) {
      console.error(`[heatmapref-native] alert_failed cycle=${state.cycleId} error=${formatError(error)}`);
    }
  }

  private async readState(client?: Prisma.TransactionClient): Promise<NativeRegenState | null> {
    return parseNativeRegenState(await this.settings.get(NATIVE_HEATMAPREF_REGEN_STATE_KEY, client));
  }

  private async writeState(state: NativeRegenState, client: Prisma.TransactionClient): Promise<void> {
    await this.settings.set(NATIVE_HEATMAPREF_REGEN_STATE_KEY, JSON.stringify(state), client);
  }

  private async withStateLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${NATIVE_HEATMAPREF_REGEN_STATE_KEY}, 0))`;
      return work(tx);
    });
  }
}
