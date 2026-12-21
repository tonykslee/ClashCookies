import { describe, expect, it } from "vitest";
import { COMPETITIVE_LEAGUE_BADGES, formatCompetitiveLeagueBadge } from "../src/helper/competitiveLeagueBadge";
import { HOME_VILLAGE_LEAGUE_TIER_RECORDS } from "../src/services/HomeVillageLeagueTaxonomy";

describe("competitive league badges", () => {
  it("covers every canonical tier with unique Discord identifiers, including the reverse Legend order", () => {
    expect([...COMPETITIVE_LEAGUE_BADGES.keys()]).toEqual(HOME_VILLAGE_LEAGUE_TIER_RECORDS.map((tier) => tier.id));
    const badges = [...COMPETITIVE_LEAGUE_BADGES.values()];
    expect(new Set(badges.map((badge) => badge.id)).size).toBe(37);
    expect(new Set(badges.map((badge) => badge.name)).size).toBe(37);
    expect(badges.every((badge) => /^\d{19}$/.test(badge.id))).toBe(true);
    expect(COMPETITIVE_LEAGUE_BADGES.get(105000034)?.name).toBe("legendsiii");
    expect(COMPETITIVE_LEAGUE_BADGES.get(105000035)?.name).toBe("legendsii");
    expect(COMPETITIVE_LEAGUE_BADGES.get(105000036)?.name).toBe("legendsi");
  });

  it("preserves exact text when the observation is stale, uninstalled, legacy or absent", () => {
    const badges = new Map([["unranked", "<:00unrated:1584448591668445194>"]]);
    expect(formatCompetitiveLeagueBadge("Unranked", true, badges)).toBe("<:00unrated:1584448591668445194>");
    expect(formatCompetitiveLeagueBadge("Unranked", false, badges)).toBe("Unranked");
    expect(formatCompetitiveLeagueBadge("Archer League 7", true, badges)).toBe("Archer League 7");
    expect(formatCompetitiveLeagueBadge("Legend League", true, badges)).toBe("Legend League");
    expect(formatCompetitiveLeagueBadge(null, true, badges)).toBe("League unavailable");
  });
});
