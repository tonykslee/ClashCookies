/**
 * Synthetic rosters for the transfer hub (#2605). Both test clans are one account away from the reference shape, so
 * swapping their odd accounts brings each to it: A has an extra 178k and gives it up, B has an extra 135k.
 */
import type { CompoReferencePopulation, CompoScoringMember } from "../../src/helper/compoRosterScoring";
import { COMPO_WEIGHT_SCHEME_V1, computeCompoWeightSchemeFingerprint } from "../../src/helper/compoWeightScheme";

const TAG_ALPHABET = "0289PYLQGRJCUV";

/** A valid Clash tag, distinct for every prefix letter and index. */
export function transferTag(prefix: "P" | "Y" | "L" | "Q", index: number): string {
  return `#${prefix}G${TAG_ALPHABET[Math.floor(index / 14)]}${TAG_ALPHABET[index % 14]}`;
}

export const CLAN_A = "#2PPP";
export const CLAN_B = "#2QQQ";

const shape = (top: number, core: number, bottom: number) => [
  ...Array<number>(top).fill(178_000),
  ...Array<number>(core).fill(0),
  ...Array<number>(bottom).fill(135_000),
];

/** 11 heavy accounts first: the last heavy one (index 10) is the swap candidate. */
export const WEIGHTS_A = shape(11, 30, 9).map((weight) => weight || 168_500);
/** 11 light accounts: the first light one (index 39) is the swap candidate. */
export const WEIGHTS_B = shape(9, 30, 11).map((weight) => weight || 159_500);
export const SWAP_INDEX_A = 10;
export const SWAP_INDEX_B = 39;

export function transferMembers(prefix: "P" | "Y", weights: readonly number[]): CompoScoringMember[] {
  return weights.map((weight, index) => ({ playerTag: transferTag(prefix, index), weight }));
}

export function transferPopulation(): CompoReferencePopulation {
  return {
    provenance: {
      generationId: "synthetic",
      fenceToken: "1",
      contentFingerprint: "synthetic",
      profileVersion: "synthetic",
      generationPolicyVersion: "synthetic",
      evaluationAtIso: "2026-12-10T00:00:00.000Z",
      expired: false,
    },
    schemeFingerprint: computeCompoWeightSchemeFingerprint(COMPO_WEIGHT_SCHEME_V1),
    rosters: Array.from({ length: 6 }, (_, index) => ({
      clanTag: `#REF${index}`,
      weights: shape(10, 30, 10).map((weight) => weight || 164_000),
    })),
  };
}
