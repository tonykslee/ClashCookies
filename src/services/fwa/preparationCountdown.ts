import type { FwaMatchChecklistTrackedRow } from "../TrackedMessageService";

export type FwaPreparationEndCandidate = {
  syncMessageId: string;
  clanTag: string;
  warId: string | number | null;
  opponentTag: string | null;
  warStartTimeIso: string | null;
  preparationEndAtIso: string | null;
};

export type FwaPreparationCountdown =
  | { status: "available"; at: Date; clanTag: string }
  | { status: "expired" }
  | { status: "unavailable" };

function normalizeTag(value: unknown): string {
  return String(value ?? "").trim().replace(/^#/, "").toUpperCase();
}

/** Purpose: choose the earliest future prep end whose clan and exact war identity occur in this sync's FWA rows. */
export function resolveFwaPreparationCountdown(input: {
  candidates: readonly FwaPreparationEndCandidate[];
  rows: readonly FwaMatchChecklistTrackedRow[];
  syncMessageId: string;
  nowMs: number;
}): FwaPreparationCountdown {
  const syncMessageId = String(input.syncMessageId ?? "").trim();
  const rowsByClan = new Map(input.rows.map((row) => [normalizeTag(row.clanTag), row]));
  const valid: Array<{ at: Date; clanTag: string }> = [];
  let expired = false;
  for (const candidate of input.candidates) {
    if (String(candidate.syncMessageId ?? "").trim() !== syncMessageId) continue;
    const clanTag = normalizeTag(candidate.clanTag);
    const row = rowsByClan.get(clanTag);
    if (!row || row.matchType !== "FWA") continue;
    if (String(row.warId ?? "") !== String(candidate.warId ?? "")) continue;
    if (normalizeTag(row.opponentTag) !== normalizeTag(candidate.opponentTag)) continue;
    if (String(row.warStartTimeIso ?? "") !== String(candidate.warStartTimeIso ?? "")) continue;
    const ms = Date.parse(String(candidate.preparationEndAtIso ?? ""));
    if (!Number.isFinite(ms)) continue;
    if (ms <= input.nowMs) {
      expired = true;
      continue;
    }
    valid.push({ at: new Date(ms), clanTag });
  }
  valid.sort((a, b) => a.at.getTime() - b.at.getTime() || a.clanTag.localeCompare(b.clanTag));
  if (valid[0]) return { status: "available", ...valid[0] };
  return expired ? { status: "expired" } : { status: "unavailable" };
}

/** Purpose: render a stable countdown post using Discord's self-updating relative timestamp. */
export function renderFwaPreparationCountdown(countdown: FwaPreparationCountdown): string {
  if (countdown.status === "expired") return "Preparation end time expired.";
  if (countdown.status === "unavailable") return "Preparation end time unavailable.";
  const seconds = Math.floor(countdown.at.getTime() / 1000);
  return `Preparation ends <t:${seconds}:R> (<t:${seconds}:F>).`;
}
