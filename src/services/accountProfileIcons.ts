/**
 * Purpose: one naming rule shared by the icon import script and the profile, so a unit finds its application emoji
 * by the name the game API gives it. A unit with no emoji is written out in words instead.
 */
export type ProfileIconKind = "troop" | "spell" | "hero" | "equipment" | "pet" | "ui";
/** Kinds whose names come from the published game catalog rather than a list here. */
export type CatalogKind = Exclude<ProfileIconKind, "ui">;

/** Section title, then village export id, name and, where war weight has no table, the highest level. */
export type BuildingGroups = Array<[string, Array<[number, string, number?]>]>;

/** The defences, traps and walls the Buildings tab lists. */
export const BUILDING_GROUPS: BuildingGroups = [
  ["Defenses", [
    [1000008, "Cannon"], [1000009, "Archer Tower"], [1000011, "Wizard Tower"], [1000012, "Air Defense"], [1000013, "Mortar"],
    [1000019, "Hidden Tesla"], [1000021, "X-Bow"], [1000027, "Inferno Tower"], [1000032, "Bomb Tower"], [1000028, "Air Sweeper"],
    [1000031, "Eagle Artillery"], [1000067, "Scattershot"], [1000015, "Builder's Hut"], [1000072, "Spell Tower"], [1000077, "Monolith"],
    [1000084, "Multi-Archer Tower"], [1000085, "Ricochet Cannon"], [1000079, "Multi-Gear Tower"], [1000089, "Firespitter"],
    [1000086, "Revenge Tower"], [1000102, "Super Wizard Tower"], [1000107, "Spiky Tower"], [1000108, "Firecracker Tower"],
  ]],
  ["Traps", [
    [12000000, "Bomb"], [12000001, "Spring Trap"], [12000002, "Giant Bomb"], [12000005, "Air Bomb"],
    [12000006, "Seeking Air Mine"], [12000008, "Skeleton Trap"], [12000016, "Tornado Trap"], [12000020, "Giga Bomb"],
  ]],
  ["Walls", [[1000010, "Wall"]]],
];

/** Everything else at home, with maximums from ClashKing's static_data/buildings.json. The Town Hall is in the header. */
export const SUPPORT_GROUPS: BuildingGroups = [
  ["Army", [
    [1000000, "Army Camp", 14], [1000006, "Barracks", 19], [1000026, "Dark Barracks", 13], [1000007, "Laboratory", 17],
    [1000020, "Spell Factory", 10], [1000029, "Dark Spell Factory", 8], [1000059, "Workshop", 9], [1000068, "Pet House", 12],
    [1000070, "Blacksmith", 10], [1000071, "Hero Hall", 13], [1000014, "Clan Castle", 15], [1000106, "Squad Barracks", 12],
    [1000105, "Guardian Shrine", 1],
  ]],
  ["Resources", [
    [1000004, "Gold Mine", 18], [1000002, "Elixir Collector", 18], [1000023, "Dark Elixir Drill", 12],
    [1000005, "Gold Storage", 20], [1000003, "Elixir Storage", 20], [1000024, "Dark Elixir Storage", 14],
  ]],
  ["Other", [[1000064, "B.O.B's Hut", 1], [1000093, "Helper Hut", 1], [1000097, "Crafting Station", 1]]],
];

/** Discord's cap on one application's emojis. */
const APPLICATION_EMOJI_LIMIT = 2000;

const PREFIX: Record<ProfileIconKind, string> = { troop: "tr", spell: "sp", hero: "hr", equipment: "eq", pet: "pt", ui: "ui" };
const CATALOG_KINDS: CatalogKind[] = ["troop", "spell", "hero", "equipment", "pet"];
const TOWN_HALLS = 19;
const UI_ICONS = { xp: "icons/Icon_HV_XP.png", trophy: "icons/Icon_HV_Trophy.png", raid: "icons/Icon_HV_Raid_Attack.png",
  war: "icons/Icon_DC_War.png", cwl: "icons/Icon_DC_CWL.png", games: "icons/Icon_HV_Clan_Games_Medal.png" };

/** Town Hall emojis from this import; preferred over the older `th<level>` ones, which are left in place. */
export const townHallIconEmojiName = (level: number): string => `ck_th${level}`;

/** Discord limits emoji names to 32 characters of letters, digits and underscores. */
export function profileIconEmojiName(kind: ProfileIconKind, unitName: string): string {
  const slug = unitName.replace(/ spell$/i, "").toLowerCase().replace(/['.]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `ck_${PREFIX[kind]}_${slug}`.slice(0, 32).replace(/_+$/, "");
}

/** ClashKing publishes the artwork; the images are Supercell's. Neither is stored in this repository. */
export const PROFILE_ICON_SOURCE = "https://assets.clashk.ing";

export type CatalogEntry = { name: string; village?: string; super_troop?: unknown; is_seasonal?: unknown; production_building?: string };
export type IconCatalog = Record<CatalogKind, CatalogEntry[]>;
export type IconUpload = { emojiName: string; url: string };

/** What the profile can list: home village units that stay in the game. */
function listed(entry: CatalogEntry): boolean {
  return (entry.village ?? "home") === "home" && !entry.super_troop && !entry.is_seasonal && entry.production_building !== "Squad Barracks";
}

function assetPath(kind: CatalogKind, name: string): string {
  const slug = name.toLowerCase().replace(/['.]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (kind === "spell") return `spells/${slug}.webp`;
  if (kind === "equipment") return `equipment/${slug}.webp`;
  return `${kind === "hero" ? "heroes" : `${kind}s`}/${slug}/icon.webp`;
}

/** A defence, trap or wall has one picture per level, so the profile shows the one the player actually has. */
/** The name is short because every use of it spends the message's 4,000 characters. */
export const buildingIconEmojiName = (dataId: number, level: number): string =>
  `ck_${dataId >= 12_000_000 ? "t" : "b"}${dataId % 1_000_000}_${level}`;

/** Every published level picture of one building or trap. */
function buildingPictures(name: string, published: ReadonlySet<string>): Array<{ level: number; path: string }> {
  const slug = name.toLowerCase().replace(/\./g, "").replace(/ /g, "_");
  const folders = [`buildings/home-village/${slug}/level_`, `traps/home-village/${slug}/level_`];
  return [...published].flatMap((path) => {
    const folder = folders.find((prefix) => path.startsWith(prefix));
    const level = folder ? /^(\d+)\.webp$/.exec(path.slice(folder.length))?.[1] : undefined;
    return level ? [{ level: Number(level), path }] : [];
  }).sort((a, b) => a.level - b.level);
}

type WantedIcon = { emojiName: string; path: string | null; label: string };

/** Every emoji the profile can draw, with the published file for each (null when there is none). */
function wantedIcons(catalog: IconCatalog, published: ReadonlySet<string>): WantedIcon[] {
  const at = (path: string) => (published.has(path) ? path : null);
  return [
    ...CATALOG_KINDS.flatMap((kind) => catalog[kind].filter(listed).map((entry) => (
      { emojiName: profileIconEmojiName(kind, entry.name), path: at(assetPath(kind, entry.name)), label: `${kind} ${entry.name}` }))),
    ...[...BUILDING_GROUPS, ...SUPPORT_GROUPS].flatMap(([, items]) => items.flatMap(([id, name]): WantedIcon[] => {
      const pictures = buildingPictures(name, published);
      if (!pictures.length) return [{ emojiName: buildingIconEmojiName(id, 0), path: null, label: `building ${name}` }];
      return pictures.map(({ level, path }) => ({ emojiName: buildingIconEmojiName(id, level), path, label: `building ${name} ${level}` }));
    })),
    ...Array.from({ length: TOWN_HALLS }, (_, index) => ({
      emojiName: townHallIconEmojiName(index + 1),
      path: at(`buildings/home-village/town_hall/level_${index + 1}.webp`),
      label: `town hall ${index + 1}`,
    })),
    ...Object.entries(UI_ICONS).map(([name, path]) => ({ emojiName: profileIconEmojiName("ui", name), path: at(path), label: `icon ${name}` })),
  ];
}

/**
 * Purpose: what an import would add. Existing emoji names are left exactly as they are, and a unit whose file is not
 * in the published manifest is reported instead of guessed at.
 */
export function planProfileIconImport(input: { catalog: IconCatalog; published: ReadonlySet<string>; existing: ReadonlySet<string> }) {
  const upload: IconUpload[] = [];
  const present: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const { emojiName, path, label } of wantedIcons(input.catalog, input.published)) {
    if (seen.has(emojiName)) continue;
    seen.add(emojiName);
    if (input.existing.has(emojiName)) present.push(emojiName);
    else if (path) upload.push({ emojiName, url: `${PROFILE_ICON_SOURCE}/${path}` });
    else missing.push(label);
  }
  const overLimit = Math.max(0, input.existing.size + upload.length - APPLICATION_EMOJI_LIMIT);
  return { upload, present, missing, overLimit };
}
