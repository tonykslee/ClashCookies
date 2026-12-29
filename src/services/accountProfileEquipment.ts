/**
 * Purpose: map each published equipment name to the hero named by ClashKing's static game catalog `hero` field.
 * Source format: ClashKing static game catalog at https://github.com/ClashKingInc/clashy.py/blob/d3eb8d9fb4522c0d63f8d213bf2c5e3063699ab9/coc/static/static_data.json (`equipment`).
 */
const EQUIPMENT_HERO_BY_NAME: Readonly<Record<string, string>> = {
  "barbarian puppet": "Barbarian King",
  "rage vial": "Barbarian King",
  "archer puppet": "Archer Queen",
  "invisibility vial": "Archer Queen",
  "eternal tome": "Grand Warden",
  "life gem": "Grand Warden",
  "seeking shield": "Royal Champion",
  "royal gem": "Royal Champion",
  "earthquake boots": "Barbarian King",
  "hog rider puppet": "Royal Champion",
  "giant gauntlet": "Barbarian King",
  vampstache: "Barbarian King",
  "haste vial": "Royal Champion",
  "rocket spear": "Royal Champion",
  "spiky ball": "Barbarian King",
  "frozen arrow": "Archer Queen",
  "monolith arrow": "Archer Queen",
  "giant arrow": "Archer Queen",
  "heroic torch": "Grand Warden",
  "healer puppet": "Archer Queen",
  fireball: "Grand Warden",
  "rage gem": "Grand Warden",
  "snake bracelet": "Barbarian King",
  "healing tome": "Grand Warden",
  "dark crown": "Minion Prince",
  "magic mirror": "Archer Queen",
  "electro boots": "Royal Champion",
  "lavaloon puppet": "Grand Warden",
  "henchmen puppet": "Minion Prince",
  "dark orb": "Minion Prince",
  "metal pants": "Minion Prince",
  "noble iron": "Minion Prince",
  "action figure": "Archer Queen",
  "meteor staff": "Minion Prince",
  "frost flake": "Royal Champion",
  "stick horse": "Barbarian King",
  "fire heart": "Dragon Duke",
  "rocket backpack": "Dragon Duke",
  "stun blaster": "Dragon Duke",
  "flame blower": "Dragon Duke",
  "electro fangs": "Dragon Duke",
  "revenge deck": "Dragon Duke",
  "portal pendant": "Minion Prince",
};

/** Purpose: return the catalog owner for any case variant of a game equipment name. */
export function accountProfileEquipmentOwner(name: string): string | undefined {
  return EQUIPMENT_HERO_BY_NAME[name.trim().toLocaleLowerCase("en-US")];
}

/** Purpose: keep owners in stable game order if the player response omits a hero. */
export const ACCOUNT_PROFILE_EQUIPMENT_HERO_ORDER = [...new Set(Object.values(EQUIPMENT_HERO_BY_NAME))];
