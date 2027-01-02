import { describe, expect, it } from "vitest";
import type { SyncRetrospectiveResult } from "../src/services/SyncRetrospectiveService";
import { aggregateEmbedChars } from "../src/services/SyncRetrospectiveViewService";
import { buildSyncRetrospectiveClanPostPayload } from "../src/services/SyncRetrospectiveClanPostViewService";

function fixture(overrides: Record<string, unknown> = {}) {
  const clan = {
    identity: { clanTag: "#CLAN", clanName: "Clan Name", warId: 42, matchType: "FWA", expectedOutcome: "WIN", actualOutcome: "WIN" },
    war: { stars: 100 },
    missedAttacks: {
      coverageComplete: true,
      total: 5,
      players: [
        { playerTag: "#AAA", playerName: "Alpha", attacksUsed: 0, attacksMissed: 2, starsEarned: 0 },
        { playerTag: "#AAB", playerName: "Alpha Two", attacksUsed: 0, attacksMissed: 2, starsEarned: 0 },
        { playerTag: "#BBB", playerName: "Bravo", attacksUsed: 1, attacksMissed: 1, starsEarned: 3 },
      ],
    },
    violations: {
      total: 1,
      evaluationComplete: true,
      applicable: true,
      details: [{
        violationType: "strict_window",
        playerTag: "#BBB",
        playerName: "Bravo",
        reasonLabel: "early non-mirror 2-star in traditional loss",
        expectedBehavior: "Do not attack early non-mirrors",
        actualBehavior: "#4 (2) : early non-mirror 2-star in traditional loss | 82★ | 3h 12m",
      }],
    },
    readiness: { memberCount: 50, deviationScore: null, projectionComplete: false, dataAvailable: false },
    fillers: { fillerCount: null, fillerPlayerTags: [], fillerCaptureComplete: false },
    ...overrides,
  } as SyncRetrospectiveResult["clans"][number];
  return {
    result: {
      identity: { guildId: "guild", syncNumber: 42, syncTime: new Date("2027-01-01T00:00:00Z"), cycleMapped: true },
      warSummary: { clanWarCount: 1, totalStarsKnown: 100, starsCoverage: { known: 1, total: 1 } },
      missedAttacks: { missedAttacksKnownTotal: 3, coverage: { completeClans: 1, warClans: 1 } },
      fwaViolations: { violationKnownTotal: 1, coverage: { completedFwaEvaluations: 1, fwaWars: 1 } },
      readiness: { averageDeviation: null, deviationCoverage: { valid: 0, totalSnapshots: 1 } },
      fillers: { fillerKnownTotal: null, fillerCoverage: { complete: 0, totalSnapshots: 1 } },
      clans: [clan],
    } as SyncRetrospectiveResult,
    clan,
  };
}

describe("compact per-clan retrospective posts", () => {
  it("renders three ordered accountability sections, groups accounts by Discord user, and preserves evidence", () => {
    const { result, clan } = fixture();
    const embeds = buildSyncRetrospectiveClanPostPayload(result, clan, new Map([
      ["#AAA", "123456789012345678"], ["#AAB", "123456789012345678"], ["#BBB", null],
    ]), undefined, new Map([["#BBB", 3]])).embeds;
    const serialized = embeds.map((embed) => embed.toJSON());
    const text = serialized.flatMap((embed) => [embed.title, embed.description]).join("\n");
    const sectionNames = serialized.map((embed) => embed.title?.split(" · ")[0]);

    expect(sectionNames).toEqual(["2x missed att", "Violations", "1x missed att"]);
    expect(text).toContain("<@123456789012345678>");
    expect(text.match(/<@123456789012345678>/g)).toHaveLength(1);
    expect(text).toContain("Alpha `#AAA`");
    expect(text).toContain("Alpha Two `#AAB`");
    expect(text).toContain("Unlinked");
    expect(text).toContain("Bravo `#BBB`");
    expect(text).toContain("#4 (2) : early non-mirror 2-star in traditional loss | 82★ | 3h 12m");
    expect(text).toContain("Unlinked — Bravo `#BBB` · 3 violations/30d");
    expect(text).not.toContain("Expected:");
    expect(text).not.toContain("Members:");
    expect(aggregateEmbedChars(embeds)).toBeLessThanOrEqual(6000);
  });

  it("shows unavailable rolling counts without fabricating zero and keeps current evidence", () => {
    const { result, clan } = fixture();
    const payload = buildSyncRetrospectiveClanPostPayload(result, clan, new Map(), undefined, new Map());
    const text = payload.embeds.map((embed) => embed.toJSON().description).join("\n");

    expect(text).toContain("Unlinked — Bravo `#BBB` · violations/30d unavailable");
    expect(text).toContain("#4 (2) : early non-mirror 2-star in traditional loss | 82★ | 3h 12m");
    expect(text).not.toContain("0 violations/30d");
  });

  it("fails before send for an unexpected missed-attack count instead of omitting the account", () => {
    const { result, clan } = fixture({ missedAttacks: { coverageComplete: true, total: 3, players: [
      { playerTag: "#ODD", playerName: "Odd Count", attacksUsed: 0, attacksMissed: 3, starsEarned: 0 },
    ] } });
    expect(() => buildSyncRetrospectiveClanPostPayload(result, clan, new Map()))
      .toThrow("unsupported missed-attack count; delivery was not attempted");
  });

  it("attaches complete text for long player lists while keeping the in-message payload within Discord limits", () => {
    const players = Array.from({ length: 50 }, (_, index) => ({
      playerTag: `#TAG${String(index).padStart(5, "0")}`,
      playerName: `Player ${index} ${"Very long player display name ".repeat(8)}`,
      attacksUsed: 0,
      attacksMissed: index % 2 === 0 ? 2 : 1,
      starsEarned: 0,
    }));
    const { result, clan } = fixture({ missedAttacks: { coverageComplete: true, total: 75, players } });
    const payload = buildSyncRetrospectiveClanPostPayload(result, clan, new Map());
    const serialized = payload.embeds.map((embed) => embed.toJSON());
    const rendered = payload.files?.[0]?.attachment.toString("utf8") ?? "";

    expect(aggregateEmbedChars(payload.embeds)).toBeLessThanOrEqual(6000);
    expect(serialized.length).toBeLessThanOrEqual(10);
    expect(serialized.every((embed) => (embed.description?.length ?? 0) <= 4096)).toBe(true);
    expect(serialized[0]?.title).toBe("Retrospective details attached");
    expect(payload.files?.[0]?.name).toContain("retrospective.txt");
    expect(payload.files?.[0]?.attachment.byteLength).toBeLessThanOrEqual(1_000_000);
    for (const player of players) expect(rendered).toContain("`" + player.playerTag + "`");
  });

  it("attaches a full violation evidence line when a single section exceeds the embed limit", () => {
    const { result, clan } = fixture();
    clan.violations.details[0].actualBehavior = `Observed #4 and rule breached; ${"remaining window evidence ".repeat(180)}`;
    const payload = buildSyncRetrospectiveClanPostPayload(result, clan, new Map(), undefined, new Map([["#BBB", 4]]));
    const text = payload.files?.[0]?.attachment.toString("utf8") ?? "";
    expect(text).toContain("\n\n2x missed att\nUnlinked — Alpha `#AAA`, Alpha Two `#AAB`");
    expect(text).toContain("Violations\nUnlinked — Bravo `#BBB` · 4 violations/30d\nObserved #4 and rule breached;");
    expect(text).toContain("Bravo `#BBB` · 4 violations/30d");
    expect(text).toContain("1x missed att\nUnlinked — Bravo `#BBB`");
    expect(payload.embeds).toHaveLength(1);
  });
});
