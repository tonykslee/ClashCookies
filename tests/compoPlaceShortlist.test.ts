import { describe, expect, it } from "vitest";
import { buildActionableCompoPlaceFields, buildCompoPlacePreferenceFields } from "../src/helper/compoPlaceShortlist";
import type { CompoPlacementClan } from "../src/helper/compoPlacement";
import type { CompoReplacementCandidate } from "../src/services/CompoReplacementService";

const vacancy = (tag: string, current: number): Extract<CompoPlacementClan, { verdict: "fits" | "does_not_fit" }> => ({
  clanTag: tag, clanName: tag, shortName: null, membership: "confirmed", memberCount: 49,
  vacancyCount: 1, availability: "vacancy", basis: "evidence", unverifiedAbsentees: 0,
  verdict: "fits", returners: null, baseline: null, swaps: [],
  vacancy: { beforeScore: 0.5, afterScore: 0.5, retainedShare: 1 },
  targetEvidence: { actual: { TH15: current }, target: { TH15: 3 } },
});
describe("the placement shortlist", () => {
  it("recommends a supported fitting vacancy before full-roster replacements and keeps other openings factual", () => {
    const supported = vacancy("Supported", 3);
    const surplus = vacancy("Too surplus", 4);
    const filler = member("#F001", { clan: "Full", filler: true, gain: 0 });
    const fields = buildCompoPlacePreferenceFields({
      view: "recommended",
      clans: [supported, surplus, full("Full", [filler])],
      candidates: [filler], incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    const page = fields[0]?.value ?? "";
    expect(page.indexOf("**Supported**")).toBeLessThan(page.indexOf("**Full**"));
    expect(page).toContain("**Recommended openings**");
    expect(page).toContain("**Vacancies · 2 total**");
    expect(page).toContain("**Too surplus**");
    expect(page.match(/\*\*Supported\*\*/g)).toHaveLength(1);
  });

  it("treats a lone fitting vacancy as a real recommendation", () => {
    const fields = buildCompoPlacePreferenceFields({
      view: "recommended", clans: [vacancy("Only opening", 3)], candidates: [],
      incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields[0]?.value).toContain("**Recommended openings**\n**Only opening** · 1 open");
  });

  it("shows every verified vacancy with signed target delta, including one over target", () => {
    const fields = buildCompoPlacePreferenceFields({
      view: "recommended",
      clans: [vacancy("Vacant", 4)],
      candidates: [], incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields[0]?.name).toContain("Vacancies 1");
    expect(fields[0]?.value).toContain("Vacant** · 1 open · compo +1");
  });

  it("uses composition evidence for replacement recommendations and keeps blacklist types informational", () => {
    const member: CompoReplacementCandidate = {
      clanTag: "Full", clanName: "Full", playerTag: "#P1", playerName: "Player One", resolvedWeight: 145000,
      resolvedBucket: "TH15", discordUserId: null, discordMention: null, inactiveLabel: null, lastSeenDays: null,
      missedWars: null, rushed: false, violationCount30d: 0,
      compositionEffect: { gain: 0.2, similarCountDelta: 1, conditional: false },
      reasons: { filler: false, inactive: false, unlinked: false, improves: true },
      shortlist: { nonLeader: true, inactiveDays: null, noAttackWars: false, knownUnlinked: false, linkKnown: true },
    };
    const clan = full("Full", [member]);
    clan.targetEvidence = { actual: { TH15: 1 }, target: { TH15: 3 } };
    const composition = buildCompoPlacePreferenceFields({
      view: "composition", clans: [clan], candidates: [member], incomingBucket: "TH15",
      allowNames: true, labels: new Map(),
    });
    expect(composition[0]?.value).toContain("compo -2");
    expect(composition[0]?.value).toContain("Player One");
    const blacklist = buildCompoPlacePreferenceFields({
      view: "blacklist", clans: [clan], candidates: [member], incomingBucket: "TH15",
      allowNames: true, labels: new Map(), blacklistProfiles: [],
    });
    expect(blacklist[4]?.value).toContain("types do not change placement ranking");
    expect(JSON.stringify(blacklist)).not.toContain("Player One");
    expect(JSON.stringify(blacklist)).not.toContain("#P1");
  });

  it("groups every clan by factual A/B/C or unconfigured profile and shows fit, vacancies and recruiting status", () => {
    const fields = buildCompoPlacePreferenceFields({
      view: "blacklist",
      clans: [
        vacancy("Type A", 3),
        { ...vacancy("Type B", 3), basis: "conditional", availability: null, vacancyCount: null },
        vacancy("Type C", 4),
        vacancy("No profile", 3),
        { ...vacancy("Ineligible", 3), verdict: "unknown", reason: "reference_unavailable" },
      ],
      candidates: [], incomingBucket: "TH15", allowNames: true, labels: new Map(),
      blacklistProfiles: [
        { clanTag: "Type A", blacklistType: "A", acceptingRecruits: true },
        { clanTag: "Type B", blacklistType: "B", acceptingRecruits: false },
        { clanTag: "Type C", blacklistType: "C", acceptingRecruits: null },
        { clanTag: "Ineligible", blacklistType: null, acceptingRecruits: null },
      ],
      blacklistTypeText: {
        A: "Swap to war base and attack seriously",
        B: "Help when available, but don't sweat it",
        C: "Prefer a relaxed experience",
      },
    });
    expect(fields.map(({ name }) => name)).toEqual([
      "Type A — Swap to war base and attack seriously",
      "Type B — Help when available, but don't sweat it",
      "Type C — Prefer a relaxed experience",
      "Type not configured", "About this view",
    ]);
    expect(fields[0]?.value).toContain("Type A** · composition fits · 1 vacancy · accepting recruits");
    expect(fields[1]?.value).toContain("Type B** · composition fits (conditional) · vacancies unknown · not accepting recruits");
    expect(fields[2]?.value).toContain("Type C** · composition fits · 1 vacancy · recruiting not configured");
    expect(fields[3]?.value).toContain("No profile** · composition fits · 1 vacancy · recruiting not configured");
    expect(fields[3]?.value).toContain("Ineligible** · composition unknown · 1 vacancy");
    expect(fields[4]?.value).toContain("do not change placement ranking");
  });

  it("marks profile data unavailable without claiming that unknown clans are unconfigured", () => {
    const fields = buildCompoPlacePreferenceFields({
      view: "blacklist", clans: [vacancy("Private Clan", 2)], candidates: [],
      incomingBucket: "TH15", allowNames: true, labels: new Map(), blacklistProfiles: null,
    });

    expect(fields[0]?.name).toBe("Profile data unavailable");
    expect(fields[0]?.value).toContain("both are unknown");
    expect(fields[1]?.value).toContain("**Private Clan** · composition fits · 1 vacancy");
    expect(fields[1]?.value).not.toContain("not configured");
  });

  it("keeps equivalent composition replacements and ranks deficit vacancies with useful activity evidence", () => {
    const first = member("#T001", { clan: "Full", gain: 0.2 });
    const tied = member("#T002", { clan: "Full", gain: 0.2 });
    const inactive = member("#T003", { clan: "Full", days: 6, gain: 0.2 });
    const fullClan = full("Full", [first, tied, inactive]);
    fullClan.targetEvidence = { actual: { TH15: 3 }, target: { TH15: 3 } };
    const openClan = vacancy("Open deficit", 2);
    const composition = buildCompoPlacePreferenceFields({
      view: "composition", clans: [fullClan], candidates: [first, tied],
      incomingBucket: "TH15", allowNames: true, labels: new Map(),
    })[0]?.value ?? "";
    expect(composition).toContain("#T001");
    expect(composition).toContain("#T002");
    const activity = buildCompoPlacePreferenceFields({
      view: "inactivity", clans: [openClan, fullClan], candidates: [inactive],
      incomingBucket: "TH15", allowNames: true, labels: new Map(),
    })[0]?.value ?? "";
    expect(activity.indexOf("Open deficit")).toBeLessThan(activity.indexOf("Full"));
    expect(activity).toContain("target -1");
    expect(activity).toContain("6d inactive");
    expect(activity).toContain("fit improves");
    expect(activity).not.toContain("0.2");
  });
  it("keeps a verified vacancy at target and will not recommend one already one over target", () => {
    const fields = buildActionableCompoPlaceFields({
      clans: [{
        ...vacancy("At target", 3), verdict: "does_not_fit",
        vacancy: { beforeScore: 0.5, afterScore: 0.4, retainedShare: 0.8 },
      }, vacancy("Over target", 4)], candidates: [],
      incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields[0]?.value).toContain("At target");
    expect(fields[0]?.name).toBe("Best options");
    expect(fields[0]?.value).toContain("4/3");
    expect(fields[0]?.value).toContain("lower fit");
    expect(fields[0]?.value).not.toContain("Over target");
  });

  it("does not relax conditional weights or stale membership", () => {
    const fields = buildActionableCompoPlaceFields({
      clans: [
        { ...vacancy("Fallback weight", 3), basis: "conditional" },
        { ...vacancy("Stale roster", 3), membership: "stale" },
      ],
      candidates: [], incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields.find(({ name }) => name === "Best options")).toBeUndefined();
    expect(fields[0]?.value).toContain("verify the weights used for this estimate");
    expect(fields[0]?.value).toContain("Refresh Data to confirm the roster");
  });

  it("keeps a confirmed opening when hypothetical CWL returners could fill it", () => {
    const fields = buildActionableCompoPlaceFields({
      clans: [{ ...vacancy("Confirmed opening", 3), unverifiedAbsentees: 2,
        returners: { count: 1, openSlotsAfterReturn: 0, fit: null } }],
      candidates: [], incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields[0]?.name).toBe("Best options");
    expect(fields[0]?.value).toContain("1 open");
    expect(JSON.stringify(fields)).not.toMatch(/CWL|returners/i);
  });

  it.each([
    [{ targetEvidence: undefined }, "no reliable target for this band"],
    [{ verdict: "unknown", reason: "unknown_weight" }, "a member has no confirmed weight"],
    [{ verdict: "unknown", reason: "insufficient_reference" }, "too few other clans in the reference"],
  ] as const)("labels its actual missing evidence: %s", (override, reason) => {
    const fields = buildActionableCompoPlaceFields({
      clans: [{ ...vacancy("Needs checking", 3), ...override }], candidates: [],
      incomingBucket: "TH15", allowNames: true, labels: new Map(),
    });
    expect(fields[0]?.name).toBe("Other openings");
    expect(fields[0]?.value).toContain("1 open");
    expect(fields[0]?.value).toContain(reason);
    expect(fields[0]?.value).not.toContain("fit unconfirmed");
  });
});
import { filterAndSortCompoReplacementCandidates, type CompoReplacementCandidate } from "../src/services/CompoReplacementService";
import { provenInactiveDays } from "../src/helper/inactivityDaysEvidence";

function member(tag: string, values: {
  clan?: string; role?: boolean; filler?: boolean; withWars?: boolean; days?: number;
  violation?: number; unlinked?: boolean; linkKnown?: boolean; gain?: number; weight?: number;
} = {}): CompoReplacementCandidate {
  const gain = values.gain ?? 0.12;
  return {
    clanTag: values.clan ?? "Full", clanName: values.clan ?? "Full", playerTag: tag, playerName: `Account ${tag}`,
    resolvedWeight: values.weight ?? 145000, resolvedBucket: "TH15", discordUserId: null, discordMention: null,
    inactiveLabel: null, lastSeenDays: null, missedWars: null, rushed: false, violationCount30d: values.violation ?? 0,
    compositionEffect: { gain, similarCountDelta: 1, conditional: false },
    reasons: { filler: values.filler ?? false, inactive: false, unlinked: values.unlinked ?? false, improves: gain > 0 },
    shortlist: {
      nonLeader: values.role ?? true, inactiveDays: values.days ?? null, noAttackWars: values.withWars ?? false,
      knownUnlinked: values.unlinked ?? false, linkKnown: values.linkKnown ?? true,
    },
  };
}

function full(tag: string, players: CompoReplacementCandidate[]): CompoPlacementClan {
  return {
    clanTag: tag, clanName: tag, shortName: null, membership: "confirmed", memberCount: 50, vacancyCount: 0,
    availability: "replacement", basis: "evidence", unverifiedAbsentees: 0, verdict: "fits",
    baseline: { score: 0.5, similarCount: 20, referenceCount: 100 }, returners: null, vacancy: null,
    targetEvidence: { actual: { TH15: 3, TH16: 10 }, target: { TH15: 3, TH16: 9 } },
    swaps: players.map((p) => ({
      removePlayerTag: p.playerTag, removeWeight: p.resolvedWeight, removeWeightSource: "evidence",
      score: 0.5 + p.compositionEffect!.gain, similarCountDelta: 1,
      proportionalGain: p.compositionEffect!.gain, beneficial: p.compositionEffect!.gain > 0,
    })),
  };
}

it("shows tied real filler identities privately, skips leaders and worsening swaps, and orders signal tiers before gain", () => {
  const fillers = [
    member("#P002", { clan: "Fillers", filler: true, gain: 0 }),
    member("#P008", { clan: "Fillers", filler: true, gain: 0, weight: 155000 }),
    member("#P009", { clan: "Fillers", filler: true, gain: -0.01 }),
    member("#P022", { clan: "Fillers", filler: true, role: false, gain: 1 }),
  ];
  const inactive = member("#Q002", { clan: "Inactive", withWars: true, gain: 0.02 });
  const violation = member("#Q008", { clan: "Violation", violation: 2, gain: 0.40 });
  const compo = member("#Q009", { clan: "Composition", gain: 0.50 });
  const unlinked = member("#Q022", { clan: "Unlinked", unlinked: true, gain: 0.60 });
  const unknown = member("#Q088", { clan: "Unknown", unlinked: true, linkKnown: false, gain: 1 });
  const inputs = {
    clans: [vacancy("Open", 3), full("Unknown", [unknown]), full("Unlinked", [unlinked]), full("Composition", [compo]),
      full("Violation", [violation]), full("Inactive", [inactive]), full("Fillers", fillers)],
    candidates: [inactive, violation, compo, unlinked, unknown, ...fillers],
    incomingBucket: "TH15", labels: new Map(),
  };
  const main = buildActionableCompoPlaceFields({ ...inputs, allowNames: true })[0]?.value ?? "";
  expect(main.split("\n").map((line) => line.match(/\*\*([^*]+)\*\*/)?.[1])).toEqual([
    "Open", "Fillers", "Fillers", "Unlinked", "Inactive", "Violation", "Composition",
  ]);
  expect(main).toContain("`#P002`");
  expect(main).toContain("`#P008`");
  expect(main).toContain("same-band filler");
  expect(main).toContain("overfull-band filler");
  expect(main).toContain("no attacks in 3 wars");
  expect(main).toContain("2 confirmed violations/30d");
  expect(main).not.toMatch(/#P009|#P022|#Q088/);
  const publicView = buildActionableCompoPlaceFields({ ...inputs, allowNames: false })[0]?.value ?? "";
  expect(publicView).not.toMatch(/Account|#P008|no attacks|violation.*30d/);
});

it("treats only a strict six-day-old last seen with fresh observations as inactivity", () => {
  const now = Date.UTC(2026, 11, 22);
  const day = 86_400_000;
  const lastSeen = (elapsed: number, age: Date | null = new Date(now)) => provenInactiveDays({
    now, days: 6, lastSeenAt: new Date(now - elapsed), observedAt: age,
  });
  expect(lastSeen(6 * day)).toBeNull();
  expect(lastSeen(6 * day + 1)).toBe(6);
  expect(lastSeen(7 * day, new Date(now - day))).toBeNull();
  expect(lastSeen(7 * day, null)).toBeNull();
});


it("uses plain fit language and preserves tied equivalent names inline", () => {
  const candidates = ["#P002", "#P008", "#P009", "#P022"].map((tag) => member(tag, { gain: 0.067 }));
  const fields = buildActionableCompoPlaceFields({ clans: [full("Full", candidates)], candidates,
    incomingBucket: "TH15", labels: new Map(), allowNames: true });
  expect(fields[0]?.value).toContain("improves fit");
  expect(fields[0]?.value).not.toMatch(/score|0.067/);
  for (const tag of ["#P002", "#P008", "#P009", "#P022"]) expect(fields[0]?.value).toContain(tag);
  expect(filterAndSortCompoReplacementCandidates({ candidates, filter: { view: "all" } }).candidates)
    .toHaveLength(4);
});
