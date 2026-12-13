/** Synthetic alliances for the `/compo fill` allocation benchmark and its output-equivalence check. */
import type { CompoFillClanInput, CompoFillerInput } from "../../src/helper/compoFillAllocation";
import { seededRandom, syntheticRoster } from "./compoCompletionFixture";

export function alliance(input: { clans: number; vacancies: number; fillers: number; tracked: number; seed: number }) {
  const random = seededRandom(input.seed);
  const clans: CompoFillClanInput[] = Array.from({ length: input.clans }, (_, index) => ({
    clanTag: `#C${index}`,
    clanName: `Clan ${index}`,
    shortName: null,
    completion: {
      clanTag: `#C${index}`,
      membership: "confirmed",
      members: syntheticRoster(random)
        .sort(() => random() - 0.5)
        .slice(0, 50 - (input.vacancies || 1 + Math.floor(random() * 15)))
        .map((weight, member) => ({ playerTag: `#C${index}M${member}`, weight })),
    },
  }));
  const fillers: CompoFillerInput[] = Array.from({ length: input.fillers }, (_, index) => {
    const source = index < input.tracked ? clans[index % clans.length]! : null;
    const member = source?.completion.members[Math.floor(index / clans.length)];
    return {
      playerTag: member?.playerTag ?? `#F${index}`,
      playerName: `Filler ${index}`,
      weight: member?.weight ?? syntheticRoster(random)[Math.floor(random() * 50)]!,
      weightBasis: "evidence",
      clanState: source ? "known" : "no_clan",
      clanTag: source?.clanTag ?? null,
      clanName: source?.clanName ?? null,
    };
  });
  return { clans, fillers };
}

/** `vacancies: 0` means a random 1 to 15 per clan. */
export const CASES = [
  { label: "8 clans, 1 vacancy each", clans: 8, vacancies: 1, fillers: 20, tracked: 5, references: 400 },
  { label: "8 clans, 1-15 vacancies", clans: 8, vacancies: 0, fillers: 60, tracked: 16, references: 400 },
  { label: "8 clans, 15 vacancies each", clans: 8, vacancies: 15, fillers: 130, tracked: 20, references: 400 },
  { label: "15 clans, 1-15 vacancies", clans: 15, vacancies: 0, fillers: 120, tracked: 40, references: 400 },
  { label: "8 clans, insufficient fillers", clans: 8, vacancies: 15, fillers: 30, tracked: 10, references: 400 },
  { label: "8 clans, 1-15, 100 references", clans: 8, vacancies: 0, fillers: 60, tracked: 16, references: 100 },
];
