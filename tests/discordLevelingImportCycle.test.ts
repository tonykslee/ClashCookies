import { describe, expect, it, vi } from "vitest";

// Both modules are partially mocked, as tests/duskPresent.postgres.test.ts does. If contracts can reach
// back to itself through its own imports, the factories wait on each other and the run never finishes.
vi.mock("../src/services/discordLeveling/contracts", async () => ({
  ...(await vi.importActual<object>("../src/services/discordLeveling/contracts")),
}));
vi.mock("../src/services/DuskEarningPolicy", async () => ({
  ...(await vi.importActual<object>("../src/services/DuskEarningPolicy")),
}));

describe("Discord leveling contracts imports", () => {
  it("loads under partial mocks of contracts and the earning policy", async () => {
    const contracts = await import("../src/services/discordLeveling/contracts");
    expect(contracts.DISCORD_LEVEL_PRESENT_MAX_WEEKLY_CAP).toBe(3);
  }, 10_000);
});
