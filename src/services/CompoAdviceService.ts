import type { CompoAdviceRoster, CompoAdviceReference } from "../helper/compoAdviceRender";
import { buildCompoActualCompletionInput } from "../helper/compoActualCompletionInput";
import {
  createCompoRosterCompletionPlanner,
  type CompoCompletionInput,
  type CompoCompletionResult,
} from "../helper/compoRosterCompletion";
import {
  createCompoRosterScorer,
  type CompoRosterScore,
  type CompoScoringMember,
} from "../helper/compoRosterScoring";
import { ACTIVE_COMPO_WEIGHT_SCHEME, classifyCompoWeight } from "../helper/compoWeightScheme";
import { formatError } from "../helper/formatError";
import { logDozzle } from "../helper/dozzleLogger";
import { prisma } from "../prisma";
import { normalizeTag } from "./war-events/core";
import {
  CompoActualStateService,
  loadCompoActualStateContext,
  type CompoActualStateClanContext,
  type CompoActualStateMemberContext,
} from "./CompoActualStateService";
import { CompoWarStateService } from "./CompoWarStateService";
import { loadCompoCwlReturners } from "./CompoCwlReturnerService";
import {
  CompoOperationalReferenceService,
  type CompoOperationalReference,
} from "./CompoOperationalReferenceService";
import { normalizeFwaTag } from "./fwa-feeds/normalize";

export type CompoAdviceMode = "actual" | "war";

export type CompoAdviceReadyResult = {
  kind: "ready";
  mode: CompoAdviceMode;
  trackedClanTags: string[];
  trackedClanChoices: Array<{ tag: string; name: string }>;
  clanTag: string;
  clanName: string;
  roster: CompoAdviceRoster;
  reference: CompoAdviceReference;
  /** ACTUAL with an eligible reference only. */
  completion: CompoCompletionResult | null;
  /** WAR with an eligible reference only: the persisted war roster as it is. */
  warScore: CompoRosterScore | null;
  playerNames: Record<string, string>;
  refreshLine: string | null;
};

export type CompoAdviceEmptyResult = {
  kind: "empty";
  mode: CompoAdviceMode;
  trackedClanTags: string[];
  trackedClanChoices: Array<{ tag: string; name: string }>;
  clanTag: string | null;
  clanName: string | null;
  message: string;
  refreshLine: string | null;
};

export type CompoAdviceReadResult = CompoAdviceReadyResult | CompoAdviceEmptyResult;

function buildPersistedRefreshLine(latestSourceSyncedAt: Date | null): string {
  if (!latestSourceSyncedAt) {
    return "RAW Data last refreshed: (not available)";
  }
  return `RAW Data last refreshed: <t:${Math.floor(latestSourceSyncedAt.getTime() / 1000)}:F>`;
}

function buildNoTrackedClansMessage(input: { mode: CompoAdviceMode }): string {
  return [
    `Mode: **${input.mode.toUpperCase()}**`,
    `No tracked clans are configured for DB-backed ${input.mode.toUpperCase()} advice.`,
  ].join("\n");
}

function buildNoTargetMessage(input: {
  mode: CompoAdviceMode;
  targetTag: string;
  knownTags: string[];
}): string {
  const lines = [
    `Mode: **${input.mode.toUpperCase()}**`,
    `No tracked clan matched tag \`#${input.targetTag}\`.`,
  ];
  if (input.knownTags.length > 0) {
    lines.push(`Known tags in this mode: ${input.knownTags.map((tag) => `#${tag}`).join(", ")}`);
  }
  return lines.join("\n");
}

const IMPLIES_TOWN_HALL_BY_BUCKET: Record<string, number> = {
  TH18: 18,
  TH17: 17,
  TH16: 16,
  TH15: 15,
  TH14: 14,
  TH13: 13,
  TH12: 12,
  TH11: 11,
  TH10: 10,
  TH9: 9,
  TH8_OR_LOWER: 8,
};

/** Purpose: count rushed ACTUAL members from persisted member rows using the resolved bucket implied Town Hall. */
export function countRushedCompoMembers(
  members: readonly CompoActualStateMemberContext[],
): number {
  let rushed = 0;
  for (const member of members) {
    if (member.townHall === null || member.resolvedBucket === null) {
      continue;
    }
    const impliedTownHall =
      IMPLIES_TOWN_HALL_BY_BUCKET[member.resolvedBucket] ?? null;
    if (impliedTownHall === null) {
      continue;
    }
    if (member.townHall > impliedTownHall) {
      rushed += 1;
    }
  }
  return rushed;
}

function countBuckets(weights: readonly (number | null)[]): CompoAdviceRoster["bucketCounts"] {
  const buckets = weights.map((weight) => (weight === null ? null : classifyCompoWeight(ACTIVE_COMPO_WEIGHT_SCHEME, weight)));
  return ACTIVE_COMPO_WEIGHT_SCHEME.bands.map((band) => ({
    bucket: band.bucket,
    count: buckets.filter((bucket) => bucket === band.bucket).length,
  }));
}

function sumKnown(weights: readonly (number | null)[]): number {
  return weights.reduce<number>((total, weight) => total + (weight ?? 0), 0);
}

function toReference(reference: CompoOperationalReference): CompoAdviceReference {
  return reference.status === "ELIGIBLE"
    ? { status: "ELIGIBLE", ageDays: reference.ageDays, rosterCount: reference.population.rosters.length }
    : { status: "UNAVAILABLE", ageDays: reference.ageDays, reason: reference.reason };
}

function buildActualRoster(clan: CompoActualStateClanContext, input: CompoCompletionInput): CompoAdviceRoster {
  const weights = clan.members.map((member) => member.resolvedWeight);
  return {
    mode: "actual",
    membership: input.membership,
    memberCount: clan.members.length,
    resolvedWeight: sumKnown(weights),
    bucketCounts: countBuckets(weights),
    unknownWeightCount: weights.filter((weight) => weight === null).length,
    fallbackWeightCount: Object.keys(input.fallbackWeights ?? {}).length,
    deferredWeightCount: clan.members.filter((member) => member.resolvedWeightSource === "defer").length,
    estimatedWeightCount: 0,
    rushedCount: countRushedCompoMembers(clan.members),
  };
}

/**
 * Purpose: composition advice from persisted ACTUAL and WAR snapshots, scored against the one operational reference.
 * Facts are always shown; anything that needs a reference is withheld while none is eligible.
 */
export class CompoAdviceService {
  private readonly actualStateService = new CompoActualStateService();
  private readonly warStateService = new CompoWarStateService();

  constructor(private readonly references: Pick<CompoOperationalReferenceService, "load"> = new CompoOperationalReferenceService()) {}

  async readAdvice(input: {
    guildId?: string | null;
    targetTag: string;
    mode: CompoAdviceMode;
  }): Promise<CompoAdviceReadResult> {
    const targetTag = normalizeTag(input.targetTag);
    const empty = (
      values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string },
    ): CompoAdviceEmptyResult => ({
      kind: "empty",
      mode: input.mode,
      trackedClanTags: [],
      trackedClanChoices: [],
      clanTag: null,
      clanName: null,
      refreshLine: buildPersistedRefreshLine(null),
      ...values,
    });

    if (!targetTag) {
      return empty({ message: buildNoTargetMessage({ mode: input.mode, targetTag: "", knownTags: [] }) });
    }
    return input.mode === "actual"
      ? this.readActual(input.guildId ?? null, targetTag, empty)
      : this.readWar(targetTag, empty);
  }

  private async readActual(
    guildId: string | null,
    targetTag: string,
    empty: (values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string }) => CompoAdviceEmptyResult,
  ): Promise<CompoAdviceReadResult> {
    const context = await loadCompoActualStateContext(guildId);
    const trackedClanChoices = context.clans.map((clan) => ({ tag: clan.clanTag, name: clan.clanName }));
    if (context.trackedClanTags.length === 0) {
      return empty({ message: buildNoTrackedClansMessage({ mode: "actual" }) });
    }
    const clan = context.clans.find((row) => row.clanTag === targetTag);
    const refreshLine = buildPersistedRefreshLine(context.latestSourceSyncedAt);
    if (!clan) {
      return empty({
        trackedClanTags: context.trackedClanTags,
        trackedClanChoices,
        message: buildNoTargetMessage({ mode: "actual", targetTag, knownTags: context.trackedClanTags }),
        refreshLine,
      });
    }

    const completionInput = buildCompoActualCompletionInput(clan);
    const playerNames: Record<string, string> = Object.fromEntries(
      clan.members.map((member) => [member.playerTag, member.playerName]),
    );
    const reference = await this.references.load();
    let completion: CompoCompletionResult | null = null;
    if (reference.status === "ELIGIBLE") {
      let planned = completionInput;
      if (completionInput.membership === "confirmed" && clan.members.length < 50) {
        try {
          const cwl = await loadCompoCwlReturners({
            guildId,
            clanTag: clan.clanTag,
            memberTags: clan.members.map((member) => member.playerTag),
          });
          Object.assign(playerNames, cwl.playerNames);
          planned = {
            ...completionInput,
            returners: cwl.returners,
            fallbackWeights: { ...completionInput.fallbackWeights, ...cwl.fallbackWeights },
          };
        } catch (error) {
          // Returners are an optional what-if; advice for the confirmed roster does not depend on them.
          logDozzle("warn", `[compo-advice] event=cwl_returners_unavailable error=${formatError(error)}`);
        }
      }
      completion = createCompoRosterCompletionPlanner(reference.population).plan(planned);
    }

    return {
      kind: "ready",
      mode: "actual",
      trackedClanTags: context.trackedClanTags,
      trackedClanChoices,
      clanTag: clan.clanTag,
      clanName: clan.clanName,
      roster: buildActualRoster(clan, completionInput),
      reference: toReference(reference),
      completion,
      warScore: null,
      playerNames,
      refreshLine,
    };
  }

  /** WAR reads the persisted war roster only: a position without a row is missing data, never a clan vacancy. */
  private async readWar(
    targetTag: string,
    empty: (values: Partial<Omit<CompoAdviceEmptyResult, "kind" | "mode">> & { message: string }) => CompoAdviceEmptyResult,
  ): Promise<CompoAdviceReadResult> {
    const tracked = await prisma.trackedClan.findMany({
      orderBy: { createdAt: "asc" },
      select: { tag: true, name: true },
    });
    const clans = tracked.flatMap((row) => {
      const tag = normalizeFwaTag(row.tag);
      return tag ? [{ tag, name: row.name?.trim() || tag }] : [];
    });
    const trackedClanTags = clans.map((clan) => clan.tag);
    if (trackedClanTags.length === 0) {
      return empty({ message: buildNoTrackedClansMessage({ mode: "war" }) });
    }
    const [parents, members] = await Promise.all([
      prisma.fwaTrackedClanWarRosterCurrent.findMany({ where: { clanTag: { in: trackedClanTags } } }),
      prisma.fwaTrackedClanWarRosterMemberCurrent.findMany({
        where: { clanTag: targetTag },
        orderBy: [{ position: "asc" }],
      }),
    ]);
    const parentByTag = new Map(parents.map((row) => [row.clanTag, row]));
    const trackedClanChoices = clans.map((clan) => ({
      tag: clan.tag,
      name: parentByTag.get(clan.tag)?.clanName?.trim() || clan.name,
    }));
    const choice = trackedClanChoices.find((clan) => clan.tag === targetTag);
    const parent = parentByTag.get(targetTag);
    const refreshLine = buildPersistedRefreshLine(parent?.sourceUpdatedAt ?? parent?.observedAt ?? null);
    if (!choice || !parent) {
      return empty({
        trackedClanTags,
        trackedClanChoices,
        clanTag: choice?.tag ?? null,
        clanName: choice?.name ?? null,
        message: choice
          ? [`Mode: **WAR**`, "No persisted war roster for this clan. Refresh to check for one."].join("\n")
          : buildNoTargetMessage({ mode: "war", targetTag, knownTags: trackedClanTags }),
        refreshLine,
      });
    }

    const rows = members.filter((row) => row.clanTag === targetTag);
    const scoring: CompoScoringMember[] = rows.map((row) => ({
      playerTag: row.playerTag,
      weight:
        row.effectiveWeightStatus !== "UNRESOLVED_TRAILING_ZERO" && (row.effectiveWeight ?? 0) > 0
          ? row.effectiveWeight
          : null,
    }));
    const weights = scoring.map((member) => member.weight);
    const reference = await this.references.load();
    const warScore =
      reference.status === "ELIGIBLE"
        ? createCompoRosterScorer(reference.population, { excludeClanTag: targetTag }).evaluate(scoring)
        : null;

    return {
      kind: "ready",
      mode: "war",
      trackedClanTags,
      trackedClanChoices,
      clanTag: choice.tag,
      clanName: choice.name,
      roster: {
        mode: "war",
        membership: "confirmed",
        memberCount: rows.length,
        resolvedWeight: sumKnown(weights),
        bucketCounts: countBuckets(weights),
        unknownWeightCount: weights.filter((weight) => weight === null).length,
        fallbackWeightCount: 0,
        deferredWeightCount: 0,
        estimatedWeightCount: rows.filter((row) => row.effectiveWeightStatus === "FILLED_FROM_LOWER_BLOCK").length,
        rushedCount: null,
      },
      reference: toReference(reference),
      completion: null,
      warScore,
      playerNames: Object.fromEntries(rows.map((row) => [row.playerTag, row.playerName])),
      refreshLine,
    };
  }

  async refreshAdvice(input: {
    guildId?: string | null;
    targetTag: string;
    mode: CompoAdviceMode;
  }): Promise<CompoAdviceReadResult> {
    if (input.mode === "actual") {
      await this.actualStateService.refreshState(input.guildId ?? null, { view: "auto" });
    } else {
      await this.warStateService.refreshState(input.guildId ?? null);
    }

    return this.readAdvice(input);
  }
}

export const buildNoTrackedClansContentForTest = buildNoTrackedClansMessage;
export const buildNoTargetContentForTest = buildNoTargetMessage;
