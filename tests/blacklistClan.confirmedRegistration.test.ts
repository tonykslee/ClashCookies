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
}));

vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import {
  blacklistClanService,
  buildConfirmedWarSourceLabel,
} from "../src/services/BlacklistClanService";

describe("confirmed blacklist opponent registration (add-only)", () => {
  const warStartTime = new Date("2026-05-20T12:00:00.000Z");

  beforeEach(() => {
    rows.clear();
    for (const fn of Object.values(prismaMock.blacklistClan)) fn.mockReset();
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
    });

    expect(rows.get("#PYLQ0289")?.active).toBe(false);
    expect(rows.get("#PYLQ0289")).toEqual(deactivated);
  });

  it("is idempotent and uses only a skip-on-conflict insert (no update paths)", async () => {
    const input = { opponentTag: "#PYLQ0289", warId: 9, warStartTime };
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
    });
    expect(result).toEqual({ outcome: "invalid_tag" });
    expect(prismaMock.blacklistClan.createMany).not.toHaveBeenCalled();
    expect(buildConfirmedWarSourceLabel(12.9)).toBe("confirmed-war:12");
  });
});
