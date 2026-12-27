import { ComponentType, MessageFlags } from "discord.js";
import { describe, expect, it } from "vitest";
import { buildAccountProfileView, canOpenLinkedAccountProfile, resolveProfileWarWeight } from "../src/services/AccountProfileViewService";

const sample = {
  name: "Mira Vale",
  tag: "#2QG2C08UP",
  townHall: 18,
  clanName: "Dusk Vanguard",
  clanTag: "#8VYJQ2LR",
  leagueName: "Legend League",
  leagueStatus: "current" as const,
  trophies: 5820,
  builderTrophies: 2200,
  warStars: 940,
  expLevel: 257,
  lastSeenAt: new Date("2026-04-03T12:00:00Z"),
  achievements: [{ name: "War League Legend", value: 12 }],
  measuredWeight: null,
  privateView: true,
  leagueBadges: new Map([["legend league", "<:legendsi:1584448164449226752>"]]),
};

describe("account profile V2 view", () => {
  it("rechecks both actor and owned tag for picker selections", () => {
    const base = { requesterId: "user-1", interactionUserId: "user-1", selectedTag: "#PYLQ0289", linkedTags: ["#PYLQ0289"] };
    expect(canOpenLinkedAccountProfile(base)).toBe(true);
    expect(canOpenLinkedAccountProfile({ ...base, interactionUserId: "other-user" })).toBe(false);
    expect(canOpenLinkedAccountProfile({ ...base, selectedTag: "#PYLQ0290" })).toBe(false);
  });

  it("accepts only measured or estimate-checked weight provenance", () => {
    expect(resolveProfileWarWeight({ privateView: true, weightLabEnabled: true, weightLabValue: 187200 }))
      .toEqual({ value: 187200, provenance: "Weight Lab estimate-checked" });
    expect(resolveProfileWarWeight({ privateView: true, weightLabEnabled: true, storedValue: 185000, storedSource: "FwaClanMemberCurrent" }))
      .toEqual({ value: 185000, provenance: "FWA clan roster observation" });
    expect(resolveProfileWarWeight({ privateView: true, weightLabEnabled: true, storedValue: 185000, storedSource: "FwaPlayerCatalog" }))
      .toEqual({ value: null, provenance: null, status: "missing" });
    expect(resolveProfileWarWeight({ privateView: false, weightLabEnabled: true, weightLabValue: 187200 }))
      .toEqual({ value: null, provenance: null });
    expect(resolveProfileWarWeight({ privateView: true, weightLabEnabled: false }))
      .toEqual({ value: null, provenance: null, status: "unavailable" });
  });

  it("renders one vertical, compact profile and links Weight Lab when no measured value exists", () => {
    const container = buildAccountProfileView(sample).toJSON();
    expect(MessageFlags.IsComponentsV2).toBe(32768);
    expect(container.type).toBe(ComponentType.Container);
    expect(container.components).toHaveLength(6);
    const serialized = JSON.stringify(container);
    expect(serialized).toContain("War weight: Not recorded");
    expect(serialized).toContain("https://weightlab.duskhq.xyz/");
    expect(serialized).toContain("2026");
    expect(serialized).not.toContain("Exact login");
    expect(container.components[0].type).toBe(ComponentType.Section);
    expect((container.components[0] as { accessory?: { media?: { url?: string } } }).accessory?.media?.url)
      .toContain("/emojis/1584448164449226752.png");
  });

  it("does not show private weight for a public tag lookup", () => {
    const container = buildAccountProfileView({ ...sample, measuredWeight: 187_200, privateView: false }).toJSON();
    const serialized = JSON.stringify(container);
    expect(serialized).toContain("War weight: Private");
    expect(serialized).not.toContain("187,200");
  });

  it("uses text when no installed custom league emoji is verified", () => {
    const container = buildAccountProfileView({ ...sample, leagueBadges: new Map() }).toJSON();
    expect(JSON.stringify(container)).toContain("Legend League");
    expect((container.components[0] as { accessory?: unknown }).accessory).toBeUndefined();
  });

  it("does not promote a stale league observation to the custom badge", () => {
    const container = buildAccountProfileView({ ...sample, leagueStatus: "stale" }).toJSON();
    expect(JSON.stringify(container)).toContain("Legend League");
    expect((container.components[0] as { accessory?: unknown }).accessory).toBeUndefined();
  });

  it("escapes player supplied markdown and mention text", () => {
    const container = buildAccountProfileView({ ...sample, name: "@everyone **spoof**" }).toJSON();
    const serialized = JSON.stringify(container);
    expect(serialized).not.toContain("@everyone");
    expect(serialized).not.toContain("**spoof**");
  });
});
