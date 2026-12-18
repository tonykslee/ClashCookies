import { prisma } from "../prisma";
import { normalizeClanTag } from "./PlayerLinkService";

export type ParsedBlacklistClanTagsInput = {
  validTags: string[];
  invalidTags: string[];
  duplicateTagsInRequest: string[];
};

export type BlacklistClanRow = {
  clanTag: string;
  clanName: string | null;
  sourceLabel: string;
  active: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type UpsertBlacklistClanTagsResult = {
  sourceLabel: string;
  active: boolean;
  added: string[];
  updated: string[];
  invalid: string[];
  duplicateInRequest: string[];
  totalRequested: number;
};

const DEFAULT_BLACKLIST_SOURCE_LABEL = "manual-import";

/** Purpose: normalize a free-form blacklist source label into a stable non-empty string. */
export function normalizeBlacklistSourceLabel(input: string | null | undefined): string {
  const normalized = String(input ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized || DEFAULT_BLACKLIST_SOURCE_LABEL;
}

/** Purpose: parse free-form clan tag input into normalized valid/invalid/duplicate buckets. */
export function parseBlacklistClanTagsInput(rawInput: string): ParsedBlacklistClanTagsInput {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) {
    return {
      validTags: [],
      invalidTags: [],
      duplicateTagsInRequest: [],
    };
  }

  const withoutBrackets =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  const parts = withoutBrackets
    .split(/[\s,;]+/g)
    .map((part) => part.trim().replace(/^['"`]+|['"`]+$/g, ""))
    .filter(Boolean);

  const seen = new Set<string>();
  const validTags: string[] = [];
  const invalidTags: string[] = [];
  const duplicateTagsInRequest: string[] = [];
  for (const part of parts) {
    const normalized = normalizeClanTag(part);
    if (!normalized) {
      invalidTags.push(part);
      continue;
    }
    if (seen.has(normalized)) {
      duplicateTagsInRequest.push(normalized);
      continue;
    }
    seen.add(normalized);
    validTags.push(normalized);
  }

  return {
    validTags,
    invalidTags,
    duplicateTagsInRequest: [...new Set(duplicateTagsInRequest)],
  };
}

export type RegisterConfirmedBlacklistOpponentResult =
  | { outcome: "added"; clanTag: string; sourceLabel: string }
  | { outcome: "exists"; clanTag: string }
  | { outcome: "not_confirmed"; clanTag: string }
  | { outcome: "invalid_tag" };

/** Purpose: build the audit label that ties a registry entry to the confirmed war that created it. */
export function buildConfirmedWarSourceLabel(warId: number): string {
  return `confirmed-war:${Math.trunc(warId)}`;
}

type ConfirmationFenceRow = {
  clanTag: string | null;
  guildId: string | null;
  warId: number | null;
  opponentTag: string | null;
  matchType: string | null;
  inferredMatchType: boolean | null;
};

export class BlacklistClanService {
  /**
   * Purpose: add a leader-confirmed blacklist opponent to the registry, add-only and atomically fenced.
   * In one short transaction the exact CurrentWar row is locked (`FOR UPDATE`, so a concurrent
   * correction either commits first and is seen, or waits until the insert commits), required to
   * still be a confirmed BL for this war, and only then inserted with skip-on-conflict. Existing
   * rows (active, deactivated, any source) are never touched. A nullable CurrentWar.warId is
   * accepted; a conflicting known warId is rejected.
   */
  async registerConfirmedBlacklistOpponent(input: {
    opponentTag: string;
    opponentName?: string | null;
    warId: number;
    warStartTime: Date;
    /** Exact CurrentWar identity to fence on; guildId is optional like the archive's own lookup. */
    fence: { clanTag: string; guildId?: string | null };
  }): Promise<RegisterConfirmedBlacklistOpponentResult> {
    const clanTag = normalizeClanTag(input.opponentTag);
    if (!clanTag) return { outcome: "invalid_tag" };
    const fenceClanTag = normalizeClanTag(input.fence.clanTag);
    if (!fenceClanTag) return { outcome: "not_confirmed", clanTag };
    const guildId = String(input.fence.guildId ?? "").trim() || null;
    const sourceLabel = buildConfirmedWarSourceLabel(input.warId);
    const clanName = String(input.opponentName ?? "").replace(/\s+/g, " ").trim() || null;
    const warId = Math.trunc(input.warId);

    return prisma.$transaction(async (tx) => {
      const candidates = guildId
        ? await tx.$queryRaw<ConfirmationFenceRow[]>`
            SELECT "clanTag", "guildId", "warId", "opponentTag", "matchType"::text AS "matchType", "inferredMatchType"
            FROM "CurrentWar"
            WHERE "clanTag" = ${fenceClanTag} AND "startTime" = (${input.warStartTime}::timestamptz AT TIME ZONE 'UTC') AND "guildId" = ${guildId}
            FOR UPDATE`
        : await tx.$queryRaw<ConfirmationFenceRow[]>`
            SELECT "clanTag", "guildId", "warId", "opponentTag", "matchType"::text AS "matchType", "inferredMatchType"
            FROM "CurrentWar"
            WHERE "clanTag" = ${fenceClanTag} AND "startTime" = (${input.warStartTime}::timestamptz AT TIME ZONE 'UTC')
            FOR UPDATE`;
      const exact = candidates.filter(
        (row) =>
          normalizeClanTag(row.opponentTag ?? "") === clanTag &&
          (row.warId === null || row.warId === undefined || Number(row.warId) === warId),
      );
      const confirmed =
        exact.length === 1 && exact[0]!.matchType === "BL" && exact[0]!.inferredMatchType === false;
      if (!confirmed) return { outcome: "not_confirmed" as const, clanTag };

      const result = await tx.blacklistClan.createMany({
        data: [
          {
            clanTag,
            clanName,
            sourceLabel,
            active: true,
            firstSeenAt: input.warStartTime,
            lastSeenAt: input.warStartTime,
          },
        ],
        skipDuplicates: true,
      });
      return result.count > 0
        ? { outcome: "added" as const, clanTag, sourceLabel }
        : { outcome: "exists" as const, clanTag };
    });
  }

  async listBlacklistClans(input?: { active?: boolean }): Promise<BlacklistClanRow[]> {
    return prisma.blacklistClan.findMany({
      where: typeof input?.active === "boolean" ? { active: input.active } : undefined,
      orderBy: [{ active: "desc" }, { lastSeenAt: "desc" }, { clanTag: "asc" }],
      select: {
        clanTag: true,
        clanName: true,
        sourceLabel: true,
        active: true,
        firstSeenAt: true,
        lastSeenAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  /** Purpose: resolve active blacklist membership for normalized clan tags in one bounded query. */
  async findActiveBlacklistClanTags(
    tags: Iterable<string>,
  ): Promise<Set<string>> {
    const normalizedTags = [
      ...new Set(
        [...tags]
          .map((tag) => normalizeClanTag(tag))
          .filter((tag): tag is string => Boolean(tag)),
      ),
    ];
    if (normalizedTags.length === 0) return new Set<string>();

    const rows = await prisma.blacklistClan.findMany({
      where: {
        active: true,
        clanTag: { in: normalizedTags },
      },
      select: { clanTag: true },
    });
    const activeTags = new Set<string>();
    for (const row of rows) {
      const normalized = normalizeClanTag(row.clanTag);
      if (normalized) activeTags.add(normalized);
    }
    return activeTags;
  }

  async upsertBlacklistClanTags(input: {
    rawTags: string;
    sourceLabel?: string | null;
    active?: boolean | null;
    clanNameByTag?: Map<string, string | null>;
    now?: Date;
  }): Promise<UpsertBlacklistClanTagsResult> {
    const parsed = parseBlacklistClanTagsInput(input.rawTags);
    const now = input.now ?? new Date();
    const sourceLabel = normalizeBlacklistSourceLabel(input.sourceLabel);
    const active = input.active ?? true;
    const requestedCount =
      parsed.validTags.length + parsed.invalidTags.length + parsed.duplicateTagsInRequest.length;

    if (parsed.validTags.length <= 0) {
      return {
        sourceLabel,
        active,
        added: [],
        updated: [],
        invalid: parsed.invalidTags,
        duplicateInRequest: parsed.duplicateTagsInRequest,
        totalRequested: requestedCount,
      };
    }

    const existingRows = await prisma.blacklistClan.findMany({
      where: {
        clanTag: { in: parsed.validTags },
      },
      select: { clanTag: true },
    });
    const existingSet = new Set(
      existingRows.map((row) => normalizeClanTag(row.clanTag)).filter(Boolean),
    );

    for (const clanTag of parsed.validTags) {
      const clanName =
        input.clanNameByTag?.has(clanTag) === true
          ? input.clanNameByTag?.get(clanTag) ?? null
          : undefined;
      await prisma.blacklistClan.upsert({
        where: { clanTag },
        update: {
          ...(clanName !== undefined ? { clanName } : {}),
          sourceLabel,
          active,
          lastSeenAt: now,
        },
        create: {
          clanTag,
          clanName: clanName ?? null,
          sourceLabel,
          active,
          firstSeenAt: now,
          lastSeenAt: now,
        },
      });
    }

    const finalRows = await prisma.blacklistClan.findMany({
      where: {
        clanTag: { in: parsed.validTags },
      },
      select: { clanTag: true },
    });
    const finalSet = new Set(
      finalRows.map((row) => normalizeClanTag(row.clanTag)).filter(Boolean),
    );

    const added: string[] = [];
    const updated: string[] = [];
    for (const clanTag of parsed.validTags) {
      if (!finalSet.has(clanTag)) continue;
      if (existingSet.has(clanTag)) {
        updated.push(clanTag);
      } else {
        added.push(clanTag);
      }
    }

    return {
      sourceLabel,
      active,
      added,
      updated,
      invalid: parsed.invalidTags,
      duplicateInRequest: parsed.duplicateTagsInRequest,
      totalRequested: requestedCount,
    };
  }
}

export const blacklistClanService = new BlacklistClanService();
