/**
 * Purpose: turn one persisted ACTUAL clan context into planner input using the existing roster evidence rules. Pure.
 * PlayerCurrent and WAR fallback weights are not evidence for advice, so the member weight stays unknown and the
 * fallback is passed beside it, only ever producing a plan labeled conditional.
 */
import type { CompoActualStateClanContext } from "../services/CompoActualStateService";
import { isCompoActualRosterCoherent } from "./compoActualRosterEvidence";
import type { CompoCompletionInput } from "./compoRosterCompletion";

export function buildCompoActualCompletionInput(clan: CompoActualStateClanContext): CompoCompletionInput {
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

  return {
    clanTag: clan.clanTag,
    membership: coverage !== "complete" ? coverage : isCompoActualRosterCoherent(clan) ? "confirmed" : "contradictory",
    members,
    fallbackWeights,
  };
}
