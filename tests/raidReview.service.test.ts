import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  hits: [] as Row[],
  members: [] as Row[],
  tracked: [] as Row[],
  links: [] as Row[],
}));

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === "object" && !(cond instanceof Date) && "in" in cond) {
      return (cond as { in: unknown[] }).in.includes(row[key]);
    }
    if (cond && typeof cond === "object" && "notIn" in cond) {
      return !(cond as { notIn: unknown[] }).notIn.includes(row[key]);
    }
    if (cond instanceof Date) return row[key]?.getTime() === cond.getTime();
    return row[key] === cond;
  });
}

const prismaMock = vi.hoisted(() => ({
  raidDistrictHitHistory: {
    findMany: vi.fn(async (args: any) => {
      let rows = db.hits.filter((row) => matches(row, args.where ?? {}));
      if (args.distinct) {
        const seen = new Set<number>();
        rows = rows.filter((row) => !seen.has(row.raidSeasonStartTime.getTime()) && seen.add(row.raidSeasonStartTime.getTime()));
      }
      if (args.orderBy?.raidSeasonStartTime === "desc") {
        rows = [...rows].sort((a, b) => b.raidSeasonStartTime - a.raidSeasonStartTime);
      }
      return rows;
    }),
  },
  raidMemberWeekendRecord: {
    findMany: vi.fn(async (args: any) => db.members.filter((row) => matches(row, args.where ?? {}))),
  },
  raidTrackedClan: {
    findMany: vi.fn(async () => db.tracked),
    findFirst: vi.fn(async () => db.tracked[0] ?? null),
  },
  playerLink: {
    findMany: vi.fn(async () => db.links),
  },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { loadMemberRaidHistory, loadRaidWeekendReview } from "../src/services/RaidReviewService";
import {
  buildRaidMemberHistoryEmbed,
  buildRaidWeekendReviewEmbed,
  paginateRaidHistory,
  RAID_HISTORY_PAGE_SIZE,
} from "../src/services/RaidReviewView";

const START = new Date("2026-12-11T07:00:00.000Z");
const END = new Date("2026-12-14T07:00:00.000Z");
const AFTER = new Date("2026-12-14T09:00:00.000Z");
const NOW = new Date("2026-12-21T12:00:00.000Z");

function hit(over: Row): Row {
  return {
    guildId: "guild-1",
    sourceClanTag: "2QG2C08UP",
    raidSeasonStartTime: START,
    defenderTag: "DEF1",
    defenderName: "Rival",
    districtName: "Wizard Valley",
    attackOrder: 1,
    attackerTag: "PYPYQ0R2",
    attackerName: "Main",
    destructionPercent: 100,
    stars: 3,
    districtFinalAttackCount: 1,
    districtFinalDestructionPercent: 100,
    districtFinalStars: 3,
    observedAt: AFTER,
    evidenceFinal: true,
    ...over,
  };
}

function memberRow(over: Row): Row {
  return {
    guildId: "guild-1",
    sourceClanTag: "2QG2C08UP",
    raidSeasonStartTime: START,
    raidSeasonEndTime: END,
    playerTag: "PYPYQ0R2",
    playerName: "Main",
    attacksUsed: 6,
    attackLimit: 5,
    bonusAttackLimit: 1,
    capitalResourcesLooted: 7000,
    observedAt: AFTER,
    evidenceFinal: true,
    ...over,
  };
}

function link(playerTag: string, playerName: string, extra: Row = {}): Row {
  return {
    playerTag,
    discordUserId: "111111111111111111",
    discordUsername: "user",
    playerName,
    linkSource: "LEGACY",
    verificationStatus: "UNVERIFIED",
    verificationMethod: null,
    verifiedAt: null,
    verifiedByDiscordUserId: null,
    lastVerifiedAt: null,
    verificationFailureReason: null,
    importBatchKey: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...extra,
  };
}

describe("raid review service", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    db.hits = [];
    db.members = [];
    db.tracked = [{ clanTag: "2QG2C08UP", name: "Alpha" }];
    db.links = [];
    vi.clearAllMocks();
  });

  it("only reads the requesting guild's evidence and tolerates #-prefixed stored tags", async () => {
    db.hits = [
      hit({ attackerTag: "A", districtFinalAttackCount: 1, destructionPercent: 40, districtFinalDestructionPercent: 40, stars: 0, districtFinalStars: 0 }),
      hit({ guildId: "guild-2", districtName: "Golem Quarry", attackerTag: "OTHER", destructionPercent: 10, districtFinalDestructionPercent: 10, stars: 0, districtFinalStars: 0 }),
      hit({ sourceClanTag: "#2QG2C08UP", districtName: "Skeleton Park", attackerTag: "B", destructionPercent: 20, districtFinalDestructionPercent: 20, stars: 0, districtFinalStars: 0 }),
    ];
    const review = await loadRaidWeekendReview({ guildId: "guild-1", clanTag: "#2qg2c08up", now: NOW });
    const names = review.review!.unfinished.map((row) => row.state.districtName).sort();
    expect(names).toEqual(["Skeleton Park", "Wizard Valley"]);
    expect(review.weekendCompleted).toBe(true);
    for (const call of prismaMock.raidDistrictHitHistory.findMany.mock.calls) {
      expect((call[0] as any).where.guildId).toBe("guild-1");
    }
  });

  it("returns an empty review for a guild with no evidence for that clan", async () => {
    db.hits = [hit({ guildId: "guild-2" })];
    const review = await loadRaidWeekendReview({ guildId: "guild-1", clanTag: "2QG2C08UP", now: NOW });
    expect(review.review).toBeNull();
    expect(review.availableWeekends).toEqual([]);
  });

  it("selects an older weekend and rejects one without evidence", async () => {
    const older = new Date("2026-12-04T07:00:00.000Z");
    db.hits = [hit({}), hit({ raidSeasonStartTime: older })];
    const picked = await loadRaidWeekendReview({ guildId: "guild-1", clanTag: "2QG2C08UP", weekendStart: older, now: NOW });
    expect(picked.weekendStart).toEqual(older);
    const missing = await loadRaidWeekendReview({ guildId: "guild-1", clanTag: "2QG2C08UP", weekendStart: new Date("2026-01-01"), now: NOW });
    expect(missing.review).toBeNull();
    expect(missing.availableWeekends).toHaveLength(2);
  });
});

describe("member raid history service", () => {
  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    db.hits = [];
    db.members = [];
    db.links = [link("#PYPYQ0R2", "Main"), link("#2YL8R0QP", "Alt")];
    vi.clearAllMocks();
  });

  it("combines alts in different clans in one weekend and ignores other guilds", async () => {
    db.hits = [
      hit({ attackerTag: "PYPYQ0R2" }),
      hit({ sourceClanTag: "2RVGJYLC0", attackerTag: "2YL8R0QP", districtName: "Golem Quarry", attackerName: "Alt" }),
      hit({ guildId: "guild-2", sourceClanTag: "8G2RJCP0", attackerTag: "2YL8R0QP", districtName: "Secret District" }),
    ];
    db.members = [
      memberRow({ playerTag: "PYPYQ0R2", capitalResourcesLooted: 7000 }),
      memberRow({ playerTag: "2YL8R0QP", sourceClanTag: "2RVGJYLC0", capitalResourcesLooted: 3000 }),
      memberRow({ guildId: "guild-2", playerTag: "2YL8R0QP", sourceClanTag: "8G2RJCP0", capitalResourcesLooted: 999999 }),
    ];
    const history = await loadMemberRaidHistory({ guildId: "guild-1", discordUserId: "111111111111111111", now: NOW });
    expect(history.hits.map((row) => row.districtName).sort()).toEqual(["Golem Quarry", "Wizard Valley"]);
    expect(history.hits.some((row) => row.districtName === "Secret District")).toBe(false);
    expect(history.loot.average).toBe(10000);
    expect(history.loot.denominator).toBe(1);
    expect(history.accounts.map((account) => account.playerTag)).toEqual(["PYPYQ0R2", "2YL8R0QP"]);
  });

  it("excludes revoked links", async () => {
    db.links = [link("#PYPYQ0R2", "Main"), link("#2YL8R0QP", "Alt", { verificationStatus: "REVOKED" })];
    db.hits = [hit({ attackerTag: "2YL8R0QP" })];
    const history = await loadMemberRaidHistory({ guildId: "guild-1", discordUserId: "111111111111111111", now: NOW });
    expect(history.accounts.map((a) => a.playerTag)).toEqual(["PYPYQ0R2"]);
    expect(history.hits).toHaveLength(0);
  });

  it("returns nothing without a guild", async () => {
    const history = await loadMemberRaidHistory({ guildId: "", discordUserId: "111111111111111111", now: NOW });
    expect(history.hits).toEqual([]);
    expect(prismaMock.raidDistrictHitHistory.findMany).not.toHaveBeenCalled();
  });
});

describe("raid evidence authorization", () => {
  const read = async (guildId: string) => ({
    review: (await loadRaidWeekendReview({ guildId, clanTag: "2QG2C08UP", now: NOW })).availableWeekends.length,
    hits: (await loadMemberRaidHistory({ guildId, discordUserId: "111111111111111111", now: NOW })).hits.length,
  });

  beforeEach(() => {
    vi.stubEnv("GUILD_ID", "guild-1");
    vi.stubEnv("RAID_CLAN_GUILDS", "");
    // Rows already stored under a server that was never authorized stay hidden from it.
    db.hits = [hit({}), hit({ guildId: "guild-2" })];
    db.members = [memberRow({}), memberRow({ guildId: "guild-2" })];
    db.links = [link("#PYPYQ0R2", "Main")];
  });

  it("shows an unlisted clan to the configured server only", async () => {
    expect(await read("guild-1")).toEqual({ review: 1, hits: 1 });
    expect(await read("guild-2")).toEqual({ review: 0, hits: 0 });
  });

  it("follows the clan's listed servers, including when the configured server is not one", async () => {
    vi.stubEnv("RAID_CLAN_GUILDS", "guild-2=#2QG2C08UP");
    expect(await read("guild-1")).toEqual({ review: 0, hits: 0 });
    expect(await read("guild-2")).toEqual({ review: 1, hits: 1 });
  });
});

describe("raid review views", () => {
  beforeEach(() => vi.stubEnv("RAID_CLAN_GUILDS", ""));
  it("renders a labelled history page with accounts, clans and loot summary", async () => {
    db.links = [link("#PYPYQ0R2", "Main"), link("#2YL8R0QP", "Alt")];
    db.hits = [
      hit({ attackerTag: "PYPYQ0R2", stars: 2, destructionPercent: 87 }),
      hit({ sourceClanTag: "2RVGJYLC0", attackerTag: "2YL8R0QP", districtName: "Capital Peak", attackerName: "Alt" }),
    ];
    db.members = [memberRow({ capitalResourcesLooted: 5000 })];
    const history = await loadMemberRaidHistory({ guildId: "guild-1", discordUserId: "111111111111111111", now: NOW });
    const { embed } = buildRaidMemberHistoryEmbed({
      history,
      memberLabel: "user",
      page: 0,
      clanNames: new Map([["2QG2C08UP", "Alpha"]]),
    });
    const text = embed.data.description!;
    expect(text).toContain("Weekend 2026-12-11");
    expect(text).toContain("Alpha · Main (#PYPYQ0R2) · Wizard Valley vs Rival · hit 1 · 2⭐ 87%");
    expect(text).toContain("#2RVGJYLC0 · Alt (#2YL8R0QP) · Capital Peak");
    expect(text).toContain("loot evidence missing");
    expect(text).toContain("unknown");
  });

  it("pages history and clamps out-of-range pages", () => {
    const rows = Array.from({ length: RAID_HISTORY_PAGE_SIZE * 2 + 1 }, (_, i) => ({
      raidSeasonStartTime: START,
      clanTag: "C",
      playerTag: "P",
      playerName: null,
      defenderName: null,
      districtName: `D${i}`,
      attackOrder: 1,
      stars: 1,
      destructionPercent: 10,
    }));
    expect(paginateRaidHistory(rows, 0).pageCount).toBe(3);
    expect(paginateRaidHistory(rows, 99)).toMatchObject({ page: 2 });
    expect(paginateRaidHistory(rows, 2).rows).toHaveLength(1);
  });

  it("renders staff review sections for solo, shared, handoff and unknown cases", async () => {
    const mk = (district: string, attackers: Array<[string, number]>) =>
      attackers.map(([tag, pct], i) =>
        hit({
          districtName: district,
          attackOrder: i + 1,
          attackerTag: tag,
          attackerName: tag,
          destructionPercent: pct,
          stars: pct >= 100 ? 3 : 1,
          districtFinalAttackCount: attackers.length,
          districtFinalDestructionPercent: attackers[attackers.length - 1]![1],
          districtFinalStars: 1,
        }),
      );
    db.hits = [
      ...mk("Wizard Valley", [["A", 20], ["A", 40], ["A", 60], ["A", 100]]),
      ...mk("Golem Quarry", [["A", 20], ["B", 40], ["C", 60], ["D", 100]]),
      ...mk("Skeleton Park", [["A", 30], ["B", 100]]),
      ...mk("Balloon Lagoon", [["A", 30]]),
    ];
    db.hits[db.hits.length - 1]!.districtFinalAttackCount = 3; // evidence mismatch
    db.members = [memberRow({ playerTag: "A", attacksUsed: 6 })];
    const review = await loadRaidWeekendReview({ guildId: "guild-1", clanTag: "2QG2C08UP", now: NOW });
    const text = buildRaidWeekendReviewEmbed({ review, clanLabel: "Alpha (#2QG2C08UP)" }).data.description!;
    expect(text).toContain("Solo overrun** by A");
    expect(text).toContain("Shared district** — not attributed to one player");
    expect(text).toContain("Handoff, not a violation by itself");
    expect(text).toContain("opener's weekend attacks 6/6 at weekend end; availability at handoff unknown");
    expect(text).not.toContain("had no attacks left");
    expect(text).toContain("Unknown (evidence incomplete)** (1)");
  });
});
