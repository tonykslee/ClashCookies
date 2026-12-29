import { describe, expect, it } from "vitest";
import { planProfileIconImport, profileIconEmojiName, type IconCatalog } from "../src/services/accountProfileIcons";

const catalog: IconCatalog = {
  troop: [{ name: "P.E.K.K.A", village: "home" }, { name: "Super Giant", super_troop: {} },
    { name: "Boxer Giant", village: "builderBase" }, { name: "Barch Squad", production_building: "Squad Barracks" }],
  spell: [{ name: "Lightning Spell" }, { name: "Birthday Boom", is_seasonal: true }],
  hero: [{ name: "Dragon Duke" }],
  equipment: [{ name: "Giant Gauntlet" }],
  pet: [{ name: "L.A.S.S.I" }],
};
const published = new Set([
  "troops/pekka/icon.webp", "spells/lightning_spell.webp", "heroes/dragon_duke/icon.webp", "pets/lassi/icon.webp",
]);

describe("profile icon names", () => {
  it("is stable for a game name and fits Discord's limit", () => {
    expect(profileIconEmojiName("spell", "Lightning Spell")).toBe("ck_sp_lightning");
    expect(profileIconEmojiName("spell", "Lightning")).toBe("ck_sp_lightning");
    expect(profileIconEmojiName("pet", "L.A.S.S.I")).toBe("ck_pt_lassi");
    const long = profileIconEmojiName("equipment", "A very long equipment name that keeps going");
    expect(long).toMatch(/^[a-z0-9_]{2,32}$/);
  });
});

describe("profile icon import plan", () => {
  it("takes every level picture of each defence, trap and wall, every Town Hall and the three game icons", () => {
    const files = new Set([
      "buildings/home-village/x-bow/level_2.webp", "buildings/home-village/x-bow/level_14.webp",
      "buildings/home-village/builder's_hut/level_9.webp", "traps/home-village/bomb/level_14.webp",
      "buildings/home-village/wall/level_20.webp",
      "buildings/home-village/town_hall/level_19.webp", "buildings/home-village/town_hall/level_19_archer.webp",
      "icons/Icon_HV_XP.png",
    ]);
    const urls = new Map(planProfileIconImport({ catalog, published: files, existing: new Set() }).upload
      .map((icon) => [icon.emojiName, icon.url.replace("https://assets.clashk.ing/", "")]));
    expect(urls.get("ck_b21_2")).toBe("buildings/home-village/x-bow/level_2.webp");
    expect(urls.get("ck_b21_14")).toBe("buildings/home-village/x-bow/level_14.webp");
    expect(urls.get("ck_b15_9")).toBe("buildings/home-village/builder's_hut/level_9.webp");
    expect(urls.get("ck_t0_14")).toBe("traps/home-village/bomb/level_14.webp");
    expect(urls.get("ck_b10_20")).toBe("buildings/home-village/wall/level_20.webp");
    expect(urls.get("ck_th19")).toBe("buildings/home-village/town_hall/level_19.webp");
    expect(urls.get("ck_ui_xp")).toBe("icons/Icon_HV_XP.png");
    expect([...urls.values()]).not.toContain("buildings/home-village/town_hall/level_19_archer.webp");
  });

  it("takes each army, resource and other building's level pictures, dots dropped from the folder name", () => {
    const files = new Set([
      "buildings/home-village/barracks/level_19.webp", "buildings/home-village/gold_mine/level_1.webp",
      "buildings/home-village/bob's_hut/level_1.webp",
    ]);
    const names = planProfileIconImport({ catalog, published: files, existing: new Set() }).upload.map((icon) => icon.emojiName);
    expect(names).toEqual(expect.arrayContaining(["ck_b6_19", "ck_b4_1", "ck_b64_1"]));
  });

  it("reports how far an import would pass Discord's application emoji limit", () => {
    const files = new Set(["icons/Icon_HV_XP.png"]);
    const full = new Set(Array.from({ length: 2000 }, (_, index) => `other_${index}`));
    expect(planProfileIconImport({ catalog, published: files, existing: full }).overLimit).toBe(1);
    expect(planProfileIconImport({ catalog, published: files, existing: new Set() }).overLimit).toBe(0);
  });

  it("adds only listed home units with a published file, and reports the rest", () => {
    const plan = planProfileIconImport({ catalog, published, existing: new Set() });
    expect(plan.upload.map((icon) => icon.emojiName).sort()).toEqual(
      ["ck_hr_dragon_duke", "ck_pt_lassi", "ck_sp_lightning", "ck_tr_pekka"]);
    expect(plan.upload.find((icon) => icon.emojiName === "ck_sp_lightning")?.url)
      .toBe("https://assets.clashk.ing/spells/lightning_spell.webp");
    expect(plan.missing.filter((label) => !/^(building|town hall|icon) /.test(label))).toEqual(["equipment Giant Gauntlet"]);
  });

  it("adds nothing that is already there, so a second run uploads nothing", () => {
    const first = planProfileIconImport({ catalog, published, existing: new Set() });
    const second = planProfileIconImport({ catalog, published, existing: new Set(first.upload.map((icon) => icon.emojiName)) });
    expect(second.upload).toEqual([]);
    expect(second.present).toHaveLength(first.upload.length);
  });
});
