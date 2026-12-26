import type { FwaBaseSwapPublication } from "@prisma/client";

import { normalizeClashTagWithHash } from "../helper/clashTag";
import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import { findEffectiveDuskProactiveSwapGate } from "./DuskEarningPolicy";
import type { CompliantWarEvidence } from "./DuskEarningEvidence";
import { resolveVerifiedOwner } from "./PlayerLinkOwnershipService";
import { getDuskGuildEconomyAuthority } from "./DuskGuildEconomySettings";
import { parseFwaBaseSwapMetadata } from "./TrackedMessageService";
import { withDuskEarningCaptureAdmission } from "./DuskEarningRuntimeControl";

const CAPTURE_MIGRATION = "20261222000000_add_fwa_base_swap_publication";
const MAX_PUBLICATIONS = 2_000;
const MAX_WAR_POSTS = 200;
/** A war's prep day starts about a day before `warStartTime`; posts are looked up from before that. */
const PROMPT_LOOKBACK_MS = 30 * 60 * 60 * 1000;
/** A war ends within this long of starting, so earlier starts cannot fall in the window. */
const WAR_LENGTH_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

export type BaseSwapRosterEvidence = { complete: boolean; playerTags: string[] };

type BaseSwapPublicationInput = {
  guildId: string;
  clanKind: "FWA" | "CWL";
  clanTag: string;
  warStartTime: Date | null;
  opponentTag: string | null;
  rosterEvidence?: BaseSwapRosterEvidence | null;
  entries: ReadonlyArray<{ playerTag: string; discordUserId: string | null; section: string }>;
};

export type BaseSwapPublicationHandle = Promise<string | null> & { readonly guildId: string };

/**
 * Purpose: start storing what an announcement is about to claim before the send so that a failed or partial
 * send still records who was named when capture completes. The command does not await it: unavailable or
 * delayed capture never blocks publication and withholds the reward evidence without failing the announcement.
 */
export function beginBaseSwapPublication(input: BaseSwapPublicationInput): BaseSwapPublicationHandle {
  return Object.assign(createBaseSwapPublication(input, new Date()), { guildId: input.guildId });
}

async function createBaseSwapPublication(input: BaseSwapPublicationInput, createdAt: Date): Promise<string | null> {
  try {
    if (input.clanKind !== "FWA" || !(await findEffectiveDuskProactiveSwapGate(input.guildId))) return null;
    const opponentTag = normalizeClashTagWithHash(input.opponentTag ?? "");
    // Without a verified war identity the post stays unrecorded, which withholds that war.
    if (!input.warStartTime || !opponentTag) return null;
    const warStartTime = input.warStartTime;
    const rosterTags = [...new Set((input.rosterEvidence?.playerTags ?? []).map(normalizeClashTagWithHash))];
    const roster = new Set(rosterTags);
    const listed = input.entries.map((entry) => ({ ...entry, tag: normalizeClashTagWithHash(entry.playerTag) }));
    const inSection = (section: string) => [
      ...new Set(listed.filter((entry) => entry.section === section).map((entry) => entry.tag)),
    ];
    const admitted = await withDuskEarningCaptureAdmission({
      guildId: input.guildId,
      write: (db, status) => {
        if (status.effectiveStartsAt && createdAt.getTime() < Date.parse(status.effectiveStartsAt)) return Promise.resolve(null);
        return db.fwaBaseSwapPublication.create({
          data: {
            createdAt,
            guildId: input.guildId,
            clanTag: normalizeClashTagWithHash(input.clanTag),
            warStartTime,
            opponentTag,
            rosterComplete:
              input.rosterEvidence?.complete === true &&
              rosterTags.every(Boolean) &&
              listed.every((entry) => roster.has(entry.tag)),
            rosterTags,
            warBaseTags: inSection("war_bases"),
            fwaBaseTags: inSection("fwa_bases"),
            baseErrorTags: inSection("base_errors"),
            listedUserIds: [...new Set(listed.flatMap((entry) => (entry.discordUserId ? [entry.discordUserId] : [])))],
          },
          select: { id: true },
        });
      },
    });
    return admitted.admitted ? admitted.value?.id ?? null : null;
  } catch (error) {
    console.error(`[dusk] base-swap evidence capture failed guild=${input.guildId}: ${formatError(error)}`);
    return null;
  }
}

/** Purpose: mark an attempt as fully posted, once its row exists. Never rejects. */
export async function confirmBaseSwapPublication(
  publication: BaseSwapPublicationHandle,
  messageId: string,
): Promise<void> {
  const postedAt = new Date();
  const id = await publication;
  if (!id) return;
  try {
    await withDuskEarningCaptureAdmission({
      guildId: publication.guildId,
      write: (db, status) => {
        if (status.effectiveStartsAt && postedAt.getTime() < Date.parse(status.effectiveStartsAt)) return Promise.resolve(null);
        return db.fwaBaseSwapPublication.update({ where: { id }, data: { messageId, postedAt } });
      },
    });
  } catch (error) {
    console.error(`[dusk] base-swap evidence confirm failed publication=${id}: ${formatError(error)}`);
  }
}

/**
 * Purpose: when this database first had the capture table, which `start:runtime` creates with
 * `prisma migrate deploy` before the bot runs. Null means unknown, which keeps proactive credit off.
 */
export async function findBaseSwapCaptureDeployedAt(): Promise<Date | null> {
  try {
    const rows = await prisma.$queryRaw<Array<{ deployedAt: Date | null }>>`
      SELECT min("finished_at") AS "deployedAt" FROM "_prisma_migrations"
      WHERE "migration_name" = ${CAPTURE_MIGRATION} AND "rolled_back_at" IS NULL`;
    return rows[0]?.deployedAt ?? null;
  } catch (error) {
    console.error(`[dusk] base-swap deployment time unavailable: ${formatError(error)}`);
    return null;
  }
}

/** Discord message ids are ordered by send time; anything else is treated as earlier. */
function mayPrecede(messageId: string, evidenceMessageId: string): boolean {
  if (!/^\d+$/.test(messageId) || !/^\d+$/.test(evidenceMessageId)) return true;
  return BigInt(messageId) < BigInt(evidenceMessageId);
}

function metadataText(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "";
  return String((metadata as Record<string, unknown>)[key] ?? "").trim();
}

/**
 * True only when the stored trail shows no announcement for this war ahead of the evidence that the
 * publication rows do not know about. Rep-work events are written for every posted announcement and,
 * unlike tracked rows, do not expire. A missing event for the evidence itself means the trail is
 * broken for this war, so it cannot show that anything else is missing either.
 */
async function isFirstAnnouncementProven(
  evidence: FwaBaseSwapPublication,
  warEndTime: Date,
  recordedMessageIds: ReadonlySet<string>,
): Promise<boolean> {
  const evidenceMessageId = evidence.messageId ?? "";
  const unknownEarlier = (messageId: string) =>
    !recordedMessageIds.has(messageId) && mayPrecede(messageId, evidenceMessageId);
  const clanTags = [evidence.clanTag, evidence.clanTag.slice(1)];
  const window = {
    gte: new Date(evidence.warStartTime.getTime() - PROMPT_LOOKBACK_MS),
    lte: warEndTime,
  };

  const events = await prisma.repWorkActivityEvent.findMany({
    where: {
      guildId: evidence.guildId,
      activityType: "BASES_CHECKED",
      clanTag: { in: clanTags },
      // An event without a war start cannot be ruled out, so it is matched by time.
      OR: [{ warStartTime: evidence.warStartTime }, { warStartTime: null, eventAt: window }],
    },
    select: { sourceMessageId: true, warStartTime: true, metadata: true },
    take: MAX_WAR_POSTS + 1,
  });
  const announcements = events.filter(
    (event) =>
      metadataText(event.metadata, "source") === "base_swap" && metadataText(event.metadata, "clanKind") !== "CWL",
  );
  if (events.length > MAX_WAR_POSTS) return false;
  if (!announcements.some((event) => event.warStartTime !== null && event.sourceMessageId === evidenceMessageId)) {
    return false;
  }
  if (announcements.some((event) => unknownEarlier(event.sourceMessageId ?? ""))) return false;

  const posts = await prisma.trackedMessage.findMany({
    where: {
      guildId: evidence.guildId,
      featureType: "FWA_BASE_SWAP",
      clanTag: { in: clanTags },
      createdAt: window,
    },
    select: { messageId: true, metadata: true },
    take: MAX_WAR_POSTS + 1,
  });
  if (posts.length > MAX_WAR_POSTS) return false;
  return !posts.some((post) => {
    if (!unknownEarlier(post.messageId)) return false;
    const metadata = parseFwaBaseSwapMetadata(post.metadata);
    if (!metadata?.warStartTimeIso) return true;
    return metadata.clanKind !== "CWL" && Date.parse(metadata.warStartTimeIso) === evidence.warStartTime.getTime();
  });
}

/**
 * Purpose: proactive swaps in wars ending in `[from, to)`. The first fully posted announcement with a
 * complete roster is the evidence: a roster account it does not list had already swapped. An account
 * named there or in any earlier attempt, on any of the member's accounts in that sync, earns nothing.
 */
export async function loadProactiveSwapEvidence(input: {
  guildId: string;
  from: Date;
  to: Date;
  /** The proactive gate's start: capture only runs while it is configured. */
  startsAt: Date;
}): Promise<CompliantWarEvidence[]> {
  const accountAuthority = await getDuskGuildEconomyAuthority(input.guildId);
  if (accountAuthority.source === "unavailable") return [];
  const ownershipMode = accountAuthority.source === "database" && accountAuthority.config.accountEligibility.requireVerifiedAccounts
    ? "verified"
    : "linked";
  const publications = await prisma.fwaBaseSwapPublication.findMany({
    where: {
      guildId: input.guildId,
      warStartTime: { gte: new Date(input.from.getTime() - WAR_LENGTH_LOOKBACK_MS), lt: input.to },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: MAX_PUBLICATIONS + 1,
  });
  if (publications.length > MAX_PUBLICATIONS) throw new Error("Dusk swap evidence exceeds its bounded row limit.");

  const byWar = new Map<string, FwaBaseSwapPublication[]>();
  for (const row of publications) {
    const key = `${row.clanTag}|${row.warStartTime.toISOString()}|${row.opponentTag}`;
    byWar.set(key, [...(byWar.get(key) ?? []), row]);
  }

  const bySync = new Map<string, CompliantWarEvidence & { blocked: boolean }>();
  for (const rows of byWar.values()) {
    const { clanTag, warStartTime, opponentTag } = rows[0];
    const war = (
      await prisma.clanWarHistory.findMany({
        where: { warStartTime, warEndTime: { gte: input.from, lt: input.to } },
      })
    ).find(
      (candidate) =>
        normalizeClashTagWithHash(candidate.clanTag) === clanTag &&
        normalizeClashTagWithHash(candidate.opponentTag ?? "") === opponentTag,
    );
    if (!war?.warEndTime || war.syncNumber === null) continue;
    if (war.warStartTime.getTime() - PROMPT_LOOKBACK_MS < input.startsAt.getTime()) continue;
    const endedAt = war.warEndTime;
    const evidence = rows.find((row) => row.postedAt !== null && row.rosterComplete && row.postedAt < endedAt);
    if (!evidence) continue;
    // The war type says which list means "unswapped"; anything else is ambiguous.
    const unswapped =
      war.matchType === "FWA" ? evidence.warBaseTags : war.matchType === "BL" ? evidence.fwaBaseTags : [];
    const opposite = war.matchType === "FWA" ? evidence.fwaBaseTags : evidence.warBaseTags;
    if (unswapped.length === 0 || opposite.length > 0) continue;
    const recorded = new Set(rows.flatMap((row) => (row.messageId ? [row.messageId] : [])));
    if (!(await isFirstAnnouncementProven(evidence, endedAt, recorded))) continue;

    const named = rows.slice(0, rows.indexOf(evidence) + 1);
    const namedTags = new Set(named.flatMap((row) => [...row.warBaseTags, ...row.fwaBaseTags, ...row.baseErrorTags]));
    const namedIdentities = new Set(
      (
        await prisma.duskIdentityBinding.findMany({
          where: { discordUserId: { in: named.flatMap((row) => row.listedUserIds) } },
          select: { identityId: true },
        })
      ).map((binding) => binding.identityId),
    );
    const participants = new Set(
      (
        await prisma.clanWarParticipation.findMany({
          where: { guildId: input.guildId, warId: String(war.warId) },
          select: { playerTag: true },
        })
      ).map((row) => normalizeClashTagWithHash(row.playerTag)),
    );
    const roster = new Set(evidence.rosterTags);

    for (const tag of new Set([...evidence.rosterTags, ...namedTags])) {
      const owner = await resolveVerifiedOwner({ playerTag: tag, from: war.warStartTime, to: endedAt, ownershipMode });
      if (owner.status !== "KNOWN") continue;
      const eligible = roster.has(tag) && participants.has(tag) && !namedTags.has(tag);
      const blocked = namedTags.has(tag) || namedIdentities.has(owner.identityId);
      if (!eligible && !blocked) continue;
      const key = `${owner.identityId}|${war.syncNumber}`;
      const current = bySync.get(key);
      if (!current) {
        bySync.set(key, { identityId: owner.identityId, syncNumber: war.syncNumber, at: endedAt, activityStartAt: war.warStartTime, playerTags: [tag], blocked });
      } else {
        current.blocked ||= blocked;
        current.playerTags.push(tag);
        if (endedAt < current.at) current.at = endedAt;
        if (war.warStartTime < current.activityStartAt) current.activityStartAt = war.warStartTime;
      }
    }
  }
  return [...bySync.values()]
    .filter((value) => !value.blocked)
    .map(({ identityId, syncNumber, at, activityStartAt, playerTags }) => ({ identityId, syncNumber, at, activityStartAt, playerTags }));
}
