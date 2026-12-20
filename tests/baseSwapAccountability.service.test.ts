import { describe, expect, it } from "vitest";
import { BaseSwapAccountabilityService } from "../src/services/fwa/baseSwapAccountabilityService";

const guildId = "guild-a";
const clanTag = "#2PQ";
const priorStart = new Date("2026-01-01T00:00:00.000Z");
const currentStart = new Date("2026-01-10T00:00:00.000Z");
const opponentTag = "#9XY";

function history(warId: number, start: Date, matchType: string) {
  return { warId, clanTag, warStartTime: start, warEndTime: new Date(start.getTime() + 24 * 60 * 60_000), opponentTag, matchType };
}

function tracked(input: { messageId: string; start: Date; userId?: string | null; acknowledged?: boolean; status?: string; expiresAt?: Date; referenceId?: string | null }) {
  return {
    id: input.messageId,
    messageId: input.messageId,
    referenceId: input.referenceId ?? null,
    createdAt: new Date(input.start.getTime() - 60_000),
    expiresAt: input.expiresAt ?? new Date(input.start.getTime() + 2 * 24 * 60 * 60_000),
    status: input.status ?? "EXPIRED",
    metadata: {
      clanKind: "FWA", clanName: "Clan", createdByUserId: "rep", createdAtIso: new Date(input.start.getTime() - 60_000).toISOString(),
      warId: `game-${input.start.toISOString()}`, warStartTimeIso: input.start.toISOString(), opponentTag,
      entries: [{ position: 1, playerTag: "#P0", playerName: "Player", discordUserId: input.userId ?? null, townhallLevel: 16, section: "war_bases", acknowledged: input.acknowledged ?? false }],
    },
  };
}

function fixture(
  rows: any[],
  matchType = "FWA",
  histories = [history(1, priorStart, "BL"), history(2, currentStart, matchType)],
  onTrackedQuery?: (args: any) => void,
  activeWar?: any,
) {
  const defaultActiveWar = [...histories].sort((a, b) => b.warStartTime.getTime() - a.warStartTime.getTime())[0];
  const live = activeWar ?? (defaultActiveWar ? {
    guildId, clanTag: defaultActiveWar.clanTag, warId: defaultActiveWar.warId,
    startTime: defaultActiveWar.warStartTime, opponentTag: defaultActiveWar.opponentTag,
  } : null);
  return {
    currentWar: { findFirst: async ({ where }: any) => {
      if (!live) return null;
      const clanMatches = where.OR.some((row: any) => row.clanTag === live.clanTag);
      return live.guildId === where.guildId && live.warId === where.warId &&
        live.startTime.getTime() === where.startTime.getTime() &&
        live.opponentTag.toUpperCase() === where.opponentTag.equals.toUpperCase() && clanMatches ? live : null;
    } },
    clanWarHistory: {
      findUnique: async ({ where }: any) => histories.find((row) => row.warId === where.warId) ?? null,
      findMany: async ({ where, take }: any) => histories.filter((row) => where.OR.some((clan: any) => clan.clanTag === row.clanTag) && row.warStartTime < where.warStartTime.lt)
        .sort((a, b) => b.warStartTime.getTime() - a.warStartTime.getTime() || b.warId - a.warId).slice(0, take),
    },
    trackedMessage: { findMany: async (args: any) => {
      onTrackedQuery?.(args);
      const { where } = args;
      return rows.filter((row) => row.guildId === where.guildId && row.clanTag === where.clanTag &&
        where.OR.some((range: any) => row.createdAt >= range.createdAt.gte && row.createdAt <= range.createdAt.lte)).slice(0, args.take);
    } },
  };
}

describe("base-swap accountability evidence", () => {
  it.each(["BL", "FWA", "MM"])("reports only actual unacknowledged pings for %s", async (matchType) => {
    const post = tracked({ messageId: "current", start: currentStart, userId: "100", acknowledged: false });
    (post as any).guildId = guildId; (post as any).clanTag = clanTag;
    const service = new BaseSwapAccountabilityService(fixture([post], matchType));
    const result = await service.getCurrentWarResponseEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag } });
    expect(result).toEqual({ status: "MISSING_RESPONSES", discordUserIds: ["100"] });
  });

  it("distinguishes no post from a post with no missing responses", async () => {
    const war = { warId: 2, clanTag, warStartTime: currentStart, opponentTag };
    expect(await new BaseSwapAccountabilityService(fixture([])).getCurrentWarResponseEvidence({ guildId, war }))
      .toEqual({ status: "NO_POST" });
    const post = tracked({ messageId: "current", start: currentStart, userId: "100", acknowledged: true });
    (post as any).guildId = guildId; (post as any).clanTag = clanTag;
    expect(await new BaseSwapAccountabilityService(fixture([post])).getCurrentWarResponseEvidence({ guildId, war }))
      .toEqual({ status: "NO_MISSING_RESPONSES" });
  });

  it("waits through the tracked reaction window, then reports the persisted missing acknowledgment", async () => {
    const post = tracked({ messageId: "current", start: currentStart, userId: "100", acknowledged: false, status: "ACTIVE", expiresAt: new Date("2026-01-12T00:00:00Z") });
    (post as any).guildId = guildId; (post as any).clanTag = clanTag;
    const service = new BaseSwapAccountabilityService(fixture([post]));
    const war = { warId: 2, clanTag, warStartTime: currentStart, opponentTag };
    expect((await service.getCurrentWarResponseEvidence({ guildId, war })).status).toBe("WAITING");
    (post as any).status = "EXPIRED";
    expect((await service.getCurrentWarResponseEvidence({ guildId, war })).status).toBe("MISSING_RESPONSES");
  });

  it("marks a repeat ping even when the member acknowledged the previous war", async () => {
    const previous = tracked({ messageId: "previous", start: priorStart, userId: "100", acknowledged: true });
    const current = tracked({ messageId: "current", start: currentStart, userId: "100", acknowledged: false });
    for (const row of [previous, current]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    const service = new BaseSwapAccountabilityService(fixture([previous, current]));
    const result = await service.getRetrospectiveEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag } });
    expect(result.repeatPingUserIds).toEqual(["100"]);
    expect(result.response).toEqual({ status: "MISSING_RESPONSES", discordUserIds: ["100"] });
  });

  it("uses the guild-scoped active CurrentWar identity when the live war is not archived yet", async () => {
    const previous = tracked({ messageId: "previous", start: priorStart, userId: "100", acknowledged: true });
    (previous as any).guildId = guildId; (previous as any).clanTag = clanTag;
    const live = { guildId, clanTag, warId: 902, startTime: currentStart, opponentTag };
    const service = new BaseSwapAccountabilityService(fixture([previous], "FWA", [history(1, priorStart, "BL")], undefined, live));
    await expect(service.findRepeatPingUserIds({
      guildId, clanTag, currentWarId: 902, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: ["100"], evidence: "available" });
  });

  it("fails closed rather than matching a live war from another guild or opponent", async () => {
    const previous = tracked({ messageId: "previous", start: priorStart, userId: "100" });
    (previous as any).guildId = guildId; (previous as any).clanTag = clanTag;
    const histories = [history(1, priorStart, "BL")];
    const otherGuild = { guildId: "guild-b", clanTag, warId: 902, startTime: currentStart, opponentTag };
    await expect(new BaseSwapAccountabilityService(fixture([previous], "FWA", histories, undefined, otherGuild)).findRepeatPingUserIds({
      guildId, clanTag, currentWarId: 902, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: [], evidence: "unavailable" });

    const otherOpponent = { guildId, clanTag, warId: 902, startTime: currentStart, opponentTag: "#OTHER" };
    await expect(new BaseSwapAccountabilityService(fixture([previous], "FWA", histories, undefined, otherOpponent)).findRepeatPingUserIds({
      guildId, clanTag, currentWarId: 902, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: [], evidence: "unavailable" });
  });

  it("does not look past an immediately previous war that had no post and isolates guilds", async () => {
    const older = tracked({ messageId: "older", start: priorStart, userId: "100", acknowledged: false });
    const current = tracked({ messageId: "current", start: currentStart, userId: "100", acknowledged: false });
    (older as any).guildId = "guild-b"; (older as any).clanTag = clanTag;
    (current as any).guildId = guildId; (current as any).clanTag = clanTag;
    const histories = [history(3, new Date("2026-01-06T00:00:00Z"), "MM"), history(2, currentStart, "FWA"), history(1, priorStart, "BL")];
    const service = new BaseSwapAccountabilityService(fixture([older, current], "FWA", histories));
    const result = await service.getRetrospectiveEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag } });
    expect(result.repeatPingUserIds).toEqual([]);
  });

  it("leaves ambiguous or incomplete current war identity unavailable", async () => {
    const service = new BaseSwapAccountabilityService(fixture([]));
    const result = await service.getCurrentWarResponseEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag: "#wrong" } });
    expect(result.status).toBe("UNAVAILABLE");
  });

  it("fails closed on a tracked post for another opponent at the same war start", async () => {
    const post = tracked({ messageId: "other-opponent", start: currentStart, userId: "100" });
    (post as any).guildId = guildId; (post as any).clanTag = clanTag;
    (post.metadata as any).opponentTag = "#OTHER";
    const result = await new BaseSwapAccountabilityService(fixture([post])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    });
    expect(result.status).toBe("UNAVAILABLE");
  });

  it("does not confuse two valid neighboring war posts inside the 48-hour window", async () => {
    const closePrior = new Date(currentStart.getTime() - 24 * 60 * 60_000);
    const histories = [history(1, closePrior, "BL"), history(2, currentStart, "FWA")];
    const previous = tracked({ messageId: "previous-war", start: closePrior, userId: "100" });
    const current = tracked({ messageId: "current-war", start: currentStart, userId: "100" });
    for (const row of [previous, current]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    const service = new BaseSwapAccountabilityService(fixture([previous, current], "FWA", histories));
    expect(await service.getCurrentWarResponseEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag } }))
      .toEqual({ status: "MISSING_RESPONSES", discordUserIds: ["100"] });
    expect((await service.getRetrospectiveEvidence({ guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag } })).repeatPingUserIds)
      .toEqual(["100"]);
    await expect(service.findRepeatPingUserIds({
      guildId, clanTag, currentWarId: 2, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: ["100"], evidence: "available" });
  });

  it("keeps a verified no-post result when neighboring known wars have posts", async () => {
    const closePrior = new Date(currentStart.getTime() - 24 * 60 * 60_000);
    const closeNext = new Date(currentStart.getTime() + 24 * 60 * 60_000);
    const histories = [history(1, closePrior, "BL"), history(2, currentStart, "FWA"), history(3, closeNext, "MM")];
    const previous = tracked({ messageId: "previous-war", start: closePrior, userId: "100" });
    const next = tracked({ messageId: "next-war", start: closeNext, userId: "100" });
    for (const row of [previous, next]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    expect(await new BaseSwapAccountabilityService(fixture([previous, next], "FWA", histories)).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).toEqual({ status: "NO_POST" });
  });

  it("fails closed for missing provenance but ignores valid provenance for another war", async () => {
    const malformed = tracked({ messageId: "unbound", start: currentStart, userId: "100" });
    (malformed as any).guildId = guildId; (malformed as any).clanTag = clanTag;
    delete (malformed.metadata as any).warStartTimeIso;
    expect((await new BaseSwapAccountabilityService(fixture([malformed])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).status).toBe("UNAVAILABLE");

    const matching = tracked({ messageId: "matching", start: currentStart, userId: "200" });
    (matching as any).guildId = guildId; (matching as any).clanTag = clanTag;
    expect((await new BaseSwapAccountabilityService(fixture([malformed, matching])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).status).toBe("UNAVAILABLE");
  });

  it("aggregates actual ping recipients across distinct same-war posts and flags conflicting states", async () => {
    const first = tracked({ messageId: "same-war-1", start: currentStart, userId: "100", acknowledged: false });
    const second = tracked({ messageId: "same-war-2", start: currentStart, userId: "200", acknowledged: false });
    for (const row of [first, second]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    expect(await new BaseSwapAccountabilityService(fixture([first, second])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).toEqual({ status: "MISSING_RESPONSES", discordUserIds: ["100", "200"] });

    const conflicting = tracked({ messageId: "same-war-3", start: currentStart, userId: "100", acknowledged: true });
    (conflicting as any).guildId = guildId; (conflicting as any).clanTag = clanTag;
    expect((await new BaseSwapAccountabilityService(fixture([first, conflicting])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).status).toBe("UNAVAILABLE");
  });

  it("queries relevant war dates so unrelated lifetime history cannot hit the row cap", async () => {
    const current = tracked({ messageId: "current", start: currentStart, userId: "100" });
    (current as any).guildId = guildId; (current as any).clanTag = clanTag;
    const oldRows = Array.from({ length: 500 }, (_, index) => ({
      ...tracked({ messageId: `old-${index}`, start: new Date("2020-01-01T00:00:00Z"), userId: "900" }),
      guildId, clanTag,
    }));
    let query: any;
    expect((await new BaseSwapAccountabilityService(fixture([...oldRows, current], "FWA", undefined as any, (args) => { query = args; })).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).status).toBe("MISSING_RESPONSES");
    expect(query.where.OR[0].createdAt.gte.getTime()).toBe(currentStart.getTime() - 48 * 60 * 60_000);
    expect(query.take).toBe(501);
  });

  it("fails closed when split parts contain conflicting acknowledgment states", async () => {
    const first = tracked({ messageId: "part-1", start: currentStart, userId: "100", acknowledged: false, referenceId: "same-post" });
    const second = tracked({ messageId: "part-2", start: currentStart, userId: "100", acknowledged: true, referenceId: "same-post" });
    for (const row of [first, second]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    const result = await new BaseSwapAccountabilityService(fixture([first, second])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    });
    expect(result.status).toBe("UNAVAILABLE");
  });

  it("includes a split post's confirmed ping recipient when its linked parts agree", async () => {
    const first = tracked({ messageId: "part-1", start: currentStart, userId: "100", acknowledged: false, referenceId: "same-post" });
    const second = tracked({ messageId: "part-2", start: currentStart, userId: "200", acknowledged: false, referenceId: "same-post" });
    for (const row of [first, second]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    expect(await new BaseSwapAccountabilityService(fixture([first, second])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    })).toEqual({ status: "MISSING_RESPONSES", discordUserIds: ["100", "200"] });
  });

  it("fails closed when the immediate previous war identity is ambiguous", async () => {
    const sameStart = new Date("2026-01-06T00:00:00Z");
    const histories = [history(4, sameStart, "MM"), { ...history(3, sameStart, "BL"), opponentTag: "#OTHER" }, history(2, currentStart, "FWA")];
    const service = new BaseSwapAccountabilityService(fixture([], "FWA", histories));
    await expect(service.findRepeatPingUserIds({
      guildId, clanTag, currentWarId: 2, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: [], evidence: "unavailable" });
  });
});
