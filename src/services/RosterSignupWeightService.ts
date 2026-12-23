import { normalizePlayerTag } from "./PlayerLinkService";
import {
  resolveRosterCurrentWeightRecords,
  type ResolvedRosterCurrentWeightRecord,
  type RosterWeightSource,
} from "./RosterWeightService";

export type RosterSignupWeightGateStatus = "eligible" | "below_minimum" | "above_maximum" | "unavailable";

export type RosterSignupWeightGateRecord = ResolvedRosterCurrentWeightRecord & {
  minimumWeight: number | null;
  maximumWeight: number | null;
  status: RosterSignupWeightGateStatus;
};

function normalizeRosterMinimumWeight(input: number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Purpose: resolve authoritative signup weights once and apply the configured inclusive range. */
export async function loadRosterSignupWeightLookup(input: {
  playerTags: string[];
  minimumWeight: number | null | undefined;
  maximumWeight: number | null | undefined;
  guildId?: string | null;
  clanTag?: string | null;
}): Promise<Map<string, RosterSignupWeightGateRecord>> {
  const minimumWeight = normalizeRosterMinimumWeight(input.minimumWeight);
  const maximumWeight = normalizeRosterMinimumWeight(input.maximumWeight);
  const normalizedTags = [...new Set((input.playerTags ?? []).map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  if (normalizedTags.length <= 0 || (minimumWeight === null && maximumWeight === null)) {
    return new Map();
  }

  const resolvedWeights = await resolveRosterCurrentWeightRecords({
    playerTags: normalizedTags,
    guildId: input.guildId ?? null,
    clanTag: input.clanTag ?? null,
  });
  const result = new Map<string, RosterSignupWeightGateRecord>();
  for (const playerTag of normalizedTags) {
    const weightRecord = resolvedWeights.get(playerTag) ?? {
      playerTag,
      weight: null,
      weightSource: "Unknown" as RosterWeightSource,
      weightMeasuredAt: null,
      trophies: null,
    };
    const status: RosterSignupWeightGateStatus =
      weightRecord.weight === null
        ? "unavailable"
        : minimumWeight !== null && weightRecord.weight < minimumWeight
          ? "below_minimum"
          : maximumWeight !== null && weightRecord.weight > maximumWeight
            ? "above_maximum"
            : "eligible";
    result.set(playerTag, {
      ...weightRecord,
      minimumWeight,
      maximumWeight,
      status,
    });
  }

  return result;
}

export function formatRosterSignupWeightGateDescription(record: {
  weight: number | null;
  status: RosterSignupWeightGateStatus;
}): string {
  if (record.status === "eligible") {
    return "available";
  }
  if (record.status === "below_minimum") {
    return "⚠️ below minimum weight";
  }
  if (record.status === "above_maximum") {
    return "⚠️ above maximum weight";
  }
  if (record.weight === null) {
    return "⚠️ weight unavailable";
  }
  return "⚠️ weight out of range";
}
