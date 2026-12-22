import { normalizeClanTag } from "./PlayerLinkService";

/**
 * Which servers may hold and see a raid clan's evidence, as `guildId=#TAG,#TAG;guildId=#TAG`. The raid
 * clan registry is global, so a clan that is not listed belongs to the configured server (`GUILD_ID`) alone.
 * A listed clan belongs to exactly the servers that list it. Only the operator can grant this.
 */
export const RAID_CLAN_GUILDS_ENV = "RAID_CLAN_GUILDS";

function bareTag(tag: string): string {
  return normalizeClanTag(tag).replace(/^#/, "");
}

function grants(env: NodeJS.ProcessEnv): Map<string, Set<string>> {
  const byClan = new Map<string, Set<string>>();
  for (const entry of String(env[RAID_CLAN_GUILDS_ENV] ?? "").split(";")) {
    const [guildId, tags] = entry.split("=").map((part) => part.trim());
    for (const tag of String(tags ?? "").split(",").map(bareTag).filter(Boolean)) {
      const guilds = byClan.get(tag) ?? new Set<string>();
      // A tag counts as listed even without a usable server, so a typo withholds instead of defaulting.
      if (guildId) guilds.add(guildId);
      byClan.set(tag, guilds);
    }
  }
  return byClan;
}

export function authorizedRaidGuilds(clanTag: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = grants(env).get(bareTag(clanTag));
  if (listed) return [...listed];
  const owner = String(env.GUILD_ID ?? "").trim();
  return owner ? [owner] : [];
}

export function isRaidClanAuthorized(
  guildId: string,
  clanTag: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return authorizedRaidGuilds(clanTag, env).includes(guildId);
}

/** Purpose: restrict a read of stored evidence to the clans this server is authorized for. */
export function raidEvidenceClanFilter(
  guildId: string,
  env: NodeJS.ProcessEnv = process.env,
): { in: string[] } | { notIn: string[] } {
  const owner = String(env.GUILD_ID ?? "").trim() === guildId;
  const tags = [...grants(env)]
    .filter(([, guilds]) => guilds.has(guildId) !== owner)
    .flatMap(([tag]) => [tag, `#${tag}`]);
  return owner ? { notIn: tags } : { in: tags };
}
