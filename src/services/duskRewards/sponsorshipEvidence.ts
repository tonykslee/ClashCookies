/**
 * Purpose: persisted evidence for a sponsorship: which clans a sponsor is in now, a clan's whole roster, and
 * whether the configured entry role is free of other Dusk owners. Read-only.
 */
import { normalizeClashTagWithHash } from "../../helper/clashTag";
import { prisma } from "../../prisma";
import { hasContinuousMembership, MAX_MEMBERSHIP_GAP_MS } from "../DuskMarketEligibilityService";
import { getDuskMarketGuildConfig, RISING_DAWN_PLUS_ONE_ROLE_ID } from "../DuskMarketService";
import { resolveFwaFeedScopeKey } from "../fwa-feeds/scopeKey";
import { heldClans } from "../GuildClanHold";

const DAY_MS = 24 * 60 * 60_000;

export type DuskSponsorClan = { clanTag: string; name: string };

export interface DuskSponsorshipEvidence {
  /** Clans where a linked account of the sponsor is currently observed. */
  sponsorClans(guildId: string, discordUserId: string, now: Date): Promise<DuskSponsorClan[]>;
  /** Whether one account of the sponsor was in the alliance continuously for `days`. */
  hasTenure(guildId: string, discordUserId: string, days: number, now: Date): Promise<boolean>;
  /**
   * The clan's whole roster with each account's linked Discord member, or null when a complete, current roster
   * cannot be shown. The caller has already tied the clan to this server.
   */
  clanAccounts(clanTag: string, now: Date): Promise<Array<{ playerTag: string; discordUserId: string | null }> | null>;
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
    // A clan the platform holds in this server cannot be sponsored.
    const held = await heldClans();
    return clanTags.filter((tag) => !server.some((clan) => clan.clanTag === tag) || !held(guildId, tag)).map((clanTag) => ({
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

  async clanAccounts(clanTag, now) {
    // The member sync replaces a clan's rows only from a whole member list and records their count with them,
    // so a recent success with a matching count is the proof of completeness. Sightings alone never are.
    const scopeKey = resolveFwaFeedScopeKey({ scopeType: "CLAN_TAG", scopeKey: clanTag });
    const [state, rows] = await prisma.$transaction(
      async (tx) => [
        await tx.fwaFeedSyncState.findUnique({
          where: { feedType_scopeType_scopeKey: { feedType: "CLAN_MEMBERS", scopeType: "CLAN_TAG", scopeKey } },
        }),
        await tx.fwaClanMemberCurrent.findMany({ where: { clanTag }, select: { playerTag: true }, orderBy: { playerTag: "asc" } }),
      ] as const,
      { isolationLevel: "RepeatableRead" },
    );
    const complete =
      state !== null &&
      (state.lastStatus === "SUCCESS" || state.lastStatus === "NOOP") &&
      state.lastSuccessAt !== null &&
      now.getTime() - state.lastSuccessAt.getTime() <= MAX_MEMBERSHIP_GAP_MS &&
      rows.length > 0 &&
      state.lastRowCount === rows.length;
    if (!complete) return null;
    const tags = rows.map((row) => row.playerTag);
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
