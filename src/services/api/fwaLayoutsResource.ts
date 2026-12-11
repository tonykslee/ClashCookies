import type { FwaLayoutType } from "@prisma/client";
import { parseClashLayoutLink } from "../ClashLayoutLinkService";
import {
  FWA_LAYOUT_MIN_SUPPORTED_TOWNHALL,
  FWA_LAYOUT_TYPES,
  FwaCanonicalLayout,
  fwaLayoutService,
  FwaLayoutService,
} from "../FwaLayoutService";
import { formatFwaLayoutTitle } from "../FwaLayoutTitle";
import { deriveLayoutFreshnessTimestamp } from "../LayoutService";
import { ApiError } from "./apiError";

export const FWA_LAYOUTS_MAX_LIMIT = 100;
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

export type FwaLayoutsReader = Pick<FwaLayoutService, "listCanonical">;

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

/** Purpose: strip Discord mentions, custom emoji, links and raw IDs from member-authored text. */
export function sanitizeLayoutText(value: string | null | undefined): string | null {
  const cleaned = String(value ?? "")
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<(?:@[!&]?|#)\d+>/g, "")
    .replace(/<\/[^<>:]+:\d+>/g, "")
    .replace(/(?:https?:\/\/)?(?:[\w-]+\.)*discord(?:app)?\.(?:com|net|gg)(?:\/[^\s<>)]*)?/gi, "")
    .replace(/\d{15,}/g, "")
    .replace(/[^\S\n]+/g, " ")
    .trim();
  return cleaned || null;
}

/**
 * Purpose: publish only externally hosted https images.
 * Discord attachment URLs embed private channel and message identifiers, so they are withheld.
 */
function toPublicImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (/(^|\.)discord(app)?\.(com|net|gg)\.?$/i.test(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Purpose: return a stored link only while it still parses as a Clash layout link. */
function toPublicLayoutLink(value: string): string | null {
  try {
    return parseClashLayoutLink(value).layoutLink;
  } catch {
    return null;
  }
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
    title: sanitizeLayoutText(record?.title) ?? formatFwaLayoutTitle(row.Type, row.Townhall),
    description: sanitizeLayoutText(record?.description),
    link: toPublicLayoutLink(record ? record.layoutLink : row.LayoutLink),
    imageUrl: toPublicImageUrl(record ? record.imageUrl : row.ImageUrl),
    freshness: toFreshness(record, now),
  };
}

/** Purpose: serve canonical layouts from one database read, in the service's type-then-Town Hall order. */
export async function buildFwaLayoutsResponse(
  query: FwaLayoutsQuery,
  reader: FwaLayoutsReader = fwaLayoutService,
  now: Date = new Date(),
): Promise<FwaLayoutsResponse> {
  const rows = await reader.listCanonical({ type: query.type });
  const matching = rows.filter(
    (row) => query.townhall === null || row.Townhall === query.townhall,
  );
  const layouts = matching.slice(0, query.limit).map((row) => toApiLayout(row, now));
  return {
    apiVersion: "v1",
    layouts,
    meta: {
      count: layouts.length,
      total: matching.length,
      truncated: matching.length > layouts.length,
      filters: { townhall: query.townhall, type: query.type, limit: query.limit },
    },
  };
}
