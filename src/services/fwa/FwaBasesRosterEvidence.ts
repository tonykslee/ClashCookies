import { createHash } from "node:crypto";
import { prisma } from "../../prisma";
import { normalizeClanTag, normalizePlayerTag } from "../PlayerLinkService";
import {
  buildActiveWarSyncIdentity,
  resolveActiveWarSyncNumberReadOnly,
} from "../ActiveWarSyncResolutionService";
import {
  classifyTrackedWarRosterCurrentIdentity,
  isTodoWarStateActive,
} from "../TodoTrackedWarStateService";

/**
 * Purpose: read-only, DB-first current-war roster evidence for Bases checks.
 * Kept free of TrackedMessageService imports so persistence and eligibility can both use it.
 */

export type FwaBasesRosterMember = {
  playerTag: string;
  playerName: string;
  position: number | null;
};

export type FwaBasesCurrentRosterEvidence = {
  members: FwaBasesRosterMember[];
  /** Canonical active-war sync (ActiveWarSyncResolutionService, same-war persisted evidence); null when unproven. */
  syncNumber: number | null;
  /** Stable digest of the normalized tag set; names and positions never participate. */
  digest: string;
};

export type FwaBasesCurrentWarIdentity = {
  guildId: string;
  clanTag: string;
  warId: number;
  startTime: Date;
  opponentTag: string;
};

/** Purpose: digest a tag set order-independently so rosters can be bound to confirmations. */
export function computeFwaRosterDigest(tags: Iterable<string>): string {
  const normalized = [...new Set([...tags].map((tag) => normalizePlayerTag(tag)).filter(Boolean))].sort();
  return createHash("sha1").update(normalized.join(",")).digest("hex").slice(0, 16);
}

export function clanTagQueryVariants(tag: string): string[] {
  const normalized = normalizeClanTag(tag);
  return normalized ? [normalized, normalized.replace(/^#/, "")] : [];
}

/**
 * Purpose: load the validated current-war roster for the exact current war.
 * Returns null when evidence is absent/stale/incomplete/mismatched; throws only on read failure.
 */
export async function loadFwaBasesCurrentRosterEvidence(
  war: FwaBasesCurrentWarIdentity,
): Promise<FwaBasesCurrentRosterEvidence | null> {
  const variants = clanTagQueryVariants(war.clanTag);
  const opponentTag = normalizeClanTag(war.opponentTag);
  if (variants.length === 0 || !opponentTag) return null;
  const [currentWar, roster, syncRows] = await Promise.all([
    prisma.currentWar.findFirst({
      where: { guildId: war.guildId, clanTag: { in: variants } },
      select: {
        warId: true,
        startTime: true,
        prepStartTime: true,
        state: true,
        teamSize: true,
        opponentTag: true,
        updatedAt: true,
      },
    }),
    prisma.fwaTrackedClanWarRosterCurrent.findFirst({
      where: { clanTag: { in: variants } },
      include: { members: true },
    }),
    prisma.clanPointsSync.findMany({
      where: {
        guildId: war.guildId,
        clanTag: { in: variants },
        warStartTime: war.startTime,
        needsValidation: false,
      },
      select: { warId: true, syncNum: true, opponentTag: true, warStartTime: true },
    }),
  ]);
  if (!currentWar || !roster) return null;
  if (!isTodoWarStateActive(currentWar.state) || !isTodoWarStateActive(roster.sourceWarState)) return null;
  if (currentWar.warId !== war.warId || currentWar.startTime?.getTime() !== war.startTime.getTime()) return null;
  // Complete current-war identity: the selected CurrentWar opponent must be the exact opponent being decided.
  if (normalizeClanTag(currentWar.opponentTag ?? "") !== opponentTag) return null;
  const identity = classifyTrackedWarRosterCurrentIdentity({
    roster,
    currentWar: {
      clanTag: war.clanTag,
      warId: currentWar.warId,
      startTime: currentWar.startTime,
      state: currentWar.state,
      updatedAt: currentWar.updatedAt,
    },
  });
  if (identity !== "EXACT_WAR_ID" && identity !== "EXACT_START_TIME") return null;
  if (roster.sourceWarStartTime && roster.sourceWarStartTime.getTime() !== war.startTime.getTime()) return null;
  if (roster.sourceWarId !== null && roster.sourceWarId !== war.warId) return null;
  const rosterOpponent = normalizeClanTag(roster.opponentTag ?? "");
  if (rosterOpponent && rosterOpponent !== opponentTag) return null;
  // Freshness: the snapshot must have been observed during this war's lifetime.
  const observedAt = roster.observedAt?.getTime();
  const earliest = (currentWar.prepStartTime ?? null)?.getTime();
  if (!observedAt || earliest === undefined || observedAt < earliest) return null;
  // Completeness: declared size, authoritative team size, unique tags/positions.
  if (roster.rosterSize !== roster.members.length || roster.members.length === 0) return null;
  if (currentWar.teamSize !== null && currentWar.teamSize !== roster.rosterSize) return null;
  const seenTags = new Set<string>();
  const seenPositions = new Set<number>();
  const members: FwaBasesRosterMember[] = [];
  for (const member of roster.members) {
    const tag = normalizePlayerTag(member.playerTag);
    if (!tag || seenTags.has(tag) || seenPositions.has(member.position)) return null;
    seenTags.add(tag);
    seenPositions.add(member.position);
    members.push({ playerTag: tag, playerName: member.playerName || tag, position: member.position });
  }
  // Canonical sync resolution: only same-war persisted, validated evidence whose identity matches exactly.
  const sameWarRows = syncRows.filter(
    (row) =>
      normalizeClanTag(row.opponentTag) === opponentTag &&
      row.warStartTime.getTime() === war.startTime.getTime() &&
      (row.warId === null || String(row.warId) === String(war.warId)),
  );
  const distinctSyncs = new Set(sameWarRows.map((row) => row.syncNum));
  const syncIdentity = buildActiveWarSyncIdentity({
    warState: String(currentWar.state ?? "").toLowerCase().includes("prep") ? "preparation" : "inWar",
    warId: war.warId,
    warStartTime: war.startTime,
    opponentTag,
  });
  const resolvedSync = resolveActiveWarSyncNumberReadOnly({
    identity: syncIdentity,
    latestPersistedSyncNumber: null,
    sameWarPersistedSyncNumber: distinctSyncs.size === 1 ? [...distinctSyncs][0] : null,
  });
  return {
    members,
    syncNumber: syncIdentity.positivelyResolved ? resolvedSync.syncNumber : null,
    digest: computeFwaRosterDigest(seenTags),
  };
}
