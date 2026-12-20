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
    return !identityMatches(parseFwaBaseSwapMetadata(row.metadata), war);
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

function latestMatchingPost(rows: TrackedRow[], war: WarIdentity): { rows: TrackedRow[]; invalid: boolean } | null {
  const matching = rows.filter((row) => {
    const metadata = parseFwaBaseSwapMetadata(row.metadata);
    return identityMatches(metadata, war);
  });
  if (!matching.length) return null;
  matching.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.messageId.localeCompare(a.messageId));
  const key = postGroupKey(matching[0]);
  return { rows: matching.filter((row) => postGroupKey(row) === key), invalid: false };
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

  private async loadClanHistory(clanTag: string): Promise<any[]> {
    return this.db.clanWarHistory.findMany({
      where: { clanTag },
      orderBy: [{ warStartTime: "desc" }, { warId: "desc" }],
      take: 500,
      select: { warId: true, clanTag: true, warStartTime: true, warEndTime: true, opponentTag: true, matchType: true },
    });
  }

  private async loadTrackedRows(guildId: string, clanTag: string): Promise<TrackedRow[]> {
    return this.db.trackedMessage.findMany({
      where: { guildId, clanTag, featureType: TRACKED_MESSAGE_FEATURE_TYPE.FWA_BASE_SWAP },
      orderBy: [{ createdAt: "desc" }],
      take: 500,
      select: { id: true, messageId: true, referenceId: true, createdAt: true, expiresAt: true, status: true, metadata: true },
    });
  }

  async findRepeatPingUserIds(input: {
    guildId: string; clanTag: string; currentWarStartTime: Date | null; currentOpponentTag: string | null; currentRecipientIds: string[];
  }): Promise<{ userIds: string[]; evidence: "available" | "unavailable" }> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.clanTag);
    if (!guildId || !clanTag || !(input.currentWarStartTime instanceof Date) || !input.currentOpponentTag) return { userIds: [], evidence: "unavailable" };
    const histories = await this.loadClanHistory(input.clanTag);
    const prior = immediatePriorWar(histories, input.currentWarStartTime);
    if (!prior || !(prior.warStartTime instanceof Date) || !normalizeTag(prior.opponentTag)) return { userIds: [], evidence: "unavailable" };
    const rows = await this.loadTrackedRows(guildId, input.clanTag);
    if (rows.length >= 500) return { userIds: [], evidence: "unavailable" };
    const priorWar: WarIdentity = {
      warId: Number(prior.warId), clanTag, warStartTime: prior.warStartTime, opponentTag: normalizeTag(prior.opponentTag),
    };
    if (hasSameStartConflict(rows, priorWar) || hasRecentUnboundPost(rows, priorWar)) return { userIds: [], evidence: "unavailable" };
    const post = latestMatchingPost(rows, {
      ...priorWar,
    });
    if (!post) return { userIds: [], evidence: "available" };
    const previous = recipientsForPost(post.rows);
    if (previous.invalid) return { userIds: [], evidence: "unavailable" };
    const previousIds = new Set(previous.recipients.keys());
    return { userIds: [...new Set(input.currentRecipientIds)].filter((id) => previousIds.has(id)).sort(), evidence: "available" };
  }

  async getCurrentWarResponseEvidence(input: { guildId: string; war: WarIdentity }): Promise<BaseSwapResponseEvidence> {
    const guildId = String(input.guildId ?? "").trim();
    const clanTag = normalizeTag(input.war.clanTag);
    if (!guildId || !clanTag || !input.war.warStartTime || !normalizeTag(input.war.opponentTag)) {
      return { status: "UNAVAILABLE", reason: "war identity unavailable" };
    }
    if (typeof this.db.clanWarHistory?.findMany !== "function" || typeof this.db.trackedMessage?.findMany !== "function") {
      return { status: "UNAVAILABLE", reason: "base-swap evidence store unavailable" };
    }
    const histories = await this.loadClanHistory(input.war.clanTag);
    const current = histories.filter((row) => Number(row?.warId) === input.war.warId &&
      row?.warStartTime instanceof Date && row.warStartTime.getTime() === input.war.warStartTime.getTime() &&
      normalizeTag(row?.opponentTag) === normalizeTag(input.war.opponentTag));
    if (current.length !== 1 || !["BL", "FWA", "MM"].includes(String(current[0].matchType ?? "").toUpperCase())) {
      return { status: "UNAVAILABLE", reason: "war or match type identity is incomplete" };
    }
    const rows = await this.loadTrackedRows(guildId, input.war.clanTag);
    if (rows.length >= 500) return { status: "UNAVAILABLE", reason: "tracked base-swap history exceeded the read bound" };
    const post = latestMatchingPost(rows, input.war);
    if (!post) return hasSameStartConflict(rows, input.war) || hasRecentUnboundPost(rows, input.war)
      ? { status: "UNAVAILABLE", reason: "tracked post has a conflicting war opponent" }
      : { status: "NO_POST" };
    const recipients = recipientsForPost(post.rows);
    if (recipients.invalid) return { status: "UNAVAILABLE", reason: "conflicting tracked acknowledgment evidence" };
    const missing = [...recipients.recipients].filter(([, acknowledged]) => !acknowledged).map(([id]) => id).sort();
    if (missing.length) {
      if (post.rows.some((row) => row.status === "DELETED" || row.status === "REPLACED")) {
        return { status: "UNAVAILABLE", reason: "tracked post was deleted or replaced before response evidence settled" };
      }
      if (post.rows.some((row) => row.status === "ACTIVE")) {
        if (post.rows.some((row) => row.status === "ACTIVE" && !(row.expiresAt instanceof Date))) {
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
    const histories = await this.loadClanHistory(input.war.clanTag);
    const previous = immediatePriorWar(histories, input.war.warStartTime);
    if (!previous || !(previous.warStartTime instanceof Date) || !normalizeTag(previous.opponentTag)) {
      return { response, repeatPingUserIds: null };
    }
    const rows = await this.loadTrackedRows(input.guildId, input.war.clanTag);
    if (rows.length >= 500) return { response: { status: "UNAVAILABLE", reason: "tracked base-swap history exceeded the read bound" }, repeatPingUserIds: null };
    const currentPost = latestMatchingPost(rows, input.war);
    if (!currentPost) return { response, repeatPingUserIds: null };
    const current = recipientsForPost(currentPost.rows);
    const priorPost = latestMatchingPost(rows, {
      warId: Number(previous.warId), clanTag, warStartTime: previous.warStartTime, opponentTag: normalizeTag(previous.opponentTag),
    });
    if (!priorPost) {
      const priorWar = {
        warId: Number(previous.warId), clanTag, warStartTime: previous.warStartTime, opponentTag: normalizeTag(previous.opponentTag),
      };
      return { response, repeatPingUserIds: hasSameStartConflict(rows, priorWar) || hasRecentUnboundPost(rows, priorWar) ? null : [] };
    }
    const priorRecipients = recipientsForPost(priorPost.rows);
    if (current.invalid || priorRecipients.invalid) return { response: { status: "UNAVAILABLE", reason: "conflicting tracked acknowledgment evidence" }, repeatPingUserIds: null };
    const priorIds = new Set(priorRecipients.recipients.keys());
    return { response, repeatPingUserIds: [...current.recipients.keys()].filter((id) => priorIds.has(id)).sort() };
  }
}
