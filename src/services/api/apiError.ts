export type ApiErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "uri_too_long"
  | "headers_too_large"
  | "rate_limited"
  | "internal_error"
  | "overloaded"
  | "data_unavailable"
  | "timeout";

/** Purpose: carry one stable, client-safe API failure from a route to the HTTP writer. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}
