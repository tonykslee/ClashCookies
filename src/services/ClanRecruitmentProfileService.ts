/**
 * Purpose: sole owner of clan recruitment profiles (#2204 M6): per guild and managed clan, a
 * leadership-configured blacklist type (A/B/C), family-friendly status and accepting-recruits status.
 * Nothing is defaulted: a clan with no row, or a null field, is explicitly UNCONFIGURED and is never
 * treated as "no" or as a particular type. Profiles are data only; no matching, ranking or assignment
 * reads them yet. Authorization is enforced by the command permission gate before any call here.
 */
import { prisma } from "../prisma";
import { normalizeClashTagWithHash } from "../helper/clashTag";

export const BLACKLIST_TYPES = ["A", "B", "C"] as const;
export type BlacklistType = (typeof BLACKLIST_TYPES)[number];

/** Purpose: the applicant-facing meaning of each blacklist type, shared by the panel and the picker. */
export const BLACKLIST_TYPE_TEXT: Record<BlacklistType, string> = {
  A: "Swap to war base and attack seriously",
  B: "Help when available, but don't sweat it",
  C: "Prefer a relaxed experience",
};

/** Purpose: narrow free input to a blacklist type; anything else is rejected, never coerced. */
export function parseBlacklistType(input: unknown): BlacklistType | null {
  const value = String(input ?? "").trim().toUpperCase();
  return (BLACKLIST_TYPES as readonly string[]).includes(value) ? (value as BlacklistType) : null;
}

export class ClanRecruitmentProfileError extends Error {}

export type ClanRecruitmentProfileView = {
  clanTag: string;
  clanName: string | null;
  shortName: string | null;
  /** null = not configured. */
  blacklistType: BlacklistType | null;
  familyFriendly: boolean | null;
  acceptingRecruits: boolean | null;
  configured: boolean;
  updatedByDiscordUserId: string | null;
  updatedAt: Date | null;
};

export type ClanRecruitmentProfilePlacementSummary = Readonly<{
  clanTag: string;
  blacklistType: BlacklistType | null;
  acceptingRecruits: boolean | null;
}>;

export type ProfileDb = Pick<typeof prisma, "trackedClan" | "clanRecruitmentProfile">;

type ProfileRow = {
  clanTag: string;
  blacklistType: string | null;
  familyFriendly: boolean | null;
  acceptingRecruits: boolean | null;
  updatedByDiscordUserId: string | null;
  updatedAt: Date;
};
type ClanRow = { tag: string; name: string | null; shortName: string | null };

function toView(clan: ClanRow, row: ProfileRow | null | undefined): ClanRecruitmentProfileView {
  const blacklistType = parseBlacklistType(row?.blacklistType);
  const familyFriendly = row?.familyFriendly ?? null;
  const acceptingRecruits = row?.acceptingRecruits ?? null;
  return {
    clanTag: clan.tag,
    clanName: clan.name?.trim() || null,
    shortName: clan.shortName?.trim() || null,
    blacklistType,
    familyFriendly,
    acceptingRecruits,
    configured: blacklistType !== null || familyFriendly !== null || acceptingRecruits !== null,
    updatedByDiscordUserId: row?.updatedByDiscordUserId ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

export class ClanRecruitmentProfileService {
  constructor(private readonly db: ProfileDb = prisma) {}

  /** Purpose: resolve a typed tag (with or without #) to a managed clan, or null when none matches. */
  async findManagedClan(input: string): Promise<ClanRow | null> {
    const hashed = normalizeClashTagWithHash(input);
    if (!hashed) return null;
    return this.db.trackedClan.findFirst({
      where: { OR: [{ tag: { equals: hashed, mode: "insensitive" } }, { tag: { equals: hashed.slice(1), mode: "insensitive" } }] },
      select: { tag: true, name: true, shortName: true },
    });
  }

  /** Purpose: one clan's profile in one guild; an unconfigured clan is returned as such. */
  async getProfile(guildId: string, clanInput: string): Promise<ClanRecruitmentProfileView> {
    const clan = await this.requireClan(clanInput);
    const row = await this.db.clanRecruitmentProfile.findUnique({
      where: { guildId_clanTag: { guildId, clanTag: clan.tag } },
    });
    return toView(clan, row);
  }

  /** Purpose: every managed clan with this guild's profile, or an explicit unconfigured entry. */
  async listProfiles(guildId: string): Promise<ClanRecruitmentProfileView[]> {
    const [clans, rows] = await Promise.all([
      this.db.trackedClan.findMany({ orderBy: { createdAt: "asc" }, select: { tag: true, name: true, shortName: true } }),
      this.db.clanRecruitmentProfile.findMany({ where: { guildId } }),
    ]);
    const byTag = new Map(rows.map((row) => [row.clanTag, row]));
    return clans.map((clan) => toView(clan, byTag.get(clan.tag)));
  }

  /** Purpose: return one guild's profiles only for clans already in a caller's placement context. */
  async listPlacementSummariesForClans(
    guildId: string,
    clans: readonly { tag: string }[],
  ): Promise<ClanRecruitmentProfilePlacementSummary[]> {
    if (clans.length === 0) return [];
    const rows = await this.db.clanRecruitmentProfile.findMany({
      where: { guildId, clanTag: { in: clans.map((clan) => clan.tag) } },
      select: { clanTag: true, blacklistType: true, acceptingRecruits: true },
    });
    const byTag = new Map(rows.map((row) => [row.clanTag, row]));
    return clans.map((clan) => {
      const row = byTag.get(clan.tag);
      return {
        clanTag: clan.tag,
        blacklistType: parseBlacklistType(row?.blacklistType),
        acceptingRecruits: row?.acceptingRecruits ?? null,
      };
    });
  }

  /**
   * Purpose: change only the supplied fields of one clan's profile in one guild. Omitted fields keep
   * their stored value (or stay unconfigured). Another guild's row is never read or written.
   */
  async setProfile(input: {
    guildId: string;
    clanInput: string;
    actorId: string;
    blacklistType?: unknown;
    familyFriendly?: boolean | null;
    acceptingRecruits?: boolean | null;
  }): Promise<ClanRecruitmentProfileView> {
    const patch: { blacklistType?: BlacklistType; familyFriendly?: boolean; acceptingRecruits?: boolean } = {};
    if (input.blacklistType !== undefined && input.blacklistType !== null) {
      const parsed = parseBlacklistType(input.blacklistType);
      if (!parsed) throw new ClanRecruitmentProfileError("Blacklist type must be A, B or C.");
      patch.blacklistType = parsed;
    }
    if (typeof input.familyFriendly === "boolean") patch.familyFriendly = input.familyFriendly;
    if (typeof input.acceptingRecruits === "boolean") patch.acceptingRecruits = input.acceptingRecruits;
    if (Object.keys(patch).length === 0) {
      throw new ClanRecruitmentProfileError("Choose at least one value to change.");
    }
    const clan = await this.requireClan(input.clanInput);
    const row = await this.db.clanRecruitmentProfile.upsert({
      where: { guildId_clanTag: { guildId: input.guildId, clanTag: clan.tag } },
      create: { guildId: input.guildId, clanTag: clan.tag, ...patch, updatedByDiscordUserId: input.actorId },
      update: { ...patch, updatedByDiscordUserId: input.actorId },
    });
    return toView(clan, row);
  }

  private async requireClan(input: string): Promise<ClanRow> {
    const clan = await this.findManagedClan(input);
    if (!clan) throw new ClanRecruitmentProfileError("That clan is not one of the managed clans.");
    return clan;
  }
}

export const clanRecruitmentProfileService = new ClanRecruitmentProfileService();

const label = (view: ClanRecruitmentProfileView) =>
  `${view.shortName ? `**${view.shortName}** ` : ""}${view.clanName ?? view.clanTag} (${view.clanTag})`;
const yesNo = (value: boolean | null, yes: string, no: string) => (value === null ? "not configured" : value ? yes : no);

/** Purpose: one profile as text lines for a private reply. */
export function formatProfile(view: ClanRecruitmentProfileView): string {
  return [
    label(view),
    `Blacklist type: ${view.blacklistType ? `${view.blacklistType} — ${BLACKLIST_TYPE_TEXT[view.blacklistType]}` : "not configured"}`,
    `Family-friendly: ${yesNo(view.familyFriendly, "yes", "no")}`,
    `Accepting recruits: ${yesNo(view.acceptingRecruits, "yes", "no")}`,
  ].join("\n");
}

/** Purpose: the all-clans list, compact enough for one message; unconfigured clans stay visible. */
export function formatProfileList(views: ClanRecruitmentProfileView[]): string {
  if (views.length === 0) return "No managed clans are tracked.";
  const lines = views.map((view) => {
    const name = view.shortName ?? view.clanName ?? view.clanTag;
    if (!view.configured) return `• **${name}** (${view.clanTag}) — not configured`;
    return `• **${name}** (${view.clanTag}) — type ${view.blacklistType ?? "?"} · family-friendly ${yesNo(view.familyFriendly, "yes", "no")} · accepting ${yesNo(view.acceptingRecruits, "yes", "no")}`;
  });
  return lines.join("\n");
}
