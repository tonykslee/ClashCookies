import type { FwaLayoutType } from "@prisma/client";
import {
  FWA_LAYOUT_MIN_SUPPORTED_TOWNHALL,
  FWA_LAYOUT_PAGE_MAX_ROWS,
  FWA_LAYOUT_TYPES,
  FwaCanonicalLayout,
  fwaLayoutService,
  FwaLayoutService,
} from "../FwaLayoutService";
import { formatFwaLayoutTitle } from "../FwaLayoutTitle";
import { deriveLayoutFreshnessTimestamp } from "../LayoutService";
import { ApiError } from "./apiError";
import {
  PUBLIC_DESCRIPTION_MAX_LENGTH,
  PUBLIC_TITLE_MAX_LENGTH,
  toPublicImageUrl,
  toPublicLayoutLink,
  toPublicText,
} from "./publicLayoutPresentation";

export const FWA_LAYOUTS_MAX_LIMIT = FWA_LAYOUT_PAGE_MAX_ROWS;
const FWA_LAYOUTS_MAX_TOWNHALL = 99;
const ALLOWED_PARAMS = new Set(["townhall", "type", "limit"]);

export type FwaLayoutsQuery = {
  townhall: number | null;
  type: FwaLayoutType | null;
  limit: number;
};

export type ApiFwaLayout = {
  townhall: number;
  type: FwaLayoutType;
  title: string;
  description: string | null;
  link: string | null;
  imageUrl: string | null;
  freshness: {
    status: "known" | "unknown";
    timestamp: string | null;
    basis: "confirmed" | "submitted" | null;
  };
};

export type FwaLayoutsResponse = {
  apiVersion: "v1";
  layouts: ApiFwaLayout[];
  meta: {
    count: number;
    total: number;
    truncated: boolean;
    filters: { townhall: number | null; type: FwaLayoutType | null; limit: number };
  };
};

export type FwaLayoutsReader = Pick<FwaLayoutService, "listCanonicalPage">;

/** Purpose: parse a bounded whole-number query value without accepting loose numeric forms. */
function parseIntegerParam(name: string, raw: string, min: number, max: number): number {
  const value = /^[0-9]{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ApiError(400, "invalid_request", `\`${name}\` must be an integer from ${min} to ${max}.`);
  }
  return value;
}

/** Purpose: validate layout filters, rejecting unknown or repeated parameters instead of ignoring them. */
export function parseFwaLayoutsQuery(params: URLSearchParams): FwaLayoutsQuery {
  for (const key of params.keys()) {
    if (!ALLOWED_PARAMS.has(key)) {
      throw new ApiError(400, "invalid_request", "Supported query parameters: townhall, type, limit.");
    }
    if (params.getAll(key).length > 1) {
      throw new ApiError(400, "invalid_request", `\`${key}\` may be supplied only once.`);
    }
  }

  const townhall = params.get("townhall");
  const type = params.get("type");
  const limit = params.get("limit");
  if (type !== null && !(FWA_LAYOUT_TYPES as readonly string[]).includes(type)) {
    throw new ApiError(400, "invalid_request", `\`type\` must be one of ${FWA_LAYOUT_TYPES.join(", ")}.`);
  }
  return {
    townhall:
      townhall === null
        ? null
        : parseIntegerParam(
            "townhall",
            townhall,
            FWA_LAYOUT_MIN_SUPPORTED_TOWNHALL,
            FWA_LAYOUTS_MAX_TOWNHALL,
          ),
    type: type as FwaLayoutType | null,
    limit:
      limit === null
        ? FWA_LAYOUTS_MAX_LIMIT
        : parseIntegerParam("limit", limit, 1, FWA_LAYOUTS_MAX_LIMIT),
  };
}

/** Purpose: report semantic freshness only from LayoutRecord evidence; missing or future stays unknown. */
function toFreshness(
  record: FwaCanonicalLayout["layoutRecord"],
  now: Date,
): ApiFwaLayout["freshness"] {
  const timestamp = record ? deriveLayoutFreshnessTimestamp(record) : null;
  if (!record || !timestamp || timestamp.getTime() > now.getTime()) {
    return { status: "unknown", timestamp: null, basis: null };
  }
  return {
    status: "known",
    timestamp: timestamp.toISOString(),
    basis: record.lastConfirmedAt ? "confirmed" : "submitted",
  };
}

/** Purpose: allowlist one canonical designation; the shared LayoutRecord wins over legacy copies. */
function toApiLayout(row: FwaCanonicalLayout, now: Date): ApiFwaLayout {
  const record = row.layoutRecord;
  return {
    townhall: row.Townhall,
    type: row.Type,
    title:
      toPublicText(record?.title, PUBLIC_TITLE_MAX_LENGTH) ??
      formatFwaLayoutTitle(row.Type, row.Townhall),
    description: toPublicText(record?.description, PUBLIC_DESCRIPTION_MAX_LENGTH),
    link: toPublicLayoutLink(record ? record.layoutLink : row.LayoutLink),
    imageUrl: toPublicImageUrl(record ? record.imageUrl : row.ImageUrl),
    freshness: toFreshness(record, now),
  };
}

/** Purpose: serve one bounded page of canonical layouts, filtered and ordered by the owning service. */
export async function buildFwaLayoutsResponse(
  query: FwaLayoutsQuery,
  reader: FwaLayoutsReader = fwaLayoutService,
  now: Date = new Date(),
): Promise<FwaLayoutsResponse> {
  const { rows, total } = await reader.listCanonicalPage(query);
  const layouts = rows.map((row) => toApiLayout(row, now));
  return {
    apiVersion: "v1",
    layouts,
    meta: {
      count: layouts.length,
      total,
      truncated: total > layouts.length,
      filters: { townhall: query.townhall, type: query.type, limit: query.limit },
    },
  };
}
