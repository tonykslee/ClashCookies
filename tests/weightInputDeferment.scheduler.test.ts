import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  playerCurrent: { findMany: vi.fn() },
  weightInputDeferment: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { processWeightInputDefermentStages } from "../src/services/WeightInputDefermentService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DEFERRED = 145000;
const PLAYER = "#ABC0289";

type Row = Record<string, any>;
type Member = { clanTag: string; weight: number | null; sourceSyncedAt: Date };

let rows: Row[] = [];
let members: Member[] = [];
const send = vi.fn();
const client = {
  channels: { fetch: vi.fn(async () => ({ isTextBased: () => true, send })) },
} as any;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as Row[]).some((branch) => matches(row, branch));
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("lte" in expected) return row[key] <= (expected as { lte: Date }).lte;
      if ("lt" in expected) return row[key] !== null && row[key] < (expected as { lt: Date }).lt;
    }
    return row[key] === expected;
  });
}

function defer(overrides: Row = {}): Row {
  return {
    id: "defer-guild",
    guildId: "guild-1",
    scopeKey: "guild:guild-1",
    clanTag: null,
    playerTag: PLAYER,
    deferredWeight: DEFERRED,
    status: "open",
    createdAt: new Date(NOW.getTime() - 3 * DAY),
    reminded48At: null,
    escalated5dAt: null,
    summarized7dAt: null,
    processingLockToken: null,
    processingLockExpiresAt: null,
    ...overrides,
  };
}

const clanDefer = (overrides: Row = {}) =>
  defer({ id: "defer-clan", scopeKey: "guild:guild-1|clan:AAA111", clanTag: "#AAA111", ...overrides });

const member = (weight: number | null, clanTag = "#AAA111", ageMs = 5 * 60 * 1000): Member => ({
  clanTag,
  weight,
  sourceSyncedAt: new Date(Date.now() - ageMs),
});

const run = () => processWeightInputDefermentStages(client, "guild-1");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  vi.stubEnv("FWA_CLAN_MEMBERS_SYNC_MINUTES", "15");
  vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
  vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(null);
  rows = [];
  members = [];
  send.mockResolvedValue(undefined);
  prismaMock.weightInputDeferment.findMany.mockImplementation(async ({ where }: any) =>
    rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
  );
  prismaMock.weightInputDeferment.findFirst.mockImplementation(async ({ where }: any) => {
    const found = rows.find((row) => matches(row, where));
    return found ? { ...found } : null;
  });
  prismaMock.weightInputDeferment.updateMany.mockImplementation(async ({ where, data }: any) => {
    const found = rows.filter((row) => matches(row, where));
    for (const row of found) Object.assign(row, data);
    return { count: found.length };
  });
  prismaMock.fwaClanMemberCurrent.findMany.mockImplementation(async () =>
    [...members].sort((a, b) => b.sourceSyncedAt.getTime() - a.sourceSyncedAt.getTime()),
  );
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: "#AAA111", name: "Alpha", logChannelId: "channel-a" },
    { tag: "#BBB222", name: "Bravo", logChannelId: "channel-b" },
  ]);
  prismaMock.playerCurrent.findMany.mockResolvedValue([{ playerTag: PLAYER, currentWeight: 170000 }]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("defer reminder scheduler: guild-wide override", () => {
  it.each([
    ["equal to", DEFERRED],
    ["above", DEFERRED + 1000],
  ])("resolves and stops reminders when verified FWA is %s the override", async (_label, weight) => {
    rows = [defer()];
    members = [member(weight)];

    await run();
    expect(rows[0].status).toBe("resolved");
    expect(rows[0].resolvedAt).toEqual(NOW);
    expect(send).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(NOW.getTime() + 10 * DAY));
    members = [member(weight)];
    await run();
    expect(send).not.toHaveBeenCalled();
    expect(rows[0].reminded48At).toBeNull();
  });

  it("sends no later stage once FWA catches up after an earlier reminder", async () => {
    rows = [defer()];
    members = [member(DEFERRED - 1)];
    await run();
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows[0].status).toBe("open");

    vi.setSystemTime(new Date(NOW.getTime() + 3 * DAY));
    members = [member(DEFERRED)];
    await run();
    vi.setSystemTime(new Date(NOW.getTime() + 8 * DAY));
    members = [member(DEFERRED)];
    await run();

    expect(rows[0].status).toBe("resolved");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale row left in another clan when the fresh clan is unambiguous", async () => {
    rows = [defer()];
    members = [member(DEFERRED, "#AAA111"), member(100000, "#BBB222", 3 * DAY)];
    await run();
    expect(rows[0].status).toBe("resolved");
  });

  it.each<[string, () => Member[]]>([
    ["below the override", () => [member(DEFERRED - 1)]],
    ["missing", () => [member(null)]],
    ["zero", () => [member(0)]],
    ["stale", () => [member(DEFERRED + 1000, "#AAA111", 2 * HOUR)]],
    ["off-clan because a fresher untracked clan holds the player", () => [
      member(DEFERRED + 1000, "#AAA111", 20 * 60 * 1000),
      member(DEFERRED + 1000, "#CCC333", 60 * 1000),
    ]],
    ["ambiguous between two fresh tracked clans", () => [
      member(DEFERRED + 1000, "#AAA111"),
      member(DEFERRED + 1000, "#BBB222", 60 * 1000),
    ]],
  ])("leaves the override open and keeps reminding when evidence is %s", async (_label, build) => {
    rows = [defer()];
    members = build();
    await run();
    expect(rows[0].status).toBe("open");
    expect(rows[0].reminded48At).toEqual(NOW);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Member[]]>([
    ["no member record", () => []],
    ["only an untracked clan record", () => [member(DEFERRED + 1000, "#CCC333")]],
  ])("keeps a durable manual override open with %s", async (_label, build) => {
    rows = [defer({ createdAt: new Date(NOW.getTime() - 400 * DAY) })];
    members = build();
    await run();
    expect(rows[0].status).toBe("open");
    expect(send).not.toHaveBeenCalled();
  });

  it("never touches another guild's override", async () => {
    rows = [defer(), defer({ id: "other", guildId: "guild-2", scopeKey: "guild:guild-2" })];
    members = [member(DEFERRED)];
    await run();
    expect(rows.map((row) => row.status)).toEqual(["resolved", "open"]);
  });
});

describe("defer reminder scheduler: clan-specific override", () => {
  it("resolves from fresh FWA in the override's own clan", async () => {
    rows = [clanDefer()];
    members = [member(DEFERRED)];
    await run();
    expect(rows[0].status).toBe("resolved");
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[string, () => Member[]]>([
    ["another clan's FWA", () => [member(DEFERRED + 1000, "#BBB222")]],
    ["stale FWA", () => [member(DEFERRED + 1000, "#AAA111", 2 * HOUR)]],
  ])("stays open on %s", async (_label, build) => {
    rows = [clanDefer()];
    members = build();
    await run();
    expect(rows[0].status).toBe("open");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
