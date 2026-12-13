/**
 * Purpose: turn one persisted ACTUAL clan context into planner input using the existing roster evidence assessment.
 * Pure. PlayerCurrent and WAR fallback weights stay unknown, as that assessment does not accept them for advice; they
 * are returned separately so a caller can plan with them as explicit assumptions.
 */
import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { assessCompoActualRosterEvidence } from "./compoActualRosterEvidence";
import type { CompoCompletionInput } from "./compoRosterCompletion";

export function buildCompoActualCompletionInput(clan: CompoActualStateClanContext): {
  input: CompoCompletionInput;
  fallbackWeights: Readonly<Record<string, number>>;
} {
  const assessment = assessCompoActualRosterEvidence({ clan });
  const fallbackWeights: Record<string, number> = {};
  const members = clan.members.map((member) => {
    const fallback = member.resolvedWeightSource === "current" || member.resolvedWeightSource === "war";
    if (fallback && member.resolvedWeight !== null) fallbackWeights[member.playerTag] = member.resolvedWeight;
    return {
      playerTag: member.playerTag,
      weight: fallback || member.resolvedWeightSource === null ? null : member.resolvedWeight,
    };
  });
  const coverage = clan.base.rosterCoverage ?? "unavailable";
  // Proven coverage with every weight usable can only be inconsistent because the rows and counts disagree.
  const contradictory =
    clan.members.length !== clan.base.memberCount ||
    (assessment === "actual_roster_inconsistent" && members.every((member) => member.weight !== null));

  return {
    input: {
      clanTag: clan.clanTag,
      membership: coverage === "complete" ? (contradictory ? "contradictory" : "confirmed") : coverage,
      members,
    },
    fallbackWeights,
  };
}
