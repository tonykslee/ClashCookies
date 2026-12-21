/**
 * Purpose: the reusable placement result of one incoming account (#2163), for `/compo place`, its replacements and the
 * future recruitment integration (#2201/#2204). Read-only: nothing is assigned, reserved or moved.
 *
 * One request loads and verifies the operational reference once and reuses it for every clan and simulation. Roster
 * facts are returned even when no reference is eligible; there is no legacy fallback.
 */
import { buildCompoActualCompletionInput } from "../helper/compoActualCompletionInput";
import { normalizeCompoClanDisplayName } from "../helper/compoDisplay";
import {
  createCompoPlacementEvaluator,
  rankCompoPlacementClans,
  summarizeCompoPlacementOutcome,
  unknownCompoPlacementClan,
  type CompoPlacementClan,
  type CompoPlacementClanInput,
  type CompoPlacementOutcome,
} from "../helper/compoPlacement";
import { COMPO_ROSTER_SIZE } from "../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight, type CompoWeightScheme } from "../helper/compoWeightScheme";
import { logDozzle } from "../helper/dozzleLogger";
import { formatError } from "../helper/formatError";
import { loadCompoActualStateContext, type CompoActualStateContext } from "./CompoActualStateService";
import { loadCompoCwlReturnersByClan, type CompoCwlReturners } from "./CompoCwlReturnerService";
import {
  CompoOperationalReferenceService,
  type CompoOperationalReference,
} from "./CompoOperationalReferenceService";
import { normalizeFwaTag } from "./fwa-feeds/normalize";

export type CompoPlacementReference =
  | {
      status: "ELIGIBLE";
      ageDays: number;
      /** Real reference rosters loaded; each clan is compared with all of them but its own. */
      rosterCount: number;
    }
  | { status: "UNAVAILABLE"; ageDays: number | null; reason: string };

export type CompoPlacementResult = {
  incomingWeight: number;
  /** Null when no supported range of the weight scheme contains the incoming weight. */
  incomingBucket: string | null;
  /** Null when the request had no reason to load one. */
  reference: CompoPlacementReference | null;
  outcome: CompoPlacementOutcome;
  /** Best first. */
  clans: CompoPlacementClan[];
};

export type CompoPlacementRequest = {
  guildId?: string | null;
  weight: number;
  context?: CompoActualStateContext | null;
  /** When given, only these clans are candidates; an empty list means none. */
  clanTags?: readonly string[] | null;
  /** Replacements need only full rosters; other clans keep their facts and are reported as not evaluated. */
  fullRostersOnly?: boolean;
  /** Staff shortlist considers only current members; do not load or model hypothetical CWL returns. */
  currentMembersOnly?: boolean;
};

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class CompoPlacementService {
  constructor(
    private readonly references: Pick<CompoOperationalReferenceService, "load"> = new CompoOperationalReferenceService(),
    private readonly scheme: CompoWeightScheme = ACTIVE_COMPO_WEIGHT_SCHEME,
  ) {}

  async evaluate(request: CompoPlacementRequest): Promise<CompoPlacementResult> {
    const startedAt = Date.now();
    const context = request.context ?? (await loadCompoActualStateContext(request.guildId ?? null));
    const allowed = request.clanTags
      ? new Set(request.clanTags.map((tag) => normalizeFwaTag(tag)).filter(Boolean))
      : null;
    const clans = context.clans
      .filter((clan) => !allowed || allowed.has(normalizeFwaTag(clan.clanTag)))
      .map((clan): CompoPlacementClanInput => ({
        clanTag: clan.clanTag,
        clanName: normalizeCompoClanDisplayName(clan.clanName).trim().replace(/-war$/, "").trim(),
        shortName: clan.shortName?.trim() || null,
        completion: buildCompoActualCompletionInput(clan),
      }));

    const incomingBucket = classifyCompoWeight(this.scheme, request.weight);
    const loaded: CompoOperationalReference | null =
      incomingBucket !== null && clans.length > 0 ? await this.references.load() : null;

    let evaluated: CompoPlacementClan[];
    if (incomingBucket === null) {
      evaluated = clans.map((clan) => unknownCompoPlacementClan(clan, "unsupported_incoming_weight"));
    } else if (loaded?.status !== "ELIGIBLE") {
      evaluated = clans.map((clan) => unknownCompoPlacementClan(clan, "reference_unavailable"));
    } else {
      const evaluate = createCompoPlacementEvaluator(loaded.population, request.weight, this.scheme);
      const returners = request.fullRostersOnly || request.currentMembersOnly ? null : await this.loadReturners(request.guildId, clans);
      evaluated = [];
      for (const clan of clans) {
        if (request.fullRostersOnly && clan.completion.members.length < COMPO_ROSTER_SIZE) {
          evaluated.push(unknownCompoPlacementClan(clan, "not_evaluated"));
          continue;
        }
        // Scoring is CPU work; let gateway and command traffic run between clans.
        await yieldToEventLoop();
        const away = returners?.get(clan.clanTag);
        evaluated.push(
          evaluate({
            ...clan,
            unverifiedAbsentees: returners ? (away?.unverifiedCount ?? 0) : null,
            completion: away
              ? {
                  ...clan.completion,
                  returners: away.returners,
                  fallbackWeights: { ...clan.completion.fallbackWeights, ...away.fallbackWeights },
                }
              : clan.completion,
          }),
        );
      }
    }

    // A request without any candidate clan is missing evidence unless the caller's own filter removed them all.
    const outcome =
      incomingBucket === null || context.clans.length === 0
        ? "insufficient_evidence"
        : summarizeCompoPlacementOutcome(evaluated);
    logDozzle(
      "info",
      `[compo-placement] outcome=${outcome} clans=${evaluated.length} fits=${evaluated.filter((clan) => clan.verdict === "fits").length} unknown=${evaluated.filter((clan) => clan.verdict === "unknown").length} duration_ms=${Date.now() - startedAt}`,
    );

    return {
      incomingWeight: request.weight,
      incomingBucket,
      reference: toPlacementReference(loaded),
      outcome,
      clans: rankCompoPlacementClans(evaluated),
    };
  }

  /** A failed lookup never blocks the confirmed-roster result, but null keeps its open slots conditional. */
  private async loadReturners(
    guildId: string | null | undefined,
    clans: readonly CompoPlacementClanInput[],
  ): Promise<Map<string, CompoCwlReturners> | null> {
    // Home members are recorded per guild; without one nothing can be looked up.
    if (!guildId) return null;
    const incomplete = clans.filter(
      (clan) => clan.completion.membership === "confirmed" && clan.completion.members.length < COMPO_ROSTER_SIZE,
    );
    try {
      return await loadCompoCwlReturnersByClan({
        guildId,
        clans: incomplete.map((clan) => ({
          clanTag: clan.clanTag,
          memberTags: clan.completion.members.map((member) => member.playerTag),
        })),
      });
    } catch (error) {
      logDozzle("warn", `[compo-placement] event=cwl_returners_unavailable error=${formatError(error)}`);
      return null;
    }
  }
}

function toPlacementReference(reference: CompoOperationalReference | null): CompoPlacementReference | null {
  if (!reference) return null;
  return reference.status === "ELIGIBLE"
    ? { status: "ELIGIBLE", ageDays: reference.ageDays, rosterCount: reference.population.rosters.length }
    : { status: "UNAVAILABLE", ageDays: reference.ageDays, reason: reference.reason };
}
