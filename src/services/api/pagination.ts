import { ApiError } from "./apiError";

const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

/** A position in a list ordered by one timestamp and one unique tie-breaker. */
export type KeysetPosition = { at: Date; key: string };

/** Purpose: reject unknown or repeated query parameters instead of ignoring them. */
export function assertQueryParams(params: URLSearchParams, allowed: readonly string[]): void {
  for (const name of params.keys()) {
    if (!allowed.includes(name)) {
      throw new ApiError(
        400,
        "invalid_request",
        allowed.length > 0
          ? `Supported query parameters: ${allowed.join(", ")}.`
          : "This endpoint takes no query parameters.",
      );
    }
    if (params.getAll(name).length > 1) {
      throw new ApiError(400, "invalid_request", `\`${name}\` may be supplied only once.`);
    }
  }
}

/** Purpose: bound one page without accepting loose numeric forms. */
export function parsePageLimit(params: URLSearchParams, fallback: number, max: number): number {
  const raw = params.get("limit");
  if (raw === null) return fallback;
  const value = /^[0-9]{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new ApiError(400, "invalid_request", `\`limit\` must be an integer from 1 to ${max}.`);
  }
  return value;
}

/** Purpose: encode a continuation that is only valid for the list named by `scope`. */
export function encodeKeysetCursor(scope: string, position: KeysetPosition): string {
  return Buffer.from(JSON.stringify([scope, position.at.getTime(), position.key])).toString("base64url");
}

/** Purpose: accept only a well-formed continuation for this list; a cursor grants no access. */
export function parseKeysetCursor(params: URLSearchParams, scope: string): KeysetPosition | undefined {
  const raw = params.get("cursor");
  if (raw === null) return undefined;
  if (CURSOR_PATTERN.test(raw)) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      if (Array.isArray(decoded) && decoded.length === 3) {
        const [cursorScope, time, key] = decoded;
        if (cursorScope === scope && Number.isSafeInteger(time) && typeof key === "string" && key.length <= 64) {
          const at = new Date(time);
          if (Number.isFinite(at.getTime())) return { at, key };
        }
      }
    } catch {
      // Falls through to the stable error.
    }
  }
  throw new ApiError(400, "invalid_request", "The cursor is not valid for this list. Start again without it.");
}

/** Purpose: split a lookahead read into one page and the continuation for the next. */
export function toPage<T>(
  rows: readonly T[],
  limit: number,
  scope: string,
  positionOf: (row: T) => KeysetPosition,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? encodeKeysetCursor(scope, positionOf(last)) : null,
  };
}
