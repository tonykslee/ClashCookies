import { normalizeTag } from "../war-events/core";
import { parseFwaBaseSwapMetadata, TRACKED_MESSAGE_FEATURE_TYPE } from "../TrackedMessageService";

export type BaseSwapResponseEvidence =
  | { status: "NO_POST" }
  | { status: "NO_MISSING_RESPONSES" }
  | { status: "MISSING_RESPONSES"; discordUserIds: string[] }
  | { status: "WAITING" }
  | { status: "UNAVAILABLE"; reason: string };

export type BaseSwapRetrospectiveEvidence = {
  response: BaseSwapResponseEvidence;
  repeatPingUserIds: string[] | null;
};

type WarIdentity = { warId: number; clanTag: string; warStartTime: Date; opponentTag: string };
type TrackedRow = { id?: string; messageId: string; referenceId?: string | null; createdAt: Date; expiresAt?: Date | null; status?: string; metadata: unknown };

function identityMatches(metadata: ReturnType<typeof parseFwaBaseSwapMetadata>, war: WarIdentity): boolean {
  if (!metadata || !metadata.warStartTimeIso || !metadata.opponentTag) return false;
  const start = Date.parse(metadata.warStartTimeIso);
  return start === war.warStartTime.getTime() && normalizeTag(metadata.opponentTag) === normalizeTag(war.opponentTag);
}

function hasSameStartConflict(rows: TrackedRow[], war: WarIdentity): boolean {
  return rows.some((row) => {
    const raw = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? row.metadata as Record<string, unknown>
      : null;
    const start = Date.parse(String(raw?.warStartTimeIso ?? ""));
    if (start !== war.warStartTime.getTime()) return false;
    const opponent = normalizeTag(String(raw?.opponentTag ?? ""));
    return !opponent || opponent !== normalizeTag(war.opponentTag) || !parseFwaBaseSwapMetadata(row.metadata);
  });
}

function hasRecentUnboundPost(rows: TrackedRow[], war: WarIdentity): boolean {
  const windowStart = war.warStartTime.getTime() - 48 * 60 * 60_000;
  const windowEnd = war.warStartTime.getTime() + 48 * 60 * 60_000;
  return rows.some((row) => {
    const createdAt = row.createdAt?.getTime();
    if (!Number.isFinite(createdAt) || createdAt < windowStart || createdAt > windowEnd) return false;
    const metadata = parseFwaBaseSwapMetadata(row.metadata);
    // A trustworthy post for a different war is irrelevant. Only missing or
    // malformed war provenance in this time window makes attribution unclear.
    return !metadata?.warStartTimeIso || !metadata.opponentTag;
  });
}

function postGroupKey(row: TrackedRow): string {
  return String(row.referenceId ?? "").trim() || row.messageId;
}

function immediatePriorWar(histories: any[], currentStart: Date): any | null {
  const prior = histories.filter((row) => row?.warStartTime instanceof Date && row.warStartTime < currentStart);
  if (prior.length === 0) return null;
  const latestStart = Math.max(...prior.map((row) => row.warStartTime.getTime()));
  const latest = prior.filter((row) => row.warStartTime.getTime() === latestStart);
  return latest.length === 1 ? latest[0] : null;
}

function matchingPostRows(rows: TrackedRow[], war: WarIdentity): TrackedRow[] {
  const matching = rows.filter((row) => {
    const metadata = parseFwaBaseSwapMetadata(row.metadata);
    return identityMatches(metadata, war);
  });
  return matching;
}

function recipientsForPost(rows: TrackedRow[]): { recipients: Map<string, boolean>; invalid: boolean } {
  const recipients = new Map<string, boolean>();
  let invalid = false;
  for (const row of rows) {
    const metadata = parseFwaBaseSwapMetadata(row.metadata);
    if (!metadata) { invalid = true; continue; }
    for (const entry of metadata.entries) {
      if (!entry.discordUserId) continue;
      const prior = recipients.get(entry.discordUserId);
      if (prior !== undefined && prior !== entry.acknowledged) invalid = true;
      recipients.set(entry.discordUserId, prior === true || entry.acknowledged);
    }
  }
  return { recipients, invalid };
}

/** DB-first base-swap response evidence. All queries are constrained to one guild and clan. */
export class BaseSwapAccountabilityService {
  constructor(private readonly db: any) {}

  private async loadWar(warId: number): Promise<any | null> {
    return this.db.clanWarHistory.findUnique({
      where: { warId },
      select: { warId: true, clanTag: true, warStartTime: true, warEndTime: true, opponentTag: true, matchType: true },
    });
  }

  private async loadImmediatePriorWar(clanTag: string, currentStart: Date): Promise<any | null> {
    const normalizedClanTag = normalizeTag(clanTag);
    const bareClanTag = normalizedClanTag.replace(/^#/, "");
    const latest = await this.db.clanWarHistory.findMany({
      where: {
        OR: [{ clanTag: normalizedClanTag }, { clanTag: bareClanTag }],
        warStartTime: { lt: currentStart },
      },
      orderBy: [{ warStartTime: "desc" }, { warId: "desc" }],
      take: 2,
      select: { warId: true, clanTag: true, warStartTime: true, warEndTime: true, opponentTag: true, matchType: true },
    });
    return immediatePriorWar(latest, currentStart);
  }

  private async loadTrackedRows(guildId: string, clanTag: string, wars: WarIdentity[]): Promise<TrackedRow[]> {
    return this.db.trackedMessage.findMany({
      where: {
        guildId, clanTag, featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP,
        OR: wars.map((war) => ({ createdAt: {
          gte: new Date(war.warStartTime.getTime() - 48 * 60 * 60_000),
          lte: new Date(war.warStartTime.getTime() + 48 * 60 * 60_000),
        } })),
      },
      orderBy: [{ createdAt: "desc" }],
      take: 501,
      select: { id: true, messageId: true, referenceId: true, createdAt: true, expiresAt: true, status: true, metadata: true },
    });
  }

  async findRepeatPingUserIds(input: {
    guildId: string; clanTag: string; currentWarId: string | number | null; currentWarStartTime: Date | null; currentOpponentTag: string | null; currentRecipientIds: string[];
  }): Promise<{ userIds: string[]; evidence: "available" | "unavailable" }> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.clanTag);
    const currentWarId = Number(input.currentWarId);
    if (!guildId || !clanTag || !Number.isInteger(currentWarId) || currentWarId < 1 || !(input.currentWarStartTime instanceof Date) || !input.currentOpponentTag) {
      return { userIds: [], evidence: "unavailable" };
    }
    const clanTagBare = clanTag.replace(/^#/, "");
    if (typeof this.db.currentWar?.findFirst !== "function" || typeof this.db.clanWarHistory?.findMany !== "function" ||
      typeof this.db.trackedMessage?.findMany !== "function") {
      return { userIds: [], evidence: "unavailable" };
    }
    const current = await this.db.currentWar.findFirst({
      where: {
        guildId,
        warId: currentWarId,
        startTime: input.currentWarStartTime,
        opponentTag: { equals: input.currentOpponentTag, mode: "insensitive" },
        OR: [{ clanTag: clanTagBare }, { clanTag: `#${clanTagBare}` }],
      },
      select: { guildId: true, clanTag: true, warId: true, startTime: true, opponentTag: true },
    });
    if (!current || current.guildId !== guildId || normalizeTag(current.clanTag) !== clanTag ||
      Number(current.warId) !== currentWarId || !(current.startTime instanceof Date) ||
      current.startTime.getTime() !== input.currentWarStartTime.getTime() ||
      normalizeTag(current.opponentTag) !== normalizeTag(input.currentOpponentTag)) return { userIds: [], evidence: "unavailable" };
    const prior = await this.loadImmediatePriorWar(input.clanTag, input.currentWarStartTime);
    if (!prior || !(prior.warStartTime instanceof Date) || !normalizeTag(prior.opponentTag)) return { userIds: [], evidence: "unavailable" };
    const rows = await this.loadTrackedRows(guildId, input.clanTag, [{ warId: 0, clanTag, warStartTime: prior.warStartTime, opponentTag: prior.opponentTag }]);
    if (rows.length > 500) return { userIds: [], evidence: "unavailable" };
    const priorWar: WarIdentity = {
      warId: Number(prior.warId), clanTag, warStartTime: prior.warStartTime, opponentTag: normalizeTag(prior.opponentTag),
    };
    if (hasSameStartConflict(rows, priorWar) || hasRecentUnboundPost(rows, priorWar)) return { userIds: [], evidence: "unavailable" };
    const postRows = matchingPostRows(rows, priorWar);
    if (!postRows.length) return { userIds: [], evidence: "available" };
    if (postRows.some((row) => !parseFwaBaseSwapMetadata(row.metadata))) return { userIds: [], evidence: "unavailable" };
    const previousIds = new Set(postRows.flatMap((row) => parseFwaBaseSwapMetadata(row.metadata)?.entries
      .map((entry) => entry.discordUserId).filter((id): id is string => Boolean(id)) ?? []));
    return { userIds: [...new Set(input.currentRecipientIds)].filter((id) => previousIds.has(id)).sort(), evidence: "available" };
  }

  async getCurrentWarResponseEvidence(input: { guildId: string; war: WarIdentity }): Promise<BaseSwapResponseEvidence> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.war.clanTag);
    if (!guildId || !clanTag || !input.war.warStartTime || !normalizeTag(input.war.opponentTag)) {
      return { status: "UNAVAILABLE", reason: "war identity unavailable" };
    }
    if (typeof this.db.clanWarHistory?.findUnique !== "function" || typeof this.db.trackedMessage?.findMany !== "function") {
      return { status: "UNAVAILABLE", reason: "base-swap evidence store unavailable" };
    }
    const currentRow = await this.loadWar(input.war.warId);
    const current = currentRow && Number(currentRow.warId) === input.war.warId && normalizeTag(currentRow.clanTag) === clanTag &&
      currentRow.warStartTime instanceof Date && currentRow.warStartTime.getTime() === input.war.warStartTime.getTime() &&
      normalizeTag(currentRow.opponentTag) === normalizeTag(input.war.opponentTag) ? [currentRow] : [];
    if (current.length !== 1 || !["BL", "FWA", "MM"].includes(String(current[0].matchType ?? "").toUpperCase())) {
      return { status: "UNAVAILABLE", reason: "war or match type identity is incomplete" };
    }
    const rows = await this.loadTrackedRows(guildId, input.war.clanTag, [input.war]);
    if (rows.length > 500) return { status: "UNAVAILABLE", reason: "tracked base-swap history exceeded the read bound" };
    if (hasSameStartConflict(rows, input.war) || hasRecentUnboundPost(rows, input.war)) {
      return { status: "UNAVAILABLE", reason: "tracked post has incomplete or conflicting war provenance" };
    }
    const postRows = matchingPostRows(rows, input.war);
    if (!postRows.length) return { status: "NO_POST" };
    const groups = new Map<string, TrackedRow[]>();
    for (const row of postRows) groups.set(postGroupKey(row), [...(groups.get(postGroupKey(row)) ?? []), row]);
    const groupEvidence = [...groups.values()].map(recipientsForPost);
    const recipients = { recipients: new Map<string, boolean>(), invalid: groupEvidence.some((evidence) => evidence.invalid) };
    for (const evidence of groupEvidence) for (const [id, acknowledged] of evidence.recipients) {
      const prior = recipients.recipients.get(id);
      if (prior !== undefined && prior !== acknowledged) recipients.invalid = true;
      recipients.recipients.set(id, prior === undefined ? acknowledged : prior && acknowledged);
    }
    if (recipients.invalid) return { status: "UNAVAILABLE", reason: "conflicting tracked acknowledgment evidence" };
    const missing = [...recipients.recipients].filter(([, acknowledged]) => !acknowledged).map(([id]) => id).sort();
    if (missing.length) {
      if (postRows.some((row) => row.status === "DELETED" || row.status === "REPLACED")) {
        return { status: "UNAVAILABLE", reason: "tracked post was deleted or replaced before response evidence settled" };
      }
      if (postRows.some((row) => row.status === "ACTIVE")) {
        if (postRows.some((row) => row.status === "ACTIVE" && !(row.expiresAt instanceof Date))) {
          return { status: "UNAVAILABLE", reason: "active post has no response cutoff" };
        }
        // Let the tracked-message expiry transition settle before drawing a nonresponse conclusion.
        return { status: "WAITING" };
      }
    }
    return missing.length ? { status: "MISSING_RESPONSES", discordUserIds: missing } : { status: "NO_MISSING_RESPONSES" };
  }

  async getRetrospectiveEvidence(input: { guildId: string; war: WarIdentity }): Promise<BaseSwapRetrospectiveEvidence> {
    const response = await this.getCurrentWarResponseEvidence(input);
    if (response.status === "NO_POST") return { response, repeatPingUserIds: [] };
    if (["UNAVAILABLE", "WAITING"].includes(response.status)) return { response, repeatPingUserIds: null };
    const clanTag = normalizeTag(input.war.clanTag);
    const previous = await this.loadImmediatePriorWar(input.war.clanTag, input.war.warStartTime);
    if (!previous || !(previous.warStartTime instanceof Date) || !normalizeTag(previous.opponentTag)) {
      return { response, repeatPingUserIds: null };
    }
    const priorWar = {
      warId: Number(previous.warId), clanTag, warStartTime: previous.warStartTime, opponentTag: normalizeTag(previous.opponentTag),
    };
    const rows = await this.loadTrackedRows(input.guildId, input.war.clanTag, [input.war, priorWar]);
    if (rows.length > 500) return { response: { status: "UNAVAILABLE", reason: "tracked base-swap history exceeded the read bound" }, repeatPingUserIds: null };
    if (hasSameStartConflict(rows, priorWar) || hasRecentUnboundPost(rows, priorWar)) {
      return { response: { status: "UNAVAILABLE", reason: "tracked post has incomplete or conflicting prior-war provenance" }, repeatPingUserIds: null };
    }
    const currentPostRows = matchingPostRows(rows, input.war);
    if (!currentPostRows.length) return { response, repeatPingUserIds: null };
    const current = currentPostRows.flatMap((row) => parseFwaBaseSwapMetadata(row.metadata)?.entries
      .map((entry) => entry.discordUserId).filter((id): id is string => Boolean(id)) ?? []);
    const priorPostRows = matchingPostRows(rows, {
      warId: Number(previous.warId), clanTag, warStartTime: previous.warStartTime, opponentTag: normalizeTag(previous.opponentTag),
    });
    if (!priorPostRows.length) {
      return { response, repeatPingUserIds: hasSameStartConflict(rows, priorWar) || hasRecentUnboundPost(rows, priorWar) ? null : [] };
    }
    if (currentPostRows.some((row) => !parseFwaBaseSwapMetadata(row.metadata)) || priorPostRows.some((row) => !parseFwaBaseSwapMetadata(row.metadata))) {
      return { response: { status: "UNAVAILABLE", reason: "conflicting tracked acknowledgment evidence" }, repeatPingUserIds: null };
    }
    const priorIds = new Set(priorPostRows.flatMap((row) => parseFwaBaseSwapMetadata(row.metadata)?.entries
      .map((entry) => entry.discordUserId).filter((id): id is string => Boolean(id)) ?? []));
    return { response, repeatPingUserIds: [...new Set(current)].filter((id) => priorIds.has(id)).sort() };
  }
}
