import { describe, expect, it, vi } from "vitest";
import {
  parseSkipCorrections,
  SkipRecordCorrectionService,
} from "../src/services/SkipRecordCorrectionService";

const fromStart = new Date("2026-01-02T10:00:00.000Z");
const toStart = new Date("2026-01-04T10:00:00.000Z");

const raw = (overrides: Record<string, unknown> = {}) => ({
  clanTag: "#AAA111",
  warId: 700,
  fromSyncNumber: 8,
  fromWarStartTime: fromStart.toISOString(),
  toSyncNumber: 10,
  ...overrides,
});

const mailConfig = (warId = 700) => ({
  version: 1,
  displayOrder: 3,
  data: { lastWarId: "55", skipSyncHistory: { warId, warStartUnix: 1, opponentTag: "SKIP" } },
});

function setup(options: { row?: Record<string, unknown> | null; occupied?: unknown; config?: unknown; currentWars?: unknown[] } = {}) {
  const state = {
    row:
      options.row === null
        ? null
        : {
            warId: 700,
            clanTag: "#AAA111",
            matchType: "SKIP",
            opponentTag: "#SKIP",
            syncNumber: 8,
            warStartTime: fromStart,
            ...options.row,
          },
    config: options.config === undefined ? mailConfig() : options.config,
  };
  const db: any = {
    currentWar: {
      findMany: vi.fn().mockResolvedValue(options.currentWars ?? [{ guildId: "guild-1" }]),
    },
    clanWarHistory: {
      findUnique: vi.fn(async () => state.row),
      findFirst: vi.fn().mockResolvedValue(options.occupied ?? null),
      updateMany: vi.fn(async ({ data }: any) => {
        Object.assign(state.row as object, data);
        return { count: 1 };
      }),
    },
    syncCycle: { findUnique: vi.fn().mockResolvedValue({ syncTime: toStart }) },
    trackedClan: {
      findUnique: vi.fn(async () => ({ mailConfig: state.config })),
      update: vi.fn(async ({ data }: any) => {
        state.config = data.mailConfig;
      }),
    },
  };
  db.$transaction = vi.fn(async (work: any) => work(db));
  return { db, state, service: new SkipRecordCorrectionService(db) };
}

const plan = async (service: SkipRecordCorrectionService, correction = raw()) =>
  (await service.run("guild-1", parseSkipCorrections([correction]), { apply: false }))[0];

const apply = async (service: SkipRecordCorrectionService, planFingerprint?: string) =>
  (
    await service.run("guild-1", parseSkipCorrections([raw({ planFingerprint })]), { apply: true })
  )[0];

describe("SKIP record correction", () => {
  it("plans without writing", async () => {
    const { db, service } = setup();
    const result = await plan(service);
    expect(result.status).toBe("ready");
    expect(result.review).toMatchObject({
      to: { syncNumber: 10, warStartTime: toStart.toISOString() },
      clearsSavedSkipReference: true,
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("moves the row, clears only its saved reference, and is repeatable", async () => {
    const { db, state, service } = setup();
    const { planFingerprint } = await plan(service);
    expect((await apply(service, planFingerprint)).status).toBe("corrected");
    expect(state.row).toMatchObject({ syncNumber: 10, warStartTime: toStart });
    expect(state.config).toEqual({
      version: 1,
      displayOrder: 3,
      data: { lastWarId: "55", skipSyncHistory: null },
    });
    expect((await apply(service, planFingerprint)).status).toBe("already_corrected");
    expect(db.clanWarHistory.updateMany).toHaveBeenCalledTimes(1);
  });

  it("leaves a reference to another row alone", async () => {
    const { db, service } = setup({ config: mailConfig(999) });
    const { planFingerprint } = await plan(service);
    expect((await apply(service, planFingerprint)).status).toBe("corrected");
    expect(db.trackedClan.update).not.toHaveBeenCalled();
  });

  it("requires the reviewed fingerprint to apply", async () => {
    const { db, service } = setup();
    expect((await apply(service)).reasons).toEqual(["approved_plan_fingerprint_required"]);
    expect((await apply(service, "0".repeat(64))).reasons).toEqual(["plan_fingerprint_differs"]);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    [{ row: null }, "skip_record_not_found"],
    [{ row: { matchType: "BL" } }, "skip_record_not_found"],
    [{ row: { syncNumber: 9 } }, "skip_record_differs_from_input"],
    [{ occupied: { warId: 5 } }, "destination_sync_already_has_history"],
    [{ currentWars: [{ guildId: "other" }] }, "guild_does_not_solely_track_clan"],
  ])("blocks %j", async (options, reason) => {
    const { service } = setup(options);
    expect(await plan(service)).toMatchObject({ status: "blocked", reasons: [reason] });
  });

  it("writes nothing when the row changes before the transaction", async () => {
    const { db, state, service } = setup();
    const { planFingerprint } = await plan(service);
    db.$transaction.mockImplementationOnce(async (work: any) => {
      (state.row as any).syncNumber = 9;
      return work(db);
    });
    expect((await apply(service, planFingerprint)).status).toBe("failed");
    expect(db.clanWarHistory.updateMany).not.toHaveBeenCalled();
  });

  it("rejects malformed input", () => {
    expect(() => parseSkipCorrections([raw({ warId: "700" })])).toThrow("warId");
    expect(() => parseSkipCorrections([raw({ fromWarStartTime: "2026-01-02" })])).toThrow("UTC");
    expect(parseSkipCorrections(undefined)).toEqual([]);
  });
});
