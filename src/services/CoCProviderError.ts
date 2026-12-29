/**
 * Purpose: turn raw Clash API failures into errors that carry no key, player token or request, and
 * that tell a rejected Dusk key apart from a private war log. Raw HTTP errors stop here.
 */

export type CoCProviderFailureData = { reason?: string; message?: string };

/** Dusk's own key was refused. It has no HTTP status, so no caller can read it as private data. */
export class CoCKeyRejectedError extends Error {
  readonly code = "COC_KEY_REJECTED";

  constructor(readonly reason: string) {
    super("Dusk cannot use the Clash of Clans API right now");
    this.name = "CoCKeyRejectedError";
  }
}

/** The API is in maintenance, so the read was not sent. Callers see the 503 they would have got. */
export class CoCMaintenanceError extends Error {
  readonly code = "COC_MAINTENANCE";
  readonly status = 503;
  readonly response = { status: 503, data: { reason: "inMaintenance" } };

  constructor() {
    super("CoC API error 503");
    this.name = "CoCMaintenanceError";
  }
}

/** The provider asked for a long pause, so a command is told now instead of waiting it out. */
export class CoCProviderPausedError extends Error {
  readonly code = "COC_PROVIDER_PAUSED";
  readonly status = 503;
  readonly response = { status: 503, data: { reason: "providerPaused" } };

  constructor() {
    super("CoC API error 503");
    this.name = "CoCProviderPausedError";
  }
}

/** Purpose: recognise a maintenance answer among other 503s. */
export function isCoCMaintenanceResponse(err: unknown): boolean {
  const response = (err as any)?.response;
  if (Number(response?.status) !== 503) return false;
  return /maintenance/i.test(`${response?.data?.reason ?? ""} ${response?.data?.message ?? ""}`);
}

/** Purpose: read either form of Retry-After, in milliseconds from now. */
export function readRetryAfterMs(err: unknown, nowMs: number): number | null {
  const raw = String((err as any)?.response?.headers?.["retry-after"] ?? "").trim();
  if (!raw) return null;
  const delayMs = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - nowMs;
  if (!Number.isFinite(delayMs) || delayMs <= 0) return null;
  // Longer delays would overflow Node's timer and fire at once.
  return Math.min(delayMs, 2_147_483_647);
}

/**
 * Purpose: copy only the safe parts of one failed Clash request. A rejected key is a 401 or 403 that
 * says so; a private war log is a 403 that does not. A verification is never refused for a wrong
 * player token (that is a 200 answer), so any 401 or 403 there is Dusk's key.
 */
export function toSafeCoCError(err: unknown, input: { operation: string; secrets: string[] }): unknown {
  const raw = err as any;
  if (!raw || (!raw.response && !raw.config && !raw.request)) return err;

  const scrub = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    return input.secrets.reduce(
      (text, secret) => (secret ? text.split(secret).join("[redacted]") : text),
      value,
    );
  };
  const status = Number(raw.response?.status) || undefined;
  const reason = scrub(raw.response?.data?.reason);
  const message = scrub(raw.response?.data?.message);

  if (
    (status === 401 || status === 403) &&
    (input.operation === "verifyPlayerToken" ||
      status === 401 ||
      reason === "accessDenied.invalidIp" ||
      /invalid authorization/i.test(message ?? ""))
  ) {
    return new CoCKeyRejectedError(reason ?? "accessDenied");
  }

  const safe = new Error(scrub(raw.message) ?? "Clash of Clans request failed") as Error & {
    code?: unknown;
    status?: number;
    response?: { status: number; data: CoCProviderFailureData; headers: Record<string, string> };
  };
  safe.name = String(raw.name ?? "Error");
  if (raw.code !== undefined) safe.code = raw.code;
  if (status) {
    safe.status = status;
    const retryAfter = scrub(String(raw.response?.headers?.["retry-after"] ?? "") || undefined);
    safe.response = {
      status,
      data: { reason, message },
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    };
  }
  return safe;
}
