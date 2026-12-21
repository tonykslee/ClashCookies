import type { Client } from "discord.js";
import { HOME_VILLAGE_LEAGUE_TIER_RECORDS, normalizeHomeVillageLeagueMatchText } from "../services/HomeVillageLeagueTaxonomy";
import { emojiResolverService } from "../services/emoji/EmojiResolverService";

type Badge = Readonly<{ name: string; id: string }>;
export type CompetitiveLeagueBadgeMap = ReadonlyMap<string, string>;

// Keys are canonical CoC leagueTier IDs; Discord IDs must stay strings.
export const COMPETITIVE_LEAGUE_BADGES: ReadonlyMap<number, Badge> = new Map([
  [105000000, { name: "00unrated", id: "1584448591668445194" }],
  [105000001, { name: "skeleton1", id: "1584448181775761579" }],
  [105000002, { name: "skeleton2", id: "1584448183306682428" }],
  [105000003, { name: "skeleton3", id: "1584448185269747823" }],
  [105000004, { name: "barbarian4", id: "1584448145436184606" }],
  [105000005, { name: "barbarian5", id: "1584448147126747146" }],
  [105000006, { name: "barbarian6", id: "1584448149056000120" }],
  [105000007, { name: "archer7", id: "1584448140801609728" }],
  [105000008, { name: "archer8", id: "1584448142454165564" }],
  [105000009, { name: "archer9", id: "1584448143913779210" }],
  [105000010, { name: "wizard10", id: "1584448204651634819" }],
  [105000011, { name: "wizard11", id: "1584448206354522192" }],
  [105000012, { name: "wizard12", id: "1584448207793033336" }],
  [105000013, { name: "valkyrie13", id: "1584448194358673458" }],
  [105000014, { name: "valkyrie14", id: "1584448195906510909" }],
  [105000015, { name: "valkyrie15", id: "1584448197659590707" }],
  [105000016, { name: "witch16", id: "1584448199618203668" }],
  [105000017, { name: "witch17", id: "1584448201333809256" }],
  [105000018, { name: "witch18", id: "1584448203179425953" }],
  [105000019, { name: "golem19", id: "1584448159558537337" }],
  [105000020, { name: "golem20", id: "1584448161089593355" }],
  [105000021, { name: "golem21", id: "1584448162779766906" }],
  [105000022, { name: "pekka22", id: "1584448176830677164" }],
  [105000023, { name: "pekka23", id: "1584448178693087262" }],
  [105000024, { name: "pekka24", id: "1584448180295180418" }],
  [105000025, { name: "titan25", id: "1584448188461613157" }],
  [105000026, { name: "titan26", id: "1584448191003361390" }],
  [105000027, { name: "titan27", id: "1584448192521703569" }],
  [105000028, { name: "dragon28", id: "1584448150486253648" }],
  [105000029, { name: "dragon29", id: "1584448152004726814" }],
  [105000030, { name: "dragon30", id: "1584448153447305216" }],
  [105000031, { name: "electro31", id: "1584448154927890463" }],
  [105000032, { name: "electro32", id: "1584448156152627381" }],
  [105000033, { name: "electro33", id: "1584448157884883034" }],
  [105000034, { name: "legendsiii", id: "1584448167427051682" }],
  [105000035, { name: "legendsii", id: "1584448165946335304" }],
  [105000036, { name: "legendsi", id: "1584448164449226752" }],
]);
const animatedLegendI = { name: "legendsisheen", id: "1584448175282987019" };

export async function resolveCompetitiveLeagueBadgeMap(client: Client): Promise<CompetitiveLeagueBadgeMap> {
  const result = await emojiResolverService.fetchApplicationEmojiInventory(client).catch(() => null);
  const badges = new Map<string, string>();
  if (!result?.ok) return badges;
  for (const tier of HOME_VILLAGE_LEAGUE_TIER_RECORDS) {
    const badge = COMPETITIVE_LEAGUE_BADGES.get(tier.id);
    if (!badge) continue;
    const installed = result.snapshot.exactByName.get(badge.name);
    const animated = tier.id === 105000036
      ? result.snapshot.exactByName.get(animatedLegendI.name)
      : undefined;
    const rendered = animated?.id === animatedLegendI.id && animated.animated
      ? animated.rendered
      : installed?.id === badge.id ? installed.rendered : null;
    if (rendered) badges.set(normalizeHomeVillageLeagueMatchText(tier.name), rendered);
  }
  return badges;
}

export function formatCompetitiveLeagueBadge(
  leagueName: string | null,
  isCurrent: boolean,
  badges: CompetitiveLeagueBadgeMap,
): string {
  const label = leagueName ?? "League unavailable";
  return isCurrent ? badges.get(normalizeHomeVillageLeagueMatchText(leagueName)) ?? label : label;
}
