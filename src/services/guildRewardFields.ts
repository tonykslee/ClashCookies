/**
 * Every configurable server reward, with the recommended amount used until a server changes it.
 * `key` is the GuildWarReward column and `option` the `/clan rewards` option.
 */
export const GUILD_REWARD_FIELDS = [
  { key: "participation", option: "war_attacks", recommended: 4, label: "War: using every attack" },
  { key: "sixPackBonus", option: "war_six_pack", recommended: 4, label: "War: two 3-star attacks, extra" },
  { key: "speedBonus", option: "war_speed", recommended: 2, label: "War: every attack within 12 hours, extra" },
  { key: "hitUpBonus", option: "war_hit_up", recommended: 0, label: "War: per Town Hall level hit up (2+ stars)" },
  { key: "cwlAttack", option: "cwl_attack", recommended: 2, label: "CWL: using the day's attack" },
  { key: "cwlThreeStar", option: "cwl_three_star", recommended: 2, label: "CWL: three stars, extra" },
  { key: "raidAllAttacks", option: "raid", recommended: 4, label: "Raid weekend: using every attack" },
  { key: "donationWeek", option: "donations", recommended: 2, label: "Week with 500 or more donations" },
  { key: "activeWeek", option: "activity", recommended: 2, label: "Week with in-game activity on 5 or more days" },
  { key: "clanGames", option: "clan_games", recommended: 4, label: "Clan Games: 4000 or more points" },
] as const;

export type GuildRewardKey = (typeof GUILD_REWARD_FIELDS)[number]["key"];
export type GuildRewardAmounts = Record<GuildRewardKey, number>;
