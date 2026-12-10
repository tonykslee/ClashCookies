import { TicketConfigError } from "./ticketValidation";

/**
 * Purpose: describe a ticket failure for logs without its message or payload. Discord and database
 * errors can echo the request, which may hold ticket content, so only identifiers are kept. Our own
 * `TicketConfigError` text is written for members and is safe to include.
 */
export function describeTicketError(error: unknown): string {
  if (error instanceof TicketConfigError) return `reason=${error.message}`;
  const { code, status, constructor } = (error ?? {}) as {
    code?: unknown;
    status?: unknown;
    constructor?: { name?: string };
  };
  const safeCode =
    typeof code === "number" || (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) ? code : "unknown";
  const parts = [`kind=${constructor?.name ?? "unknown"}`, `code=${safeCode}`];
  if (typeof status === "number") parts.push(`status=${status}`);
  return parts.join(" ");
}
