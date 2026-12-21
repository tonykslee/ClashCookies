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
      const obligations = store.events
        .filter((row) => row.eventType === "war_archive_obligation" && row.payload?.status === "observed")
        .map((obligation) => ({
          warId: obligation.warId,
          guildId: obligation.payload.guildId,
          hasObligation: true,
          clanTag: obligation.clanTag,
          opponentTag: obligation.payload.opponentTag,
          warStartTime: new Date(obligation.payload.warStartTime),
          warEndTime: obligation.payload.warEndTime ? new Date(obligation.payload.warEndTime) : null,
          expectedTeamSize: obligation.payload.expectedTeamSize,
          lastReconciledAt: obligation.payload.lastReconciledAt ?? null,
          observedAt: obligation.createdAt,
        }))
        .sort((a, b) => Number(a.lastReconciledAt !== null) - Number(b.lastReconciledAt !== null)
          || String(a.lastReconciledAt ?? "").localeCompare(String(b.lastReconciledAt ?? ""))
          || a.observedAt.getTime() - b.observedAt.getTime()
          || a.warId - b.warId)
        .slice(0, 50);
      if (obligations.length) return obligations;
      return store.staged.map((row: any) => ({
          warId: 81,
          guildId: "guild-1",
          hasObligation: false,
          clanTag: row.clanTag,
          opponentTag: row.opponentClanTag,
          warStartTime: row.warStartTime,
          warEndTime: row.warEndTime,
          expectedTeamSize: 1,
          lastReconciledAt: null,
          observedAt: row.createdAt ?? NOW,
        }));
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

  it("resolves an unknown live ID only from one exact staged war and fails closed otherwise", async () => {
    const { db, store } = makePersistedStore();
    const service = makeService(db, vi.fn(async () => true));
    const resolved = await service.recordObservedWar({
      guildId: "guild-1", warId: null, clanTag: "#CLAN1", opponentTag: "#OPP1",
      warStartTime: WAR_START, warEndTime: WAR_END, expectedTeamSize: 1,
    });
    expect(resolved).toBe(81);
    expect(store.events[0]).toMatchObject({ warId: 81, payload: { status: "observed", guildId: "guild-1" } });

    store.events.length = 0;
    store.staged = [];
    await expect(service.recordObservedWar({
      guildId: "guild-1", warId: null, clanTag: "#CLAN1", opponentTag: "#OPP1",
      warStartTime: WAR_START, warEndTime: WAR_END, expectedTeamSize: 1,
    })).rejects.toThrow("war ID unresolved; archive evidence remains pending");
    expect(store.events).toHaveLength(0);
  });

  it("keeps an unresolved obligation when exact staged evidence has conflicting war IDs", async () => {
    const { db, store } = makePersistedStore();
    db.$queryRaw.mockResolvedValueOnce([{ warId: 81 }, { warId: 82 }] as any);
    const service = makeService(db, vi.fn(async () => true));

    await expect(service.recordObservedWar({
      guildId: "guild-1",
      warId: null,
      clanTag: "#CLAN1",
      opponentTag: "#OPP1",
      warStartTime: WAR_START,
      warEndTime: WAR_END,
      expectedTeamSize: 1,
    })).rejects.toThrow("war ID unresolved; archive evidence remains pending");

    expect(db.$queryRaw).toHaveBeenCalledOnce();
    expect(store.events).toHaveLength(0);
  });

  it.each([0, -1])("rejects nonpositive staged war IDs (%i)", async (stagedWarId) => {
    const { db, store } = makePersistedStore();
    db.$queryRaw.mockResolvedValueOnce([{ warId: stagedWarId }] as any);
    const service = makeService(db, vi.fn(async () => true));

    await expect(service.recordObservedWar({
      guildId: "guild-1",
      warId: null,
      clanTag: "#CLAN1",
      opponentTag: "#OPP1",
      warStartTime: WAR_START,
      warEndTime: WAR_END,
      expectedTeamSize: 1,
    })).rejects.toThrow("war ID unresolved; archive evidence remains pending");
    expect(store.events).toHaveLength(0);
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
    expect(store.events.find((row) => row.eventType === "war_archive_missing")?.payload.status).toBe("delivery_unknown");
  });

  it("advances a bounded persisted batch across polls and restart despite blocked candidates", async () => {
    const { db, store } = makePersistedStore();
    store.staged = [];
    const base = new Date("2026-12-01T00:00:00.000Z");
    const startFor = (id: number) => new Date(base.getTime() + id * 60_000);
    for (let id = 1; id <= 55; id += 1) {
      await db.warEvent.create({
        data: {
          warId: id,
          clanTag: "#CLAN1",
          eventType: "war_archive_obligation",
          payload: {
            kind: "war_archive_obligation",
            status: "observed",
            guildId: "guild-1",
            warId: id,
            clanTag: "#CLAN1",
            opponentTag: "#OPP1",
            warStartTime: startFor(id).toISOString(),
            warEndTime: new Date(startFor(id).getTime() + 24 * 60 * 60_000).toISOString(),
            expectedTeamSize: 1,
          },
        },
      });
      store.events.at(-1)!.createdAt = new Date("2026-12-02T00:00:00.000Z");
    }
    await db.warEvent.create({
      data: {
        warId: 40,
        clanTag: "#CLAN1",
        eventType: "war_archive_missing",
        payload: {
          kind: "war_archive_missing",
          status: "alerted",
          guildId: "another-guild",
          warId: 40,
          clanTag: "#CLAN1",
          opponentTag: "#OPP1",
          warStartTime: startFor(40).toISOString(),
          warEndTime: new Date(startFor(40).getTime() + 24 * 60 * 60_000).toISOString(),
        },
      },
    });

    const resolvedIds: number[] = [];
    const sendAlert = vi.fn(async (alert: any, claimBeforeSend: () => Promise<void>) => {
      await claimBeforeSend();
      return alert.warId === 3 ? "NOT_ATTEMPTED" as const : "SENT" as const;
    });
    const history = {
      resolveExactCanonicalWarEndedHistoryRow: vi.fn(async ({ warStartTime }: any) => {
        const id = Math.round((warStartTime.getTime() - base.getTime()) / 60_000);
        resolvedIds.push(id);
        if (id === 1 || id === 2) throw new Error("temporarily unavailable");
        return { warId: 2000 + id };
      }),
      isWarEndArchiveComplete: vi.fn(async ({ warId }: any) => warId >= 2016 && warId <= 2030),
    };
    const makeRuntime = () => new WarArchiveReconciliationService({
      db,
      history: history as any,
      coc: { getClanWarLogResult: vi.fn(async () => ({ status: "unavailable" as const, statusCode: 503 })) } as any,
      sendAlert,
      now: () => NOW,
      warn: vi.fn(),
    });

    await makeRuntime().reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    expect(resolvedIds).toHaveLength(50);
    expect(resolvedIds).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(store.events.find((row) => row.eventType === "war_archive_obligation" && row.warId === 16)?.payload)
      .toMatchObject({ status: "archived", canonicalArchiveWarId: 2016 });
    expect(store.events.find((row) => row.eventType === "war_archive_obligation" && row.warId === 40)?.payload)
      .toMatchObject({ status: "observed", lastReconciledAt: expect.any(String) });

    const afterRestart = makeRuntime();
    await afterRestart.reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    expect(resolvedIds.slice(50, 55)).toEqual([51, 52, 53, 54, 55]);

    const beforeThirdPoll = resolvedIds.length;
    await makeRuntime().reconcile({ guildId: "guild-1", clanTag: "#CLAN1" });
    expect(resolvedIds.slice(beforeThirdPoll)).toEqual([
      51, 52, 53, 54, 55,
      ...Array.from({ length: 15 }, (_, index) => index + 1),
      ...Array.from({ length: 20 }, (_, index) => index + 31),
    ]);
    expect(resolvedIds.slice(beforeThirdPoll)).not.toContain(16);
    expect(sendAlert.mock.calls.filter(([alert]) => alert.warId === 3)).toHaveLength(3);
  });
});
