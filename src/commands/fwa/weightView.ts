import { type FwaCatalogWeightAge } from "../../services/FwaWeightCatalogService";
import {
  getWeightHealthState,
  getWeightSubmissionZone,
  WEIGHT_SEVERE_STALE_DAYS,
  WEIGHT_STALE_DAYS,
} from "../../services/fwaWeightClassification";
export {
  FWA_WEIGHT_RED_DAYS,
  FWA_WEIGHT_YELLOW_DAYS,
  getWeightHealthState,
  getWeightSubmissionZone,
  WEIGHT_SEVERE_STALE_DAYS,
  WEIGHT_STALE_DAYS,
} from "../../services/fwaWeightClassification";
export type { WeightHealthState, WeightSubmissionZone } from "../../services/fwaWeightClassification";

/** Purpose: render one persisted-catalog row for `/fwa weight-health` output. */
export function formatWeightHealthLine(input: {
  clanName: string;
  clanTag: string;
  result: FwaCatalogWeightAge;
  staleThresholdDays?: number;
  severeThresholdDays?: number;
}): string {
  const staleThresholdDays = input.staleThresholdDays ?? WEIGHT_STALE_DAYS;
  const severeThresholdDays = input.severeThresholdDays ?? WEIGHT_SEVERE_STALE_DAYS;
  const state = getWeightHealthState(
    input.result.ageDays,
    staleThresholdDays,
    severeThresholdDays,
  );
  const ageText = input.result.ageText ?? "unavailable";
  if (state === "recent") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \u2705`;
  }
  if (state === "outdated") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \u26a0\ufe0f`;
  }
  if (state === "severely_outdated") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \u274c`;
  }
  return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \u2753`;
}

/** Purpose: render one persisted-catalog row for the FWA submission zones view. */
export function formatWeightSubmissionZoneLine(input: {
  clanName: string;
  clanTag: string;
  result: FwaCatalogWeightAge;
}): string {
  const ageText = input.result.ageText ?? "unavailable";
  const zone = getWeightSubmissionZone(input.result.ageDays);
  if (zone === "current") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \ud83d\udfe2 Current`;
  }
  if (zone === "yellow") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \ud83d\udfe1 Yellow Zone`;
  }
  if (zone === "red") {
    return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \ud83d\udd34 Red Zone`;
  }
  return `${input.clanName} (#${input.clanTag}) \u2014 ${ageText} \u2753 Unknown`;
}
