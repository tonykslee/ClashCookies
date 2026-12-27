import {
  ContainerBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import { formatCompetitiveLeagueBadge, type CompetitiveLeagueBadgeMap } from "../helper/competitiveLeagueBadge";
import { normalizeClashTagWithHash } from "../helper/clashTag";

export function canOpenLinkedAccountProfile(input: {
  requesterId: string;
  interactionUserId: string;
  selectedTag: string;
  linkedTags: string[];
}): boolean {
  const selectedTag = normalizeClashTagWithHash(input.selectedTag);
  return Boolean(
    input.requesterId && input.requesterId === input.interactionUserId && selectedTag &&
    input.linkedTags.some((tag) => normalizeClashTagWithHash(tag) === selectedTag),
  );
}
export function resolveProfileWarWeight(input: {
  privateView: boolean;
  weightLabEnabled: boolean;
  weightLabValue?: number | null;
  storedValue?: number | null;
  storedSource?: string | null;
}): { value: number | null; provenance: string | null; status?: "missing" | "unavailable" } {
  if (!input.privateView) return { value: null, provenance: null };
  if (Number.isSafeInteger(input.weightLabValue) && Number(input.weightLabValue) > 0) {
    return { value: Number(input.weightLabValue), provenance: "Weight Lab estimate-checked" };
  }
  if (Number.isSafeInteger(input.storedValue) && Number(input.storedValue) > 0 && input.storedSource === "FwaClanMemberCurrent") {
    return { value: Number(input.storedValue), provenance: "FWA clan roster observation" };
  }
  if (Number.isSafeInteger(input.storedValue) && Number(input.storedValue) > 0 && input.storedSource === "ExternalPlayerWeightCurrent") {
    return { value: Number(input.storedValue), provenance: "recorded external measurement" };
  }
  return { value: null, provenance: null, status: input.weightLabEnabled ? "missing" : "unavailable" };
}

export type AccountProfileViewInput = {
  name: string;
  tag: string;
  townHall: number | null;
  clanName: string | null;
  clanTag: string | null;
  leagueName: string | null;
  leagueStatus: "current" | "stale" | "unavailable";
  trophies: number | null;
  builderTrophies: number | null;
  warStars: number | null;
  expLevel: number | null;
  lastSeenAt: Date | null;
  achievements: Array<{ name: string; value: number }>;
  measuredWeight: number | null;
  weightStatus?: "missing" | "unavailable";
  weightProvenance?: string | null;
  privateView: boolean;
  leagueBadges: CompetitiveLeagueBadgeMap;
  weightLabUrl?: string;
};

export function extractAccountProfileAchievements(value: unknown): Array<{ name: string; value: number }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim().replace(/\s+/g, " ") : "";
    return name && typeof row.value === "number" && Number.isFinite(row.value)
      ? [{ name: name.slice(0, 80), value: row.value }]
      : [];
  });
}

function count(value: number | null): string {
  return value !== null && Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

function safeDisplayText(value: string, maxLength = 100): string {
  const normalized = value.trim().replace(/\s+/g, " ").slice(0, maxLength).replace(/@/g, "@\u200b");
  return [...normalized].map((character) => "\\`*_{}[]()#+-.!|>~".includes(character) ? `\\${character}` : character).join("");
}

function weightThumbnailUrl(badge: string): string | null {
  const match = /^<(a?):[A-Za-z0-9_]{2,32}:(\d{17,20})>$/.exec(badge);
  if (!match) return null;
  const extension = match[1] ? "gif" : "png";
  return `https://cdn.discordapp.com/emojis/${match[2]}.${extension}?size=128&quality=lossless`;
}

/** Purpose: render an account as a compact, vertical Discord Components V2 dossier. */
export function buildAccountProfileView(input: AccountProfileViewInput): ContainerBuilder {
  const formattedLeague = formatCompetitiveLeagueBadge(input.leagueName, input.leagueStatus === "current", input.leagueBadges);
  const safeLeagueName = input.leagueName ? safeDisplayText(input.leagueName) : "League unavailable";
  const leagueText = input.leagueName && input.leagueStatus === "current" && formattedLeague !== input.leagueName
    ? `${safeLeagueName} ${formattedLeague}`
    : input.leagueName && input.leagueStatus === "stale"
      ? `${safeLeagueName} (stale)`
      : safeLeagueName;
  const leagueBadge = /<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>/.exec(leagueText)?.[0] ?? null;
  const thumbnailUrl = leagueBadge ? weightThumbnailUrl(leagueBadge) : null;
  const headerText = new TextDisplayBuilder().setContent(`# ${safeDisplayText(input.name)}\n\`${input.tag}\` · TH ${count(input.townHall)}`);
  const header = thumbnailUrl
    ? new SectionBuilder().addTextDisplayComponents(headerText)
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnailUrl).setDescription(`${input.leagueName} league badge`))
    : headerText;

  const clan = input.clanName
    ? `${safeDisplayText(input.clanName)}${input.clanTag ? ` · \`${input.clanTag}\`` : ""}`
    : "No current clan recorded";
  const trophies = `${count(input.trophies)} home · ${count(input.builderTrophies)} builder`;
  const observed = input.lastSeenAt && Number.isFinite(input.lastSeenAt.getTime())
    ? `Activity observed ${input.lastSeenAt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
    : "Activity observation unavailable";
  const weight = input.privateView && input.measuredWeight !== null
    ? `War weight: ${count(input.measuredWeight)} · ${input.weightProvenance ?? "recorded"}`
    : input.privateView
      ? `War weight: ${input.weightStatus === "unavailable" ? "Not available" : "Not recorded"} · [Open Weight Lab](${input.weightLabUrl ?? "https://weightlab.duskhq.xyz/"})`
      : `War weight: Private · [Open Weight Lab](${input.weightLabUrl ?? "https://weightlab.duskhq.xyz/"})`;
  const achievements = input.achievements.length > 0
    ? input.achievements.slice(0, 3).map((achievement) => `${safeDisplayText(achievement.name, 80)} ${count(achievement.value)}`).join(" · ")
    : "No achievement data available";

  const container = new ContainerBuilder().setAccentColor(0x8270d7);
  if (header instanceof SectionBuilder) container.addSectionComponents(header);
  else container.addTextDisplayComponents(header);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${clan}**\n${leagueText} · ${trophies} trophies · ${count(input.warStars)} war stars`));
  container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Progress**\nXP ${count(input.expLevel)} · ${achievements}`));
  container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Weight & activity**\n${weight}\n${observed}`));
  return container;
}
