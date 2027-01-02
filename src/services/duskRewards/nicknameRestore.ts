/** Purpose: what a restore may put back. A clan tag is only restored for a clan the member is still in. */
import { prisma } from "../../prisma";
import {
  cleanupTrackedClanNickname,
  type AutoRoleNicknameTrackedClanLike,
} from "../AutoRoleNicknameService";
import { normalizeClanTag } from "../PlayerLinkService";

const SUFFIX_SEPARATOR = /\s+[|/-]\s+|^\s*[|/-]\s+/;

/**
 * The clans of the member's linked accounts, null when any account's current clan is not recorded, or
 * `unlinked` when there is no account to judge by.
 */
export async function listDuskMemberClanTags(discordUserId: string): Promise<string[] | null | "unlinked"> {
  const links = await prisma.playerLink.findMany({
    where: { discordUserId, verificationStatus: { not: "REVOKED" } },
    select: { playerTag: true },
  });
  if (links.length === 0) return "unlinked";
  const players = await prisma.playerCurrent.findMany({
    where: { playerTag: { in: links.map((link) => link.playerTag) } },
    select: { playerTag: true, currentClanTag: true },
  });
  if (players.length < links.length) return null;
  return players.flatMap((player) => (player.currentClanTag ? [player.currentClanTag] : []));
}

/**
 * Purpose: the earlier nickname without the tags of clans the member has left. Returns `undefined` when a
 * tag is present and the member's clans cannot be confirmed, so the caller waits.
 */
export async function planDuskRestoredNickname(input: {
  previous: string | null;
  trackedClans: AutoRoleNicknameTrackedClanLike[];
  memberClanTags: () => Promise<string[] | null | "unlinked">;
}): Promise<string | null | undefined> {
  const { previous, trackedClans } = input;
  const cleanup = cleanupTrackedClanNickname(previous, trackedClans);
  if (previous === null || !cleanup.removedSuffix || !cleanup.cleanedNickname) return previous;
  const memberTags = await input.memberClanTags();
  if (!memberTags) return undefined;
  // Nothing shows an unlinked member left a clan, so they get back exactly what they had.
  if (memberTags === "unlinked") return previous;

  const current = new Set(memberTags.map((tag) => normalizeClanTag(tag)));
  const labels = new Set(
    trackedClans
      .filter((clan) => current.has(normalizeClanTag(clan.tag)))
      .flatMap((clan) => [clan.shortName, clan.name, clan.tag])
      .map((label) => String(label ?? "").replace(/\s+/g, " ").trim().toLowerCase())
      .filter(Boolean),
  );
  const suffixes = previous.trim().slice(cleanup.cleanedNickname.length).split(SUFFIX_SEPARATOR).filter((part) => part.trim());
  const kept = suffixes.filter((part) => labels.has(part.replace(/\s+/g, " ").trim().toLowerCase()));
  return kept.length === suffixes.length ? previous : [cleanup.cleanedNickname, ...kept.map((part) => part.trim())].join(" | ");
}
