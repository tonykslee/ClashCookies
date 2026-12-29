import { beforeEach, describe, expect, it, vi } from "vitest";

const points = vi.hoisted(() => vi.fn());
const clans = vi.hoisted(() => vi.fn());

vi.mock("../src/commands/Fwa", () => ({ getPointsSnapshotForClan: points }));
vi.mock("../src/services/GuildClanService", () => ({
  GUILD_CLAN_LIMIT: 5,
  GuildClanService: class {
    list = clans;
  },
}));

import { GuildClanCommand } from "../src/commands/GuildClan";
import { guildSetupService } from "../src/services/GuildSetupService";

const run = async (tag: string | null, cocService: unknown) => {
  const interaction = {
    guildId: "200000000000000002",
    memberPermissions: { has: () => true },
    options: { getSubcommand: () => "points", getString: () => tag },
    deferReply: vi.fn(),
    editReply: vi.fn(),
  };
  await GuildClanCommand.run({} as any, interaction as any, cocService as any);
  return String(interaction.editReply.mock.calls.at(-1)?.[0]?.content);
};

describe("/clan points in other servers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const all = new Set(["reports", "cwl", "raids", "ann", "points"] as const);
    vi.spyOn(guildSetupService, "access").mockResolvedValue({
      turnedOn: true,
      features: all,
      clanFeatures: new Map([["#2QG2C08UP", all], ["#PYLQ0289", all]]),
      leaderRoleId: null,
    });
    clans.mockResolvedValue([
      { clanTag: "#2QG2C08UP", name: "Ours", type: "FWA" },
      { clanTag: "#PYLQ0289", name: "Casual", type: "COMPETITIVE" },
    ]);
  });

  it("shows points for the server's FWA clans and their current opponent only", async () => {
    points.mockImplementation(async (_coc: unknown, tag: string) => ({ balance: tag === "#2QG2C08UP" ? 12 : 7 }));
    const cocService = {
      getCurrentWar: vi.fn().mockResolvedValue({ state: "inWar", opponent: { tag: "#QGRJ2222", name: "Them" } }),
    };

    const reply = await run(null, cocService);

    expect(reply).toContain("Ours** `#2QG2C08UP` · 12 points");
    expect(reply).toContain("against Them `#QGRJ2222` · 7 points");
    expect(reply).not.toContain("Casual");
  });

  it("refuses a clan that is not one of the server's FWA clans without any lookup", async () => {
    expect(await run("#PYLQ0289", {})).toContain("not one of this server's FWA clans");
    expect(points).not.toHaveBeenCalled();
  });

  it("says when the points site cannot be read", async () => {
    points.mockRejectedValue(new Error("blocked"));
    expect(await run("#2QG2C08UP", { getCurrentWar: vi.fn().mockResolvedValue(null) })).toContain("points unavailable");
  });
});
