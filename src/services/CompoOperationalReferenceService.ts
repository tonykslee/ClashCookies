/**
 * Purpose: the one place that decides whether the current native reference may be used operationally (#2162). Advice,
 * and later placement, replacement and fill, must load their reference here rather than gate it themselves.
 *
 * Disabled unless an operator explicitly enabled it. Each request reads the switch and the head once and keeps the
 * population it gets, so one response never mixes generations; the next request follows an eligible head change.
 */
import { prisma } from "../prisma";
import { COMPO_SCORING_MIN_REFERENCE_ROSTERS, type CompoReferencePopulation } from "../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, computeCompoWeightSchemeFingerprint } from "../helper/compoWeightScheme";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { NATIVE_REFERENCE_PROFILE_ID } from "../helper/nativeHeatMapRefCandidate";
import { isNativeReferenceExpired, nativeReferenceAgeDays } from "../helper/nativeHeatMapRefExpiry";
import { NativeHeatMapRefPopulationService } from "./NativeHeatMapRefPopulationService";
import { NATIVE_REFERENCE_POLICY_VERSION } from "./NativeHeatMapReferencePublicationService";
import { SettingsService } from "./SettingsService";

export const COMPO_REFERENCE_ACTIVATION_KEY = "compo_operational_reference_activation";

export type CompoReferenceActivation = "enabled" | "disabled";

/** Anything other than the exact value `enabled` is disabled. */
export function parseCompoReferenceActivation(raw: string | null | undefined): CompoReferenceActivation {
  return String(raw ?? "").trim() === "enabled" ? "enabled" : "disabled";
}

export type CompoOperationalReference =
  | {
      status: "ELIGIBLE";
      population: CompoReferencePopulation;
      ageDays: number;
    }
  | {
      status: "UNAVAILABLE";
      /** Stable code; `not_activated`, `reference_expired`, `reference_load_failed` or a loader reason. */
      reason: string;
      /** Known only when a generation was loaded. */
      ageDays: number | null;
    };

type HeadReader = {
  findUnique(args: unknown): Promise<{
    generationId: string | null;
    generationProfileId: string | null;
    generationPolicyVersion: string | null;
    fenceToken: bigint;
  } | null>;
};

type Deps = {
  settings?: Pick<SettingsService, "get" | "set">;
  head?: HeadReader;
  populations?: Pick<NativeHeatMapRefPopulationService, "loadCurrent">;
  now?: () => Date;
};

/**
 * Generations, their lineage and the observations they name are immutable, and every publication or rollback moves the
 * fence, so a rebuilt population stays valid for exactly one (generation, fence). Age is recomputed per request.
 */
let lastPopulation: CompoReferencePopulation | null = null;

export function resetCompoOperationalReferenceCacheForTest(): void {
  lastPopulation = null;
}

export class CompoOperationalReferenceService {
  constructor(private readonly deps: Deps = {}) {}

  async getActivation(): Promise<CompoReferenceActivation> {
    const settings = this.deps.settings ?? new SettingsService();
    return parseCompoReferenceActivation(await settings.get(COMPO_REFERENCE_ACTIVATION_KEY));
  }

  async setActivation(state: CompoReferenceActivation): Promise<void> {
    const settings = this.deps.settings ?? new SettingsService();
    await settings.set(COMPO_REFERENCE_ACTIVATION_KEY, state);
    logDozzle("info", `[compo-reference] event=activation_changed state=${state}`);
  }

  /** Purpose: the eligible reference for one request, or why there is none. Never throws. */
  async load(): Promise<CompoOperationalReference> {
    try {
      if ((await this.getActivation()) !== "enabled") return unavailable("not_activated");
      return this.report(await this.evaluate());
    } catch (error) {
      logDozzle("error", `[compo-reference] status=UNAVAILABLE reason=reference_load_failed error=${formatError(error)}`);
      return unavailable("reference_load_failed");
    }
  }

  /** Purpose: the same checks without the switch, so an operator can see readiness before enabling. */
  async evaluate(): Promise<CompoOperationalReference> {
    const now = this.deps.now?.() ?? new Date();
    const headReader = this.deps.head ?? (prisma.nativeHeatMapReferenceHead as unknown as HeadReader);
    const head = await headReader.findUnique({
      where: {
        profileId_policyVersion: {
          profileId: NATIVE_REFERENCE_PROFILE_ID,
          policyVersion: NATIVE_REFERENCE_POLICY_VERSION,
        },
      },
    });
    if (!head?.generationId) return unavailable("native_head_unavailable");
    if (
      head.generationProfileId !== NATIVE_REFERENCE_PROFILE_ID ||
      head.generationPolicyVersion !== NATIVE_REFERENCE_POLICY_VERSION
    ) {
      return unavailable("native_head_profile_policy_mismatch");
    }

    let population = lastPopulation;
    if (
      !population ||
      population.provenance.generationId !== head.generationId ||
      population.provenance.fenceToken !== head.fenceToken.toString()
    ) {
      const loaded = await (this.deps.populations ?? new NativeHeatMapRefPopulationService()).loadCurrent({ now });
      if (loaded.status !== "AVAILABLE") return unavailable(loaded.reason);
      population = loaded.population;
      lastPopulation = population;
    }

    const producedAt = new Date(population.provenance.evaluationAtIso);
    const ageDays = nativeReferenceAgeDays(producedAt, now);
    if (ageDays === null || isNativeReferenceExpired(producedAt, now)) return unavailable("reference_expired", ageDays);
    if (population.schemeFingerprint !== computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME)) {
      return unavailable("reference_scheme_incompatible", ageDays);
    }
    if (population.rosters.length < COMPO_SCORING_MIN_REFERENCE_ROSTERS) {
      return unavailable("insufficient_reference", ageDays);
    }
    // The cached copy may carry an older expiry flag; this request just established it is not expired.
    return {
      status: "ELIGIBLE",
      population: { ...population, provenance: { ...population.provenance, expired: false } },
      ageDays,
    };
  }

  private report(result: CompoOperationalReference): CompoOperationalReference {
    logDozzle(
      "info",
      result.status === "ELIGIBLE"
        ? `[compo-reference] status=ELIGIBLE generation=${result.population.provenance.generationId} fence=${result.population.provenance.fenceToken} age_days=${result.ageDays} rosters=${result.population.rosters.length}`
        : `[compo-reference] status=UNAVAILABLE reason=${result.reason}`,
    );
    return result;
  }
}

function unavailable(reason: string, ageDays: number | null = null): CompoOperationalReference {
  return { status: "UNAVAILABLE", reason, ageDays };
}
