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
  /** Source used for membership only; CoC lineup rows never supply FWA points or weights. */
  membershipSource: "fwa_tracked_roster" | "coc_active_war_lineup";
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

type CurrentWarSnapshot = {
  warId: number | null;
  startTime: Date | null;
  prepStartTime: Date | null;
  state: string | null;
  teamSize: number | null;
  opponentTag: string | null;
  updatedAt: Date;
};

type TrackedRosterSnapshot = {
  clanTag: string;
  clanName: string | null;
  sourceWarId: number | null;
  sourceWarStartTime: Date | null;
  sourceWarEndTime: Date | null;
  sourceWarState: string | null;
  sourceCurrentWarUpdatedAt: Date | null;
  sourceUpdatedAt: Date | null;
  opponentTag: string | null;
  observedAt: Date;
  rosterSize: number;
  members: Array<{ playerTag: string; playerName: string; position: number }>;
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
  if (!currentWar) return null;
  if (!isTodoWarStateActive(currentWar.state)) return null;
  if (currentWar.warId !== war.warId || currentWar.startTime?.getTime() !== war.startTime.getTime()) return null;
  // Complete current-war identity: the selected CurrentWar opponent must be the exact opponent being decided.
  if (normalizeClanTag(currentWar.opponentTag ?? "") !== opponentTag) return null;
  const earliest = currentWar.prepStartTime?.getTime();
  const rosterEvidence = roster ? validateTrackedRoster({ roster, currentWar, war, opponentTag, earliest }) : null;
  const cocEvidence = rosterEvidence ? null : await loadCocActiveWarLineup({ war, variants, opponentTag, teamSize: currentWar.teamSize, earliest });
  const members = rosterEvidence?.members ?? cocEvidence?.members ?? null;
  if (!members) return null;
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
    membershipSource: rosterEvidence ? "fwa_tracked_roster" : "coc_active_war_lineup",
    syncNumber: syncIdentity.positivelyResolved ? resolvedSync.syncNumber : null,
    digest: computeFwaRosterDigest(members.map((member) => member.playerTag)),
  };
}

function validateTrackedRoster(input: {
  roster: TrackedRosterSnapshot;
  currentWar: CurrentWarSnapshot;
  war: FwaBasesCurrentWarIdentity;
  opponentTag: string;
  earliest: number | undefined;
}): { members: FwaBasesRosterMember[] } | null {
  const { roster, currentWar, war, opponentTag, earliest } = input;
  if (!isTodoWarStateActive(roster.sourceWarState)) return null;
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
  const observedAt = roster.observedAt?.getTime();
  if (!observedAt || earliest === undefined || observedAt < earliest) return null;
  if (roster.rosterSize !== roster.members.length || roster.members.length === 0) return null;
  if (currentWar.teamSize !== null && currentWar.teamSize !== roster.rosterSize) return null;
  const members = validateMembers(
    roster.members.map((member) => ({ playerTag: member.playerTag, playerName: member.playerName, position: member.position })),
    roster.rosterSize,
  );
  return members ? { members } : null;
}

async function loadCocActiveWarLineup(input: {
  war: FwaBasesCurrentWarIdentity;
  variants: string[];
  opponentTag: string;
  teamSize: number | null;
  earliest: number | undefined;
}): Promise<{ members: FwaBasesRosterMember[] } | null> {
  const { war, variants, opponentTag, teamSize, earliest } = input;
  if (!Number.isInteger(teamSize) || (teamSize ?? 0) <= 0 || earliest === undefined) return null;
  const rows = await prisma.warAttacks.findMany({
    where: {
      warId: war.warId,
      clanTag: { in: variants },
      warStartTime: war.startTime,
      opponentClanTag: { in: clanTagQueryVariants(opponentTag) },
      attackOrder: 0,
    },
    select: { warId: true, clanTag: true, opponentClanTag: true, warStartTime: true, warState: true, playerTag: true, playerName: true, playerPosition: true, attackOrder: true, updatedAt: true },
  });
  if (rows.length !== teamSize) return null;
  const now = Date.now();
  // WarEventLog refreshes active wars every 15 minutes. Allow two missed cycles plus margin.
  const maxAgeMs = 45 * 60 * 1000;
  for (const row of rows) {
    const updatedAt = row.updatedAt?.getTime();
    if (
      row.warId !== war.warId ||
      !variants.includes(normalizeClanTag(row.clanTag)) ||
      normalizeClanTag(row.opponentClanTag ?? "") !== opponentTag ||
      row.warStartTime.getTime() !== war.startTime.getTime() ||
      !isTodoWarStateActive(row.warState) ||
      row.attackOrder !== 0 ||
      updatedAt === undefined ||
      updatedAt > now ||
      updatedAt < earliest ||
      now - updatedAt > maxAgeMs
    ) return null;
  }
  const members = validateMembers(rows.map((row) => ({ playerTag: row.playerTag, playerName: row.playerName, position: row.playerPosition })), teamSize);
  return members ? { members } : null;
}

function validateMembers(
  rawMembers: Array<{ playerTag: string; playerName: string | null; position: number | null }>,
  expectedSize: number,
): FwaBasesRosterMember[] | null {
  if (rawMembers.length !== expectedSize || expectedSize <= 0) return null;
  const seenTags = new Set<string>();
  const seenPositions = new Set<number>();
  const members: FwaBasesRosterMember[] = [];
  for (const member of rawMembers) {
    const tag = normalizePlayerTag(member.playerTag);
    const position = member.position;
    if (
      !tag ||
      seenTags.has(tag) ||
      !Number.isInteger(position) ||
      (position ?? 0) < 1 ||
      position! > expectedSize ||
      seenPositions.has(position!)
    ) return null;
    seenTags.add(tag);
    seenPositions.add(position!);
    members.push({ playerTag: tag, playerName: member.playerName || tag, position });
  }
  if (seenPositions.size !== expectedSize) return null;
  return members;
}
