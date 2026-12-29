import { ComponentType, type ContainerBuilder } from "discord.js";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_PROFILE_COLOR,
  buildBuildingsPage,
  buildHistoryPage,
  buildOverviewPage,
  buildProfileCustomId,
  buildStatsPage,
  buildTodoPage,
  buildUnitsPage,
  buildUnlinkedPage,
  parseProfileCustomId,
  summarizeLeftToDo,
  type OverviewModel,
  type ProfileContext,
  type ProfileFrame,
  type ProfilePage,
  type ProgressionTab,
} from "../src/services/AccountProfileViewService";
import { BUILDING_GROUPS, SUPPORT_GROUPS, buildingIconEmojiName, profileIconEmojiName } from "../src/services/accountProfileIcons";
import type { ProfileStats, ProfileTodo } from "../src/services/AccountProfileDataService";
import { WEIGHT_CHECK_POINTS } from "../src/services/weightLabCheckPoints";

const owner: ProfileContext = { requesterId: "111111111111111111", tag: "#2PQ0VLLCY", mode: "o", origin: "222222222222222222" };

function frame(page: ProfilePage, overrides: Partial<ProfileFrame> = {}, tab?: ProgressionTab): ProfileFrame {
  return { context: owner, identity: { name: "Ashwick", tag: "#2PQ0VLLCY", townHallIcon: "<:th19:123456789012345678>" }, page, tab, ...overrides };
}

type Node = { type: number; content?: string; components?: Node[]; accessory?: Node; custom_id?: string; label?: string; url?: string; options?: Array<{ value: string }> };

function nodes(container: ContainerBuilder): Node[] {
  const walk = (node: Node): Node[] => [node, ...(node.components ?? []).flatMap(walk), ...(node.accessory ? walk(node.accessory) : [])];
  return walk(container.toJSON() as unknown as Node);
}
const textOf = (container: ContainerBuilder) => nodes(container).map((node) => node.content ?? "").join("\n");
const color = (container: ContainerBuilder) => container.toJSON().accent_color;

/** Discord allows 40 components and 4,000 text characters in one message. */
function expectWithinLimits(container: ContainerBuilder) {
  expect(nodes(container).length).toBeLessThanOrEqual(40);
  expect(textOf(container).replace(/\n/g, "").length).toBeLessThanOrEqual(4000);
}

const overview: OverviewModel = {
  townHall: 19, expLevel: 243, trophies: 5214, warStars: 1842, leagueName: "Dragon League 29",
  leagueEmoji: "<:dragon29:1584448152004726814>", clanName: "Dusk Vanguard", clanTag: "#2QPLY8GV",
  leftToDo: "1 war hit, 2 raid attacks", observedAt: new Date("2026-12-28T00:00:00Z"),
};

const todo: ProfileTodo = {
  status: {
    playerName: "Ashwick", checked: true,
    war: {
      preparation: false, used: 1, max: 2, endsAt: new Date("2026-12-28T07:00:00Z"), clanTag: "#2QPLY8GV", clanName: "Dusk Vanguard",
      attacks: [{ position: 12, stars: 3, destruction: 100 }], stale: false,
    },
    cwl: null,
    raids: { used: 6, max: 6, endsAt: new Date("2026-12-29T07:00:00Z"), clanTag: "#2LQ9V8YR0", clanName: "Dusk Capital" },
    games: { points: 2650, target: 4000, endsAt: new Date("2026-12-29T08:00:00Z"), startedAt: new Date("2026-12-22T08:00:00Z"), ended: false },
    freshness: { war: new Date("2026-12-28T00:00:00Z"), cwl: null },
  },
  cwlHits: [], cwlRoundDay: null, gamesClan: null,
};

const stats: ProfileStats = {
  seasonStart: new Date("2026-12-01T00:00:00Z"), cwl: { triples: 5, hits: 7 }, clanWars: { triples: 11, hits: 17 },
  fwa: { used: 14, possible: 16 }, capital: { looted: 64440, weekends: 3 }, records: true,
};

describe("account profile custom ids", () => {
  it("round-trips the context and rejects anything else", () => {
    expect(parseProfileCustomId(buildProfileCustomId("tab", owner, "troops"))).toEqual({ ...owner, action: "tab", arg: "troops" });
    expect(parseProfileCustomId(buildProfileCustomId("page", { ...owner, origin: null }))?.origin).toBeNull();
    for (const bad of ["acct:page:1:#2PQ0VLLCY:z:-:", "acct:nope:1:#2PQ0VLLCY:o:-:", "acct:page:abc:#2PQ0VLLCY:o:-:", "todo-page:1"]) {
      expect(parseProfileCustomId(bad)).toBeNull();
    }
    expect(buildProfileCustomId("switch", { requesterId: "9".repeat(20), tag: `#${"P".repeat(15)}`, mode: "o", origin: "9".repeat(20) }).length).toBeLessThanOrEqual(100);
  });
});

describe("overview", () => {
  it("shows the headline figures with the league badge, clan link and Back to Accounts", () => {
    const page = buildOverviewPage(frame("overview"), overview);
    const all = textOf(page);
    for (const expected of ["# Ashwick", "`#2PQ0VLLCY`", "**Dragon League 29**", "Town Hall 19", "243", "5,214", "1,842",
      "[Dusk Vanguard](<https://link.clashofclans.com/en/?action=OpenClanProfile&tag=2QPLY8GV>) `#2QPLY8GV`",
      "**Left to do** 1 war hit, 2 raid attacks"]) expect(all).toContain(expected);
    expect(all).not.toContain("War weight");
    const tree = nodes(page);
    expect(tree.find((node) => node.type === ComponentType.Thumbnail)).toBeTruthy();
    expect(tree.filter((node) => node.type === ComponentType.Button).map((node) => node.label)).toEqual(["Back to Accounts"]);
    expect(tree.find((node) => node.type === ComponentType.StringSelect)?.options?.map((o) => o.value))
      .toEqual(["overview", "progression", "todo", "stats", "history"]);
    expectWithinLimits(page);
  });

  it("offers an account list instead of Back for direct use", () => {
    const page = buildOverviewPage(frame("overview", {
      context: { ...owner, origin: null },
      switchTo: Array.from({ length: 30 }, (_, i) => ({ tag: `#PPPP${i}`, name: `Alt ${i}` })),
    }), overview);
    const selects = nodes(page).filter((node) => node.type === ComponentType.StringSelect);
    expect(selects).toHaveLength(2);
    expect(selects[1].options).toHaveLength(25);
    expect(nodes(page).some((node) => node.type === ComponentType.Button)).toBe(false);
  });

  it("shows only public figures and pages for someone else's tag", () => {
    const page = buildOverviewPage(frame("overview", { context: { ...owner, mode: "x", origin: null } }), overview);
    expect(textOf(page)).not.toContain("Left to do");
    expect(textOf(page)).toContain("only show to the account's owner");
    expect(nodes(page).find((node) => node.type === ComponentType.StringSelect)?.options?.map((o) => o.value))
      .toEqual(["overview", "progression", "stats"]);
  });

  it("escapes player text and names unknown values instead of showing zero", () => {
    const page = buildOverviewPage(frame("overview", { identity: { name: "@everyone **spoof**", tag: "#2PQ0VLLCY", townHallIcon: "" } }), {
      ...overview, trophies: null, warStars: null, leagueName: null, leagueEmoji: null, clanName: null, clanTag: null, leftToDo: null,
    });
    const all = textOf(page);
    expect(all).not.toContain("@everyone");
    expect(all).not.toContain("**spoof**");
    for (const expected of ["**not known** trophies", "League not known", "**Clan** No clan", "not checked yet"]) expect(all).toContain(expected);
  });
});

describe("progression", () => {
  const village = {
    savedAt: new Date("2026-12-20T00:00:00Z"),
    village: {
      timestamp: 1,
      // Every listed building and trap at three different levels, the widest a village can draw.
      buildings: Object.keys(WEIGHT_CHECK_POINTS).map(Number).flatMap((data) => [1, 2, 3].map((lvl) => ({ data, lvl, cnt: 100 }))),
    },
  };

  it("labels how the weight is known and groups building levels within limits", () => {
    const page = buildBuildingsPage(frame("progression", {}, "buildings"), {
      weight: { kind: "recorded", value: 168400, source: "FWA clan roster", at: new Date("2026-12-12T00:00:00Z") }, village,
    });
    const all = textOf(page);
    expect(all).toContain("War weight 168,400, recorded");
    for (const expected of ["**Defenses**", "**Traps**", "**Walls**", "Cannon `3/21` ×100"]) expect(all).toContain(expected);
    expectWithinLimits(page);
  });

  it("marks a staff estimate and links Weight Lab", () => {
    const page = buildBuildingsPage(frame("progression", {}, "buildings"), {
      weight: { kind: "estimated", value: 165000, source: "Entered by clan staff and not confirmed yet", at: null }, village: null,
    });
    expect(textOf(page)).toContain("165,000, estimated");
    expect(textOf(page)).toContain("Save your village in Weight Lab");
    expect(nodes(page).find((node) => node.url)?.url).toBe("https://weightlab.duskhq.xyz/");
  });

  it("says no weight is logged and links Weight Lab", () => {
    const page = buildBuildingsPage(frame("progression", {}, "buildings"), { weight: { kind: "none" }, village: null });
    expect(textOf(page)).toContain("No war weight logged");
    expect(nodes(page).find((node) => node.url)?.url).toBe("https://weightlab.duskhq.xyz/");
  });

  const unit = (name: string, level: number, maxLevel: number, village = "home") => ({ name, level, maxLevel, village });
  const player = {
    troops: [unit("Barbarian", 14, 14), unit("Minion", 12, 15), unit("Wall Wrecker", 5, 6), unit("L.A.S.S.I", 15, 15),
      unit("Super Barbarian", 9, 14), unit("Raged Barbarian", 20, 20, "builderBase")],
    spells: [unit("Lightning Spell", 12, 14)],
    heroes: [
      { ...unit("Barbarian King", 112, 115), equipment: [unit("Giant Gauntlet", 27, 27)] },
      { ...unit("Archer Queen", 95, 95), equipment: [unit("Frozen Arrow", 27, 27)] },
    ],
    heroEquipment: [unit("Giant Gauntlet", 27, 27), unit("Rage Vial", 9, 18), unit("Frozen Arrow", 27, 27), unit("Archer Puppet", 18, 18)],
  };

  it("groups home village troops and leaves out super and builder troops", () => {
    const all = textOf(buildUnitsPage(frame("progression", {}, "troops"), player));
    expect(all).toContain("**Elixir troops**\nBarbarian `14`");
    expect(all).toContain("**Dark elixir troops**\nMinion `12/15`");
    expect(all).toContain("**Siege machines**\nWall Wrecker `5/6`");
    expect(all).toContain("**Spells**\nLightning `12/14`");
    expect(all).not.toContain("Super");
    expect(all).not.toContain("Raged");
    expect(all).not.toContain("L\\.A");
  });

  it("keeps heroes, all equipment, and pets in their own ordered sections", () => {
    const all = textOf(buildUnitsPage(frame("progression", {}, "heroes"), player));
    expect(all).toContain("**Barbarian King** `112/115`");
    expect(all).toContain("**Equipment**\n**Barbarian King**\nGiant Gauntlet `27` · Rage Vial `9/18`\n**Archer Queen**\nFrozen Arrow `27` · Archer Puppet `18`");
    expect(all).toContain("**Pets**\nL\\.A\\.S\\.S\\.I `15`");
    expect(all.indexOf("**Barbarian King** `112/115`")).toBeLessThan(all.indexOf("**Equipment**"));
    expect(all.indexOf("**Equipment**")).toBeLessThan(all.indexOf("**Pets**"));
    expect(all.match(/Giant Gauntlet/g)).toHaveLength(1);
    expect(all.match(/Rage Vial/g)).toHaveLength(1);
    expect(all.match(/Frozen Arrow/g)).toHaveLength(1);
    expect(all.match(/Archer Puppet/g)).toHaveLength(1);
    expect(all).not.toMatch(/Barbarian King `112\/115`\nGiant Gauntlet/);
  });

  it("stays within limits for a very full account and says when the game did not answer", () => {
    const many = Array.from({ length: 200 }, (_, i) => unit(`Troop with a long name ${i}`, 1, 9));
    const full = { troops: many, spells: many, heroes: many.slice(0, 6).map((hero) => ({ ...hero, equipment: many.slice(0, 2) })), heroEquipment: many };
    expectWithinLimits(buildUnitsPage(frame("progression", {}, "troops"), full));
    expectWithinLimits(buildUnitsPage(frame("progression", {}, "heroes"), full));
    const failed = buildUnitsPage(frame("progression", {}, "troops"), null);
    expect(textOf(failed)).toContain("Troop levels did not load");
    expect(color(failed)).toBe(ACCOUNT_PROFILE_COLOR.error);
  });

  it("hides the Buildings tab from someone else", () => {
    const page = buildUnitsPage(frame("progression", { context: { ...owner, mode: "x", origin: null } }, "troops"), player);
    expect(nodes(page).filter((node) => node.type === ComponentType.Button).map((node) => node.label)).toEqual(["Troops", "Heroes & equipment"]);
  });
});

describe("to-do", () => {
  it("lists work left first with hit results, and never names the current clan for unconfirmed games", () => {
    const page = buildTodoPage(frame("todo"), todo);
    const all = textOf(page);
    expect(all).toContain("War: 1 hit left");
    expect(all).toContain("1. #12 ★★★ 100%\n2. Not used yet");
    expect(all).toContain("Capital raids: 6 of 6 attacks");
    expect(all).toContain("`#2LQ9V8YR0`");
    expect(all).toContain("Clan games: 2,650 of 4,000 points");
    expect(all).toContain("clan not confirmed");
    expect(all.indexOf("War: 1 hit left")).toBeLessThan(all.indexOf("Capital raids"));
    expect(all.indexOf("Clan games:")).toBeLessThan(all.indexOf("Capital raids"));
    expect(color(page)).toBe(ACCOUNT_PROFILE_COLOR.pending);
    expectWithinLimits(page);
  });

  it("keeps finished CWL hits visible, turns green when all is done and names a confirmed games clan", () => {
    const page = buildTodoPage(frame("todo"), {
      status: {
        ...todo.status, war: null,
        cwl: { preparation: false, used: 1, max: 1, endsAt: new Date("2026-12-28T05:00:00Z"), clanTag: "#2QPLY8GV", clanName: "Dusk Vanguard", stale: false },
        games: { ...todo.status.games!, points: 4000 },
        freshness: { war: null, cwl: new Date("2026-12-28T00:00:00Z") },
      },
      cwlHits: [{ label: "Day 3", position: 4, stars: 3, destruction: 100 }, { label: "Day 2", position: null, stars: 2, destruction: 91 }],
      cwlRoundDay: 3,
      gamesClan: { tag: "#2QPLY8GV", name: "Dusk Vanguard" },
    });
    const all = textOf(page);
    expect(all).toContain("CWL day 3: hit done");
    expect(all).toContain("Day 3. #4 ★★★ 100%\nDay 2. ★★☆ 91%, target not recorded");
    expect(all).toContain("No war right now.");
    expect(all).not.toContain("clan not confirmed");
    expect(color(page)).toBe(ACCOUNT_PROFILE_COLOR.done);
  });

  it("summarises what is left and does not call an unchecked account done", () => {
    expect(summarizeLeftToDo(todo)).toBe("1 war hit, 1,350 clan games points");
    expect(summarizeLeftToDo({ ...todo, status: { ...todo.status, checked: false } })).toBeNull();
  });
});

describe("account follow-ups", () => {
  const unit = (name: string, level: number, maxLevel: number) => ({ name, level, maxLevel, village: "home" });

  it("says what could not be checked instead of claiming nothing is left", () => {
    const empty = { ...todo.status, war: null, cwl: null, raids: null, games: null };
    expect(summarizeLeftToDo({ ...todo, status: { ...empty, stale: true } })).toBe("could not check just now, open this again in a minute");
    expect(summarizeLeftToDo({ ...todo, status: { ...empty, stale: false, gamesUnknown: true } })).toBe("clan games not checked yet");
    expect(summarizeLeftToDo({ ...todo, status: { ...empty, stale: false, warHidden: true } })).toBe("war hits hidden by the clan's private war log");
    expect(summarizeLeftToDo({ ...todo, status: { ...empty, stale: false } })).toBe("nothing right now");
  });

  it("drops old CWL results when no CWL is on, and admits unchecked raid attacks", () => {
    const model: ProfileTodo = {
      ...todo,
      status: { ...todo.status, war: null, cwl: null, games: null, raids: { ...todo.status.raids!, used: null, clanTag: null } },
      cwlHits: [{ label: "Day 7", position: 4, stars: 3, destruction: 100 }],
    };
    const all = textOf(buildTodoPage(frame("todo"), model));
    expect(all).toContain("-# No CWL right now.");
    expect(all).not.toContain("Day 7");
    expect(all).not.toContain("### CWL");
    expect(all).toContain("Capital raids: attacks not checked yet\nEnds <t:");
    expect(summarizeLeftToDo(model)).toBe("raid attacks not checked yet");
  });

  it("links Weight Lab whether or not a weight is recorded", () => {
    for (const weight of [{ kind: "none" as const }, { kind: "recorded" as const, value: 168400, source: "FWA clan roster", at: null }]) {
      const page = buildBuildingsPage(frame("progression", {}, "buildings"), { weight, village: null });
      expect(nodes(page).some((node) => node.url === "https://weightlab.duskhq.xyz/")).toBe(true);
    }
  });

  it("shows observed activity, unavailable without one, and nothing to other viewers", () => {
    const seen = textOf(buildOverviewPage(frame("overview"), { ...overview, lastSeenAt: new Date("2026-12-27T20:00:00Z") }));
    expect(seen).toContain("**Last seen** <t:1798401600:R>");
    expect(seen).toContain("Not a login time");
    expect(textOf(buildOverviewPage(frame("overview"), { ...overview, lastSeenAt: null }))).toContain("**Last seen** unavailable");
    expect(textOf(buildOverviewPage(frame("overview"), overview))).not.toContain("Last seen");
  });

  it("draws unit icons where the application has them and words where it does not", () => {
    const icons = new Map([["ck_tr_pekka", "<:ck_tr_pekka:123456789012345678>"]]);
    const all = textOf(buildUnitsPage(frame("progression", {}, "troops"), {
      troops: [unit("P.E.K.K.A", 9, 10), unit("Archer", 12, 13)], spells: [], heroes: [], heroEquipment: [],
    }, icons));
    expect(all).toContain("<:ck_tr_pekka:123456789012345678> `9/10`");
    expect(all).not.toContain("P.E.K.K.A");
    expect(all).toContain("Archer `12/13`");
  });

  it("stays within limits with an icon for every unit in the game", () => {
    const named = (kind: "troop" | "spell" | "hero" | "equipment" | "pet", names: string[]) => names.map((name) =>
      [profileIconEmojiName(kind, name), `<:${profileIconEmojiName(kind, name)}:1234567890123456789>`] as const);
    const fill = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix} ${i}`);
    const [troopNames, spellNames, heroNames, gearNames] = [fill("Troop", 48), fill("Spell", 18), fill("Hero", 8), fill("Equipment", 45)];
    const petNames = ["L.A.S.S.I", "Electro Owl", "Mighty Yak", "Unicorn", "Phoenix", "Poison Lizard", "Diggy", "Frosty", "Spirit Fox", "Angry Jelly", "Sneezy", "Greedy Raven"];
    const icons = new Map([...named("troop", troopNames), ...named("spell", spellNames), ...named("hero", heroNames),
      ...named("equipment", gearNames), ...named("pet", petNames)]);
    const full = {
      troops: [...troopNames, ...petNames].map((name) => unit(name, 10, 12)),
      spells: spellNames.map((name) => unit(name, 10, 12)),
      heroes: heroNames.map((name, i) => ({ ...unit(name, 90, 100), equipment: [unit(gearNames[i], 18, 27), unit(gearNames[i + 8], 18, 27)] })),
      heroEquipment: gearNames.map((name) => unit(name, 18, 27)),
    };
    for (const tab of ["troops", "heroes"] as const) {
      const page = buildUnitsPage(frame("progression", {}, tab), full, icons);
      expectWithinLimits(page);
      expect(textOf(page).match(/and \d+ more/g)).toBeNull();
    }
  });
});

describe("icon columns", () => {
  const id = "123456789012345678";
  const unit = (name: string, level: number, maxLevel = level) => ({ name, level, maxLevel, village: "home" });
  const iconsFor = (kind: "troop" | "hero" | "equipment", names: string[]) =>
    names.map((name) => [profileIconEmojiName(kind, name), `<:${profileIconEmojiName(kind, name)}:${id}>`] as const);
  const boxes = (line: string) => [...line.matchAll(/`([^`]*)`/g)].map((match) => match[1]);

  it("lays troops out in equal columns, in order, with every level kept", () => {
    const names = ["Barbarian", "Archer", "Giant", "Goblin", "Wall Breaker", "Balloon"];
    const troops = names.map((name, i) => (i === 4 ? unit(name, 14, 15) : unit(name, 10 + i)));
    const all = textOf(buildUnitsPage(frame("progression", {}, "troops"), { troops, spells: [], heroes: [], heroEquipment: [] },
      new Map(iconsFor("troop", names))));
    const rows = all.split("\n").filter((line) => line.startsWith("<:ck_tr_"));
    expect(rows.map((row) => boxes(row).length)).toEqual([3, 3]);
    expect(rows.flatMap(boxes).map((box) => box.trim())).toEqual(["10", "11", "12", "13", "14/15", "15"]);
    expect(new Set(rows.flatMap(boxes).map((box) => box.length))).toEqual(new Set([5]));
    expect(rows.join(" ").match(/ck_tr_[a-z_]+/g)).toEqual(names.map((name) => profileIconEmojiName("troop", name)));
  });

  it("keeps hero levels separate and lays grouped equipment in equal columns", () => {
    const heroes = [
      { ...unit("Barbarian King", 112, 115), equipment: [unit("Giant Gauntlet", 27), unit("Spiky Ball", 24, 27)] },
      { ...unit("Archer Queen", 95), equipment: [unit("Frozen Arrow", 27), unit("Giant Arrow", 18)] },
    ];
    const gear = ["Giant Gauntlet", "Spiky Ball", "Rage Vial", "Frozen Arrow", "Giant Arrow", "Archer Puppet"];
    const page = buildUnitsPage(frame("progression", {}, "heroes"), {
      troops: [unit("L.A.S.S.I", 15)], spells: [], heroes,
      heroEquipment: [unit("Giant Gauntlet", 27), unit("Spiky Ball", 24, 27), unit("Rage Vial", 18), unit("Frozen Arrow", 27), unit("Giant Arrow", 18), unit("Archer Puppet", 18)],
    }, new Map([...iconsFor("hero", ["Barbarian King", "Archer Queen"]), ...iconsFor("equipment", gear),
      [profileIconEmojiName("pet", "L.A.S.S.I"), `<:${profileIconEmojiName("pet", "L.A.S.S.I")}:${id}>`]]));
    const payload = page.toJSON();
    expect(payload.type).toBe(ComponentType.Container);
    const all = textOf(page);
    const heroRows = all.split("\n").filter((line) => line.startsWith("<:ck_hr_"));
    expect(heroRows.map((row) => boxes(row).map((box) => box.trim()))).toEqual([["112/115"], ["95"]]);
    const equipment = all.slice(all.indexOf("**Equipment**"), all.indexOf("**Pets**"));
    const rows = equipment.split("\n").filter((line) => line.startsWith("<:ck_eq_"));
    expect(rows.map((row) => boxes(row).map((box) => box.trim()))).toEqual([["27", "24/27", "18"], ["27", "18", "18"]]);
    expect(rows.flatMap(boxes).map((box) => box.length)).toEqual([5, 5, 5, 5, 5, 5]);
    for (const name of gear) expect(equipment.match(new RegExp(profileIconEmojiName("equipment", name), "g"))).toHaveLength(1);
    expect(all).toContain("**Barbarian King**");
    expect(all).toContain("**Archer Queen**");
    expect(all).toContain("**Pets**\n<:ck_pt_lassi:");
    expectWithinLimits(page);
  });

  it("draws each defence, trap and wall at the level the player has", () => {
    const max = (data: number) => Math.max(...Object.keys(WEIGHT_CHECK_POINTS[data]).map(Number));
    const rows = [{ data: 1000008, lvl: max(1000008), cnt: 7 }, { data: 1000008, lvl: max(1000008) - 1, cnt: 1 }];
    const levels = rows.map((row) => row.lvl);
    const icons = new Map(levels.map((lvl) => [buildingIconEmojiName(1000008, lvl), `<:${buildingIconEmojiName(1000008, lvl)}:${id}>`]));
    const all = textOf(buildBuildingsPage(frame("progression", {}, "buildings"),
      { weight: { kind: "none" }, village: { savedAt: new Date("2026-12-20T00:00:00Z"), village: { timestamp: 1, buildings: rows } } }, icons));
    const line = all.split("\n").find((entry) => entry.startsWith("<:ck_b"))!;
    expect(line.match(/ck_b8_\d+/g)).toEqual(levels.map((lvl) => `ck_b8_${lvl}`));
    expect(boxes(line).map((box) => box.trim())).toEqual([`${levels[0]}\u00a0×7`, `${levels[1]}/${levels[0]}`]);
  });

  it.each(["buildings", "other"] as const)("keeps every level of a half-upgraded village inside one message on the %s tab", (tab) => {
    const groups = tab === "buildings" ? BUILDING_GROUPS : SUPPORT_GROUPS;
    const buildings = groups.flatMap(([, list]) => list).flatMap(([data, , listedMax]) => {
      const max = listedMax ?? Math.max(...Object.keys(WEIGHT_CHECK_POINTS[data] ?? {}).map(Number));
      return [{ data, lvl: max, cnt: 140 }, { data, lvl: max - 1, cnt: 140 }].filter((row) => row.lvl > 0);
    });
    const icons = new Map(buildings.map((row) => [buildingIconEmojiName(row.data, row.lvl),
      `<:${buildingIconEmojiName(row.data, row.lvl)}:1234567890123456789>`]));
    const all = textOf(buildBuildingsPage(frame("progression", {}, tab),
      { weight: { kind: "none" }, village: { savedAt: new Date("2026-12-20T00:00:00Z"), village: { timestamp: 1, buildings } } }, icons));
    expect(all).not.toMatch(/and \d+ more/);
    expect(all.match(/<:ck_[bt]\d+_\d+:/g)).toHaveLength(buildings.length);
    expect(all.length).toBeLessThanOrEqual(4000);
  });

  it("lists army, resource and other buildings on their own tab with accurate levels", () => {
    const rows = [
      { data: 1000006, lvl: 19, cnt: 1 }, { data: 1000000, lvl: 13, cnt: 3 }, { data: 1000000, lvl: 14, cnt: 1 },
      { data: 1000004, lvl: 17, cnt: 7 }, { data: 1000064, lvl: 1, cnt: 1 }, { data: 1000008, lvl: 21, cnt: 7 },
    ];
    const model = { weight: { kind: "none" as const }, village: { savedAt: new Date("2026-12-20T00:00:00Z"), village: { timestamp: 1, buildings: rows } } };
    const other = textOf(buildBuildingsPage(frame("progression", {}, "other"), model));
    expect(other).toContain("**Army**\nArmy Camp `14` · Army Camp `13/14` ×3 · Barracks `19`");
    expect(other).toContain("**Resources**\nGold Mine `17/18` ×7");
    expect(other).toContain("**Other**\nB.O.B's Hut `1`");
    expect(other).not.toContain("Cannon");
    expect(other).not.toContain("war weight");
    const defenses = textOf(buildBuildingsPage(frame("progression", {}, "buildings"), model));
    expect(defenses).toContain("Cannon `21` ×7");
    expect(defenses).not.toContain("Barracks");
  });

  it("uses the game's XP, trophy and raid icons once they are added", () => {
    const icons = new Map(["xp", "trophy", "raid", "war", "cwl", "games"].map((name) => [profileIconEmojiName("ui", name), `<:ck_ui_${name}:${id}>`]));
    const top = textOf(buildOverviewPage(frame("overview"), overview, icons));
    expect(top).toContain(`<:ck_ui_xp:${id}> XP level **243**`);
    expect(top).toContain(`<:ck_ui_trophy:${id}> **5,214** trophies`);
    expect(textOf(buildTodoPage(frame("todo"), todo, icons))).toContain(`<:ck_ui_raid:${id}> Capital raids`);
    const todoText = textOf(buildTodoPage(frame("todo"), todo, icons));
    expect(todoText).toContain(`<:ck_ui_war:${id}> War`);
    expect(todoText).toContain(`<:ck_ui_games:${id}> Clan games`);
    const cwl = { ...todo, status: { ...todo.status, cwl: { preparation: false, used: 0, max: 1, endsAt: null, clanName: "Dusk", clanTag: "#2QPLY8GV" } } };
    expect(textOf(buildTodoPage(frame("todo"), cwl as typeof todo, icons))).toContain(`<:ck_ui_cwl:${id}> CWL`);
  });
});

describe("stats and history", () => {
  it("defines the hit rate and capital average from raw counts", () => {
    const page = buildStatsPage(frame("stats"), {
      stats, player: { reportedDonations: 2340, donationsReceived: 1905 }, lifetime: { donations: 412806, cwlStars: 318 },
    });
    const all = textOf(page);
    for (const expected of ["This season, December", "**Donated** 2,340", "War hit rate 67%", "16 of 24 hits took three stars.",
      "CWL 5 of 7, clan wars 11 of 17", "**FWA wars** 14 of 16 hits used", "21,480 per week", "64,440 looted over 3 finished raid weekends",
      "**Donated** 412,806", "**CWL stars** 318"]) expect(all).toContain(expected);
    expectWithinLimits(page);
  });

  it("never turns missing figures into zeros", () => {
    const all = textOf(buildStatsPage(frame("stats"), {
      stats: { ...stats, cwl: { triples: 0, hits: 0 }, clanWars: { triples: 0, hits: 0 }, fwa: null, capital: null },
      player: { reportedDonations: null }, lifetime: { donations: null, cwlStars: null },
    }));
    for (const expected of ["**Donated** not known", "No finished wars recorded", "No finished raid weekend recorded", "**CWL stars** not known"]) {
      expect(all).toContain(expected);
    }
    expect(all).not.toContain("%");
  });

  const at = (value: string) => new Date(`${value}T00:00:00Z`);
  const membership = (clanTag: string, first: string, ended: string | null, endReason: "TRANSFERRED" | "DEPARTED" | "TRACKING_STOPPED" | null) =>
    ({ clanTag, clanName: "Dusk", firstSeen: at(first), lastSeen: at(ended ?? "2026-12-27"), endedAt: ended ? at(ended) : null, endReason });

  it("separates seen joins from first sightings and never reports tracking stops as leaving", () => {
    const all = textOf(buildHistoryPage(frame("history"), [
      membership("#2RGCUVJ9", "2026-08-14", "2026-10-03", "DEPARTED"),
      membership("#2YCVPL0Q", "2026-10-12", "2026-11-29", "TRACKING_STOPPED"),
      membership("#2QPLY8GV", "2026-11-30", null, null),
    ]));
    expect(all).toContain(`First seen <t:${at("2026-08-14").getTime() / 1000}:D>, already a member`);
    expect(all).toContain("Outside tracked clans for 9 days");
    expect(all).toContain(`Joined <t:${at("2026-10-12").getTime() / 1000}:D>`);
    expect(all).toContain("Dusk stopped tracking this clan");
    expect(all).toContain(`First seen <t:${at("2026-11-30").getTime() / 1000}:D>`);
    expect(all).toContain("**Still a member**");
  });

  it("fits eight memberships and explains empty or hidden history", () => {
    expectWithinLimits(buildHistoryPage(frame("history"), Array.from({ length: 8 }, () => membership("#2QPLY8GV", "2026-08-14", "2026-10-03", "DEPARTED"))));
    expect(textOf(buildHistoryPage(frame("history"), []))).toContain("No membership in a tracked clan has been observed.");
    expect(textOf(buildHistoryPage(frame("history"), null))).toContain("only while you are a member");
  });

  it("offers only Back once an account is unlinked", () => {
    const page = buildUnlinkedPage(owner);
    expect(textOf(page)).toContain("no longer linked to you");
    expect(nodes(page).filter((node) => node.custom_id).map((node) => node.custom_id?.split(":")[1])).toEqual(["back"]);
  });
});
