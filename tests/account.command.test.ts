import { MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  links: vi.fn(),
  current: vi.fn(),
  weights: vi.fn(),
  badges: vi.fn(),
}));

vi.mock("../src/services/PlayerLinkService", () => ({ listPlayerLinksForDiscordUser: state.links }));
vi.mock("../src/services/PlayerCurrentService", () => ({ playerCurrentService: { listPlayerCurrentByTags: state.current } }));
vi.mock("../src/services/WeightLabHistoryService", () => ({ listVerifiedWeights: state.weights }));
vi.mock("../src/helper/competitiveLeagueBadge", () => ({
  resolveCompetitiveLeagueBadgeMap: state.badges,
  formatCompetitiveLeagueBadge: (name: string | null) => name ?? "League unavailable",
}));

import { Account } from "../src/commands/Account";

const savedEnv = process.env.DUSK_ACCOUNT_PROFILE_ENABLED;
const savedWeightLab = process.env.DUSK_WEIGHT_LAB_ENABLED;

function interaction(tag: string, visibility?: string) {
  return {
    user: { id: "viewer-1" },
    options: { getString: (name: string) => name === "tag" ? tag : visibility ?? null },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}

describe("/account profile command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DUSK_ACCOUNT_PROFILE_ENABLED = "true";
    process.env.DUSK_WEIGHT_LAB_ENABLED = "true";
    state.links.mockResolvedValue([{ playerTag: "#PYLQ0289", linkedName: "My account" }]);
    const currentRow = {
      playerName: "Mira", townHall: 18, currentClanName: "Dusk Vanguard", currentClanTag: "#CLAN1",
      leagueName: "Legend League", trophies: 5800, builderTrophies: 2200, warStars: 900, expLevel: 250,
      lastSeenAt: new Date("2026-04-02T00:00:00Z"), achievementsJson: [], lastSource: "accounts-refresh",
      lastFetchedAt: new Date(),
    };
    state.current.mockImplementation(async (tags: string[]) => new Map(tags.map((tag) => [tag, currentRow])));
    state.weights.mockResolvedValue(new Map([["#PYLQ0289", 187200]]));
    state.badges.mockResolvedValue(new Map());
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.DUSK_ACCOUNT_PROFILE_ENABLED;
    else process.env.DUSK_ACCOUNT_PROFILE_ENABLED = savedEnv;
    if (savedWeightLab === undefined) delete process.env.DUSK_WEIGHT_LAB_ENABLED;
    else process.env.DUSK_WEIGHT_LAB_ENABLED = savedWeightLab;
  });

  it("fails closed while the profile feature gate is off", async () => {
    delete process.env.DUSK_ACCOUNT_PROFILE_ENABLED;
    const target = interaction("#PYLQ0289");
    await Account.run({} as never, target as never, {} as never);
    expect(target.reply).toHaveBeenCalledWith({ content: "Player profiles are not enabled yet.", flags: MessageFlags.Ephemeral });
    expect(state.current).not.toHaveBeenCalled();
  });

  it("does not inspect target links or read private weight for public visibility", async () => {
    const target = interaction("#PYLQ0289", "public");
    await Account.run({} as never, target as never, {} as never);
    expect(target.deferReply).toHaveBeenCalledWith({ flags: undefined });
    expect(state.links).not.toHaveBeenCalled();
    expect(state.weights).not.toHaveBeenCalled();
    const payload = target.editReply.mock.calls[0][0] as { flags: number; components: Array<{ toJSON: () => unknown }> };
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(JSON.stringify(payload.components[0].toJSON())).toContain("War weight: Private");
    expect(JSON.stringify(payload.components[0].toJSON())).not.toContain("187,200");
  });

  it("reads private Weight Lab evidence only when the requested tag is the viewer's own link", async () => {
    const target = interaction("#PYLQ0289");
    await Account.run({} as never, target as never, {} as never);
    expect(state.links).toHaveBeenCalledWith({ discordUserId: "viewer-1" });
    expect(state.weights).toHaveBeenCalledWith("viewer-1", ["#PYLQ0289"]);
    expect(JSON.stringify(target.editReply.mock.calls[0][0])).toContain("187,200");

    state.links.mockResolvedValue([]);
    const otherTag = interaction("#PYLQ0290");
    await Account.run({} as never, otherTag as never, {} as never);
    expect(state.weights).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(otherTag.editReply.mock.calls[0][0])).toContain("War weight: Private");
  });
});
