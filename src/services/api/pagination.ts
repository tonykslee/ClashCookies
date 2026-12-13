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

/** Purpose: build the one error for every unusable cursor. */
function invalidCursor(): ApiError {
  return new ApiError(400, "invalid_request", "The cursor is not valid for this list. Start again without it.");
}

/** Purpose: check a decoded tie-breaker is a bounded non-empty string. */
function isCursorKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && key.length <= 64;
}

/** Purpose: decode the values of a cursor issued for this list, without interpreting them. */
function decodeCursor(params: URLSearchParams, scope: string, size: number): unknown[] | undefined {
  const raw = params.get("cursor");
  if (raw === null) return undefined;
  if (CURSOR_PATTERN.test(raw)) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
      if (Array.isArray(decoded) && decoded.length === size + 1 && decoded[0] === scope) {
        return decoded.slice(1);
      }
    } catch {
      // Falls through to the stable error.
    }
  }
  throw invalidCursor();
}

/** Purpose: encode a continuation that is only valid for the list named by `scope`. */
export function encodeKeysetCursor(scope: string, position: KeysetPosition): string {
  return Buffer.from(JSON.stringify([scope, position.at.getTime(), position.key])).toString("base64url");
}

/** Purpose: accept only a well-formed continuation for this list; a cursor grants no access. */
export function parseKeysetCursor(params: URLSearchParams, scope: string): KeysetPosition | undefined {
  const values = decodeCursor(params, scope, 2);
  if (!values) return undefined;
  const [time, key] = values;
  if (Number.isSafeInteger(time) && isCursorKey(key)) {
    const at = new Date(time as number);
    if (Number.isFinite(at.getTime())) return { at, key };
  }
  throw invalidCursor();
}

/** Purpose: encode a continuation that carries only a stable key, never a timestamp. */
export function encodeKeyCursor(scope: string, key: string): string {
  return Buffer.from(JSON.stringify([scope, key])).toString("base64url");
}

/** Purpose: accept only a well-formed key continuation for this list; a cursor grants no access. */
export function parseKeyCursor(params: URLSearchParams, scope: string): string | undefined {
  const values = decodeCursor(params, scope, 1);
  if (!values) return undefined;
  const [key] = values;
  if (isCursorKey(key)) return key;
  throw invalidCursor();
}

/** Purpose: split a lookahead read into one page and the continuation for the next. */
export function toPage<T>(
  rows: readonly T[],
  limit: number,
  cursorOf: (row: T) => string,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: rows.length > limit && last ? cursorOf(last) : null,
  };
}
