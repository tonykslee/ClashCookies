import { beforeEach, describe, expect, it, vi } from "vitest";
import * as WeightInputDefermentService from "../src/services/WeightInputDefermentService";

const prismaMock = vi.hoisted(() => ({
  fwaClanMemberCurrent: {
    findMany: vi.fn(),
  },
  fwaPlayerCatalog: {
    findMany: vi.fn(),
  },
  playerCurrent: {
    findMany: vi.fn(),
  },
  externalPlayerWeightCurrent: { findMany: vi.fn() },
  weightInputDeferment: { findMany: vi.fn() },
}));

vi.mock("../src/prisma", () => ({
  prisma: prismaMock,
}));

import { resolveLinkListDisplayWeightsByPlayerTags } from "../src/services/LinkListWeightService";

describe("resolveLinkListDisplayWeightsByPlayerTags", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([]);
    prismaMock.externalPlayerWeightCurrent.findMany.mockResolvedValue([]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([]);
  });

  it("uses the current member row as FWA evidence and generic cache only when it is absent", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        weight: 0,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        playerTag: "#PYLQ0289",
        weight: 120000,
        sourceSyncedAt: new Date("2026-03-31T00:00:00.000Z"),
      },
      {
        playerTag: "#LCUV0289",
        weight: 98000,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        weight: 0,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    prismaMock.fwaPlayerCatalog.findMany.mockResolvedValue([
      {
        playerTag: "#PYLQ0289",
        latestKnownWeight: 145000,
      },
      {
        playerTag: "#QGRJ2222",
        latestKnownWeight: 0,
      },
    ]);
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#QGRJ2222",
        currentWeight: 166000,
      },
      {
        playerTag: "#UNKNOWN",
        currentWeight: 155000,
      },
    ]);

    const resolved = await resolveLinkListDisplayWeightsByPlayerTags({
      playerTagsInOrder: ["pylq0289", "#qgrj2222", "#lcuv0289", "#GGRJ2222"],
    });

    expect(resolved.get("#PYLQ0289")).toMatchObject({ weight: 145000, status: "last_known" });
    expect(resolved.get("#QGRJ2222")).toMatchObject({ weight: 166000, source: "PlayerCurrent", status: "last_known" });
    expect(resolved.get("#LCUV0289")).toMatchObject({ weight: 98000, status: "last_known" });
    expect(resolved.get("#GGRJ2222")).toMatchObject({ weight: null, status: "unknown" });
    expect(prismaMock.fwaClanMemberCurrent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
            playerTag: { in: ["#PYLQ0289", "#QGRJ2222", "#LCUV0289", "#GGRJ2222"] },
          }),
      }),
    );
  });

  it("prefers the higher of FWA and deferred weights and keeps FWA on ties", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        clanTag: "#PQL0289",
        weight: 145000,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        playerTag: "#QGRJ2222",
        clanTag: "#PQL0289",
        weight: 150000,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        playerTag: "#LCUV0289",
        clanTag: "#PQL0289",
        weight: 150000,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    const deferredSpy = vi
      .spyOn(
        WeightInputDefermentService,
        "listOpenDeferredWeightRowsByClanAndPlayerTags",
      )
      .mockResolvedValue(
        new Map([
          [
            "#PQL0289",
            new Map([
              ["#PQL0289", { deferredWeight: 150000, createdAt: new Date(), scopeKey: "guild:guild-1|clan:PQL0289" }],
              ["#QGRJ2222", { deferredWeight: 145000, createdAt: new Date(), scopeKey: "guild:guild-1|clan:PQL0289" }],
              ["#LCUV0289", { deferredWeight: 150000, createdAt: new Date(), scopeKey: "guild:guild-1|clan:PQL0289" }],
            ]),
          ],
        ]),
      );

    const resolved = await resolveLinkListDisplayWeightsByPlayerTags({
      playerTagsInOrder: ["#PQL0289", "#QGRJ2222", "#LCUV0289"],
      guildId: "guild-1",
      clanTag: "#PQL0289",
    });

    expect(resolved.get("#PQL0289")).toMatchObject({ weight: 150000, status: "deferred" });
    expect(resolved.get("#QGRJ2222")).toMatchObject({ weight: 150000, status: "current" });
    expect(resolved.get("#LCUV0289")).toMatchObject({ weight: 150000, status: "current" });
    expect(deferredSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        guildId: "guild-1",
        clanPlayerTags: [
          {
            clanTag: "#PQL0289",
            playerTags: ["#PQL0289", "#QGRJ2222", "#LCUV0289"],
          },
        ],
      }),
    );
  });

  it("uses only an explicit guild-wide defer when clan context is missing", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      {
        playerTag: "#PQL0289",
        weight: 145000,
        sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z"),
      },
    ]);
    const deferredSpy = vi
      .spyOn(
        WeightInputDefermentService,
        "listOpenDeferredWeightRowsByClanAndPlayerTags",
      )
      .mockResolvedValue(new Map([["", new Map([["#PQL0289", { deferredWeight: 155000, createdAt: new Date(), scopeKey: "guild:guild-1" }]])]]));

    const withoutGuild = await resolveLinkListDisplayWeightsByPlayerTags({
      playerTagsInOrder: ["#PQL0289"],
      guildId: null,
      clanTag: "#PQL0289",
    });
    const withoutClan = await resolveLinkListDisplayWeightsByPlayerTags({
      playerTagsInOrder: ["#PQL0289"],
      guildId: "guild-1",
      clanTag: null,
    });

    expect(withoutGuild.get("#PQL0289")).toMatchObject({ weight: 145000, status: "last_known" });
    expect(withoutClan.get("#PQL0289")).toMatchObject({ weight: 155000, source: "WeightInputDeferment", status: "deferred" });
    expect(deferredSpy).toHaveBeenCalledTimes(1);
  });

  it("requires an exact clan member row and labels other-clan cache as last-known", async () => {
    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", clanTag: "#FREE0289", weight: 260000, sourceSyncedAt: new Date("2026-04-02T00:00:00.000Z") },
      { playerTag: "#PYLQ0289", clanTag: "#PQL0289", weight: 170000, sourceSyncedAt: new Date("2026-04-01T00:00:00.000Z") },
    ]);
    const current = await resolveLinkListDisplayWeightsByPlayerTags({ playerTagsInOrder: ["#PYLQ0289"], clanTag: "#PQL0289" });
    expect(current.get("#PYLQ0289")).toMatchObject({ weight: 170000, source: "FwaClanMemberCurrent", status: "current" });

    prismaMock.fwaClanMemberCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", clanTag: "#FREE0289", weight: 260000, sourceSyncedAt: new Date("2026-04-02T00:00:00.000Z") },
    ]);
    const offClan = await resolveLinkListDisplayWeightsByPlayerTags({ playerTagsInOrder: ["#PYLQ0289"], clanTag: "#PQL0289" });
    expect(offClan.get("#PYLQ0289")).toMatchObject({ weight: 260000, source: "FwaClanMemberOffClan", status: "last_known", sourceContext: "#FREE0289" });
  });

  it("rejects an ambiguous cache value matching a retired defer but keeps other generic values", async () => {
    prismaMock.playerCurrent.findMany.mockResolvedValue([
      { playerTag: "#PYLQ0289", currentWeight: 180000, currentWeightSource: null },
      { playerTag: "#QGRJ2222", currentWeight: 181000, currentWeightSource: null },
      { playerTag: "#LCUV0289", currentWeight: 180000, currentWeightSource: "WeightInputDeferment" },
    ]);
    prismaMock.weightInputDeferment.findMany.mockResolvedValue([{ playerTag: "#PYLQ0289", deferredWeight: 180000 }]);
    const resolved = await resolveLinkListDisplayWeightsByPlayerTags({ playerTagsInOrder: ["#PYLQ0289", "#QGRJ2222", "#LCUV0289"], guildId: "guild-1" });
    expect(resolved.get("#PYLQ0289")).toMatchObject({ weight: null, status: "unknown" });
    expect(resolved.get("#QGRJ2222")).toMatchObject({ weight: 181000, source: "PlayerCurrent", status: "last_known" });
    expect(resolved.get("#LCUV0289")).toMatchObject({ weight: null, status: "unknown" });
  });

});
