import { BanRecord, BanTargetKind, type Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import {
  normalizeClanTag,
  normalizeDiscordUserId,
  normalizePersistedDiscordUsername,
  normalizePersistedPlayerName,
  normalizePlayerTag,
} from "./PlayerLinkService";
import {
  activeTargetBanWhere,
  PrismaBanEvidenceReader,
  type BanEvidenceReader,
  type BanTarget,
} from "./BanEvidenceReader";
import { type BanDisplayRecord } from "./BanDisplayService";

export type BanMutationOutcome = "created" | "updated" | "invalid_target" | "invalid_clan";
export type BanRemovalOutcome = "removed" | "not_found" | "invalid_target";

export type BanMutationResult = {
  outcome: BanMutationOutcome;
  record: BanDisplayRecord | null;
};

export type BanRemovalResult = {
  outcome: BanRemovalOutcome;
  record: BanDisplayRecord | null;
};

export type BanListRecord = BanRecord & {
  linkedPlayerTags: string[];
  targetPlayerName: string | null;
};

type BanTimestampInput = {
  guildId: string;
  reason?: string | null;
  bannedByDiscordUserId: string;
  expiresAt?: Date | null;
  now?: Date;
  clanTag?: string | null;
  clanName?: string | null;
  targetDiscordUsername?: string | null;
  targetDiscordDisplayName?: string | null;
};

function normalizeBanText(input: unknown): string | null {
  const normalized = String(input ?? "").replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeBanReason(input: unknown): string | null {
  return normalizeBanText(input);
}

function isActiveBanRecord(record: Pick<BanRecord, "removedAt" | "expiresAt">, now: Date): boolean {
  if (record.removedAt !== null) return false;
  if (record.expiresAt === null) return true;
  return record.expiresAt.getTime() > now.getTime();
}

async function resolveBanClanContext(reader: BanEvidenceReader, input: {
  clanTag?: string | null;
  clanName?: string | null;
}): Promise<{ clanTag: string; clanName: string | null } | null | "invalid_clan"> {
  const rawClanTag = normalizeBanText(input.clanTag);
  if (!rawClanTag) return null;

  const clanTag = normalizeClanTag(rawClanTag);
  if (!clanTag) return "invalid_clan";

  const trackedClan = await reader.findTrackedClan(clanTag);
  if (!trackedClan) {
    return "invalid_clan";
  }

  return {
    clanTag: normalizeClanTag(trackedClan.tag) || clanTag,
    clanName: normalizeBanText(trackedClan.name) ?? normalizeBanText(input.clanName),
  };
}

async function loadBanDisplayData(reader: BanEvidenceReader, input: {
  playerTags?: string[];
  discordUserIds?: string[];
}): Promise<{
  targetPlayerNameByTag: Map<string, string | null>;
  linkedPlayerTagsByUserId: Map<string, string[]>;
}> {
  const playerTags = [...new Set((input.playerTags ?? []).map((tag) => normalizePlayerTag(tag)).filter(Boolean))];
  const discordUserIds = [...new Set((input.discordUserIds ?? []).map((userId) => normalizeDiscordUserId(userId)).filter((value): value is string => value !== null))];

  if (playerTags.length === 0 && discordUserIds.length === 0) {
    return {
      targetPlayerNameByTag: new Map(),
      linkedPlayerTagsByUserId: new Map(),
    };
  }

  const [playerCurrentRows, playerLinkRows] = await Promise.all([
    playerTags.length > 0 ? reader.listPlayerCurrentNames(playerTags) : Promise.resolve([]),
    reader.listPlayerLinks({ playerTags, discordUserIds }),
  ]);

  const currentNameByTag = new Map<string, string | null>();
  for (const row of playerCurrentRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (!playerTag) continue;
    currentNameByTag.set(playerTag, normalizePersistedPlayerName(row.playerName));
  }

  const fallbackNameByTag = new Map<string, string | null>();
  const linkedPlayerTagsByUserId = new Map<string, string[]>();
  for (const row of playerLinkRows) {
    const playerTag = normalizePlayerTag(row.playerTag);
    if (playerTag && playerTags.includes(playerTag) && !fallbackNameByTag.has(playerTag)) {
      fallbackNameByTag.set(playerTag, normalizePersistedPlayerName(row.playerName));
    }

    const discordUserId = normalizeDiscordUserId(row.discordUserId);
    if (!discordUserId || !discordUserIds.includes(discordUserId) || !playerTag) continue;
    const tags = linkedPlayerTagsByUserId.get(discordUserId) ?? [];
    tags.push(playerTag);
    linkedPlayerTagsByUserId.set(discordUserId, tags);
  }

  const targetPlayerNameByTag = new Map<string, string | null>();
  for (const playerTag of playerTags) {
    targetPlayerNameByTag.set(playerTag, currentNameByTag.get(playerTag) ?? fallbackNameByTag.get(playerTag) ?? null);
  }

  return {
    targetPlayerNameByTag,
    linkedPlayerTagsByUserId,
  };
}

async function enrichBanRecordForDisplay(reader: BanEvidenceReader, record: BanRecord): Promise<BanDisplayRecord> {
  if (record.targetKind !== BanTargetKind.PLAYER) {
    return {
      ...record,
      linkedPlayerTags: [],
      targetPlayerName: null,
    };
  }

  const playerTag = normalizePlayerTag(record.playerTag ?? "");
  if (!playerTag) {
    return {
      ...record,
      linkedPlayerTags: [],
      targetPlayerName: null,
    };
  }

  const { targetPlayerNameByTag } = await loadBanDisplayData(reader, {
    playerTags: [playerTag],
  });

  return {
    ...record,
    linkedPlayerTags: [],
    targetPlayerName: targetPlayerNameByTag.get(playerTag) ?? null,
  };
}

/**
 * Purpose: run one find-then-write on a target's bans at a time, across processes. No constraint can hold
 * "one active ban" because expiry depends on the clock, so the advisory lock is the guard.
 */
function withBanTargetLock<T>(
  guildId: string,
  target: BanTarget,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const subject = target.targetKind === BanTargetKind.PLAYER ? target.playerTag : target.discordUserId;
  const scope = `ban:${guildId}:${target.targetKind}:${subject}`;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`;
    return work(tx);
  });
}

async function upsertActiveBanRecord(reader: BanEvidenceReader, input: {
  guildId: string;
  targetKind: BanTargetKind;
  playerTag?: string | null;
  discordUserId?: string | null;
  reason?: string | null;
  bannedByDiscordUserId: string;
  expiresAt?: Date | null;
  now?: Date;
  clanTag?: string | null;
  clanName?: string | null;
  targetDiscordUsername?: string | null;
  targetDiscordDisplayName?: string | null;
}): Promise<BanMutationResult> {
  const now = input.now ?? new Date();
  const reason = normalizeBanReason(input.reason);
  const expiresAt = input.expiresAt ?? null;
  const clanContext = await resolveBanClanContext(reader, {
    clanTag: input.clanTag ?? null,
    clanName: input.clanName ?? null,
  });
  if (clanContext === "invalid_clan") {
    return { outcome: "invalid_clan", record: null };
  }

  const details = {
    reason,
    expiresAt,
    targetDiscordUsername:
      input.targetKind === BanTargetKind.USER
        ? normalizePersistedDiscordUsername(input.targetDiscordUsername)
        : null,
    targetDiscordDisplayName:
      input.targetKind === BanTargetKind.USER
        ? normalizePersistedDiscordUsername(input.targetDiscordDisplayName)
        : null,
    clanTag: clanContext?.clanTag ?? null,
    clanName: clanContext?.clanName ?? null,
    bannedByDiscordUserId: input.bannedByDiscordUserId,
  };

  const { outcome, saved } = await withBanTargetLock(input.guildId, input, async (tx) => {
    const existing = await reader.findActiveBan(input.guildId, input, now, tx);
    if (existing) {
      const updated = await tx.banRecord.update({
        where: { id: existing.id },
        data: { ...details, removedAt: null, removedByDiscordUserId: null, removeReason: null },
      });
      return { outcome: "updated" as const, saved: updated };
    }

    const created = await tx.banRecord.create({
      data: {
        guildId: input.guildId,
        targetKind: input.targetKind,
        playerTag: input.playerTag ?? null,
        discordUserId: input.discordUserId ?? null,
        ...details,
      },
    });
    return { outcome: "created" as const, saved: created };
  });

  return { outcome, record: await enrichBanRecordForDisplay(reader, saved) };
}

async function removeActiveBanRecord(reader: BanEvidenceReader, input: {
  guildId: string;
  targetKind: BanTargetKind;
  playerTag?: string | null;
  discordUserId?: string | null;
  removedByDiscordUserId: string;
  now?: Date;
}): Promise<BanRemovalResult> {
  const now = input.now ?? new Date();
  const removed = await withBanTargetLock(input.guildId, input, async (tx) => {
    const existing = await reader.findActiveBan(input.guildId, input, now, tx);
    if (!existing) return null;

    const data = { removedAt: now, removedByDiscordUserId: input.removedByDiscordUserId, removeReason: null };
    const updated = await tx.banRecord.update({ where: { id: existing.id }, data });
    // Duplicates left by earlier concurrent adds would otherwise keep the target banned.
    await tx.banRecord.updateMany({ where: activeTargetBanWhere(input.guildId, input, now), data });
    return updated;
  });
  if (!removed) {
    return { outcome: "not_found", record: null };
  }
  return {
    outcome: "removed",
    record: await enrichBanRecordForDisplay(reader, removed),
  };
}

export class BanService {
  constructor(private readonly reader: BanEvidenceReader = new PrismaBanEvidenceReader()) {}

  async addPlayerBan(input: BanTimestampInput & { playerTag: string }): Promise<BanMutationResult> {
    const playerTag = normalizePlayerTag(input.playerTag);
    if (!playerTag) {
      return { outcome: "invalid_target", record: null };
    }

    return upsertActiveBanRecord(this.reader, {
      guildId: input.guildId,
      targetKind: BanTargetKind.PLAYER,
      playerTag,
      reason: input.reason,
      bannedByDiscordUserId: input.bannedByDiscordUserId,
      expiresAt: input.expiresAt ?? null,
      now: input.now,
      clanTag: input.clanTag ?? null,
      clanName: input.clanName ?? null,
      targetDiscordUsername: null,
      targetDiscordDisplayName: null,
    });
  }

  async findActiveBanForPlayer(input: {
    guildId: string;
    playerTag: string;
    now?: Date;
  }): Promise<BanRecord | null> {
    const playerTag = normalizePlayerTag(input.playerTag);
    if (!playerTag) return null;

    const now = input.now ?? new Date();
    const directBan = await this.reader.findActiveBan(input.guildId, { targetKind: BanTargetKind.PLAYER, playerTag }, now);
    if (directBan) return directBan;

    const linked = await this.reader.findPlayerLinkOwner(playerTag);
    const discordUserId = normalizeDiscordUserId(linked?.discordUserId);
    if (!discordUserId) return null;

    return this.reader.findActiveBan(input.guildId, { targetKind: BanTargetKind.USER, discordUserId }, now);
  }

  async addUserBan(input: BanTimestampInput & { discordUserId: string }): Promise<BanMutationResult> {
    const discordUserId = normalizeDiscordUserId(input.discordUserId);
    if (!discordUserId) {
      return { outcome: "invalid_target", record: null };
    }

    return upsertActiveBanRecord(this.reader, {
      guildId: input.guildId,
      targetKind: BanTargetKind.USER,
      discordUserId,
      reason: input.reason,
      bannedByDiscordUserId: input.bannedByDiscordUserId,
      expiresAt: input.expiresAt ?? null,
      now: input.now,
      clanTag: input.clanTag ?? null,
      clanName: input.clanName ?? null,
      targetDiscordUsername: input.targetDiscordUsername ?? null,
      targetDiscordDisplayName: input.targetDiscordDisplayName ?? null,
    });
  }

  async removePlayerBan(input: {
    guildId: string;
    playerTag: string;
    removedByDiscordUserId: string;
    now?: Date;
  }): Promise<BanRemovalResult> {
    const playerTag = normalizePlayerTag(input.playerTag);
    if (!playerTag) {
      return { outcome: "invalid_target", record: null };
    }

    return removeActiveBanRecord(this.reader, {
      guildId: input.guildId,
      targetKind: BanTargetKind.PLAYER,
      playerTag,
      removedByDiscordUserId: input.removedByDiscordUserId,
      now: input.now,
    });
  }

  async removeUserBan(input: {
    guildId: string;
    discordUserId: string;
    removedByDiscordUserId: string;
    now?: Date;
  }): Promise<BanRemovalResult> {
    const discordUserId = normalizeDiscordUserId(input.discordUserId);
    if (!discordUserId) {
      return { outcome: "invalid_target", record: null };
    }

    return removeActiveBanRecord(this.reader, {
      guildId: input.guildId,
      targetKind: BanTargetKind.USER,
      discordUserId,
      removedByDiscordUserId: input.removedByDiscordUserId,
      now: input.now,
    });
  }

  async listActiveBans(input: { guildId: string; now?: Date }): Promise<BanListRecord[]> {
    const now = input.now ?? new Date();
    const rows = await this.reader.listActiveBans(input.guildId, now);

    const playerTags = [
      ...new Set(
        rows
          .filter((row) => row.targetKind === BanTargetKind.PLAYER)
          .map((row) => normalizePlayerTag(row.playerTag ?? ""))
          .filter((value): value is string => value !== null),
      ),
    ];
    const discordUserIds = [
      ...new Set(
        rows
          .filter((row) => row.targetKind === BanTargetKind.USER)
          .map((row) => normalizeDiscordUserId(row.discordUserId))
          .filter((value): value is string => value !== null),
      ),
    ];

    const { targetPlayerNameByTag, linkedPlayerTagsByUserId } = await loadBanDisplayData(this.reader, {
      playerTags,
      discordUserIds,
    });

    return rows.map((row) => {
      const playerTag = normalizePlayerTag(row.playerTag ?? "");
      const discordUserId = normalizeDiscordUserId(row.discordUserId);
      return {
        ...row,
        linkedPlayerTags:
          row.targetKind === BanTargetKind.USER && discordUserId
            ? linkedPlayerTagsByUserId.get(discordUserId) ?? []
            : [],
        targetPlayerName:
          row.targetKind === BanTargetKind.PLAYER && playerTag
            ? targetPlayerNameByTag.get(playerTag) ?? null
            : null,
      };
    });
  }

  async isPlayerBanned(input: {
    guildId: string;
    playerTag: string;
    now?: Date;
  }): Promise<boolean> {
    return Boolean(await this.findActiveBanForPlayer(input));
  }
}
