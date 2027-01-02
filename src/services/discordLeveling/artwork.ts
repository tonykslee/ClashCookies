import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { DiscordLevelViewArtwork } from "./views";

const OFFICIAL_DUSKIT_COIN = resolve(__dirname, "../../../assets/duskit-128.png");

/** Supply the repository's existing Duskit coin artwork to the private leveling views. */
export async function readDiscordLevelCoinArtwork(): Promise<DiscordLevelViewArtwork> {
  return { filename: "duskit-128.png", data: await readFile(OFFICIAL_DUSKIT_COIN) };
}
