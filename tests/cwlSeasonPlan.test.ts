import { describe, expect, it } from "vitest";
import { compareCwlRosterOrderingEntries } from "../src/services/CwlRosterOrdering";
import { BLANK_PRESET, classifyWarLeague, DEFAULT_SEASON_SETTINGS, planRosters, type SeasonClan } from "../src/services/CwlSeasonPlan";

const clan = (index: number): SeasonClan => ({
  tag: `#2PP${index}`,
  name: `Clan ${index}`,
  leagueName: "Champion League II",
  clanType: "LAZY",
  isNewSeed: false,
  seedTarget: null,
  decision: null,
  overrides: null,
});

describe("CWL season planning", () => {
  it("never writes a bracket that roster ordering cannot read", () => {
    const titles = planRosters({
      season: "2030-04",
      settings: DEFAULT_SEASON_SETTINGS,
      presets: {},
      clans: Array.from({ length: 7 }, (_, index) => clan(index)),
    }).map((roster) => roster.title);

    expect(titles[4]).toBe("Champions 2 [E] | Clan 4 | 2030-04");
    expect(titles.slice(5)).toEqual(["Champions 2 | Clan 5 | 2030-04", "Champions 2 | Clan 6 | 2030-04"]);
    // Every title still sorts as Champions 2, above a Champions 3 roster.
    for (const rosterTitle of titles) {
      const entry = { rosterTitle, leagueLabel: null, name: "a", tag: "#A" };
      const lower = { rosterTitle: "Champions 3 | b", leagueLabel: null, name: "b", tag: "#B" };
      expect(compareCwlRosterOrderingEntries(entry, lower)).toBeLessThan(0);
    }
  });

  it("gives a new seed no signup weight limits from its league preset, but keeps the other rules", () => {
    const rules = { ...BLANK_PRESET, maxMembers: 30, minimumWeight: 180_000, maximumWeight: 200_000 };
    const plan = (entry: SeasonClan) =>
      planRosters({
        season: "2030-04",
        settings: DEFAULT_SEASON_SETTINGS,
        presets: { "CH2:LAZY": rules },
        clans: [entry],
      })[0].settings;
    const seed = { ...clan(0), isNewSeed: true, seedTarget: "CH2" as const };

    expect(plan(seed)).toMatchObject({ maxMembers: 30, minimumWeight: null, maximumWeight: null });
    expect(plan(clan(0))).toMatchObject({ minimumWeight: 180_000, maximumWeight: 200_000 });
    // A limit set on the clan itself still applies.
    expect(plan({ ...seed, overrides: { minimumWeight: 150_000 } })).toMatchObject({ minimumWeight: 150_000 });
  });

  it("classifies war leagues and leaves anything unrecognised unknown", () => {
    expect(
      ["Champion League I", "Master League III", "Crystal League II", "Unranked", "Legend League", null].map(
        classifyWarLeague,
      ),
    ).toEqual(["CH1", "M3", "BELOW", "UNRANKED", "UNKNOWN", "UNKNOWN"]);
  });
});
