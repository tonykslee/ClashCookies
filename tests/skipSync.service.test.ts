import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/prisma", () => ({ prisma: {} }));
// The in-memory database hands out its own next ID, as the sequence does in production.
vi.mock("../src/services/war-events/warIdAllocator", () => ({
  nextWarId: vi.fn(async () => undefined),
  // The PostgreSQL suite covers every holder; here only the archive can hold an ID.
  isHeldByAnotherWar: vi.fn(async (db: any, warId: number) =>
    Boolean(await db.clanWarHistory.findUnique({ where: { warId } })),
  ),
}));

import {
  encodeSkipSyncToken,
  findSkippedClans,
  recordSkipSync,
  resolveSkipSyncTarget,
  undoSkipSync,
  type SkipSyncDb,
} from "../src/services/SkipSyncService";

const GUILD = "guild-1";
const CLAN = "#R80L8VYG";
const SYNC_598 = new Date("2026-12-04T14:00:00.000Z");
const SYNC_599 = new Date("2026-12-06T14:00:00.000Z");
const during598 = new Date("2026-12-05T00:00:00.000Z");
const during599 = new Date("2026-12-07T00:00:00.000Z");
const token598 = encodeSkipSyncToken({ syncNumber: 598, syncTime: SYNC_598 });
const token599 = encodeSkipSyncToken({ syncNumber: 599, syncTime: SYNC_599 });
const notInWar = { state: "notInWar" };

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as Row[]).some((option) => matches(row, option));
    const actual = row[key] ?? null;
    if (expected instanceof Date) return actual?.getTime() === expected.getTime();
    if (expected && typeof expected === "object") {
      if ("in" in expected) return expected.in.includes(actual);
      if ("notIn" in expected) return !expected.notIn.includes(actual);
      if (actual === null) return false;
      return Object.entries(expected).every(([op, value]: [string, any]) => {
        if (op === "gte") return actual >= value;
        if (op === "gt") return actual > value;
        if (op === "lte") return actual <= value;
        throw new Error(`unsupported operator ${op}`);
      });
    }
    return actual === expected;
  });
}

/** In-memory stand-in with per-key transaction locks and rollback. */
function createDb() {
  const state = {
    schedules: [
      { guildId: GUILD, syncTime: SYNC_598, status: "PUBLISHED" },
      { guildId: GUILD, syncTime: SYNC_599, status: "PUBLISHED" },
    ] as Row[],
    cycles: [
      { guildId: GUILD, syncNumber: 598, syncTime: SYNC_598 },
      { guildId: GUILD, syncNumber: 599, syncTime: SYNC_599 },
    ] as Row[],
    history: [] as Row[],
    currentWars: [{ guildId: GUILD, clanTag: CLAN, prepStartTime: null, startTime: null }] as Row[],
    clans: [{ tag: CLAN, mailConfig: null }] as Row[],
    nextWarId: 100,
    failClanUpdate: false,
  };
  const locks = new Map<string, Promise<void>>();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const many = async (rows: Row[], where?: Row) => {
    await tick();
    return rows.filter((row) => matches(row, where)).map((row) => ({ ...row }));
  };
  const tables = {
    scheduledSyncPost: {
      findFirst: async ({ where }: Row) =>
        (await many(state.schedules, where)).sort((a, b) => b.syncTime - a.syncTime)[0] ?? null,
    },
    syncCycle: {
      findUnique: async ({ where }: Row) =>
        (await many(state.cycles, where.guildId_syncTime))[0] ?? null,
    },
    clanWarHistory: {
      findMany: ({ where }: Row) => many(state.history, where),
      findUnique: async ({ where }: Row) => (await many(state.history, where))[0] ?? null,
      create: async ({ data }: Row) => {
        await tick();
        const row = { prepStartTime: null, ...data, warId: data.warId ?? state.nextWarId++ };
        const duplicate = state.history.some(
          (other) =>
            other.warId === row.warId ||
            matches(other, {
              warStartTime: row.warStartTime,
              clanTag: row.clanTag,
              opponentTag: row.opponentTag,
            }),
        );
        if (duplicate) throw new Error("unique constraint");
        state.history.push(row);
        return { warId: row.warId };
      },
      deleteMany: async ({ where }: Row) => {
        await tick();
        const kept = state.history.filter((row) => !matches(row, where));
        const count = state.history.length - kept.length;
        state.history = kept;
        return { count };
      },
    },
    currentWar: {
      findMany: ({ where }: Row) => many(state.currentWars, where),
      findUnique: async ({ where }: Row) =>
        (await many(state.currentWars, where.clanTag_guildId))[0] ?? null,
    },
    trackedClan: {
      findUnique: async ({ where }: Row) => (await many(state.clans, where))[0] ?? null,
      update: async ({ where, data }: Row) => {
        await tick();
        if (state.failClanUpdate) throw new Error("update failed");
        Object.assign(state.clans.find((row) => matches(row, where))!, data);
      },
    },
  };
  const db = {
    ...tables,
    $transaction: async (run: (tx: any) => Promise<unknown>) => {
      let release = () => {};
      let snapshot: { history: Row[]; clans: Row[] } | null = null;
      const tx = {
        ...tables,
        $executeRaw: async (_sql: TemplateStringsArray, key: string) => {
          const previous = locks.get(key) ?? Promise.resolve();
          locks.set(key, new Promise<void>((resolve) => (release = resolve)));
          await previous;
          snapshot = {
            history: state.history.map((row) => ({ ...row })),
            clans: state.clans.map((row) => ({ ...row })),
          };
        },
      };
      try {
        return await run(tx);
      } catch (error) {
        if (snapshot) Object.assign(state, snapshot);
        throw error;
      } finally {
        release();
      }
    },
  };
  return { state, db: db as unknown as SkipSyncDb };
}

let state: ReturnType<typeof createDb>["state"];
let db: SkipSyncDb;

beforeEach(() => {
  ({ state, db } = createDb());
});

const record = (now: Date, syncToken: string, liveWar: any = notInWar) =>
  recordSkipSync(
    { guildId: GUILD, clanTag: "R80L8VYG", clanName: "Rocky Road", syncToken, liveWar, now },
    db,
  );
const undo = (now: Date, syncToken: string) =>
  undoSkipSync({ guildId: GUILD, clanTag: "R80L8VYG", syncToken, now }, db);
const realWar = (overrides: Row = {}): Row => ({
  warId: 7,
  clanTag: CLAN,
  matchType: "FWA",
  syncNumber: 598,
  prepStartTime: new Date("2026-12-04T14:20:00.000Z"),
  warStartTime: new Date("2026-12-05T13:20:00.000Z"),
  opponentTag: "#OPP",
  ...overrides,
});

describe("resolveSkipSyncTarget", () => {
  const resolve = (now: Date) => resolveSkipSyncTarget(GUILD, now, db as any);

  it("uses the latest started sync however long ago it started", async () => {
    await expect(resolve(new Date("2026-12-30T00:00:00.000Z"))).resolves.toEqual({
      ok: true,
      target: { syncNumber: 599, syncTime: SYNC_599 },
    });
  });

  it("declines instead of using an older numbered sync", async () => {
    state.cycles.pop();
    await expect(resolve(during599)).resolves.toEqual({
      ok: false,
      reason: "sync_number_unavailable",
    });
  });

  it("declines when a later schedule was cancelled or none has started", async () => {
    state.schedules[1].status = "CANCELLED";
    await expect(resolve(during599)).resolves.toEqual({
      ok: false,
      reason: "later_sync_cancelled",
    });
    await expect(resolve(new Date("2026-12-01T00:00:00.000Z"))).resolves.toEqual({
      ok: false,
      reason: "no_started_sync",
    });
  });
});

describe("recordSkipSync", () => {
  it("records consecutive skipped syncs as separate rows", async () => {
    await expect(record(during598, token598)).resolves.toMatchObject({ status: "recorded" });
    await expect(record(during599, token599)).resolves.toMatchObject({ status: "recorded" });

    expect(state.history).toEqual([
      expect.objectContaining({
        syncNumber: 598,
        warStartTime: SYNC_598,
        matchType: "SKIP",
        clanTag: CLAN,
        opponentTag: "#SKIP",
      }),
      expect.objectContaining({ syncNumber: 599, warStartTime: SYNC_599 }),
    ]);
    expect(state.history[0].warId).not.toBe(state.history[1].warId);
  });

  it("rejects a confirmation delayed past the next sync boundary", async () => {
    await expect(record(during599, token598)).resolves.toEqual({
      status: "declined",
      reason: "sync_changed",
    });
    expect(state.history).toEqual([]);
  });

  it("writes one row for concurrent confirmations", async () => {
    const results = await Promise.all([
      record(during598, token598),
      record(during598, token598),
      record(during598, token598),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([
      "already_recorded",
      "already_recorded",
      "recorded",
    ]);
    expect(state.history).toHaveLength(1);
  });

  it("keeps the warId when the same sync is recorded again after Undo", async () => {
    await record(during598, token598);
    const warId = state.history[0].warId;
    await undo(during598, token598);
    await record(during598, token598);

    expect(state.history.map((row) => row.warId)).toEqual([warId]);
  });

  it("does not reuse or move a reference saved for another sync", async () => {
    const earlier = { warId: 5, clanTag: CLAN, matchType: "SKIP", syncNumber: 590, prepStartTime: null,
      warStartTime: new Date("2026-11-20T14:00:00.000Z"), opponentTag: "#SKIP" };
    state.history.push({ ...earlier });
    state.clans[0].mailConfig = {
      version: 1,
      data: {
        lastPostedMessageId: "keep-me",
        skipSyncHistory: { warId: 5, warStartUnix: 1795183200, opponentTag: "SKIP" },
      },
    };

    await record(during598, token598);

    expect(state.history[0]).toEqual(earlier);
    expect(state.history[1].warId).not.toBe(5);
    expect(state.clans[0].mailConfig.data).toMatchObject({
      lastPostedMessageId: "keep-me",
      skipSyncHistory: { warId: state.history[1].warId },
    });
  });

  it("keeps stored mail settings that predate the versioned wrapper", async () => {
    state.clans[0].mailConfig = { lastPostedMessageId: "keep-me" };

    await record(during598, token598);

    expect(state.clans[0].mailConfig).toEqual({
      version: 1,
      data: {
        lastPostedMessageId: "keep-me",
        skipSyncHistory: {
          warId: state.history[0].warId,
          warStartUnix: SYNC_598.getTime() / 1000,
          opponentTag: "SKIP",
        },
      },
    });
  });

  it.each([
    ["history numbered for the sync", () => state.history.push(realWar())],
    ["unnumbered history begun after the sync", () =>
      state.history.push(realWar({ syncNumber: null, matchType: "MM" }))],
    ["a CurrentWar begun after the sync", () =>
      (state.currentWars[0].prepStartTime = new Date("2026-12-04T14:20:00.000Z"))],
  ])("never overwrites a war: %s", async (_name, arrange) => {
    arrange();
    const before = state.history.map((row) => ({ ...row }));

    await expect(record(during598, token598)).resolves.toEqual({
      status: "declined",
      reason: "sync_has_war",
    });
    expect(state.history).toEqual(before);
  });

  it("allows a skip when the only war belongs to the previous sync", async () => {
    state.history.push(realWar());
    state.currentWars[0].prepStartTime = realWar().prepStartTime;

    await expect(
      record(during599, token599, {
        state: "warEnded",
        preparationStartTime: "20261204T142000.000Z",
      }),
    ).resolves.toMatchObject({ status: "recorded" });
  });

  it.each([
    ["preparation", { state: "preparation" }, "clan_in_war"],
    ["battle day", { state: "inWar" }, "clan_in_war"],
    ["an ended war of this sync", { state: "warEnded", preparationStartTime: "20261204T142000.000Z" }, "sync_has_war"],
    ["a failed lookup", null, "live_war_unverified"],
  ])("rechecks the live war at confirmation: %s", async (_name, liveWar, reason) => {
    await expect(record(during598, token598, liveWar)).resolves.toEqual({
      status: "declined",
      reason,
    });
    expect(state.history).toEqual([]);
  });

  it("requires a correction for a SKIP row of this sync at the wrong time", async () => {
    state.history.push(
      realWar({ matchType: "SKIP", prepStartTime: null, opponentTag: "#SKIP",
        warStartTime: new Date("2026-12-01T14:38:41.000Z") }),
    );

    await expect(record(during598, token598)).resolves.toEqual({
      status: "declined",
      reason: "conflicting_skip_record",
    });
    expect(state.history).toHaveLength(1);
  });

  it.each([
    ["no CurrentWar row", () => (state.currentWars = [])],
    ["another guild also tracks the clan", () =>
      state.currentWars.push({ guildId: "guild-2", clanTag: CLAN })],
  ])("is scoped to guild ownership: %s", async (_name, arrange) => {
    arrange();

    await expect(record(during598, token598)).resolves.toEqual({
      status: "declined",
      reason: "clan_not_owned_by_guild",
    });
    expect(state.history).toEqual([]);
  });

  it("rolls the history row back when the reference cannot be saved", async () => {
    state.failClanUpdate = true;

    await expect(record(during598, token598)).rejects.toThrow("update failed");
    expect(state.history).toEqual([]);
  });

  it("never changes CurrentWar, so the next actual war is unaffected", async () => {
    const before = state.currentWars.map((row) => ({ ...row }));
    await record(during598, token598);
    await undo(during598, token598);
    await record(during598, token598);
    expect(state.currentWars).toEqual(before);

    // The clan joins the next sync: the skip stays as history and no longer applies.
    state.currentWars[0].prepStartTime = new Date("2026-12-06T14:20:00.000Z");
    await expect(findSkippedClans(GUILD, [CLAN], during599, db as any)).resolves.toMatchObject({
      clanTags: new Set(),
    });
    await expect(record(during599, token599, { state: "preparation" })).resolves.toMatchObject({
      reason: "clan_in_war",
    });
    expect(state.history).toHaveLength(1);
  });
});

describe("undoSkipSync", () => {
  it("is idempotent and removes only the bound sync's SKIP row", async () => {
    await record(during598, token598);
    await record(during599, token599);
    state.history.push(realWar({ warId: 8, clanTag: "#OTHER", syncNumber: 599 }));

    await expect(undo(during599, token599)).resolves.toMatchObject({ status: "removed" });
    await expect(undo(during599, token599)).resolves.toMatchObject({
      status: "already_removed",
    });
    expect(state.history.map((row) => [row.clanTag, row.syncNumber])).toEqual([
      [CLAN, 598],
      ["#OTHER", 599],
    ]);
  });

  it("rejects a stale Undo after the next sync starts", async () => {
    await record(during598, token598);

    await expect(undo(during599, token598)).resolves.toEqual({
      status: "declined",
      reason: "sync_changed",
    });
    expect(state.history).toHaveLength(1);
  });

  it("never deletes a war record, even one the saved reference points at", async () => {
    state.history.push(realWar());
    state.clans[0].mailConfig = {
      version: 1,
      data: { skipSyncHistory: { warId: 7, warStartUnix: SYNC_598.getTime() / 1000 } },
    };

    await expect(undo(during598, token598)).resolves.toMatchObject({
      status: "already_removed",
    });
    expect(state.history).toHaveLength(1);
  });

  it("settles concurrent Confirm and Undo without duplicates", async () => {
    await record(during598, token598);

    const results = await Promise.all([
      undo(during598, token598),
      record(during598, token598),
      undo(during598, token598),
    ]);

    expect(results.map((result) => result.status)).toEqual(["removed", "recorded", "removed"]);
    expect(state.history).toEqual([]);
  });
});

describe("findSkippedClans", () => {
  it("reports SKIP only from the latest started sync's record", async () => {
    await record(during598, token598);

    await expect(findSkippedClans(GUILD, [CLAN], during598, db as any)).resolves.toEqual({
      syncToken: token598,
      clanTags: new Set(["R80L8VYG"]),
    });
    await expect(findSkippedClans(GUILD, [CLAN], during599, db as any)).resolves.toEqual({
      syncToken: token599,
      clanTags: new Set(),
    });
  });
});
