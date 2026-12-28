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
  it("adds only listed home units with a published file, and reports the rest", () => {
    const plan = planProfileIconImport({ catalog, published, existing: new Set() });
    expect(plan.upload.map((icon) => icon.emojiName).sort()).toEqual(
      ["ck_hr_dragon_duke", "ck_pt_lassi", "ck_sp_lightning", "ck_tr_pekka"]);
    expect(plan.upload.find((icon) => icon.emojiName === "ck_sp_lightning")?.url)
      .toBe("https://assets.clashk.ing/spells/lightning_spell.webp");
    expect(plan.missing).toEqual(["equipment Giant Gauntlet"]);
  });

  it("adds nothing that is already there, so a second run uploads nothing", () => {
    const first = planProfileIconImport({ catalog, published, existing: new Set() });
    const second = planProfileIconImport({ catalog, published, existing: new Set(first.upload.map((icon) => icon.emojiName)) });
    expect(second.upload).toEqual([]);
    expect(second.present).toHaveLength(first.upload.length);
  });
});
