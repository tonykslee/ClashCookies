import { normalizeClanTag } from "../PlayerLinkService";
import { buildFwaWeightPageUrl, fwaWeightCatalogService } from "../FwaWeightCatalogService";
import {
  FWA_WEIGHT_RED_DAYS,
  FWA_WEIGHT_YELLOW_DAYS,
  getWeightHealthState,
  getWeightSubmissionZone,
  WEIGHT_SEVERE_STALE_DAYS,
  WEIGHT_STALE_DAYS,
} from "../../commands/fwa/weightView";
import { listFwaClanDirectoryPage } from "../TrackedClanListService";
import { ApiError } from "./apiError";
import { assertQueryParams, encodeKeysetCursor, parseKeysetCursor, parsePageLimit, toPage } from "./pagination";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;

export type FwaWeightHealthQuery = {
  tag: string | null;
  limit: number;
  after: ReturnType<typeof parseKeysetCursor>;
  scope: string;
};

/** Purpose: validate a bounded tracked-clan weight-health query and its scoped cursor. */
export function parseFwaWeightHealthQuery(params: URLSearchParams): FwaWeightHealthQuery {
  assertQueryParams(params, ["tag", "limit", "cursor"]);
  const rawTag = params.get("tag");
  const tag = rawTag === null ? null : normalizeClanTag(rawTag);
  if (rawTag !== null && (!tag || !/^#[A-Z0-9]{1,15}$/.test(tag))) {
    throw new ApiError(400, "invalid_request", "`tag` must be a valid clan tag.");
  }
  const scope = tag ? `fwa-weight-health:${tag}` : "fwa-weight-health:all";
  return {
    tag,
    limit: parsePageLimit(params, DEFAULT_LIMIT, MAX_LIMIT),
    after: parseKeysetCursor(params, scope),
    scope,
  };
}

/** Purpose: return one bounded page of tracked FWA weight health from persisted catalog dates. */
export async function buildFwaWeightHealthResponse(query: FwaWeightHealthQuery, asOf: Date) {
  const rows = await listFwaClanDirectoryPage({
    take: query.tag ? 1 : query.limit + 1,
    ...(query.tag ? { tag: query.tag } : {}),
    ...(query.after ? { after: query.after } : {}),
  });
  if (query.tag && rows.length === 0) throw new ApiError(404, "not_found", "Unknown tracked FWA clan.");
  const { items, nextCursor } = toPage(rows, query.limit, (row) =>
    encodeKeysetCursor(query.scope, { at: row.createdAt, key: row.tag }));
  const ages = await fwaWeightCatalogService.getWeightAges(items.map((row) => row.tag), asOf);
  const clans = items.map((row) => {
    const age = ages.get(normalizeClanTag(row.tag).slice(1));
    const validDate = age?.weightSubmitDate instanceof Date &&
      Number.isFinite(age.weightSubmitDate.getTime()) && age.weightSubmitDate.getTime() <= asOf.getTime();
    const ageDays = validDate ? age.ageDays : null;
    return {
      tag: normalizeClanTag(row.tag),
      name: row.name?.slice(0, 100) ?? null,
      weightSubmitDate: validDate ? age.weightSubmitDate!.toISOString() : null,
      sourceObservedAt: null,
      ageDays,
      healthState: getWeightHealthState(ageDays, WEIGHT_STALE_DAYS, WEIGHT_SEVERE_STALE_DAYS),
      submissionZone: getWeightSubmissionZone(ageDays),
      weightPageUrl: buildFwaWeightPageUrl(row.tag),
    };
  });
  const counts = { recent: 0, outdated: 0, severely_outdated: 0, unknown: 0 };
  for (const clan of clans) counts[clan.healthState] += 1;
  return {
    apiVersion: "v1" as const,
    asOf: asOf.toISOString(),
    thresholds: {
      health: { recentThroughDays: WEIGHT_STALE_DAYS, outdatedAboveDays: WEIGHT_STALE_DAYS, outdatedBelowDays: WEIGHT_SEVERE_STALE_DAYS, severeFromDays: WEIGHT_SEVERE_STALE_DAYS },
      submissionZones: { currentBelowDays: FWA_WEIGHT_YELLOW_DAYS, yellowFromDays: FWA_WEIGHT_YELLOW_DAYS, yellowBelowDays: FWA_WEIGHT_RED_DAYS, redFromDays: FWA_WEIGHT_RED_DAYS },
    },
    summary: { scope: "page", count: clans.length, healthStateCounts: counts },
    clans,
    nextCursor,
  };
}
