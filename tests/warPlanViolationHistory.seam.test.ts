import { describe, expect, it, vi } from "vitest";
import {
  WarPlanViolationHistoryService,
  type CompletedEvaluationRow,
  type PlayerIdentityData,
  type WarPlanViolationEvidenceReader,
} from "../src/services/WarPlanViolationHistoryService";

/**
 * Seam tests: the public evidence-reader interface is the only thing faked, with plain rows.
 * Prisma query shaping (guild/status/cutoff predicates) is not exercised here; the Prisma-shaped
 * suite in warPlanViolationHistory.service.test.ts still owns that coverage.
 */

const NOW = new Date("2026-06-01T00:00:00.000Z");
const NO_IDENTITY: Partial<PlayerIdentityData> = {};

function evaluation(input: {
  warId: number;
  clanTag: string;
  clanName: string;
  endedAt: string;
  violations?: Array<{ tag: string; name?: string | null; th?: number | null }>;
}): CompletedEvaluationRow {
  const ended = new Date(input.endedAt);
  return {
    warId: input.warId,
    warHistory: {
      warId: input.warId,
      clanTag: input.clanTag,
      clanName: input.clanName,
      warStartTime: new Date(ended.getTime() - 3_600_000),
      warEndTime: ended,
    },
    violations: (input.violations ?? []).map((v) => ({
      playerTag: v.tag,
      playerNameSnapshot: v.name ?? null,
      townHallLevelSnapshot: v.th ?? null,
    })),
  };
}

function identity(parts: Partial<PlayerIdentityData> = NO_IDENTITY): PlayerIdentityData {
  return {
    currentByTag: parts.currentByTag ?? new Map(),
    fwaMemberRowsByTag: parts.fwaMemberRowsByTag ?? new Map(),
    fwaCatalogByTag: parts.fwaCatalogByTag ?? new Map(),
    todoSnapshotByTag: parts.todoSnapshotByTag ?? new Map(),
    playerLinkByTag: parts.playerLinkByTag ?? new Map(),
  };
}

function buildService(rows: CompletedEvaluationRow[], identityData: PlayerIdentityData | null = null) {
  const reader: WarPlanViolationEvidenceReader = {
    loadCompletedEvaluations: vi.fn(async () => rows),
    loadPlayerIdentityData: vi.fn(async (tags: string[]) => (tags.length ? identityData : null)),
  };
  // Only getAllianceOverview is exercised here, and it reads solely through the reader. Other service
  // methods still query the database directly and are not covered by this seam; a direct access from
  // the exercised method fails loudly.
  const db = new Proxy({}, { get: () => { throw new Error("unexpected direct database access"); } });
  return { reader, service: new WarPlanViolationHistoryService(db as never, reader) };
}

const overview = (service: WarPlanViolationHistoryService) =>
  service.getAllianceOverview({ guildId: "guild-1", period: "lifetime", now: NOW });

describe("WarPlanViolationHistoryService evidence-reader seam", () => {
  it("counts only violating clans as affected while keeping clean wars in coverage", async () => {
    const { service } = buildService([
      evaluation({ warId: 1, clanTag: "#2QG2C08UP", clanName: "Violating Alpha", endedAt: "2026-05-10T01:00:00Z", violations: [{ tag: "#PYLQ0289", name: "Violator", th: 16 }] }),
      evaluation({ warId: 2, clanTag: "#G2R9RQLJQ", clanName: "Clean Beta", endedAt: "2026-05-11T01:00:00Z" }),
    ]);

    const result = await overview(service);

    expect(result).toMatchObject({
      evaluatedWarCount: 2,
      affectedWarCount: 1,
      violationCount: 1,
      distinctPlayerCount: 1,
      distinctClanCount: 1,
      hasCompletedEvaluations: true,
    });
    expect(result.clanSummaries.map((c) => c.clanTag)).toEqual(["#2QG2C08UP"]);
  });

  it("returns a successful empty shell when there is no completed evidence", async () => {
    const { service, reader } = buildService([]);

    const result = await overview(service);

    expect(result).toMatchObject({ outcome: "success", evaluatedWarCount: 0, violationCount: 0, hasCompletedEvaluations: false });
    expect(reader.loadPlayerIdentityData).not.toHaveBeenCalled();
  });

  it("deduplicates Discord owners across a player's linked tags", async () => {
    const link = (tag: string, id: string | null, status: string) => [tag, { playerTag: tag, discordUserId: id, verificationStatus: status }] as const;
    const { service } = buildService(
      [
        evaluation({
          warId: 1, clanTag: "#2QG2C08UP", clanName: "Alpha", endedAt: "2026-05-10T01:00:00Z",
          violations: [{ tag: "#AAA111" }, { tag: "#BBB222" }, { tag: "#CCC333" }],
        }),
      ],
      identity({
        playerLinkByTag: new Map([
          link("#AAA111", "111111111111111111", "VERIFIED"),
          link("#BBB222", "111111111111111111", "UNVERIFIED"),
          link("#CCC333", "222222222222222222", "VERIFIED"),
        ]),
      }),
    );

    const result = await overview(service);

    expect(result.distinctPlayerCount).toBe(3);
    expect(result.distinctCurrentDiscordUserCount).toBe(2);
  });

  it("prefers PlayerCurrent identity over the violation snapshot", async () => {
    const { service } = buildService(
      [evaluation({ warId: 1, clanTag: "#2QG2C08UP", clanName: "Alpha", endedAt: "2026-05-10T01:00:00Z", violations: [{ tag: "#PYLQ0289", name: "Snapshot Alpha", th: 12 }] })],
      identity({ currentByTag: new Map([["#PYLQ0289", { playerTag: "#PYLQ0289", playerName: "Current Alpha", townHall: 17 }]]) }),
    );

    const result = await overview(service);

    expect(result.topPlayers[0]).toMatchObject({ playerTag: "#PYLQ0289", playerName: "Current Alpha", townHallLevel: 17 });
  });

  it("falls back to the violation snapshot when no identity source knows the player", async () => {
    const { service } = buildService(
      [evaluation({ warId: 1, clanTag: "#2QG2C08UP", clanName: "Alpha", endedAt: "2026-05-10T01:00:00Z", violations: [{ tag: "#PYLQ0289", name: "Snapshot Alpha", th: 12 }] })],
      identity(),
    );

    const result = await overview(service);

    expect(result.topPlayers[0]).toMatchObject({ playerName: "Snapshot Alpha", townHallLevel: 12, discordUserId: null });
  });

  it("prefers PlayerCurrent Town Hall over a differing member-roster Town Hall", async () => {
    const { service } = buildService(
      [evaluation({ warId: 1, clanTag: "#2QG2C08UP", clanName: "Alpha", endedAt: "2026-05-10T01:00:00Z", violations: [{ tag: "#PYLQ0289", name: "Snapshot Alpha", th: 12 }] })],
      identity({
        currentByTag: new Map([["#PYLQ0289", { playerTag: "#PYLQ0289", playerName: "Current Alpha", townHall: 17 }]]),
        fwaMemberRowsByTag: new Map([["#PYLQ0289", [{ playerTag: "#PYLQ0289", clanTag: "#CURR1", townHall: 15, sourceSyncedAt: new Date("2026-05-09T00:00:00Z") }]]]),
      }),
    );

    const result = await overview(service);

    expect(result.topPlayers[0]?.townHallLevel).toBe(17);
  });

  it("uses the newest member-roster Town Hall when PlayerCurrent has none", async () => {
    const { service } = buildService(
      [evaluation({ warId: 1, clanTag: "#2QG2C08UP", clanName: "Alpha", endedAt: "2026-05-10T01:00:00Z", violations: [{ tag: "#PYLQ0289", name: "Snapshot Alpha", th: 12 }] })],
      identity({
        currentByTag: new Map([["#PYLQ0289", { playerTag: "#PYLQ0289", playerName: "Current Alpha", townHall: null }]]),
        fwaMemberRowsByTag: new Map([["#PYLQ0289", [{ playerTag: "#PYLQ0289", clanTag: "#CURR1", townHall: 16, sourceSyncedAt: new Date("2026-05-09T00:00:00Z") }]]]),
      }),
    );

    const result = await overview(service);

    expect(result.topPlayers[0]).toMatchObject({ playerName: "Current Alpha", townHallLevel: 16 });
  });
});
