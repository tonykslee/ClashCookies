import { afterEach, describe, expect, it, vi } from "vitest";

const primaryId = "111111111111111111", presentId = "222222222222222222", goneId = "333333333333333333";

const turnedOn = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("../src/prisma", () => ({
  prisma: { $executeRaw: vi.fn(), guildSetup: { findMany: vi.fn(async () => turnedOn.ids.map((guildId) => ({ guildId }))) } },
}));
vi.mock("../src/services/DuskEarningPolicy", () => ({
  listEffectiveDuskEarningPrograms: vi.fn(async () =>
    [primaryId, presentId, goneId].map((guildId) => ({ guildId, startsAt: new Date(0) }))),
}));
vi.mock("../src/services/DuskEarningService", () => ({ isDuskEarningRuntime: () => false, runDuskEarnings: vi.fn() }));

import { listCollectableDuskEarningPrograms } from "../src/services/DuskEarningSchedulerService";
import { setJoinedGuildSource } from "../src/services/GuildCollectionAccess";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";

describe("earning for servers Dusk left or the platform blocked", () => {
  afterEach(() => { setJoinedGuildSource(() => null); vi.restoreAllMocks(); });

  const listed = async () => (await listCollectableDuskEarningPrograms({ GUILD_ID: primaryId })).map((p) => p.guildId);

  it("earns only for the primary server and servers Dusk is still in", async () => {
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    setJoinedGuildSource(() => [primaryId, presentId]);
    expect(await listed()).toEqual([primaryId, presentId]);
  });

  it("keeps earning for a server that enabled it without turning on setup", async () => {
    vi.spyOn(platformGuildAccess, "allows").mockReturnValue(true);
    setJoinedGuildSource(() => [primaryId, presentId]);
    turnedOn.ids = [];
    expect(await listed()).toEqual([primaryId, presentId]);
  });

  it("stops earning for a server the platform blocked", async () => {
    vi.spyOn(platformGuildAccess, "allows").mockImplementation((guildId) => guildId !== presentId);
    setJoinedGuildSource(() => [primaryId, presentId]);
    turnedOn.ids = [presentId];
    expect(await listed()).toEqual([primaryId]);
  });

  it("leaves the primary server running while the joined servers are unknown", async () => {
    setJoinedGuildSource(() => null);
    expect(await listed()).toEqual([primaryId]);
  });
});
