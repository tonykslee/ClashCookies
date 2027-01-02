import type { DbcWeightResolution } from "../helper/effectiveWeightResolution";
import { fwaWeightCatalogService } from "./FwaWeightCatalogService";

const normalizeTag = (input: unknown) => String(input ?? "").trim().toUpperCase().replace(/^#/, "");

/**
 * Purpose: find when each resolved weight was actually recorded, never when it was copied or synced.
 * FWA weights use the weight submission date of the clan whose member list holds that value; manual and
 * deferred weights use their own entry date. PlayerCurrent values, and catalog values no member list
 * holds, carry only copy times, so they stay undated.
 */
export async function loadWeightRecordedDates(
  resolutions: Map<string, DbcWeightResolution>,
  memberRowsByTag: Map<string, Array<{ clanTag: string; weight: number | null }>>,
  now: Date = new Date(),
): Promise<Map<string, Date>> {
  const clanByPlayer = new Map<string, string>();
  for (const [playerTag, resolution] of resolutions) {
    const clanTag =
      resolution.source === "FwaClanMemberCurrent" || resolution.source === "FwaClanMemberOffClan"
        ? resolution.sourceContext
        : resolution.source === "FwaPlayerCatalog"
          ? memberRowsByTag.get(playerTag)?.find((row) => row.weight === resolution.weight)?.clanTag
          : null;
    if (clanTag) clanByPlayer.set(playerTag, normalizeTag(clanTag));
  }
  const clanDates = clanByPlayer.size > 0 ? await fwaWeightCatalogService.getWeightAges([...clanByPlayer.values()], now) : null;
  const result = new Map<string, Date>();
  for (const [playerTag, resolution] of resolutions) {
    const recordedAt =
      resolution.source === "WeightInputDeferment"
        ? resolution.recordedAt
        : resolution.source === "ExternalPlayerWeightCurrent"
          ? resolution.observedAt
          : clanDates?.get(clanByPlayer.get(playerTag) ?? "")?.weightSubmitDate;
    if (recordedAt && recordedAt.getTime() <= now.getTime()) result.set(playerTag, recordedAt);
  }
  return result;
}
