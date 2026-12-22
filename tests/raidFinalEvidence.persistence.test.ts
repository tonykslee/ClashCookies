import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ hits: [] as Row[], members: [] as Row[] }));

const keyOf = (r: Row) => [r.defenderTag, r.districtName, r.attackOrder, r.attackerTag].join("|");

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  raidDistrictHitHistory: {
    findMany: vi.fn(async () => store.hits.slice()),
    update: vi.fn(async (args) => {
      const row = store.hits.find((hit) => hit.id === args.where.id);
      if (row) Object.assign(row, args.data);
    }),
    upsert: vi.fn(async (args: any) => {
      const row = { ...args.create, id: keyOf(args.create) };
      const i = store.hits.findIndex((h) => keyOf(h) === keyOf(row));
      if (i >= 0) store.hits[i] = row;
      else store.hits.push(row);
      return row;
    }),
    deleteMany: vi.fn(async (args: any) => {
      store.hits = store.hits.filter((h) => h.evidenceFinal !== args.where.evidenceFinal);
      return { count: 0 };
    }),
  },
  raidMemberWeekendRecord: {
    findMany: vi.fn(async () => store.members),
    upsert: vi.fn(async (args: any) => {
      const row = { ...args.create };
      const i = store.members.findIndex((m) => m.playerTag === row.playerTag);
      if (i >= 0) store.members[i] = row;
      else store.members.push(row);
      return row;
    }),
  },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { persistRaidDistrictHitHistoryFromAttackSections } from "../src/services/RaidDistrictHitHistoryService";
import { persistRaidMemberWeekendRecords } from "../src/services/RaidMemberWeekendRecordService";
import { analyzeRaidWeekendDistricts, buildRaidHistoryHitRows } from "../src/services/RaidReviewAnalysis";
import { buildRaidWeekendReviewEmbed, formatRaidHistoryHitLine } from "../src/services/RaidReviewView";

const START = new Date("2026-12-11T07:00:00.000Z");
const END = new Date("2026-12-14T07:00:00.000Z");
const T_PARTIAL = new Date("2026-12-13T20:00:00.000Z"); // during the weekend
const T_FINAL = new Date("2026-12-14T09:00:00.000Z"); // ended-season payload
const T_REPLAY = new Date("2026-12-15T09:00:00.000Z"); // stale payload replayed later

function sections(attacks: Array<[string, number]>) {
  return [
    {
      defenderName: "Rival",
      defenderTag: "2RVGJYLC0",
      attackCount: null,
      districts: [
        {
          id: 1,
          name: "Golem Quarry",
          districtHallLevel: 5,
          attackCount: attacks.length,
          destructionPercent: attacks[attacks.length - 1]![1],
          stars: 1,
          totalLooted: null,
          attacks: attacks.map(([tag, pct], i) => ({
            attackerName: tag,
            attackerTag: tag,
            destructionPercent: pct,
            stars: pct >= 100 ? 3 : 1,
            order: i + 1,
          })),
        },
      ],
    },
  ];
}

const persistHits = (attacks: Array<[string, number]>, observedAt: Date, final?: boolean, recordFirstSeen = false) =>
  persistRaidDistrictHitHistoryFromAttackSections({
    guildId: "guild-1",
    sourceClanTag: "2QG2C08UP",
    raidSeasonStartTime: START,
    attackSections: sections(attacks) as any,
    observedAt,
    final,
    recordFirstSeen,
  });

function review() {
  const hits = store.hits.map((r) => ({ ...r, attackerName: r.attackerName ?? null }));
  return analyzeRaidWeekendDistricts({ hits: hits as any, members: store.members as any });
}

describe("final raid evidence persistence", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    store.hits = [];
    store.members = [];
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (work) => work(prismaMock));
    prismaMock.$executeRaw.mockResolvedValue(0);
  });

  it("keeps first-seen only for the same proven hit and never invents historical time", async () => {
    const alpha = "PYPYQ0R2";
    const bravo = "2YL8R0QP";
    const charlie = "2QG2C08UP";
    await persistHits([[alpha, 25], [bravo, 45]], T_PARTIAL, false, true);
    await persistHits([[charlie, 10], [bravo, 45], [alpha, 100]], T_FINAL, true);
    const history = buildRaidHistoryHitRows(store.hits as any);
    const labels = { clanName: (tag: string) => tag, accountName: (tag: string) => tag };
    const retained = history.find((hit) => hit.playerTag === bravo)!;
    expect(retained.firstSeenAt).toEqual(T_PARTIAL);
    expect(formatRaidHistoryHitLine(retained, labels)).toContain(`First seen: <t:${T_PARTIAL.getTime() / 1000}:f>`);
    for (const hit of history.filter((row) => row.playerTag !== bravo)) {
      expect(formatRaidHistoryHitLine(hit, labels)).toContain("First seen: Not recorded");
    }
  });

  it("uses earlier trusted sighting time without replacing newer hit metadata", async () => {
    await persistHits([["PYPYQ0R2", 45]], new Date(T_PARTIAL.getTime() + 60000), false, true);
    await persistHits([["PYPYQ0R2", 45]], T_PARTIAL, false, true);
    expect(store.hits[0]?.firstSeenAt).toEqual(T_PARTIAL);
    expect(store.hits[0]?.observedAt).toEqual(new Date(T_PARTIAL.getTime() + 60000));
    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalledTimes(1);
  });

  it("does not assign first-seen to indistinguishable hits", async () => {
    await persistHits([["PYPYQ0R2", 45], ["PYPYQ0R2", 45]], T_PARTIAL, false, true);
    expect(store.hits.map((hit) => hit.firstSeenAt)).toEqual([null, null]);
  });

  it("the authoritative final view beats a partial even with an earlier capture time", async () => {
    await persistHits([["PYPYQ0R2", 45]], T_REPLAY);
    await persistHits([["PYPYQ0R2", 45], ["2YL8R0QP", 100]], T_FINAL, true);
    expect(store.hits).toHaveLength(2);
    expect(store.hits.every((hit) => hit.evidenceFinal)).toBe(true);
  });

  it("keeps a partial last snapshot partial and reports an unknown outcome", async () => {
    await persistHits([["PYPYQ0R2", 45]], T_PARTIAL);
    expect(store.hits.every((row) => row.evidenceFinal === false)).toBe(true);
    const r = review();
    expect(r.unfinished[0]!.status).toBe("outcome_unknown");
    const text = buildRaidWeekendReviewEmbed({
      review: {
        clanTag: "2QG2C08UP",
        availableWeekends: [START],
        weekendStart: START,
        weekendCompleted: true,
        lastObservedAt: T_PARTIAL,
        finalEvidence: false,
        review: r,
      },
      clanLabel: "Alpha",
    }).data.description!;
    expect(text).toContain("final outcome unknown");
    expect(text).toContain("Last observed at 45%");
    expect(text).toContain("final evidence not captured");
    expect(text).not.toContain("Left unfinished");
  });

  it("replaces partial rows with a later final clear and preserves the final capture time", async () => {
    await persistHits([["PYPYQ0R2", 45]], T_PARTIAL);
    await persistHits([["PYPYQ0R2", 45], ["2YL8R0QP", 100]], T_FINAL, true);
    expect(store.hits).toHaveLength(2);
    expect(store.hits.every((row) => row.evidenceFinal && row.observedAt.getTime() === T_FINAL.getTime())).toBe(true);
    expect(review().unfinished[0]!.status).toBe("taken_over_cleared");
  });

  it("final evidence with no later attackers proves the district was left unfinished", async () => {
    await persistHits([["PYPYQ0R2", 45]], T_FINAL, true);
    expect(review().unfinished[0]!.status).toBe("left_unfinished");
  });

  it("a stale partial replay after the weekend ended is neither stamped final nor allowed to overwrite final evidence", async () => {
    await persistHits([["PYPYQ0R2", 45], ["2YL8R0QP", 100]], T_FINAL, true);
    const before = JSON.stringify(store.hits);
    // Replay of the earlier partial payload, observed after END, with no final flag.
    const result = await persistHits([["PYPYQ0R2", 45]], T_REPLAY);
    expect(result.upsertedCount).toBe(0);
    expect(JSON.stringify(store.hits)).toBe(before);
    expect(prismaMock.raidDistrictHitHistory.upsert).toHaveBeenCalledTimes(2);
  });

  it("a partial replay after the weekend ended is stored as partial, not final, when nothing final exists", async () => {
    expect(T_REPLAY.getTime()).toBeGreaterThan(END.getTime());
    await persistHits([["PYPYQ0R2", 45]], T_REPLAY);
    expect(store.hits[0]!.evidenceFinal).toBe(false);
    expect(review().unfinished[0]!.status).toBe("outcome_unknown");
  });

  it("an older replay does not overwrite newer final rows even when flagged final", async () => {
    await persistHits([["PYPYQ0R2", 45], ["2YL8R0QP", 100]], T_FINAL, true);
    const older = await persistHits([["PYPYQ0R2", 10], ["2YL8R0QP", 20]], T_PARTIAL, true);
    expect(older.upsertedCount).toBe(0);
    expect(store.hits.find((r) => r.attackerTag === "PYPYQ0R2")!.destructionPercent).toBe(45);
  });

  it("applies the same final/partial/replay rules to member loot records", async () => {
    const season = (loot: number) => ({ members: [{ tag: "#PYPYQ0R2", attacks: 6, attackLimit: 5, bonusAttackLimit: 1, capitalResourcesLooted: loot }] });
    const base = { guildId: "guild-1", sourceClanTag: "2QG2C08UP", raidSeasonStartTime: START, raidSeasonEndTime: END };
    await persistRaidMemberWeekendRecords({ ...base, season: season(3000), observedAt: T_PARTIAL });
    expect(store.members[0]).toMatchObject({ capitalResourcesLooted: 3000, evidenceFinal: false });
    await persistRaidMemberWeekendRecords({ ...base, season: season(9000), observedAt: T_FINAL, final: true });
    expect(store.members[0]).toMatchObject({ capitalResourcesLooted: 9000, evidenceFinal: true, observedAt: T_FINAL });
    const replay = await persistRaidMemberWeekendRecords({ ...base, season: season(3000), observedAt: T_REPLAY });
    expect(replay.upsertedCount).toBe(0);
    expect(store.members[0]).toMatchObject({ capitalResourcesLooted: 9000, evidenceFinal: true });
  });
});
