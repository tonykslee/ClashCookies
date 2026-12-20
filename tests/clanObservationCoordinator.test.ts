import { describe, expect, it, vi } from "vitest";
import { ClanObservationCoordinator } from "../src/services/ClanObservationCoordinator";

describe("ClanObservationCoordinator", () => {
  it("shares one observation for the same clan and cycle across guild consumers", async () => {
    const coordinator = new ClanObservationCoordinator<{ tag: string; members: string[] }>();
    const fetchClan = vi.fn(async () => ({ tag: "#2QG2C08UP", members: ["#P1"] }));
    const [guildA, guildB] = await Promise.all([
      coordinator.observe("cycle-1", "2qg2c08up", fetchClan),
      coordinator.observe("cycle-1", "#2QG2C08UP", fetchClan),
    ]);

    expect(fetchClan).toHaveBeenCalledTimes(1);
    expect(guildA).toBe(guildB);
  });

  it("does not share observations across cycles and releases failed work for retry", async () => {
    const coordinator = new ClanObservationCoordinator<number>();
    const fetch = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    await expect(coordinator.observe("cycle-a", "#TAG", fetch)).resolves.toBe(1);
    await expect(coordinator.observe("cycle-b", "#TAG", fetch)).resolves.toBe(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shares a settled roster within the same cycle for sequential guild consumers", async () => {
    const coordinator = new ClanObservationCoordinator<string[]>();
    const fetch = vi.fn().mockResolvedValue(["#PLAYER"]);
    const firstGuild = await coordinator.observe("cycle-shared", "#2QG2C08UP", fetch);
    const secondGuild = await coordinator.observe("cycle-shared", "2QG2C08UP", fetch);
    expect(firstGuild).toEqual(["#PLAYER"]);
    expect(secondGuild).toBe(firstGuild);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
