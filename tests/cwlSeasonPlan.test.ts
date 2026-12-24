import { describe, expect, it } from "vitest";
import { compareCwlRosterOrderingEntries } from "../src/services/CwlRosterOrdering";
import { BLANK_PRESET, classifyWarLeague, DEFAULT_SEASON_SETTINGS, evaluateSeedReadiness, planRosters, type SeasonClan } from "../src/services/CwlSeasonPlan";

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

  const account = (playerTag: string, weight: number | null) => ({ playerTag, weight });

  it("counts only known weights at the seed's own threshold, and says how many are unknown", () => {
    const readiness = evaluateSeedReadiness({
      accountsPerSeed: 15,
      seeds: [
        { clanTag: "#A", weight: 185_000, signups: [account("#1", 185_000), account("#2", 184_999), account("#3", null)] },
        { clanTag: "#B", weight: 182_000, signups: [account("#4", 182_000)] },
      ],
    });

    expect(readiness.get("#A")).toEqual({ qualifying: 1, unknown: 1 });
    expect(readiness.get("#B")).toEqual({ qualifying: 1, unknown: 0 });
  });

  it("counts an account signed up for several seeds once, where it is still needed", () => {
    const shared = account("#1", 190_000);
    const readiness = evaluateSeedReadiness({
      accountsPerSeed: 2,
      seeds: [
        { clanTag: "#A", weight: 185_000, signups: [shared, account("#2", 190_000), account("#3", 190_000)] },
        { clanTag: "#B", weight: 185_000, signups: [shared, account("#4", 190_000)] },
      ],
    });

    expect([...readiness.values()].map((seed) => seed.qualifying)).toEqual([2, 2]);
  });

  it("never counts one account twice, even when no other seed needs it", () => {
    const readiness = evaluateSeedReadiness({
      accountsPerSeed: 15,
      seeds: [
        { clanTag: "#A", weight: 185_000, signups: [account("#1", 190_000)] },
        { clanTag: "#B", weight: 182_000, signups: [account("#1", 190_000)] },
      ],
    });

    expect([...readiness.values()].map((seed) => seed.qualifying)).toEqual([1, 0]);
  });

  it("fills every seed it can, moving an account another seed also accepts, and never shows more than needed", () => {
    const readiness = evaluateSeedReadiness({
      accountsPerSeed: 1,
      seeds: [
        { clanTag: "#A", weight: 185_000, signups: [account("#1", 190_000), account("#2", 190_000)] },
        { clanTag: "#B", weight: 185_000, signups: [account("#1", 190_000)] },
        { clanTag: "#C", weight: 185_000, signups: [account("#2", 190_000), account("#3", 190_000)] },
      ],
    });

    expect([...readiness.values()].map((seed) => seed.qualifying)).toEqual([1, 1, 1]);
  });

  it("caps a seed at the number it needs", () => {
    const readiness = evaluateSeedReadiness({
      accountsPerSeed: 1,
      seeds: [{ clanTag: "#A", weight: 185_000, signups: [account("#1", 190_000), account("#2", 190_000)] }],
    });

    expect(readiness.get("#A")!.qualifying).toBe(1);
  });
});
