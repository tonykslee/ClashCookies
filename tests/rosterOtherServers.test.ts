import { afterEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  roster: { findUnique: vi.fn() },
  rosterSignup: { findFirst: vi.fn() },
  externalPlayerWeightCurrent: { upsert: vi.fn(), deleteMany: vi.fn() },
}));
vi.mock("../src/prisma", () => ({ prisma: prismaMock }));

import { additionalSafeComponentCommand } from "../src/services/AdditionalGuildCommandRegistration";
import { isHomeRosterGuild } from "../src/services/RosterHomeGuild";
import { rosterWeightService } from "../src/services/RosterWeightService";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("rosters in other servers", () => {
  it("treats only the configured server as home", () => {
    vi.stubEnv("GUILD_ID", "100000000000000001");
    expect(isHomeRosterGuild("100000000000000001")).toBe(true);
    expect(isHomeRosterGuild("200000000000000002")).toBe(false);
    expect(isHomeRosterGuild(null)).toBe(false);
  });

  it("gates roster buttons and menus with the roster command", () => {
    for (const id of ["roster-signup:1", "roster-remove:1", "roster-manage-weight:open:1"]) {
      expect(additionalSafeComponentCommand(id)).toBe("roster");
    }
  });

  it("never changes shared account weights from another server", async () => {
    vi.stubEnv("GUILD_ID", "100000000000000001");
    prismaMock.roster.findUnique.mockResolvedValue({ id: "r1", guildId: "200000000000000002" });

    for (const weight of [0, 150_000]) {
      const result = await rosterWeightService.setManualWeightForRoster({ rosterId: "r1", playerTag: "#PYLQ0289", weight });
      expect(result.outcome).toBe("roster_not_found");
    }
    expect(prismaMock.externalPlayerWeightCurrent.upsert).not.toHaveBeenCalled();
    expect(prismaMock.externalPlayerWeightCurrent.deleteMany).not.toHaveBeenCalled();
  });
});
