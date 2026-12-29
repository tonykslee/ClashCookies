/** Purpose: the opponent classes the FWA war log records. Pure. */
export type OpponentInfoClassification = "FWA" | "BLACKLISTED" | "FRIENDLY" | "UNKNOWN" | "IGNORED";

/** Purpose: the stored `opponentInfo` text as a class; anything else is ignored. */
export function classifyOpponentInfo(input: string | null | undefined): OpponentInfoClassification {
  const normalized = String(input ?? "").trim().toLowerCase();
  if (!normalized) return "IGNORED";
  if (normalized === "fwa") return "FWA";
  if (normalized === "blacklisted") return "BLACKLISTED";
  if (normalized === "friendly") return "FRIENDLY";
  if (normalized === "unknown") return "UNKNOWN";
  return "IGNORED";
}
