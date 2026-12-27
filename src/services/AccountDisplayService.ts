import type { Client } from "discord.js";
import { normalizeClashTagInput } from "../helper/clashTag";
import {
  resolveTownHallEmojiMap as resolveCanonicalTownHallEmojiMap,
  type TownHallEmojiMap,
} from "../helper/townHallEmoji";
import { buildAccountsRows, type AccountRow } from "./AccountRowsService";
import { listTrackedClanRepBadgesForPlayerTags } from "./TrackedClanRepService";
import { observationFreshness } from "./api/freshness";
import { listVerifiedWeights } from "./WeightLabHistoryService";

export type AccountDisplayEmojiMap = TownHallEmojiMap;

export type AccountDisplayRow = AccountRow & {
  repBadgeTokens: string[];
  tenureLabel?: string;
  /** Weight Lab's checked weight; only ever set for the member looking at their own accounts. */
  verifiedWeight?: number;
};

export async function resolveTownHallEmojiMap(
  client: Client,
): Promise<AccountDisplayEmojiMap> {
  return resolveCanonicalTownHallEmojiMap(client);
}

function normalizeTag(input: string): string {
  return normalizeClashTagInput(input);
}

function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizePositiveInteger(input: unknown): number | null {
  const parsed = Math.trunc(Number(input));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatCompactWeightK(weight: number | null | undefined): string {
  const normalized = normalizePositiveInteger(weight);
  if (normalized === null) return "\u2014";
  if (normalized < 1000) return String(normalized);
  return `${Math.trunc(normalized / 1000)}k`;
}

function formatTownHallFallback(townHall: number | null | undefined): string {
  const normalized = normalizePositiveInteger(townHall);
  return normalized === null ? "TH?" : `TH${normalized}`;
}

function renderTownHallIcon(
  townHall: number | null,
  townHallEmojiByLevel: AccountDisplayEmojiMap,
): string {
  const normalized = normalizePositiveInteger(townHall);
  if (normalized === null) return "TH?";
  return townHallEmojiByLevel.get(normalized) ?? formatTownHallFallback(normalized);
}

function buildPlayerProfileMarkdownLink(playerName: string | null, playerTag: string): string {
  const normalizedPlayerTag = normalizeTag(playerTag);
  const label = sanitizeDisplayText(playerName) || normalizedPlayerTag || "Unknown Player";
  if (!normalizedPlayerTag) return label;
  const encodedTag = normalizedPlayerTag.replace(/^#/, "");
  return `[${label}](<https://link.clashofclans.com/en/?action=OpenPlayerProfile&tag=${encodedTag}>)`;
}

function formatClanObservationAge(entry: AccountDisplayRow, now = new Date()): string {
  const observedAt = entry.observedAt?.clan;
  const observedAtMs = observedAt?.getTime() ?? NaN;
  const freshness = observationFreshness(observedAt, now);
  if (freshness.status === "unknown" || !observedAt || !Number.isFinite(observedAtMs)) {
    return entry.clanState === "no_clan" ? "No clan · UNKNOWN" : "Clan UNKNOWN";
  }
  const ageMs = now.getTime() - observedAtMs;
  const age = ageMs < 60_000
    ? "<1m"
    : ageMs < 60 * 60_000
      ? `${Math.floor(ageMs / 60_000)}m`
      : ageMs < 24 * 60 * 60_000
        ? `${Math.floor(ageMs / (60 * 60_000))}h`
        : `${Math.floor(ageMs / (24 * 60 * 60_000))}d`;
  const stale = freshness.status === "stale";
  if (entry.clanState === "no_clan") return `No clan · ${stale ? "stale " : ""}${age}`;
  return `Clan ${stale ? "stale " : ""}${age}`;
}

/** Purpose: render one account display row exactly as the /accounts command currently formats it. */
export function buildAccountDisplayRowText(
  entry: AccountDisplayRow,
  townHallEmojiByLevel: AccountDisplayEmojiMap,
  options: { includeClanObservationAge?: boolean } = {},
): string {
  const crown = entry.clanRole ? " :crown:" : "";
  const playerLink = buildPlayerProfileMarkdownLink(entry.name, entry.tag);
  const badgePrefix =
    entry.repBadgeTokens.length > 0 ? `${entry.repBadgeTokens.join(" ")} ` : "";
  const tenureSuffix = entry.tenureLabel ? ` · ${entry.tenureLabel}` : "";
  const clanAgeSuffix = options.includeClanObservationAge ? ` · ${formatClanObservationAge(entry)}` : "";
  const verifiedSuffix = entry.verifiedWeight ? ` · verified ${formatCompactWeightK(entry.verifiedWeight)}` : "";
  return `${badgePrefix}${renderTownHallIcon(entry.townHall, townHallEmojiByLevel)} ${playerLink}${crown} \`${entry.tag}\` - ${formatCompactWeightK(entry.weight)}${verifiedSuffix}${tenureSuffix}${clanAgeSuffix}`;
}

/** Purpose: combine canonical persisted account rows with display-only rep badge tokens. */
export async function buildAccountDisplayRows(input: {
  guildId: string;
  linkedNameByTag: Map<string, string>;
  tags: string[];
  includeObservations?: boolean;
  verifiedWeightsFor?: string | null;
}): Promise<AccountDisplayRow[]> {
  const [accountRows, repBadgeTokensByTag, verifiedByTag] = await Promise.all([
    buildAccountsRows(input),
    listTrackedClanRepBadgesForPlayerTags(input.tags),
    // An extra mark only: the list still renders when the history cannot be read.
    input.verifiedWeightsFor
      ? listVerifiedWeights(input.verifiedWeightsFor, input.tags).catch(() => new Map<string, number>())
      : new Map<string, number>(),
  ]);

  return accountRows.map((row) => ({
    ...row,
    repBadgeTokens: repBadgeTokensByTag.get(row.tag) ?? [],
    ...(verifiedByTag.has(row.tag) ? { verifiedWeight: verifiedByTag.get(row.tag) } : {}),
  }));
}
