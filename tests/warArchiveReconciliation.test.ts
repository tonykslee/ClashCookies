import { describe, expect, it, vi } from "vitest";
import { WarArchiveReconciliationService } from "../src/services/war-events/archiveReconciliation";
import { WarEventLogService } from "../src/services/WarEventLogService";

const WAR_START = new Date("2026-12-15T12:00:00.000Z");
const WAR_END = new Date("2026-12-16T12:00:00.000Z");
const NOW = new Date("2026-12-17T12:00:00.000Z");

function makePersistedStore() {
  const store: {
    staged: Array<Record<string, unknown>>;
    events: Array<Record<string, any>>;
    currentWar: Record<string, unknown>;
  } = {
    staged: [
      {
        warId: 81,
        clanTag: "#CLAN1",
        opponentClanTag: "#OPP1",
        warStartTime: WAR_START,
        warEndTime: WAR_END,
        warState: "inWar",
        playerTag: "#PLAYER1",
        attackOrder: 0,
        attackNumber: 0,
      },
    ],
    events: [],
    currentWar: {
      clanTag: "#CLAN1",
      state: "preparation",
      warId: 82,
      startTime: new Date("2026-12-16T12:00:00.000Z"),
      opponentTag: "#OPP2",
    },
  };

  const db = {
    $queryRaw: vi.fn(async () => {
      const event = store.events.find((row) => row.eventType === "war_archive_missing");
      if (event && event.payload?.status !== "observed") return [];
      const obligation = store.events.find((row) => row.eventType === "war_archive_obligation" && row.payload?.status === "observed");
      if (obligation) return [{
        warId: obligation.warId,
        clanTag: obligation.clanTag,
        opponentTag: obligation.payload.opponentTag,
        warStartTime: new Date(obligation.payload.warStartTime),
        warEndTime: obligation.payload.warEndTime ? new Date(obligation.payload.warEndTime) : null,
        expectedTeamSize: obligation.payload.expectedTeamSize,
      }];
      return [
        {
          warId: 81,
          clanTag: "#CLAN1",
          opponentTag: "#OPP1",
          warStartTime: WAR_START,
          warEndTime: WAR_END,
          expectedTeamSize: 1,
        },
      ];
    }),
    warAttacks: {
      findMany: vi.fn(async () => store.staged),
    },
    warEvent: {
      findUnique: vi.fn(async ({ where }: any) =>
        store.events.find(
          (row) =>
            row.warId === where.warId_clanTag_eventType.warId &&
            row.clanTag === where.warId_clanTag_eventType.clanTag &&
            row.eventType === where.warId_clanTag_eventType.eventType,
        ) ?? null,
      ),
      create: vi.fn(async ({ data }: any) => {
        if (
          store.events.some(
            (row) =>
              row.warId === data.warId &&
              row.clanTag === data.clanTag &&
              row.eventType === data.eventType,
          )
        ) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        const row = { ...data, createdAt: NOW };
        store.events.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const row = store.events.find(
          (candidate) =>
            candidate.warId === where.warId &&
            candidate.clanTag === where.clanTag &&
            candidate.eventType === where.eventType &&
            candidate.payload?.status === where.payload?.equals,
        );
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = store.events.find(
          (candidate) =>
            candidate.warId === where.warId_clanTag_eventType.warId &&
            candidate.clanTag === where.warId_clanTag_eventType.clanTag &&
            candidate.eventType === where.warId_clanTag_eventType.eventType,
        );
        if (!row) throw new Error("missing event");
        Object.assign(row, data);
        return row;
      }),
    },
  };
  return { db, store };
}

function makeService(
  db: any,
  sendAlert: ReturnType<typeof vi.fn>,
  getClanWarLogResult = vi.fn(async () => ({ status: "unavailable" as const, statusCode: 403 })),
) {
  return new WarArchiveReconciliationService({
    db,
    history: {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn(async () => null),
      isWarEndArchiveComplete: vi.fn(async () => false),
    },
    coc: { getClanWarLogResult },
    sendAlert: async (alert: any, claimBeforeSend: () => Promise<void>) => {
      await claimBeforeSend();
      return (await sendAlert(alert)) ? "SENT" : "UNKNOWN";
    },
    now: () => NOW,
  });
}

describe("war archive reconciliation consumer", () => {
  it("runs durable archive reconciliation after the current war has already advanced", async () => {
    const service = new WarEventLogService(
      { channels: { fetch: vi.fn() } } as any,
      {} as any,
    );
    const reconcile = vi.fn().mockResolvedValue({
      examined: 1,
      archived: 0,
      alerted: 1,
      unknown: 0,
    });
    (service as any).findSubscriptionByGuildAndTag = vi.fn().mockResolvedValue({
      guildId: "guild-1",
      clanTag: "#CLAN1",
      channelId: "channel-1",
      notify: true,
      pingRole: false,
      inferredMatchType: true,
      notifyRole: null,
      clanName: "Clan",
      warId: 82,
      startTime: new Date("2026-12-16T12:00:00.000Z"),
      state: "preparation",
      opponentTag: "#OPP2",
    });
    (service as any).buildPollSyncContext = vi.fn().mockResolvedValue({
      previousSync: 1,
      activeSync: null,
      activeWarCycleContextByGuildId: new Map(),
    });
    (service as any).processSubscription = vi.fn().mockResolvedValue(false);
    (service as any).archiveReconciliation = { reconcile };

    await service.pollClan({ guildId: "guild-1", clanTag: "#CLAN1" });

    expect(reconcile).toHaveBeenCalledWith({ guildId: "guild-1", clanTag: "#CLAN1" });
  });

  it("detects the exact missing war after CurrentWar rollover and restart, once", async () => {
    const { db, store } = makePersistedStore();
    const sendAlert = vi.fn(async () => true);
    const firstRuntime = makeService(db, sendAlert);

    await firstRuntime.recordObservedWar({
      guildId: "guild-1", warId: 81, clanTag: "#CLAN1", opponentTag: "#OPP1",
      warStartTime: WAR_START, warEndTime: WAR_END, expectedTeamSize: 1,
    });
    store.events[0].createdAt = new Date(NOW.getTime() - 16 * 60_000);

    await firstRuntime.reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    const restartedRuntime = makeService(db, sendAlert);
    await restartedRuntime.reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });

    expect(store.currentWar.startTime).not.toEqual(WAR_START);
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert.mock.calls[0][0]).toMatchObject({
      warId: 81,
      clanTag: "#CLAN1",
      opponentTag: "#OPP1",
      warStartTime: WAR_START,
      evidence: "UNKNOWN",
    });
    expect(store.staged[0].warState).toBe("inWar");
  });

  it("does not overwrite an existing exact-war obligation when observed again", async () => {
    const { db, store } = makePersistedStore();
    const service = makeService(db, vi.fn(async () => true));
    await service.recordObservedWar({
      guildId: "guild-1", warId: 81, clanTag: "#CLAN1", opponentTag: "#OPP1",
      warStartTime: WAR_START, warEndTime: WAR_END, expectedTeamSize: 1,
    });
    const original = structuredClone(store.events[0].payload);
    await service.recordObservedWar({
      guildId: "guild-1", warId: 81, clanTag: "#CLAN1", opponentTag: "#OPP1",
      warStartTime: WAR_START, warEndTime: WAR_END, expectedTeamSize: 1,
    });
    expect(store.events).toHaveLength(1);
    expect(store.events[0].payload).toEqual(original);
  });

  it("does not alert when the exact archive is present and complete", async () => {
    const { db } = makePersistedStore();
    const sendAlert = vi.fn(async () => true);
    const service = new WarArchiveReconciliationService({
      db,
      history: {
        resolveExactCanonicalWarEndedHistoryRow: vi.fn(async () => ({ warId: 81 })),
        isWarEndArchiveComplete: vi.fn(async () => true),
      },
      coc: { getClanWarLogResult: vi.fn() },
      sendAlert,
      now: () => NOW,
    });

    await service.reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("does not treat unavailable war-log evidence as proof that the war did not exist", async () => {
    const { db } = makePersistedStore();
    const sendAlert = vi.fn(async () => true);
    const getClanWarLogResult = vi.fn(async () => ({
      status: "unavailable" as const,
      statusCode: 500,
    }));

    await makeService(db, sendAlert, getClanWarLogResult).reconcile({
      guildId: "guild-1",
      clanTag: "#CLAN1",
    });

    expect(getClanWarLogResult).toHaveBeenCalledOnce();
    expect(sendAlert).toHaveBeenCalledOnce();
    expect(sendAlert.mock.calls[0][0].evidence).toBe("UNKNOWN");
  });

  it("keeps an ambiguous Discord delivery terminal so reconciliation cannot duplicate it", async () => {
    const { db, store } = makePersistedStore();
    const sendAlert = vi.fn(async () => "UNKNOWN" as const);
    const service = new WarArchiveReconciliationService({
      db,
      history: {
        resolveExactCanonicalWarEndedHistoryRow: vi.fn(async () => null),
        isWarEndArchiveComplete: vi.fn(async () => false),
      },
      coc: {
        getClanWarLogResult: vi.fn(async () => ({ status: "unavailable" as const, statusCode: null })),
      },
      sendAlert: async (alert, claimBeforeSend) => {
        await claimBeforeSend();
        return sendAlert(alert);
      },
      now: () => NOW,
    });

    await service.reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    await makeService(db, vi.fn(async () => true)).reconcile({
      guildId: "guild-1",
      clanTag: "#CLAN1",
    });

    expect(sendAlert).toHaveBeenCalledOnce();
    expect(store.events[0].payload.status).toBe("delivery_unknown");
  });
});
