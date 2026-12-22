/**
 * Purpose: read the real qualifying rosters behind the current native reference generation, for roster scoring. The
 * generation's own lineage names them, so this never selects evidence again, never polls and never writes.
 *
 * Deferred weights are not stored with a generation, so one that used any cannot be rebuilt; current deferments are
 * never substituted.
 */
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../prisma";
import type { CompoReferencePopulation, CompoReferenceRoster } from "../helper/compoRosterScoring";
import { classifyCompoWeight, resolveCompoWeightSchemeByFingerprint } from "../helper/compoWeightScheme";
import { resolveFwaWeightRows } from "../helper/fwaWeightResolution";
import {
  hasSufficientReferenceWeightAnchors,
  NATIVE_REFERENCE_PROFILE_ID,
} from "../helper/nativeHeatMapRefCandidate";
import { NATIVE_REFERENCE_ESTIMATE_REASON_CODE } from "../helper/nativeHeatMapRefBands";
import { isNativeReferenceExpired } from "../helper/nativeHeatMapRefExpiry";
import { computeFwaWarMembersRosterFingerprint } from "./fwa-feeds/FwaWarMembersObservationService";
import { normalizeFwaTag } from "./fwa-feeds/normalize";
import {
  NATIVE_OBSERVATION_DETAIL_BATCH_SIZE,
  validateRetainedObservationMembers,
} from "./NativeHeatMapRefObservationCandidateService";
import {
  NATIVE_REFERENCE_POLICY_VERSION,
  validatePersistedNativeGeneration,
} from "./NativeHeatMapReferencePublicationService";

type PopulationDb = Pick<
  PrismaClient,
  "nativeHeatMapReferenceHead" | "nativeHeatMapReferenceGeneration" | "fwaWarMembersObservation"
>;

export type NativeReferencePopulationResult =
  | { status: "AVAILABLE"; population: CompoReferencePopulation }
  | { status: "UNKNOWN"; reason: string };

type Provenance = { RAW: number; DEFERRED: number; ESTIMATED: number; UNRESOLVED: number };

const OBSERVATIONS_PER_STEP = 10;

function matchesProvenance(value: unknown, counts: Provenance): boolean {
  const persisted = (value ?? {}) as Partial<Provenance>;
  return (Object.keys(counts) as (keyof Provenance)[]).every((key) => persisted[key] === counts[key]);
}

export class NativeHeatMapRefPopulationService {
  constructor(private readonly db: PopulationDb = prisma) {}

  /**
   * Purpose: load the population once per request. Any difference between the retained evidence and what the generation
   * recorded makes the whole population UNKNOWN rather than scoring against a partial or altered one.
   */
  async loadCurrent(input: { now?: Date; signal?: AbortSignal } = {}): Promise<NativeReferencePopulationResult> {
    const unknown = (reason: string): NativeReferencePopulationResult => ({ status: "UNKNOWN", reason });
    const profileId = NATIVE_REFERENCE_PROFILE_ID;
    const policyVersion = NATIVE_REFERENCE_POLICY_VERSION;
    input.signal?.throwIfAborted();
    const head = await this.db.nativeHeatMapReferenceHead.findUnique({
      where: { profileId_policyVersion: { profileId, policyVersion } },
    });
    if (!head?.generationId) return unknown("native_head_unavailable");
    if (head.generationProfileId !== profileId || head.generationPolicyVersion !== policyVersion) {
      return unknown("native_head_profile_policy_mismatch");
    }
    // Generations, their lineage and observations are immutable, so these reads stay consistent with the head read.
    input.signal?.throwIfAborted();
    const generation = await this.db.nativeHeatMapReferenceGeneration.findUnique({
      where: { generationId: head.generationId },
      include: { bands: true, buckets: true, targets: true, lineage: true },
    });
    if (!generation || generation.profileId !== profileId || generation.policyVersion !== policyVersion) {
      return unknown("native_generation_unverified");
    }
    input.signal?.throwIfAborted();
    const invalid = validatePersistedNativeGeneration(generation);
    if (invalid) return unknown(invalid);
    const interpretation = resolveCompoWeightSchemeByFingerprint(generation.bucketDefinitionFingerprint);
    if (interpretation.status !== "KNOWN") return unknown("native_generation_weight_scheme_unknown");

    const selected = generation.lineage
      .filter((row) => row.role === "SELECTED_QUALIFYING")
      .sort((left, right) => left.ordinal - right.ordinal);
    if (new Set(selected.map((row) => row.observationId)).size !== selected.length) {
      return unknown("reference_identity_duplicate");
    }
    if (selected.some((row) => ((row.weightProvenance ?? {}) as Partial<Provenance>).DEFERRED !== 0)) {
      return unknown("reference_deferment_not_reconstructable");
    }
    const clanTags = new Set<string>();
    const bands = [...generation.bands].sort((left, right) => left.ordinal - right.ordinal);
    const bandCounts = new Map<number, number>();
    const rosters: CompoReferenceRoster[] = [];
    for (let start = 0; start < selected.length; start += NATIVE_OBSERVATION_DETAIL_BATCH_SIZE) {
      const batch = selected.slice(start, start + NATIVE_OBSERVATION_DETAIL_BATCH_SIZE);
      input.signal?.throwIfAborted();
      const observations = await this.db.fwaWarMembersObservation.findMany({
        where: { id: { in: batch.map((row) => row.observationId) } },
        select: {
          id: true,
          clanTag: true,
          rosterFingerprint: true,
          members: {
            select: { observationId: true, playerTag: true, position: true, townHall: true, rawWeight: true },
          },
        },
      });
      const byId = new Map(observations.map((row) => [row.id, row]));
      for (const [index, row] of batch.entries()) {
        // Verifying a batch is CPU work; let other events in between small groups of rosters.
        if (index % OBSERVATIONS_PER_STEP === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        input.signal?.throwIfAborted();
        const observation = byId.get(row.observationId);
        // The stored fingerprint only counts if the stored members still produce it.
        if (
          !observation ||
          observation.rosterFingerprint !== row.observationContentFingerprint ||
          computeFwaWarMembersRosterFingerprint(
            observation.clanTag,
            observation.members.map((member) => ({ ...member, weight: member.rawWeight })),
          ) !== row.observationContentFingerprint
        ) {
          return unknown("reference_lineage_evidence_mismatch");
        }
        const structure = validateRetainedObservationMembers(observation);
        if (structure.reasonCode) return unknown("reference_roster_invalid");
        const clanTag = normalizeFwaTag(observation.clanTag);
        if (clanTags.has(clanTag)) return unknown("reference_identity_duplicate");
        clanTags.add(clanTag);
        const resolved = resolveFwaWeightRows(structure.members);
        const counts: Provenance = { RAW: 0, DEFERRED: 0, ESTIMATED: 0, UNRESOLVED: 0 };
        for (const member of resolved) counts[member.effectiveWeightStatus] += 1;
        if (!matchesProvenance(row.weightProvenance, counts)) return unknown("reference_lineage_evidence_mismatch");
        // The same qualification the generation applied after selection; these rosters never counted toward a band.
        if (
          resolved.some((member) => classifyCompoWeight(interpretation.scheme, member.effectiveWeight) === null) ||
          !hasSufficientReferenceWeightAnchors({
            raw: counts.RAW,
            deferred: counts.DEFERRED,
            estimated: counts.ESTIMATED,
            minimumDirectWeightAnchors: generation.minimumDirectWeightAnchors,
          })
        ) continue;
        const weights = resolved.map((member) => member.effectiveWeight!).sort((left, right) => right - left);
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        const band = bands.find((entry) => total >= entry.weightMinInclusive && total <= entry.weightMaxInclusive);
        if (!band) continue;
        bandCounts.set(band.ordinal, (bandCounts.get(band.ordinal) ?? 0) + 1);
        rosters.push(Object.freeze({ clanTag, weights: Object.freeze(weights) }));
      }
    }
    const reproduced = generation.targets.every(
      (target) => target.sampleCount === (bandCounts.get(target.bandOrdinal) ?? 0),
    );
    if (!reproduced) return unknown("reference_population_mismatch");

    return {
      status: "AVAILABLE",
      population: Object.freeze({
        provenance: Object.freeze({
          generationId: generation.generationId,
          fenceToken: head.fenceToken.toString(),
          contentFingerprint: generation.contentFingerprint,
          profileVersion: generation.profileVersion,
          generationPolicyVersion: generation.policyVersion,
          evaluationAtIso: generation.evaluationAt.toISOString(),
          expired: isNativeReferenceExpired(generation.evaluationAt, input.now ?? new Date()),
          publishedAtIso: generation.createdAt?.toISOString(),
        }),
        schemeFingerprint: generation.bucketDefinitionFingerprint,
        rosters: Object.freeze(rosters),
        bands: Object.freeze(
          bands.map((band) => {
            const targets = generation.targets.filter((target) => target.bandOrdinal === band.ordinal);
            return Object.freeze({
              weightMinInclusive: band.weightMinInclusive,
              weightMaxInclusive: band.weightMaxInclusive,
              estimated: targets.some((target) => target.reasonCode === NATIVE_REFERENCE_ESTIMATE_REASON_CODE),
              targets: Object.freeze(
                Object.fromEntries(
                  targets.map((target) => [target.bucketId, target.status === "SUPPORTED" ? target.targetCount : null]),
                ),
              ),
            });
          }),
        ),
      }),
    };
  }
}
