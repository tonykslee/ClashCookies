import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/services/RosterPostingService", () => ({ syncRosterRolesForRoster: vi.fn() }));

import { buildHubModal, renderHub } from "../src/commands/RosterEditHubView";
import { handleRosterEditHub } from "../src/commands/RosterEditHub";
import { syncRosterRolesForRoster } from "../src/services/RosterPostingService";
import { CommandPermissionService } from "../src/services/CommandPermissionService";
import { rosterService } from "../src/services/RosterService";
import type { RosterRecord } from "../src/services/RosterService";

function roster(topWarWeightSize: number | null): RosterRecord {
  return {
    id: "roster-1",
    guildId: "guild-1",
    rosterType: "CWL",
    rosterCategory: "signup",
    title: "CWL Alpha",
    clanTag: "#2QG2C08UP",
    startsAt: null,
    endsAt: null,
    visitorSignupOpensAt: null,
    timezone: "UTC",
    displayTimezone: null,
    maxMembers: 22,
    maxAccountsPerUser: null,
    minTownhall: null,
    maxTownhall: null,
    minimumWeight: null,
    maximumWeight: null,
    requiredSignupRoleId: null,
    noRoleSignupLimit: 0,
    rosterRoleId: null,
    allowMultiSignup: true,
    sortBy: null,
    displayColumns: null,
    topWarWeightSize,
    importMembers: false,
    postButtonMode: "standard",
    lifecycleState: "OPEN",
    postedChannelId: null,
    postedMessageId: null,
    postedMessageUrl: null,
    postedAt: null,
    createdByDiscordUserId: null,
    updatedByDiscordUserId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

describe("roster display settings", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows Off for existing rosters and exposes explicit 15/30 choices on Display", () => {
    const view = { userId: "user-1", roster: roster(null), clanName: "CWL Alpha", signupCount: 17, canImport: false };
    const display = JSON.stringify(renderHub(view, "display"));
    const modal = buildHubModal("modal", "topweight", view.roster, { clans: [], categories: [] }).toJSON();

    expect(display).toContain("Top war weight average");
    expect(display).toContain("Off");
    const options = (modal.components?.[0] as any).component.options.map((option: any) => option.value);
    expect(options).toEqual(["off", "15", "30"]);
    expect(modal.components?.[0]).toMatchObject({ component: { custom_id: "value" } });
  });

  it("saves Top 15 through the Display editor and refreshes the posted roster", async () => {
    const current = roster(null);
    const updated = roster(15);
    vi.mocked(syncRosterRolesForRoster).mockResolvedValue(undefined as any);
    vi.spyOn(CommandPermissionService.prototype, "canUseAnyTarget").mockResolvedValue(true);
    vi.spyOn(rosterService, "findGuildRosterById").mockResolvedValue(current);
    vi.spyOn(rosterService, "getRosterView").mockResolvedValue({ roster: current, totalSignupCount: 0, signups: [], groups: [] } as any);
    const update = vi.spyOn(rosterService, "updateRoster").mockResolvedValue(updated);
    const refreshPost = vi.fn().mockResolvedValue(true);
    const openedWith = (await import("node:crypto")).createHash("sha256").update(JSON.stringify([null])).digest("hex").slice(0, 10);
    const interaction = {
      customId: `roster-hub:modal:user-1:roster-1:topweight:${openedWith}`,
      user: { id: "user-1" },
      guildId: "guild-1",
      deferred: false,
      replied: false,
      deferUpdate: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      followUp: vi.fn().mockResolvedValue(undefined),
      fields: { getStringSelectValues: vi.fn().mockReturnValue(["15"]) },
      client: {},
      guild: null,
    } as any;

    await handleRosterEditHub(interaction, {
      refreshPost,
      listClanChoices: vi.fn().mockResolvedValue([]),
      clanCategoryError: vi.fn().mockResolvedValue(null),
    });

    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      rosterId: "roster-1",
      topWarWeightSize: 15,
      expected: { topWarWeightSize: null },
    }));
    expect(refreshPost).toHaveBeenCalledWith(interaction, "roster-1");
  });
});
