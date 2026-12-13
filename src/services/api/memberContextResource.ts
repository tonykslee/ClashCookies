import type { Client } from "discord.js";
import { normalizeClashTagWithHash } from "../../helper/clashTag";
import { fetchGuildMember } from "../../helper/discordGuildMember";
import { buildAccountsRows, type AccountRow } from "../AccountRowsService";
import { PLAYER_CURRENT_SIGNUP_MAX_AGE_MS } from "../PlayerCurrentFreshness";
import {
  getPlayerLinksForDiscordUserPage,
  getPlayerLinkTrustTier,
  type DiscordUserLinkPosition,
  type PlayerLinkWithTrust,
} from "../PlayerLinkService";

const MAX_ACCOUNT_LINKS = 20;

type Membership =
  | { status: "member"; checkedAt: string; roles: { id: string; name: string }[] }
  | { status: "nonmember" | "pending"; checkedAt: string; roles: [] }
  | { status: "unavailable"; checkedAt: null; roles: [] };

export type MemberContextDependencies = {
  client: Pick<Client, "guilds" | "isReady">;
  listLinks?: typeof getPlayerLinksForDiscordUserPage;
};

/** Purpose: get current membership and only the configured role IDs from Discord's guild state. */
async function readMembership(
  client: MemberContextDependencies["client"],
  input: { guildId: string; userId: string; roleIds: readonly string[]; now: () => Date },
): Promise<Membership> {
  const guild = client.guilds.cache.get(input.guildId);
  if (!client.isReady() || !guild?.available) {
    return { status: "unavailable", checkedAt: null, roles: [] };
  }

  const member = await fetchGuildMember(guild, input.userId, true);
  const checkedAt = input.now().toISOString();
  if (member === "absent") return { status: "nonmember", checkedAt, roles: [] };
  if (
    member === "error" || member.id !== input.userId || member.guild.id !== input.guildId ||
    !client.isReady() || !guild.available
  ) return { status: "unavailable", checkedAt: null, roles: [] };
  if (member.pending) return { status: "pending", checkedAt, roles: [] };

  const assignedRoles = member.roles.cache;
  const roles = input.roleIds.flatMap((id) => {
    const role = assignedRoles.get(id);
    return role && id !== guild.id ? [{ id, name: role.name }] : [];
  });
  return { status: "member", checkedAt, roles };
}

/** Purpose: classify the selected observation without inventing evidence from unrelated row updates. */
function freshness(observedAt: Date | null | undefined, now: Date) {
  const timestamp = observedAt?.getTime() ?? NaN;
  if (!observedAt || !Number.isFinite(timestamp) || timestamp > now.getTime()) {
    return { status: "unknown" as const, observedAt: null };
  }
  return {
    status: now.getTime() - timestamp >= PLAYER_CURRENT_SIGNUP_MAX_AGE_MS ? "stale" as const : "fresh" as const,
    observedAt: observedAt.toISOString(),
  };
}

/** Purpose: expose only the account display fields and the evidence for their freshness. */
function buildProfile(row: AccountRow | undefined, link: PlayerLinkWithTrust, ownershipVerified: boolean, now: Date) {
  const name = (row?.name === link.playerTag ? link.playerName : row?.name ?? link.playerName)?.slice(0, 100) ?? null;
  const clanTag = normalizeClashTagWithHash(row?.clanTag);
  const clanStatus = clanTag ? "known" : row?.clanState === "no_clan" ? "no_clan" : "unknown";
  return {
    name,
    townHall: row?.townHall ?? null,
    clan: {
      status: clanStatus,
      tag: clanTag || null,
      name: clanTag ? row?.clanName?.slice(0, 100) ?? null : null,
      freshness: freshness(clanStatus === "unknown" ? null : row?.observedAt?.clan, now),
    },
    effectiveWeight: ownershipVerified ? row?.weight ?? null : null,
    weightFreshness: ownershipVerified
      ? freshness(row?.weight == null ? null : row.observedAt?.weight, now)
      : { status: "withheld" as const, observedAt: null },
    townHallFreshness: freshness(row?.townHall == null ? null : row.observedAt?.townHall, now),
  };
}

/** Purpose: read self context with one guild-member lookup, one link page and one batched profile hydration. */
export async function buildMemberContextResponse(
  input: {
    guildId: string;
    userId: string;
    roleIds: readonly string[];
    now: () => Date;
    after?: DiscordUserLinkPosition;
    encodeCursor: (position: DiscordUserLinkPosition) => string;
  },
  dependencies: MemberContextDependencies,
) {
  const listLinks = dependencies.listLinks ?? getPlayerLinksForDiscordUserPage;
  const membershipPending = readMembership(dependencies.client, input).catch((): Membership => ({
    status: "unavailable", checkedAt: null, roles: [],
  }));
  const page = await listLinks({
    discordUserId: input.userId, limit: MAX_ACCOUNT_LINKS, after: input.after,
  }).catch(() => null);
  const links = page?.links ?? [];
  const rows = links.length === 0 ? [] : await buildAccountsRows({
    guildId: input.guildId,
    tags: links.map((link) => link.playerTag),
    linkedNameByTag: new Map(links.flatMap((link) => link.playerName ? [[link.playerTag, link.playerName]] : [])),
    includeObservations: true,
  }).catch(() => null);
  const rowByTag = new Map(rows?.map((row) => [row.tag, row]));
  const membership = await membershipPending;
  const now = input.now();

  return {
    apiVersion: "v1",
    discord: { userId: input.userId, guildId: input.guildId, ...membership },
    links: {
      status: page ? "available" : "unavailable",
      nextCursor: page?.next ? input.encodeCursor(page.next) : null,
      profilesStatus: !page || !rows ? "unavailable" : "available",
      accounts: links.map((link) => {
        const trustTier = getPlayerLinkTrustTier(link);
        const ownershipVerified = trustTier === "verified" && link.verifiedByDiscordUserId === input.userId &&
          link.verifiedAt !== null && link.verifiedAt.getTime() <= now.getTime();
        return {
          tag: link.playerTag,
          linkedAt: link.createdAt.toISOString(),
          trustTier,
          verificationStatus: link.verificationStatus,
          ownershipVerified,
          verifiedAt: ownershipVerified ? link.verifiedAt?.toISOString() ?? null : null,
          profile: rows ? buildProfile(rowByTag.get(link.playerTag), link, ownershipVerified, now) : null,
        };
      }),
    },
  } as const;
}
