/**
 * Purpose: the one place that decides whether the current native reference may be used operationally (#2162). Advice,
 * and later placement, replacement and fill, must load their reference here rather than gate it themselves.
 *
 * Disabled unless an operator explicitly enabled it. Each request rebuilds and verifies the current generation once and
 * the caller keeps that population for the whole response, so one response never mixes generations and nothing is
 * trusted from an earlier request. Readiness checks run the same verification.
 */
import { COMPO_SCORING_MIN_REFERENCE_ROSTERS, type CompoReferencePopulation } from "../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, computeCompoWeightSchemeFingerprint } from "../helper/compoWeightScheme";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { isNativeReferenceExpired, nativeReferenceAgeDays } from "../helper/nativeHeatMapRefExpiry";
import { NativeHeatMapRefPopulationService } from "./NativeHeatMapRefPopulationService";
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

type Deps = {
  settings?: Pick<SettingsService, "get" | "set">;
  populations?: Pick<NativeHeatMapRefPopulationService, "loadCurrent"> &
    Partial<Pick<NativeHeatMapRefPopulationService, "readHeadIdentity">>;
  now?: () => Date;
};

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

  /**
   * Purpose: which generation a request would be given now, without loading it; null when none may be used. It lets a
   * retained result be dropped after disablement, rollback or withdrawal. Never throws.
   */
  async identity(): Promise<string | null> {
    try {
      if ((await this.getActivation()) !== "enabled") return null;
      const populations = this.deps.populations ?? new NativeHeatMapRefPopulationService();
      return (await populations.readHeadIdentity?.()) ?? null;
    } catch (error) {
      logDozzle("warn", `[compo-reference] event=identity_unavailable error=${formatError(error)}`);
      return null;
    }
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
    const loaded = await (this.deps.populations ?? new NativeHeatMapRefPopulationService()).loadCurrent({ now });
    if (loaded.status !== "AVAILABLE") return unavailable(loaded.reason);
    const population = loaded.population;

    const producedAt = new Date(population.provenance.evaluationAtIso);
    const ageDays = nativeReferenceAgeDays(producedAt, now);
    if (ageDays === null || isNativeReferenceExpired(producedAt, now)) return unavailable("reference_expired", ageDays);
    if (population.schemeFingerprint !== computeCompoWeightSchemeFingerprint(ACTIVE_COMPO_WEIGHT_SCHEME)) {
      return unavailable("reference_scheme_incompatible", ageDays);
    }
    if (population.rosters.length < COMPO_SCORING_MIN_REFERENCE_ROSTERS) {
      return unavailable("insufficient_reference", ageDays);
    }
    return { status: "ELIGIBLE", population, ageDays };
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
