import type { DbcWeightResolution } from "../helper/effectiveWeightResolution";
import { fwaWeightCatalogService } from "./FwaWeightCatalogService";

const normalizeTag = (input: unknown) => String(input ?? "").trim().toUpperCase().replace(/^#/, "");

/**
 * Purpose: find when each resolved weight was actually recorded, never when it was copied or synced.
 * FWA member weights use their clan's weight submission date; manual and deferred weights use their
 * own entry date. Catalog and PlayerCurrent values carry only copy times, so they stay undated.
 */
export async function loadWeightRecordedDates(
  resolutions: Map<string, DbcWeightResolution>,
  now: Date = new Date(),
): Promise<Map<string, Date>> {
  const isFwaMember = (resolution: DbcWeightResolution) =>
    resolution.source === "FwaClanMemberCurrent" || resolution.source === "FwaClanMemberOffClan";
  const clanTags = [...resolutions.values()].filter(isFwaMember).map((row) => row.sourceContext ?? "");
  const clanDates = clanTags.length > 0 ? await fwaWeightCatalogService.getWeightAges(clanTags, now) : null;
  const result = new Map<string, Date>();
  for (const [playerTag, resolution] of resolutions) {
    const recordedAt = isFwaMember(resolution)
      ? clanDates?.get(normalizeTag(resolution.sourceContext))?.weightSubmitDate
      : resolution.source === "WeightInputDeferment" || resolution.source === "ExternalPlayerWeightCurrent"
        ? resolution.observedAt
        : null;
    if (recordedAt && recordedAt.getTime() <= now.getTime()) result.set(playerTag, recordedAt);
  }
  return result;
}
