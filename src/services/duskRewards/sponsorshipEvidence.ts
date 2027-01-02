/**
 * Purpose: persisted evidence for a sponsorship: which clans a sponsor is in now, who else is in one, and
 * whether the configured entry role is free of other Dusk owners. Read-only.
 */
import { normalizeClashTagWithHash } from "../../helper/clashTag";
import { prisma } from "../../prisma";
import { hasContinuousMembership, MAX_MEMBERSHIP_GAP_MS } from "../DuskMarketEligibilityService";
import { getDuskMarketGuildConfig, RISING_DAWN_PLUS_ONE_ROLE_ID } from "../DuskMarketService";

const DAY_MS = 24 * 60 * 60_000;

export type DuskSponsorClan = { clanTag: string; name: string };

export interface DuskSponsorshipEvidence {
  /** Clans where a linked account of the sponsor is currently observed. */
  sponsorClans(guildId: string, discordUserId: string, now: Date): Promise<DuskSponsorClan[]>;
  /** Whether one account of the sponsor was in the alliance continuously for `days`. */
  hasTenure(guildId: string, discordUserId: string, days: number, now: Date): Promise<boolean>;
  /** Every account currently observed in the clan, with its linked Discord member if any. */
  clanAccounts(guildId: string, clanTag: string, now: Date): Promise<Array<{ playerTag: string; discordUserId: string | null }>>;
  /** Why this role cannot carry sponsored entries, or null when nothing else owns it. */
  roleConflict(guildId: string, roleId: string): Promise<string | null>;
}

const current = (now: Date) => ({ endedAt: null, lastObservedAt: { gte: new Date(now.getTime() - MAX_MEMBERSHIP_GAP_MS) } });

async function linkedTags(discordUserId: string): Promise<string[]> {
  const links = await prisma.playerLink.findMany({
    where: { discordUserId, verificationStatus: { not: "REVOKED" } },
    select: { playerTag: true },
  });
  return [...new Set(links.map((link) => normalizeClashTagWithHash(link.playerTag)).filter(Boolean))];
}

export const duskSponsorshipEvidence: DuskSponsorshipEvidence = {
  async sponsorClans(guildId, discordUserId, now) {
    const tags = await linkedTags(discordUserId);
    if (tags.length === 0) return [];
    const rows = await prisma.allianceClanMembershipInterval.findMany({
      where: { guildId, playerTag: { in: tags }, ...current(now) },
      select: { clanTag: true },
    });
    const clanTags = [...new Set(rows.map((row) => row.clanTag))].sort();
    if (clanTags.length === 0) return [];
    const [server, tracked] = await Promise.all([
      prisma.guildClan.findMany({ where: { guildId, clanTag: { in: clanTags } }, select: { clanTag: true, name: true } }),
      prisma.trackedClan.findMany({ where: { tag: { in: clanTags } }, select: { tag: true, name: true } }),
    ]);
    return clanTags.map((clanTag) => ({
      clanTag,
      name: server.find((clan) => clan.clanTag === clanTag)?.name ?? tracked.find((clan) => clan.tag === clanTag)?.name ?? clanTag,
    }));
  },

  async hasTenure(guildId, discordUserId, days, now) {
    const tags = await linkedTags(discordUserId);
    if (tags.length === 0) return false;
    const since = new Date(now.getTime() - days * DAY_MS);
    const intervals = await prisma.allianceClanMembershipInterval.findMany({
      where: { guildId, playerTag: { in: tags }, OR: [{ endedAt: null }, { endedAt: { gte: since } }] },
    });
    // Tenure belongs to one account; two shorter histories are never joined into one.
    return tags.some((tag) => hasContinuousMembership(intervals.filter((row) => row.playerTag === tag), since, now));
  },

  async clanAccounts(guildId, clanTag, now) {
    const rows = await prisma.allianceClanMembershipInterval.findMany({
      where: { guildId, clanTag, ...current(now) },
      select: { playerTag: true },
    });
    const tags = [...new Set(rows.map((row) => row.playerTag))].sort();
    if (tags.length === 0) return [];
    const links = await prisma.playerLink.findMany({
      where: { playerTag: { in: tags }, verificationStatus: { not: "REVOKED" } },
      select: { playerTag: true, discordUserId: true },
    });
    return tags.map((playerTag) => ({
      playerTag,
      discordUserId: links.find((link) => link.playerTag === playerTag)?.discordUserId || null,
    }));
  },

  async roleConflict(guildId, roleId) {
    const personal = (await getDuskMarketGuildConfig(guildId)).roleId;
    if (roleId === personal || roleId === RISING_DAWN_PLUS_ONE_ROLE_ID) {
      return "The sponsored entry role must be separate from the personal +1 role.";
    }
    const clanRoles = { OR: [{ clanRoleId: roleId }, { leadRoleId: roleId }, { repRoleId: roleId }] };
    const owners = await Promise.all([
      prisma.guildShopItem.findFirst({ where: { guildId, roleId, active: true }, select: { id: true } }),
      // A removed item's timed role is still taken off at expiry while its grant is open.
      prisma.duskRewardGrant.findFirst({
        where: { guildId, roleId, sourceType: "shop", state: { in: ["PENDING", "ACTIVE"] } },
        select: { id: true },
      }),
      prisma.autoRoleRule.findFirst({ where: { guildId, discordRoleId: roleId }, select: { id: true } }),
      prisma.autoRoleGuildConfig.findFirst({
        where: {
          guildId,
          OR: [{ verifiedRoleId: roleId }, { familyRoleId: roleId }, { cwlClanRoleId: roleId }, { nonMemberRoleId: roleId }],
        },
        select: { guildId: true },
      }),
      prisma.trackedClan.findFirst({ where: clanRoles, select: { tag: true } }),
      prisma.trackedClanGuildConfig.findFirst({ where: { guildId, ...clanRoles }, select: { id: true } }),
    ]);
    return owners.some(Boolean) ? "The sponsored entry role is already used by the shop or by automatic roles." : null;
  },
};
