import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  trackedClan: { findMany: vi.fn() },
  fwaClanMemberCurrent: { findMany: vi.fn() },
  fwaPlayerCatalog: { findMany: vi.fn() },
  fwaFeedSyncState: { findFirst: vi.fn() },
  weightInputDeferment: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  checkOpenWeightInputDefermentsForClan,
  processWeightInputDefermentStages,
} from "../src/services/WeightInputDefermentService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { SettingsService } from "../src/services/SettingsService";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const DEFERRED = 145000;
const PLAYER = "#PYLQ0289";
const CLAN = "#AAA111";
const OTHER_CLAN = "#BBB222";

type Row = Record<string, any>;

let rows: Row[] = [];
let members: Row[] = [];
let catalog: Row[] = [];
let feedStates: Row[] = [];
const send = vi.fn();
const client = {
  channels: { fetch: vi.fn(async () => ({ guildId: "guild-1", isTextBased: () => true, send })) },
} as any;

const ago = (ms: number) => new Date(Date.now() - ms);

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as Row[]).some((branch) => matches(row, branch));
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("lte" in expected) return row[key] <= (expected as { lte: Date }).lte;
      if ("lt" in expected) return row[key] !== null && row[key] < (expected as { lt: Date }).lt;
      if ("in" in expected) return (expected as { in: unknown[] }).in.includes(row[key]);
      if ("equals" in expected) return String(row[key]).toUpperCase() === String((expected as { equals: string }).equals).toUpperCase();
    }
    return row[key] === expected;
  });
}

function defer(overrides: Row = {}): Row {
  return {
    id: "defer-clan",
    guildId: "guild-1",
    scopeKey: "guild:guild-1|clan:AAA111",
    clanTag: CLAN,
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

const guildDefer = () => defer({ id: "defer-guild", scopeKey: "guild:guild-1", clanTag: null });

/** The FWAStats member feed writes the member row and the catalog value at the same instant. */
function feedWrite(weight: number | null, clanTag = CLAN, ageMs = 5 * MINUTE): void {
  const at = ago(ageMs);
  members.push({ clanTag, playerTag: PLAYER, weight, sourceSyncedAt: at });
  catalog = [{ playerTag: PLAYER, latestKnownWeight: weight, lastSyncedAt: at }];
}

/** A CoC roster refresh renews the member row and keeps whatever weight it already had. */
function rosterRefresh(weight: number, catalogAgeMs = 3 * DAY, clanTag = CLAN): void {
  members = [{ clanTag, playerTag: PLAYER, weight, sourceSyncedAt: ago(MINUTE) }];
  catalog = [{ playerTag: PLAYER, latestKnownWeight: weight, lastSyncedAt: ago(catalogAgeMs) }];
}

function feedState(lastStatus: string, ageMs = 5 * MINUTE, clanTag = CLAN): void {
  feedStates = [{ feedType: "CLAN_MEMBERS", scopeType: "CLAN_TAG", scopeKey: clanTag, lastStatus, lastSuccessAt: ago(ageMs) }];
}

const paths = [
  ["reminder cycle", () => processWeightInputDefermentStages(client, "guild-1")],
  ["/defer check", () => checkOpenWeightInputDefermentsForClan({ guildId: "guild-1", clanTag: CLAN })],
] as const;

beforeEach(() => {
  vi.stubEnv("GUILD_ID", "guild-1");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  vi.stubEnv("FWA_CLAN_MEMBERS_SYNC_MINUTES", "15");
  vi.spyOn(SettingsService.prototype, "get").mockResolvedValue(null);
  vi.spyOn(CommandPermissionService.prototype, "getFwaLeaderRoleId").mockResolvedValue(null);
  rows = [];
  members = [];
  catalog = [];
  feedStates = [];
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
  prismaMock.fwaClanMemberCurrent.findMany.mockImplementation(async ({ where }: any) =>
    members
      .filter((row) => matches(row, where))
      .sort((a, b) => b.sourceSyncedAt.getTime() - a.sourceSyncedAt.getTime()),
  );
  prismaMock.fwaPlayerCatalog.findMany.mockImplementation(async ({ where }: any) =>
    catalog.filter((row) => matches(row, where)),
  );
  prismaMock.fwaFeedSyncState.findFirst.mockImplementation(async ({ where }: any) =>
    feedStates.find((row) => matches(row, where)) ?? null,
  );
  prismaMock.trackedClan.findMany.mockResolvedValue([
    { tag: CLAN, name: "Alpha", logChannelId: "channel-a" },
    { tag: OTHER_CLAN, name: "Bravo", logChannelId: "channel-b" },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(paths)("defer close rule via %s", (_path, run) => {
  it.each<[string, () => void]>([
    ["an FWAStats write equal to the override", () => feedWrite(DEFERRED)],
    ["an FWAStats write above the override", () => feedWrite(DEFERRED + 1000)],
    ["an unchanged FWAStats fetch confirming an older row", () => {
      feedWrite(DEFERRED, CLAN, 3 * DAY);
      feedState("NOOP");
    }],
  ])("closes a clan override on %s", async (_label, arrange) => {
    rows = [defer()];
    arrange();
    await run();
    expect(rows[0].status).toBe("resolved");
  });

  it.each<[string, () => void]>([
    ["a refreshed row that carries an old weight", () => rosterRefresh(DEFERRED + 1000)],
    ["a refreshed row recorded as a roster success", () => {
      rosterRefresh(DEFERRED + 1000);
      feedState("SUCCESS", MINUTE);
    }],
    ["a war feed rewriting the same catalog value later", () => rosterRefresh(DEFERRED + 1000, 2 * MINUTE)],
    ["a catalog value that differs from the row", () => {
      feedWrite(DEFERRED + 1000);
      catalog[0].latestKnownWeight = DEFERRED - 1000;
    }],
    ["a value below the override", () => feedWrite(DEFERRED - 1)],
    ["a missing value", () => feedWrite(null)],
    ["an old FWAStats write", () => feedWrite(DEFERRED + 1000, CLAN, 2 * 60 * MINUTE)],
    ["an old unchanged fetch", () => {
      feedWrite(DEFERRED + 1000, CLAN, 3 * DAY);
      feedState("NOOP", 2 * 60 * MINUTE);
    }],
    ["a failed fetch after an older confirmation", () => {
      feedWrite(DEFERRED + 1000, CLAN, 3 * DAY);
      feedState("ERROR");
    }],
    ["another clan's value", () => feedWrite(DEFERRED + 1000, OTHER_CLAN)],
    ["two current clans", () => {
      feedWrite(DEFERRED + 1000);
      members.push({ clanTag: OTHER_CLAN, playerTag: PLAYER, weight: DEFERRED, sourceSyncedAt: ago(MINUTE) });
    }],
  ])("keeps a clan override open on %s", async (_label, arrange) => {
    rows = [defer()];
    arrange();
    await run();
    expect(rows[0].status).toBe("open");
  });

  it("keeps a guild-wide override open because no record says the guild owns the clan", async () => {
    rows = [guildDefer()];
    feedWrite(DEFERRED + 1000);
    await run();
    expect(rows[0].status).toBe("open");
  });

  it("never touches another guild's override", async () => {
    rows = [defer(), defer({ id: "other", guildId: "guild-2", scopeKey: "guild:guild-2|clan:AAA111" })];
    feedWrite(DEFERRED);
    await run();
    expect(rows.map((row) => row.status)).toEqual(["resolved", "open"]);
  });
});

describe("what each path reports", () => {
  it("stops reminders once a clan override is closed", async () => {
    rows = [defer()];
    feedWrite(DEFERRED);
    await processWeightInputDefermentStages(client, "guild-1");
    vi.setSystemTime(new Date(NOW.getTime() + 10 * DAY));
    await processWeightInputDefermentStages(client, "guild-1");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps reminding and logs why when the weight is unconfirmed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    rows = [defer()];
    rosterRefresh(DEFERRED + 1000);
    await processWeightInputDefermentStages(client, "guild-1");
    expect(send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("status=kept_open reason=fwa_weight_not_confirmed"));
  });

  it("counts each /defer check reason", async () => {
    rows = [guildDefer()];
    feedWrite(DEFERRED + 1000);
    await expect(checkOpenWeightInputDefermentsForClan({ guildId: "guild-1", clanTag: CLAN })).resolves.toEqual({
      clanTag: CLAN,
      checkedCount: 1,
      resolvedCount: 0,
      keptOpen: { guild_ownership_unproven: 1, fwa_weight_not_confirmed: 0, fwa_weight_below_deferred: 0 },
    });
  });
});
