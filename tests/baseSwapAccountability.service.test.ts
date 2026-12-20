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

function fixture(rows: any[], matchType = "FWA", histories = [history(1, priorStart, "BL"), history(2, currentStart, matchType)]) {
  return {
    clanWarHistory: { findMany: async () => histories },
    trackedMessage: { findMany: async ({ where }: any) => rows.filter((row) => row.guildId === where.guildId && row.clanTag === where.clanTag) },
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

  it("fails closed when split parts contain conflicting acknowledgment states", async () => {
    const first = tracked({ messageId: "part-1", start: currentStart, userId: "100", acknowledged: false, referenceId: "same-post" });
    const second = tracked({ messageId: "part-2", start: currentStart, userId: "100", acknowledged: true, referenceId: "same-post" });
    for (const row of [first, second]) { (row as any).guildId = guildId; (row as any).clanTag = clanTag; }
    const result = await new BaseSwapAccountabilityService(fixture([first, second])).getCurrentWarResponseEvidence({
      guildId, war: { warId: 2, clanTag, warStartTime: currentStart, opponentTag },
    });
    expect(result.status).toBe("UNAVAILABLE");
  });

  it("fails closed when the immediate previous war identity is ambiguous", async () => {
    const sameStart = new Date("2026-01-06T00:00:00Z");
    const histories = [history(4, sameStart, "MM"), { ...history(3, sameStart, "BL"), opponentTag: "#OTHER" }, history(2, currentStart, "FWA")];
    const service = new BaseSwapAccountabilityService(fixture([], "FWA", histories));
    await expect(service.findRepeatPingUserIds({
      guildId, clanTag, currentWarStartTime: currentStart, currentOpponentTag: opponentTag, currentRecipientIds: ["100"],
    })).resolves.toEqual({ userIds: [], evidence: "unavailable" });
  });
});
