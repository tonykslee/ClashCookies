/**
 * Adds the /account unit, building, Town Hall and game icons to the bot's application emojis, from ClashKing's published artwork
 * (https://github.com/ClashKingInc/ClashKingAssets). Unofficial content, not endorsed by Supercell:
 * https://supercell.com/en/fan-content-policy/
 *
 *   npx ts-node scripts/import-account-profile-icons.ts            lists what it would add
 *   npx ts-node scripts/import-account-profile-icons.ts --apply    uploads (needs DISCORD_TOKEN)
 *
 * It only creates missing emojis. It never edits or deletes one, so it is safe to run again.
 */
/// <reference lib="dom" />
import { REST, Routes } from "discord.js";
import {
  PROFILE_ICON_SOURCE,
  planProfileIconImport,
  type CatalogEntry,
  type IconCatalog,
} from "../src/services/accountProfileIcons";

const PAUSE_MS = 1_500;
const FILES = { troop: "troops", spell: "spells", hero: "heroes", equipment: "equipment", pet: "pets" } as const;

async function get(path: string): Promise<Response> {
  const response = await fetch(path.startsWith("http") ? path : `${PROFILE_ICON_SOURCE}/${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response;
}

async function loadCatalog(): Promise<IconCatalog> {
  const entries = await Promise.all(Object.entries(FILES).map(async ([kind, file]) =>
    [kind, ((await (await get(`static_data/${file}.json`)).json()) as { items: CatalogEntry[] }).items] as const));
  return Object.fromEntries(entries) as IconCatalog;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const token = process.env.DISCORD_TOKEN?.trim();
  if (apply && !token) throw new Error("DISCORD_TOKEN is required with --apply");
  const manifest = (await (await get("manifest.json")).json()) as { assets: Record<string, Array<{ path: string; animated?: boolean }>> };
  // Still pictures only; animated artwork is kept for the website.
  const published = new Set(Object.values(manifest.assets).flat().filter((asset) => !asset.animated).map((asset) => asset.path));

  const rest = token ? new REST({ version: "10" }).setToken(token) : null;
  let applicationId = "";
  const existing = new Set<string>();
  if (rest) {
    applicationId = ((await rest.get(Routes.currentApplication())) as { id: string }).id;
    const current = (await rest.get(Routes.applicationEmojis(applicationId))) as { items: Array<{ name: string }> };
    for (const emoji of current.items) existing.add(emoji.name);
  }

  const plan = planProfileIconImport({ catalog: await loadCatalog(), published, existing });
  console.log(`to add ${plan.upload.length}, already there ${plan.present.length}, no published file ${plan.missing.length}`);
  for (const name of plan.missing) console.log(`  no file: ${name}`);
  if (plan.overLimit) throw new Error(`This would pass Discord's application emoji limit by ${plan.overLimit}. Nothing was uploaded.`);
  if (!apply || !rest) {
    console.log(token ? "Dry run. Add --apply to upload." : "Dry run without DISCORD_TOKEN, so existing emojis were not checked.");
    return;
  }
  for (const [index, icon] of plan.upload.entries()) {
    const image = Buffer.from(await (await get(icon.url)).arrayBuffer()).toString("base64");
    // discord.js waits out Discord's rate limits; the pause keeps the import from reaching them.
    await rest.post(Routes.applicationEmojis(applicationId), {
      body: { name: icon.emojiName, image: `data:image/${icon.url.endsWith(".png") ? "png" : "webp"};base64,${image}` },
    });
    console.log(`added ${index + 1}/${plan.upload.length} ${icon.emojiName}`);
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
