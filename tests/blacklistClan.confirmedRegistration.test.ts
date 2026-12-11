import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  clanTag: string;
  clanName: string | null;
  sourceLabel: string;
  active: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
};

const rows = new Map<string, Row>();

const prismaMock = vi.hoisted(() => ({
  blacklistClan: { createMany: vi.fn(), upsert: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  blacklistClanService,
  buildConfirmedWarSourceLabel,
} from "../src/services/BlacklistClanService";

const confirmedRow = (over: Record<string, unknown> = {}) => ({
  clanTag: "#2QG2C08UP",
  guildId: "g1",
  warId: null as number | null,
  opponentTag: "#PYLQ0289",
  matchType: "BL",
  inferredMatchType: false,
  ...over,
});

function setFence(fenceRows: unknown[]) {
  prismaMock.$queryRaw.mockResolvedValue(fenceRows);
  prismaMock.$transaction.mockImplementation(async (fn: any) =>
    fn({ $queryRaw: prismaMock.$queryRaw, blacklistClan: prismaMock.blacklistClan }),
  );
}

const fence = { clanTag: "#2QG2C08UP", guildId: "g1" };

describe("confirmed blacklist opponent registration (add-only)", () => {
  const warStartTime = new Date("2026-05-20T12:00:00.000Z");

  beforeEach(() => {
    rows.clear();
    for (const fn of Object.values(prismaMock.blacklistClan)) fn.mockReset();
    prismaMock.$queryRaw.mockReset();
    prismaMock.$transaction.mockReset();
    setFence([confirmedRow()]);
    prismaMock.blacklistClan.createMany.mockImplementation(async (args: any) => {
      let count = 0;
      for (const data of args.data as Row[]) {
        if (rows.has(data.clanTag)) {
          if (!args.skipDuplicates) throw new Error("unique violation");
          continue;
        }
        rows.set(data.clanTag, { ...data });
        count += 1;
      }
      return { count };
    });
  });

  it("adds a new entry with war provenance and first-seen from that war", async () => {
    const result = await blacklistClanService.registerConfirmedBlacklistOpponent({
      opponentTag: "#pylq0289",
      opponentName: "  Bad   Clan ",
      warId: 4321,
      warStartTime,
      fence,
    });

    expect(result).toEqual({ outcome: "added", clanTag: "#PYLQ0289", sourceLabel: "confirmed-war:4321" });
    expect(rows.get("#PYLQ0289")).toEqual({
      clanTag: "#PYLQ0289",
      clanName: "Bad Clan",
      sourceLabel: "confirmed-war:4321",
      active: true,
      firstSeenAt: warStartTime,
      lastSeenAt: warStartTime,
    });
  });

  it("never overwrites an existing entry or its source", async () => {
    const original: Row = {
      clanTag: "#PYLQ0289",
      clanName: "Original",
      sourceLabel: "manual-import",
      active: true,
      firstSeenAt: new Date("2025-01-01T00:00:00.000Z"),
      lastSeenAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    rows.set(original.clanTag, { ...original });

    const result = await blacklistClanService.registerConfirmedBlacklistOpponent({
      opponentTag: "#PYLQ0289",
      opponentName: "Renamed",
      warId: 7,
      warStartTime,
      fence,
    });

    expect(result).toEqual({ outcome: "exists", clanTag: "#PYLQ0289" });
    expect(rows.get("#PYLQ0289")).toEqual(original);
  });

  it("never reactivates an administrator-deactivated entry", async () => {
    const deactivated: Row = {
      clanTag: "#PYLQ0289",
      clanName: null,
      sourceLabel: "manual-import",
      active: false,
      firstSeenAt: new Date("2025-01-01T00:00:00.000Z"),
      lastSeenAt: new Date("2025-02-01T00:00:00.000Z"),
    };
    rows.set(deactivated.clanTag, { ...deactivated });

    await blacklistClanService.registerConfirmedBlacklistOpponent({
      opponentTag: "#PYLQ0289",
      warId: 8,
      warStartTime,
      fence,
    });

    expect(rows.get("#PYLQ0289")?.active).toBe(false);
    expect(rows.get("#PYLQ0289")).toEqual(deactivated);
  });

  it("is idempotent and uses only a skip-on-conflict insert (no update paths)", async () => {
    const input = { opponentTag: "#PYLQ0289", warId: 9, warStartTime, fence };
    const first = await blacklistClanService.registerConfirmedBlacklistOpponent(input);
    const second = await blacklistClanService.registerConfirmedBlacklistOpponent(input);

    expect(first.outcome).toBe("added");
    expect(second.outcome).toBe("exists");
    expect(prismaMock.blacklistClan.upsert).not.toHaveBeenCalled();
    expect(prismaMock.blacklistClan.update).not.toHaveBeenCalled();
    expect(prismaMock.blacklistClan.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.blacklistClan.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
  });

  it("rejects an invalid tag without touching the registry", async () => {
    const result = await blacklistClanService.registerConfirmedBlacklistOpponent({
      opponentTag: "not-a-tag",
      warId: 1,
      warStartTime,
      fence,
    });
    expect(result).toEqual({ outcome: "invalid_tag" });
    expect(prismaMock.blacklistClan.createMany).not.toHaveBeenCalled();
    expect(buildConfirmedWarSourceLabel(12.9)).toBe("confirmed-war:12");
  });

  it.each([
    ["a leader corrected BL to FWA", [confirmedRow({ matchType: "FWA" })]],
    ["the confirmation was reset to inferred", [confirmedRow({ inferredMatchType: true })]],
    ["the row is gone", []],
    ["another war occupies the row", [confirmedRow({ opponentTag: "#OTHER" })]],
    ["a conflicting known war id is stored", [confirmedRow({ warId: 5 })]],
    ["the identity is ambiguous", [confirmedRow(), confirmedRow({ guildId: "g2" })]],
  ])("does not register when %s at the locked check", async (_label, fenceRows) => {
    setFence(fenceRows as unknown[]);
    const result = await blacklistClanService.registerConfirmedBlacklistOpponent({
      opponentTag: "#PYLQ0289",
      warId: 9,
      warStartTime,
      fence,
    });
    expect(result.outcome).toBe("not_confirmed");
    expect(prismaMock.blacklistClan.createMany).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it("accepts a nullable war id and a matching known war id", async () => {
    setFence([confirmedRow({ warId: null })]);
    expect((await blacklistClanService.registerConfirmedBlacklistOpponent({ opponentTag: "#PYLQ0289", warId: 9, warStartTime, fence })).outcome).toBe("added");
    rows.clear();
    setFence([confirmedRow({ warId: 9 })]);
    expect((await blacklistClanService.registerConfirmedBlacklistOpponent({ opponentTag: "#PYLQ0289", warId: 9, warStartTime, fence })).outcome).toBe("added");
  });

  it("locks the CurrentWar row inside the same transaction as the insert", async () => {
    await blacklistClanService.registerConfirmedBlacklistOpponent({ opponentTag: "#PYLQ0289", warId: 9, warStartTime, fence });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const sql = String((prismaMock.$queryRaw.mock.calls[0]![0] as string[]).join("?"));
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain('"CurrentWar"');
  });
});
