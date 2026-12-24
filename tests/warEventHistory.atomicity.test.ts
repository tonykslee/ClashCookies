import { afterEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  warAttacks: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  currentWar: {
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  clanWarHistory: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
  },
  warLookup: {
    findUnique: vi.fn(),
  },
  clanWarParticipation: {
    findMany: vi.fn(),
  },
  warPlanComplianceEvaluation: {
    upsert: vi.fn(),
  },
}));

// Which ID a war is archived under is covered on PostgreSQL in warIdAllocation.postgres.test.ts.
vi.mock("../src/services/war-events/warIdAllocator", () => ({
  resolveArchiveWarId: vi.fn(async () => 1000),
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { WarEventHistoryService } from "../src/services/war-events/history";
import { BlacklistClanService } from "../src/services/BlacklistClanService";

describe("WarEventHistoryService.persistWarEndHistory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function buildService(order: string[]) {
    const pointsSync = {
      attachWarId: vi.fn(async () => {
        order.push("attach_war_id");
      }),
      getCurrentSyncForClan: vi.fn(async () => {
        order.push("get_current_sync");
        return null;
      }),
    } as any;
    const warPlanViolations = {
      syncArchivedEvaluationState: vi.fn(async () => {
        order.push("evaluation_sync");
      }),
      finalizeEvaluation: vi.fn(async () => {
        order.push("finalize_evaluation");
      }),
    } as any;
    const service = new WarEventHistoryService(
      {} as any,
      pointsSync,
      {} as any,
      warPlanViolations,
    );
    let participationInput: any;
    vi.spyOn(service as any, "getWarEndResultSnapshot").mockResolvedValue({
      clanStars: 100,
      opponentStars: 99,
      clanDestruction: 70,
      opponentDestruction: 69,
      warEndTime: new Date("2026-03-30T01:00:00.000Z"),
      resultLabel: "WIN",
    });
    vi.spyOn(service as any, "persistWarParticipationSnapshot").mockImplementation(
      async (input: unknown) => {
        participationInput = input;
        order.push("participation_snapshot");
      },
    );
    return { service, pointsSync, warPlanViolations, getParticipationInput: () => participationInput };
  }

  const archiveStart = new Date("2026-03-30T00:00:00.000Z");
  const archiveEnd = new Date("2026-03-30T01:00:00.000Z");

  function makeArchivePayload(input: {
    tags: string[];
    teamSize: number;
    attacks?: Array<{ playerTag: string; attackOrder: number }>;
  }) {
    const attacks = input.attacks ?? [];
    const attacksByPlayer = new Map<string, number>();
    for (const attack of attacks) {
      attacksByPlayer.set(
        attack.playerTag,
        (attacksByPlayer.get(attack.playerTag) ?? 0) + 1,
      );
    }
    return {
      warMeta: {
        warId: "99",
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        state: "warEnded",
        teamSize: input.teamSize,
        startTime: archiveStart.toISOString(),
        synced: true,
      },
      clan: { members: input.tags.map((tag) => ({ tag })) },
      compliance: {
        canonical: {
          participants: input.tags.map((playerTag) => ({
            playerTag,
            attacksUsed: attacksByPlayer.get(playerTag) ?? 0,
          })),
          attacks,
        },
      },
    };
  }

  function makeWarAttackRow(playerTag: string, attackOrder = 0) {
    return {
      warId: 99,
      clanTag: "#AAA111",
      opponentClanTag: "#OPP",
      warStartTime: archiveStart,
      warEndTime: archiveEnd,
      playerTag,
      playerName: playerTag,
      playerPosition: 1,
      attacksUsed: attackOrder > 0 ? 1 : 0,
      attackOrder,
      attackNumber: attackOrder,
      attackerTag: null,
      attackerName: null,
      attackerPosition: null,
      defenderTag: attackOrder > 0 ? "#DEF1" : null,
      defenderName: attackOrder > 0 ? "Defender" : null,
      defenderPosition: attackOrder > 0 ? 1 : null,
      stars: attackOrder > 0 ? 3 : 0,
      trueStars: attackOrder > 0 ? 3 : 0,
      destruction: attackOrder > 0 ? 100 : 0,
      attackSeenAt: new Date("2026-03-30T00:30:00.000Z"),
    };
  }

  function makeArchiveInput(overrides: Record<string, unknown> = {}) {
    return {
      eventType: "war_ended" as const,
      guildId: "g1",
      clanTag: "#AAA111",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      syncNumber: 10,
      notifyRole: null,
      fwaPoints: 100,
      opponentFwaPoints: 99,
      outcome: "WIN" as const,
      matchType: "FWA" as const,
      warStartFwaPoints: 100,
      warEndFwaPoints: 99,
      clanStars: 100,
      opponentStars: 99,
      teamSize: 1,
      prepStartTime: new Date("2026-03-29T12:00:00.000Z"),
      warStartTime: archiveStart,
      ...overrides,
    };
  }

  function configureArchiveTransaction(input: {
    stagedRows: any[];
    durablePayload: unknown;
    participationTags?: string[];
  }) {
    prismaMock.warAttacks.findFirst.mockResolvedValue({ warStartTime: archiveStart });
    prismaMock.warAttacks.findMany.mockResolvedValue(input.stagedRows);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      guildId: "g1",
      inferredMatchType: false,
      matchType: "FWA",
      state: "inWar",
      outcome: "WIN",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      startTime: archiveStart,
      endTime: archiveEnd,
      updatedAt: new Date("2026-03-30T00:45:00.000Z"),
    });
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ warId: 99, warEndTime: archiveEnd }])
        .mockResolvedValueOnce([{ payload: input.durablePayload }]),
      $executeRaw: vi.fn(),
      warAttacks: {
        findMany: vi.fn().mockResolvedValue(input.stagedRows),
        deleteMany: vi.fn().mockResolvedValue({ count: input.stagedRows.length }),
      },
      clanWarParticipation: {
        findMany: vi.fn().mockResolvedValue(
          (input.participationTags ?? ["#P1"]).map((playerTag) => ({ playerTag })),
        ),
      },
      warPlanComplianceEvaluation: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(tx as any));
    return tx;
  }

  it("verifies canonical history and matching WarLookup before treating an archive as complete", async () => {
    const { service } = buildService([]);
    vi.spyOn(service, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 99,
      syncNumber: 10,
      matchType: "FWA",
      expectedOutcome: "WIN",
      actualOutcome: "WIN",
      pointsAfterWar: 99,
      clanName: "Alpha",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      opponentName: "Beta",
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
      warEndTime: new Date("2026-03-30T01:00:00.000Z"),
    });
    prismaMock.warLookup.findUnique.mockResolvedValue({
      warId: "99",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      startTime: new Date("2026-03-30T00:00:00.000Z"),
      payload: {
        warMeta: {
          warId: "99",
          clanTag: "#AAA111",
          opponentTag: "#OPP",
          state: "warEnded",
          startTime: "2026-03-30T00:00:00.000Z",
          synced: true,
        },
        clan: { members: [{ tag: "#P1" }] },
        compliance: {
          canonical: {
            participants: [{ playerTag: "#P1", attacksUsed: 0 }],
            attacks: [],
          },
        },
      },
    });
    prismaMock.clanWarParticipation.findMany.mockResolvedValue([
      { playerTag: "#P1" },
    ]);

    await expect(
      service.isWarEndArchiveComplete({
        guildId: "g1",
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        warStartTime: new Date("2026-03-30T00:00:00.000Z"),
      }),
    ).resolves.toBe(true);

    expect(prismaMock.warLookup.findUnique).toHaveBeenCalledWith({
      where: { warId: "99" },
      select: {
        warId: true,
        clanTag: true,
        opponentTag: true,
        startTime: true,
        payload: true,
      },
    });
    expect(prismaMock.clanWarParticipation.findMany).toHaveBeenCalledWith({
      where: { guildId: "g1", warId: "99", clanTag: "#AAA111" },
      select: { playerTag: true },
    });
  });

  it("does not treat a history-only row as a complete archive", async () => {
    const { service } = buildService([]);
    vi.spyOn(service, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 99,
      syncNumber: 10,
      matchType: "FWA",
      expectedOutcome: "WIN",
      actualOutcome: "WIN",
      pointsAfterWar: 99,
      clanName: "Alpha",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      opponentName: "Beta",
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
      warEndTime: new Date("2026-03-30T01:00:00.000Z"),
    });
    prismaMock.warLookup.findUnique.mockResolvedValue(null);

    await expect(
      service.isWarEndArchiveComplete({
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        warStartTime: new Date("2026-03-30T00:00:00.000Z"),
      }),
    ).resolves.toBe(false);
    expect(prismaMock.warLookup.findUnique).toHaveBeenCalledWith({
      where: { warId: "99" },
      select: {
        warId: true,
        clanTag: true,
        opponentTag: true,
        startTime: true,
        payload: true,
      },
    });
  });

  it("rejects a durable archive whose roster is smaller than the authoritative team size", async () => {
    const { service } = buildService([]);
    const tags = Array.from({ length: 49 }, (_, index) => `#P${index + 1}`);
    vi.spyOn(service, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 99,
      syncNumber: 10,
      matchType: "FWA",
      expectedOutcome: "WIN",
      actualOutcome: "WIN",
      pointsAfterWar: 99,
      clanName: "Alpha",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      opponentName: "Beta",
      warStartTime: archiveStart,
      warEndTime: archiveEnd,
    });
    prismaMock.warLookup.findUnique.mockResolvedValue({
      warId: "99",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      startTime: archiveStart,
      payload: makeArchivePayload({ tags, teamSize: 50 }),
    });

    await expect(
      service.isWarEndArchiveComplete({
        guildId: "g1",
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        warStartTime: archiveStart,
      }),
    ).resolves.toBe(false);
  });

  it("rejects a complete-looking archive whose durable team size disagrees with the authoritative recovery size", async () => {
    const { service } = buildService([]);
    vi.spyOn(service, "resolveExactCanonicalWarEndedHistoryRow").mockResolvedValue({
      warId: 99,
      syncNumber: 10,
      matchType: "FWA",
      expectedOutcome: "WIN",
      actualOutcome: "WIN",
      pointsAfterWar: 99,
      clanName: "Alpha",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      opponentName: "Beta",
      warStartTime: archiveStart,
      warEndTime: archiveEnd,
    });
    prismaMock.warLookup.findUnique.mockResolvedValue({
      warId: "99",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      startTime: archiveStart,
      payload: makeArchivePayload({ tags: ["#P1"], teamSize: 1 }),
    });
    prismaMock.clanWarParticipation.findMany.mockResolvedValue([{ playerTag: "#P1" }]);

    await expect(
      service.isWarEndArchiveComplete({
        guildId: "g1",
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        warStartTime: archiveStart,
        expectedTeamSize: 2,
      }),
    ).resolves.toBe(false);
  });

  it("keeps history persistence and enrollment inside one transaction before downstream writes", async () => {
    const order: string[] = [];
    const { service, getParticipationInput } = buildService(order);
    let lookupSqlArg: unknown;

    prismaMock.warAttacks.findFirst.mockResolvedValue({
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 99,
        clanTag: "#AAA111",
        opponentClanTag: "#OPP",
        warStartTime: new Date("2026-03-30T00:00:00.000Z"),
        warEndTime: new Date("2026-03-30T01:00:00.000Z"),
        playerTag: "#P1",
        playerName: "Alpha",
        playerPosition: 1,
        attacksUsed: 0,
        attackOrder: 0,
        attackerTag: null,
        attackerName: null,
        attackerPosition: null,
        defenderTag: null,
        defenderName: null,
        defenderPosition: null,
        stars: 0,
        trueStars: 0,
        destruction: 0,
        attackSeenAt: new Date("2026-03-30T00:30:00.000Z"),
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      guildId: "g1",
      inferredMatchType: false,
      matchType: "FWA",
      state: "inWar",
      outcome: "WIN",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      startTime: new Date("2026-03-30T00:00:00.000Z"),
      endTime: new Date("2026-03-30T01:00:00.000Z"),
    });

    const tx = {
      $queryRaw: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("history_upsert");
          return [{ warId: 99, warEndTime: new Date("2026-03-30T01:00:00.000Z") }];
        })
        .mockImplementationOnce(async () => [{
          payload: {
            warMeta: {
              warId: "99",
              clanTag: "#AAA111",
              opponentTag: "#OPP",
              state: "warEnded",
              teamSize: 1,
              startTime: "2026-03-30T00:00:00.000Z",
              synced: true,
            },
            clan: { members: [{ tag: "#P1" }] },
            compliance: {
              canonical: {
                participants: [{ playerTag: "#P1", attacksUsed: 0 }],
                attacks: [],
              },
            },
          },
        }]),
      $executeRaw: vi.fn(async (arg: unknown) => {
        lookupSqlArg = arg;
        order.push("war_lookup_write");
        return 1;
      }),
      warAttacks: {
        findMany: vi.fn(async () => prismaMock.warAttacks.findMany()),
        deleteMany: vi.fn(async () => {
          order.push("war_attacks_delete");
          return { count: 1 };
        }),
      },
      clanWarParticipation: {
        findMany: vi.fn(async () => [{ playerTag: "#P1" }]),
      },
      warPlanComplianceEvaluation: {
        findUnique: vi.fn(async () => null),
      },
    };
    prismaMock.$transaction.mockImplementation(async (fn: any) => {
      order.push("transaction_begin");
      const result = await fn(tx as any);
      order.push("transaction_end");
      return result;
    });
    prismaMock.warAttacks.updateMany.mockImplementation(async () => {
      order.push("war_attacks_update");
      return { count: 1 };
    });
    prismaMock.currentWar.updateMany.mockImplementation(async () => {
      order.push("current_war_update");
      return { count: 1 };
    });
    prismaMock.warAttacks.deleteMany.mockImplementation(async () => {
      order.push("war_attacks_delete");
      return { count: 1 };
    });
    prismaMock.currentWar.deleteMany.mockImplementation(async () => {
      order.push("current_war_delete");
      return { count: 1 };
    });

    await service.persistWarEndHistory({
      eventType: "war_ended",
      guildId: "g1",
      clanTag: "#AAA111",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      syncNumber: 10,
      notifyRole: null,
      fwaPoints: 100,
      opponentFwaPoints: 99,
      outcome: "WIN",
      matchType: "FWA",
      warStartFwaPoints: 100,
      warEndFwaPoints: 99,
      clanStars: 100,
      opponentStars: 99,
      teamSize: 1,
      prepStartTime: new Date("2026-03-29T12:00:00.000Z"),
      warStartTime: null,
    });

    expect(order).toEqual([
      "get_current_sync",
      "transaction_begin",
      "history_upsert",
      "evaluation_sync",
      "war_lookup_write",
      "participation_snapshot",
      "war_attacks_delete",
      "transaction_end",
      "current_war_update",
      "attach_war_id",
      "finalize_evaluation",
      "current_war_delete",
    ]);
    expect(JSON.stringify(lookupSqlArg)).toContain("teamSize");
    expect(JSON.stringify(lookupSqlArg)).toContain("war_event_snapshot");
    expect(getParticipationInput()?.warEndTime).toEqual(
      new Date("2026-03-30T01:00:00.000Z"),
    );
    expect(JSON.stringify(lookupSqlArg)).toContain("2026-03-30T01:00:00.000Z");
  });

  it("does not delete staged evidence when the committed player identity changes", async () => {
    const { service } = buildService([]);
    const stagedRows = [makeWarAttackRow("#P1")];
    const durablePayload = makeArchivePayload({ tags: ["#P1"], teamSize: 1 });
    const tx = configureArchiveTransaction({
      stagedRows,
      durablePayload,
    });
    tx.warAttacks.findMany.mockResolvedValue([makeWarAttackRow("#P2")]);

    await expect(
      service.persistWarEndHistory(makeArchiveInput()),
    ).rejects.toThrow("staged war evidence changed");
    expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
  });

  it("does not delete a staged attack that is absent from the durable archive", async () => {
    const { service } = buildService([]);
    const stagedRows = [makeWarAttackRow("#P1"), makeWarAttackRow("#P1", 1)];
    const durablePayload = makeArchivePayload({ tags: ["#P1"], teamSize: 1 });
    const tx = configureArchiveTransaction({
      stagedRows,
      durablePayload,
    });

    await expect(
      service.persistWarEndHistory(makeArchiveInput()),
    ).rejects.toThrow("not represented by durable archive");
    expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes all staged evidence only after complete durable archival verification", async () => {
    const { service } = buildService([]);
    const stagedRows = [makeWarAttackRow("#P1")];
    const durablePayload = makeArchivePayload({ tags: ["#P1"], teamSize: 1 });
    const tx = configureArchiveTransaction({
      stagedRows,
      durablePayload,
    });

    await expect(service.persistWarEndHistory(makeArchiveInput())).resolves.toBe(99);
    expect(tx.warAttacks.deleteMany).toHaveBeenCalledWith({
      where: {
        clanTag: "#AAA111",
        opponentClanTag: "#0PP",
        warStartTime: archiveStart,
      },
    });
  });

  describe("confirmed blacklist registry registration", () => {
    function setup(currentWarOverride: Record<string, unknown>) {
      const { service } = buildService([]);
      const stagedRows = [makeWarAttackRow("#P1")];
      configureArchiveTransaction({
        stagedRows,
        durablePayload: makeArchivePayload({ tags: ["#P1"], teamSize: 1 }),
      });
      prismaMock.currentWar.findFirst.mockResolvedValue({
        guildId: "g1",
        inferredMatchType: false,
        matchType: "BL",
        state: "inWar",
        outcome: null,
        clanName: "Alpha",
        opponentTag: "#OPP",
        opponentName: "Beta",
        startTime: archiveStart,
        endTime: archiveEnd,
        updatedAt: new Date("2026-03-30T00:45:00.000Z"),
        ...currentWarOverride,
      });
      const register = vi
        .spyOn(BlacklistClanService.prototype, "registerConfirmedBlacklistOpponent")
        .mockResolvedValue({ outcome: "added", clanTag: "#0PP", sourceLabel: "confirmed-war:99" });
      return { service, register };
    }

    it("registers the opponent of a leader-confirmed BL war with the archived war id", async () => {
      const { service, register } = setup({});
      await expect(
        service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" })),
      ).resolves.toBe(99);
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({ warId: 99, warStartTime: archiveStart, opponentName: "Beta" }),
      );
    });

    it("never registers an inferred BL war", async () => {
      const { service, register } = setup({ inferredMatchType: true });
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" }));
      expect(register).not.toHaveBeenCalled();
    });

    it("never registers when the unconfirmed flag is unknown", async () => {
      const { service, register } = setup({ inferredMatchType: null });
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" }));
      expect(register).not.toHaveBeenCalled();
    });

    it("never registers a confirmed non-BL war", async () => {
      const { service, register } = setup({ matchType: "FWA" });
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "FWA" }));
      expect(register).not.toHaveBeenCalled();
    });

    it("never registers when the ended war type is BL but the confirmed row says otherwise", async () => {
      const { service, register } = setup({ matchType: "FWA" });
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" }));
      expect(register).not.toHaveBeenCalled();
    });

    it("never registers from a CurrentWar row that is a different war", async () => {
      const { service, register } = setup({ opponentTag: "#OTHER" });
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" })).catch(() => null);
      expect(register).not.toHaveBeenCalled();
    });

    it("hands the exact CurrentWar identity to the registry so it can fence atomically", async () => {
      const { service, register } = setup({});
      await service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" }));
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({
          warId: 99,
          warStartTime: archiveStart,
          fence: { clanTag: "#AAA111", guildId: "g1" },
        }),
      );
    });

    it("tolerates a registry that reports the confirmation is no longer valid", async () => {
      const { service, register } = setup({});
      register.mockResolvedValue({ outcome: "not_confirmed", clanTag: "#0PP" });
      await expect(
        service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" })),
      ).resolves.toBe(99);
    });

    it("does not fail the archive when registration fails", async () => {
      const { service, register } = setup({});
      register.mockRejectedValue(new Error("db down"));
      await expect(
        service.persistWarEndHistory(makeArchiveInput({ matchType: "BL" })),
      ).resolves.toBe(99);
    });
  });

  // A CurrentWar row as Prisma returns it: the war start is `startTime`.
  const persistedCurrentWar = {
    guildId: "g1",
    warId: 99,
    clanTag: "#AAA111",
    opponentTag: "#OPP",
    state: "notInWar",
    matchType: "FWA",
    inferredMatchType: false,
    outcome: "WIN",
    clanName: "Alpha",
    opponentName: "Beta",
    startTime: archiveStart,
    endTime: archiveEnd,
    updatedAt: new Date("2026-03-30T01:05:00.000Z"),
  };

  function configureCurrentWarRecheck(atCommit: Record<string, unknown> | null) {
    const tx = configureArchiveTransaction({
      stagedRows: [makeWarAttackRow("#P1")],
      durablePayload: makeArchivePayload({ tags: ["#P1"], teamSize: 1 }),
    });
    prismaMock.currentWar.findFirst.mockResolvedValue(persistedCurrentWar);
    const findUnique = vi.fn(async (args: { select: Record<string, boolean> }) =>
      atCommit &&
      Object.fromEntries(Object.keys(args.select).map((key) => [key, atCommit[key]])),
    );
    return Object.assign(tx, { currentWar: { findUnique } });
  }

  it("archives when the in-transaction CurrentWar row is unchanged", async () => {
    const { service } = buildService([]);
    const tx = configureCurrentWarRecheck(persistedCurrentWar);

    await expect(service.persistWarEndHistory(makeArchiveInput())).resolves.toBe(99);
    expect(tx.currentWar.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.warAttacks.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("keeps an expected win separate from an unknown actual result and missing scores", async () => {
    const { service } = buildService([]);
    const tx = configureCurrentWarRecheck(persistedCurrentWar);
    const warLogEvidence = { status: "unavailable", statusCode: 403 } as const;
    vi.mocked(service.getWarEndResultSnapshot).mockResolvedValue({
      warLogEvidence, resultSource: "unknown", resultLabel: "UNKNOWN", warEndTime: null,
      clanStars: null, opponentStars: null, clanDestruction: null, opponentDestruction: null,
    });
    await expect(service.persistWarEndHistory(makeArchiveInput({
      clanStars: null, opponentStars: null, warEndFwaPoints: null,
    }))).resolves.toBe(99);

    const historyValues = tx.$queryRaw.mock.calls[0][0].values;
    expect(historyValues.slice(3, 10)).toEqual([null, null, null, null, null, "WIN", "UNKNOWN"]);
    const lookupValues = tx.$executeRaw.mock.calls[0][0].values;
    expect(lookupValues[5]).toBe("unknown");
    expect(JSON.parse(lookupValues[6])).toMatchObject({
      warMeta: { result: "unknown", resultSource: "unknown", warLogEvidence, endTime: archiveEnd.toISOString() },
      fwa: { pointsAwarded: null },
    });
  });

  it.each([
    ["war start", { startTime: new Date("2026-04-01T00:00:00.000Z") }],
    ["opponent", { opponentTag: "#NEXT" }],
    ["war id", { warId: 100 }],
    ["clan", { clanTag: "#BBB222" }],
    ["end time", { endTime: new Date("2026-03-30T02:00:00.000Z") }],
    ["revision", { updatedAt: new Date("2026-03-30T01:06:00.000Z") }],
    ["row removed", null],
  ])("rejects archival when CurrentWar changed before commit: %s", async (_label, change) => {
    const { service } = buildService([]);
    const tx = configureCurrentWarRecheck(change && { ...persistedCurrentWar, ...change });

    await expect(service.persistWarEndHistory(makeArchiveInput())).rejects.toThrow(
      "current-war identity changed before archive",
    );
    expect(tx.currentWar.findUnique).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
  });

  it("archives every canonical war member, including zero-attack members", async () => {
    const order: string[] = [];
    const { service } = buildService(order);
    vi.restoreAllMocks();
    const createMany = vi.fn(async () => ({ count: 45 }));
    const tx = { clanWarParticipation: { createMany } };
    const participantRows = Array.from({ length: 45 }, (_, index) => ({
      playerTag: `#P${index + 1}`,
      playerName: `Player ${index + 1}`,
      playerPosition: index + 1,
    }));

    await (service as any).persistWarParticipationSnapshot({
      tx,
      guildId: "g1",
      warId: "99",
      clanTag: "#AAA111",
      opponentTag: "#OPP",
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
      warEndTime: new Date("2026-03-30T01:00:00.000Z"),
      matchType: "FWA",
      participantRows,
      attackRows: [{
        playerTag: "#P1",
        playerName: "Player 1",
        stars: 3,
        trueStars: 3,
        attackSeenAt: new Date("2026-03-30T00:30:00.000Z"),
      }],
    });

    const rows = createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(45);
    expect(rows.filter((row: any) => row.attacksUsed === 0)).toHaveLength(44);
    expect(rows.find((row: any) => row.playerTag === "#P2")).toMatchObject({ attacksUsed: 0, attacksMissed: 2, missedBoth: true, firstAttackAt: null });
    expect(rows.find((row: any) => row.playerTag === "#P1")).toMatchObject({ attacksUsed: 1, attacksMissed: 1, missedBoth: false });
  });

  it("preserves existing WarLookup payload and participation when re-entered without live attacks", async () => {
    const order: string[] = [];
    const { service, warPlanViolations } = buildService(order);
    const existingPayload = {
      warMeta: {
        warId: "99",
        clanTag: "#AAA111",
        opponentTag: "#OPP",
        state: "warEnded",
        startTime: "2026-03-30T00:00:00.000Z",
        synced: true,
      },
      clan: { members: [{ tag: "#P1" }] },
      compliance: {
        canonical: {
          participants: [
            {
              playerTag: "#P1",
              playerName: "Alpha",
              playerPosition: 1,
              attacksUsed: 2,
            },
          ],
          attacks: [
            {
              playerTag: "#P1",
              playerName: "Alpha",
              playerPosition: 1,
              defenderPosition: 1,
              stars: 3,
              trueStars: 3,
              attackOrder: 1,
              attackSeenAt: "2026-03-30T00:30:00.000Z",
            },
          ],
        },
      },
    };

    prismaMock.warAttacks.findFirst.mockResolvedValue({
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      guildId: "g1",
      inferredMatchType: false,
      matchType: "FWA",
      state: "notInWar",
      outcome: "WIN",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      startTime: new Date("2026-03-30T00:00:00.000Z"),
      endTime: new Date("2026-03-30T01:00:00.000Z"),
    });

    const tx = {
      $queryRaw: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("history_upsert");
          return [{ warId: 99 }];
        })
        .mockImplementationOnce(async () => {
          order.push("lookup_select");
          return [{ payload: existingPayload }];
        })
        .mockImplementationOnce(async () => [{ payload: existingPayload }]),
      $executeRaw: vi.fn(async () => {
        order.push("war_lookup_write");
        return 1;
      }),
      warPlanComplianceEvaluation: {
        findUnique: vi.fn(async () => null),
      },
    };
    prismaMock.$transaction.mockImplementation(async (fn: any) => {
      order.push("transaction_begin");
      const result = await fn(tx as any);
      order.push("transaction_end");
      return result;
    });
    prismaMock.warAttacks.updateMany.mockImplementation(async () => {
      order.push("war_attacks_update");
      return { count: 1 };
    });
    prismaMock.currentWar.updateMany.mockImplementation(async () => {
      order.push("current_war_update");
      return { count: 1 };
    });
    prismaMock.warAttacks.deleteMany.mockImplementation(async () => {
      order.push("war_attacks_delete");
      return { count: 1 };
    });
    prismaMock.currentWar.deleteMany.mockImplementation(async () => {
      order.push("current_war_delete");
      return { count: 1 };
    });

    await service.persistWarEndHistory({
      eventType: "war_ended",
      guildId: "g1",
      clanTag: "#AAA111",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      syncNumber: 10,
      notifyRole: null,
      fwaPoints: 100,
      opponentFwaPoints: 99,
      outcome: "WIN",
      matchType: "FWA",
      warStartFwaPoints: 100,
      warEndFwaPoints: 99,
      clanStars: 100,
      opponentStars: 99,
      prepStartTime: new Date("2026-03-29T12:00:00.000Z"),
      warStartTime: null,
    });

    expect(order).toEqual([
      "get_current_sync",
      "transaction_begin",
      "history_upsert",
      "evaluation_sync",
      "lookup_select",
      "war_lookup_write",
      "transaction_end",
      "current_war_update",
      "attach_war_id",
      "finalize_evaluation",
      "current_war_delete",
    ]);
    expect(warPlanViolations.finalizeEvaluation).toHaveBeenCalledTimes(1);
    expect(warPlanViolations.finalizeEvaluation).toHaveBeenCalledWith({
      guildId: "g1",
      warId: 99,
    });
    expect((service as any).persistWarParticipationSnapshot).not.toHaveBeenCalled();
    expect(prismaMock.warAttacks.findMany).toHaveBeenCalledTimes(2);
    expect(prismaMock.warAttacks.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
  });

  it("rolls back the archive transaction when re-entered without live attacks or an existing WarLookup", async () => {
    const order: string[] = [];
    const { service, warPlanViolations } = buildService(order);

    prismaMock.warAttacks.findFirst.mockResolvedValue({
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      guildId: "g1",
      inferredMatchType: false,
      matchType: "FWA",
      state: "inWar",
      outcome: "WIN",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      startTime: new Date("2026-03-30T00:00:00.000Z"),
      endTime: new Date("2026-03-30T01:00:00.000Z"),
    });

    const tx = {
      $queryRaw: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("history_upsert");
          return [{ warId: 99 }];
        })
        .mockImplementationOnce(async () => {
          order.push("lookup_select");
          return [];
        }),
      $executeRaw: vi.fn(async () => {
        order.push("war_lookup_write");
        return 1;
      }),
      warPlanComplianceEvaluation: {
        findUnique: vi.fn(async () => null),
      },
    };
    prismaMock.$transaction.mockImplementation(async (fn: any) => {
      order.push("transaction_begin");
      await expect(fn(tx as any)).rejects.toThrow("archive input missing live attacks");
      order.push("transaction_failed");
      throw new Error("archive input missing live attacks");
    });

    await expect(
      service.persistWarEndHistory({
        eventType: "war_ended",
        guildId: "g1",
        clanTag: "#AAA111",
        clanName: "Alpha",
        opponentTag: "#OPP",
        opponentName: "Beta",
        syncNumber: 10,
        notifyRole: null,
        fwaPoints: 100,
        opponentFwaPoints: 99,
        outcome: "WIN",
        matchType: "FWA",
        warStartFwaPoints: 100,
        warEndFwaPoints: 99,
        clanStars: 100,
        opponentStars: 99,
        prepStartTime: new Date("2026-03-29T12:00:00.000Z"),
        warStartTime: null,
      }),
    ).rejects.toThrow("archive input missing live attacks");

    expect(order).toEqual([
      "get_current_sync",
      "transaction_begin",
      "history_upsert",
      "evaluation_sync",
      "lookup_select",
      "transaction_failed",
    ]);
    expect(warPlanViolations.finalizeEvaluation).not.toHaveBeenCalled();
    expect((service as any).persistWarParticipationSnapshot).not.toHaveBeenCalled();
    expect(prismaMock.warAttacks.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.warAttacks.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.deleteMany).not.toHaveBeenCalled();
  });

  it("rolls back the archive transaction when participation persistence fails after WarLookup", async () => {
    const order: string[] = [];
    const { service, warPlanViolations } = buildService(order);

    prismaMock.warAttacks.findFirst.mockResolvedValue({
      warStartTime: new Date("2026-03-30T00:00:00.000Z"),
    });
    prismaMock.warAttacks.findMany.mockResolvedValue([
      {
        warId: 99,
        clanTag: "#AAA111",
        opponentClanTag: "#OPP",
        warStartTime: new Date("2026-03-30T00:00:00.000Z"),
        warEndTime: new Date("2026-03-30T01:00:00.000Z"),
        playerTag: "#P1",
        playerName: "Alpha",
        playerPosition: 1,
        attackOrder: 0,
        attackerTag: null,
        attackerName: null,
        attackerPosition: null,
        defenderTag: null,
        defenderName: null,
        defenderPosition: null,
        stars: 0,
        trueStars: 0,
        destruction: 0,
        attackSeenAt: new Date("2026-03-30T00:30:00.000Z"),
      },
    ]);
    prismaMock.currentWar.findFirst.mockResolvedValue({
      guildId: "g1",
      inferredMatchType: false,
      matchType: "FWA",
      state: "inWar",
      outcome: "WIN",
      clanName: "Alpha",
      opponentTag: "#OPP",
      opponentName: "Beta",
      startTime: new Date("2026-03-30T00:00:00.000Z"),
      endTime: new Date("2026-03-30T01:00:00.000Z"),
    });

    const tx = {
      $queryRaw: vi
        .fn()
        .mockImplementationOnce(async () => {
          order.push("history_upsert");
          return [{ warId: 99 }];
        })
        .mockImplementationOnce(async () => [
          {
            payload: {
              warMeta: {
                warId: "99",
                clanTag: "#AAA111",
                opponentTag: "#OPP",
                state: "warEnded",
                teamSize: 1,
                startTime: "2026-03-30T00:00:00.000Z",
                synced: true,
              },
              clan: { members: [{ tag: "#P1" }] },
              compliance: {
                canonical: {
                  participants: [{ playerTag: "#P1", attacksUsed: 0 }],
                  attacks: [],
                },
              },
            },
          },
        ]),
      $executeRaw: vi.fn(async () => {
        order.push("war_lookup_write");
        return 1;
      }),
      warPlanComplianceEvaluation: {
        findUnique: vi.fn(async () => null),
      },
    };
    prismaMock.$transaction.mockImplementation(async (fn: any) => {
      order.push("transaction_begin");
      await expect(fn(tx as any)).rejects.toThrow("participation failed");
      order.push("transaction_failed");
      throw new Error("participation failed");
    });
    prismaMock.warAttacks.updateMany.mockImplementation(async () => {
      order.push("war_attacks_update");
      return { count: 1 };
    });
    prismaMock.currentWar.updateMany.mockImplementation(async () => {
      order.push("current_war_update");
      return { count: 1 };
    });
    prismaMock.currentWar.deleteMany.mockImplementation(async () => {
      order.push("current_war_delete");
      return { count: 1 };
    });
    prismaMock.warAttacks.deleteMany.mockImplementation(async () => {
      order.push("war_attacks_delete");
      return { count: 1 };
    });
    vi.spyOn(service as any, "persistWarParticipationSnapshot").mockImplementation(
      async () => {
        order.push("participation_snapshot");
        throw new Error("participation failed");
      },
    );

    await expect(
      service.persistWarEndHistory({
        eventType: "war_ended",
        guildId: "g1",
        clanTag: "#AAA111",
        clanName: "Alpha",
        opponentTag: "#OPP",
        opponentName: "Beta",
        syncNumber: 10,
        notifyRole: null,
        fwaPoints: 100,
        opponentFwaPoints: 99,
        outcome: "WIN",
        matchType: "FWA",
        warStartFwaPoints: 100,
        warEndFwaPoints: 99,
        clanStars: 100,
        opponentStars: 99,
        prepStartTime: new Date("2026-03-29T12:00:00.000Z"),
        warStartTime: null,
      }),
    ).rejects.toThrow("participation failed");

    expect(order).toEqual([
      "get_current_sync",
      "transaction_begin",
      "history_upsert",
      "evaluation_sync",
      "war_lookup_write",
      "participation_snapshot",
      "transaction_failed",
    ]);
    expect(warPlanViolations.finalizeEvaluation).not.toHaveBeenCalled();
    expect(prismaMock.warAttacks.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
  });

  describe("historical recovery mode (#2279)", () => {
    const sqlText = (call: any[]) => (call[0]?.strings ?? []).join(" ") +
      (call[0]?.values ?? []).map((value: any) => value?.strings?.join(" ") ?? "").join(" ");

    function runRecovery(
      boundary = vi.fn(async () => {}),
      beforeCommit = vi.fn(async () => {}),
    ) {
      const order: string[] = [];
      const built = buildService(order);
      prismaMock.currentWar.updateMany.mockClear();
      prismaMock.currentWar.deleteMany.mockClear();
      prismaMock.currentWar.findFirst.mockClear();
      const tx = configureArchiveTransaction({
        stagedRows: [makeWarAttackRow("#P1")],
        durablePayload: makeArchivePayload({ tags: ["#P1"], teamSize: 1 }),
      });
      tx.$executeRaw.mockResolvedValue(1);
      prismaMock.$transaction.mockClear();
      const run = () =>
        built.service.persistWarEndHistory(
          makeArchiveInput({
            preserveCurrentWar: false,
            recovery: {
              actualOutcome: "LOSE",
              assertWriteBoundary: boundary,
              assertBeforeCommit: beforeCommit,
            },
          }),
        );
      return { ...built, tx, run, boundary, beforeCommit };
    }

    it("never reads or writes CurrentWar and never writes points records", async () => {
      const { run, pointsSync } = runRecovery();
      await expect(run()).resolves.toBe(99);
      expect(prismaMock.currentWar.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.currentWar.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.currentWar.deleteMany).not.toHaveBeenCalled();
      expect(pointsSync.attachWarId).not.toHaveBeenCalled();
    });

    it("inserts without overwriting, in a serializable transaction, with the official result", async () => {
      const { run, tx, boundary } = runRecovery();
      await run();
      expect(boundary).toHaveBeenCalledWith(tx);
      expect(sqlText(tx.$queryRaw.mock.calls[0])).toContain("ON CONFLICT DO NOTHING");
      expect(sqlText(tx.$queryRaw.mock.calls[0])).not.toContain("DO UPDATE");
      expect(sqlText(tx.$executeRaw.mock.calls[0])).not.toContain("DO UPDATE");
      expect(tx.$queryRaw.mock.calls[0][0].values).toContain("LOSE");
      expect(prismaMock.$transaction.mock.calls[0][1]).toMatchObject({
        isolationLevel: "Serializable",
      });
    });

    it("writes nothing when the transaction-boundary check fails", async () => {
      const { run, tx } = runRecovery(vi.fn(async () => {
        throw new Error("write_boundary:changed");
      }));
      await expect(run()).rejects.toThrow("write_boundary:changed");
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
    });

    it("verifies the written archive before staged evidence is deleted", async () => {
      const { run, tx, beforeCommit } = runRecovery();
      await run();
      expect(beforeCommit).toHaveBeenCalledWith(tx, 99);
      expect(beforeCommit.mock.invocationCallOrder[0]).toBeLessThan(
        tx.warAttacks.deleteMany.mock.invocationCallOrder[0],
      );
    });

    it("rolls back without deleting staged evidence when that verification fails", async () => {
      const { run, tx } = runRecovery(
        vi.fn(async () => {}),
        vi.fn(async () => {
          throw new Error("precommit_differs:clanDestruction");
        }),
      );
      await expect(run()).rejects.toThrow("precommit_differs");
      expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
    });

    it("aborts when history appeared before the insert", async () => {
      const { run, tx } = runRecovery();
      tx.$queryRaw.mockReset().mockResolvedValueOnce([]);
      await expect(run()).rejects.toThrow("recovery_history_conflict");
      expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
    });

    it("aborts when a lookup row already exists", async () => {
      const { run, tx } = runRecovery();
      tx.$executeRaw.mockResolvedValue(0);
      await expect(run()).rejects.toThrow("recovery_lookup_conflict");
      expect(tx.warAttacks.deleteMany).not.toHaveBeenCalled();
    });

    it("leaves live archival as an upsert that updates CurrentWar and points records", async () => {
      const { service, pointsSync } = buildService([]);
      prismaMock.currentWar.updateMany.mockClear();
      const tx = configureArchiveTransaction({
        stagedRows: [makeWarAttackRow("#P1")],
        durablePayload: makeArchivePayload({ tags: ["#P1"], teamSize: 1 }),
      });
      prismaMock.$transaction.mockClear();
      await service.persistWarEndHistory(makeArchiveInput({ preserveCurrentWar: true }));
      expect(sqlText(tx.$queryRaw.mock.calls[0])).toContain("DO UPDATE");
      expect(sqlText(tx.$executeRaw.mock.calls[0])).toContain("DO UPDATE");
      expect(prismaMock.currentWar.updateMany).toHaveBeenCalledTimes(1);
      expect(pointsSync.attachWarId).toHaveBeenCalledTimes(1);
      expect(prismaMock.$transaction.mock.calls[0][1]).toBeUndefined();
    });
  });
});
