import { normalizeClanTag } from "../services/PlayerLinkService";

function sanitizeDisplayText(input: unknown): string | null {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : null;
}

/** Purpose: the in-game clan profile deep link for one tag, or null when the tag is invalid. */
export function buildClanProfileUrl(clanTag: string | null): string | null {
  const normalizedClanTag = normalizeClanTag(clanTag ?? "");
  if (!normalizedClanTag) return null;
  return `https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${normalizedClanTag.replace(/^#/, "")}`;
}

/** Purpose: render one in-game clan profile link with a safe fallback label. */
export function buildClanProfileMarkdownLink(
  clanName: string | null,
  clanTag: string | null,
): string {
  const normalizedClanTag = normalizeClanTag(clanTag ?? "");
  const label = sanitizeDisplayText(clanName) || normalizedClanTag || "Unknown Clan";
  if (!normalizedClanTag) return label;
  const encodedTag = normalizedClanTag.replace(/^#/, "");
  return `[${label}](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=${encodedTag}>)`;
}
