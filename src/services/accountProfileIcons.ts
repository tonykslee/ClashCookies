/**
 * Purpose: one naming rule shared by the icon import script and the profile, so a unit finds its application emoji
 * by the name the game API gives it. A unit with no emoji is written out in words instead.
 */
export type ProfileIconKind = "troop" | "spell" | "hero" | "equipment" | "pet";

const PREFIX: Record<ProfileIconKind, string> = { troop: "tr", spell: "sp", hero: "hr", equipment: "eq", pet: "pt" };

/** Discord limits emoji names to 32 characters of letters, digits and underscores. */
export function profileIconEmojiName(kind: ProfileIconKind, unitName: string): string {
  const slug = unitName.replace(/ spell$/i, "").toLowerCase().replace(/['.]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `ck_${PREFIX[kind]}_${slug}`.slice(0, 32).replace(/_+$/, "");
}

/** ClashKing publishes the artwork; the images are Supercell's. Neither is stored in this repository. */
export const PROFILE_ICON_SOURCE = "https://assets.clashk.ing";

export type CatalogEntry = { name: string; village?: string; super_troop?: unknown; is_seasonal?: unknown; production_building?: string };
export type IconCatalog = Record<ProfileIconKind, CatalogEntry[]>;
export type IconUpload = { emojiName: string; url: string };

/** What the profile can list: home village units that stay in the game. */
function listed(entry: CatalogEntry): boolean {
  return (entry.village ?? "home") === "home" && !entry.super_troop && !entry.is_seasonal && entry.production_building !== "Squad Barracks";
}

function assetPath(kind: ProfileIconKind, name: string): string {
  const slug = name.toLowerCase().replace(/['.]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (kind === "spell") return `spells/${slug}.webp`;
  if (kind === "equipment") return `equipment/${slug}.webp`;
  return `${kind === "hero" ? "heroes" : `${kind}s`}/${slug}/icon.webp`;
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
  for (const kind of Object.keys(PREFIX) as ProfileIconKind[]) {
    for (const entry of input.catalog[kind].filter(listed)) {
      const emojiName = profileIconEmojiName(kind, entry.name);
      if (seen.has(emojiName)) continue;
      seen.add(emojiName);
      const path = assetPath(kind, entry.name);
      if (input.existing.has(emojiName)) present.push(emojiName);
      else if (input.published.has(path)) upload.push({ emojiName, url: `${PROFILE_ICON_SOURCE}/${path}` });
      else missing.push(`${kind} ${entry.name}`);
    }
  }
  return { upload, present, missing };
}
