/**
 * Purpose: which account moves improve clan compositions (#2605). Pure: full rosters and a loaded reference go in,
 * nothing is read or changed. Scores come only from the shared roster scorer. A proposal is a list of moves, so
 * one-way moves and rotations can reuse the evaluation; only reciprocal pairs are searched today.
 */
import {
  createCompoRosterScorer,
  type CompoReferencePopulation,
  type CompoRosterScorer,
  type CompoScoringMember,
} from "./compoRosterScoring";

export type TransferClan = Readonly<{
  clanTag: string;
  clanName: string;
  /** Membership is complete and consistent; anything else is never simulated. */
  confirmed: boolean;
  members: readonly CompoScoringMember[];
}>;

export type TransferAccount = Readonly<{
  playerTag: string;
  discordUserId: string;
  clanTag: string;
  /** Empty means any destination. */
  destinationClanTags: readonly string[];
}>;

export type TransferMove = Readonly<{ playerTag: string; fromClanTag: string; toClanTag: string }>;

export type TransferClanEffect = Readonly<{
  clanTag: string;
  clanName: string;
  similarCountBefore: number;
  similarCountAfter: number;
  referenceCount: number;
}>;

export type TransferOffer = Readonly<{
  moves: readonly TransferMove[];
  effects: readonly TransferClanEffect[];
  gain: number;
}>;

export type TransferEvaluationRejectionReason =
  | "clan_not_ready"
  | "composition_unscorable"
  | "composition_regressed"
  | "no_similar_roster_gain";

export type TransferEvaluationResult = Readonly<{
  offer: TransferOffer | null;
  rejectionReason: TransferEvaluationRejectionReason | null;
}>;

const SCORE_EPSILON = 1e-9;
const PAIRS_PER_TICK = 200;

/**
 * Purpose: an evaluator that scores each affected clan before and after a set of moves. A proposal passes only when no
 * clan's score or similar-roster count drops and at least one clan's count rises.
 */
export function createTransferEvaluator(
  clans: readonly TransferClan[],
  population: CompoReferencePopulation,
): (moves: readonly TransferMove[]) => TransferOffer | null {
  const evaluate = createTransferEvaluatorWithRejection(clans, population);
  return (moves) => evaluate(moves).offer;
}

/** Purpose: retain the shared composition decision and expose its non-personal rejection category to setup diagnostics. */
export function createTransferEvaluatorWithRejection(
  clans: readonly TransferClan[],
  population: CompoReferencePopulation,
): (moves: readonly TransferMove[]) => TransferEvaluationResult {
  const byTag = new Map(clans.map((clan) => [clan.clanTag, clan]));
  const scorers = new Map<string, ReturnType<CompoRosterScorer["forRoster"]>>();
  const scorerFor = (clan: TransferClan) => {
    let scorer = scorers.get(clan.clanTag);
    if (!scorer) {
      scorer = createCompoRosterScorer(population, { excludeClanTag: clan.clanTag }).forRoster(clan.members);
      scorers.set(clan.clanTag, scorer);
    }
    return scorer;
  };

  return (moves) => {
    const affected = [...new Set(moves.flatMap((move) => [move.fromClanTag, move.toClanTag]))].sort();
    const effects: TransferClanEffect[] = [];
    let gain = 0;
    let improves = false;
    for (const clanTag of affected) {
      const clan = byTag.get(clanTag);
      if (!clan?.confirmed) return { offer: null, rejectionReason: "clan_not_ready" };
      const add: CompoScoringMember[] = [];
      for (const move of moves) {
        if (move.toClanTag !== clanTag) continue;
        const member = byTag.get(move.fromClanTag)?.members.find((entry) => entry.playerTag === move.playerTag);
        if (!member) return { offer: null, rejectionReason: "composition_unscorable" };
        add.push(member);
      }
      const removePlayerTags = moves.filter((move) => move.fromClanTag === clanTag).map((move) => move.playerTag);
      const simulation = scorerFor(clan).simulate({ removePlayerTags, add });
      const { before, after } = simulation;
      if (before.status !== "SCORED" || after.status !== "SCORED") {
        return { offer: null, rejectionReason: "composition_unscorable" };
      }
      if (after.similarCount < before.similarCount || after.score < before.score - SCORE_EPSILON) {
        return { offer: null, rejectionReason: "composition_regressed" };
      }
      improves ||= after.similarCount > before.similarCount;
      gain += simulation.proportionalGain ?? 0;
      effects.push({
        clanTag,
        clanName: clan.clanName,
        similarCountBefore: before.similarCount,
        similarCountAfter: after.similarCount,
        referenceCount: after.referenceCount,
      });
    }
    return improves
      ? { offer: { moves, effects, gain }, rejectionReason: null }
      : { offer: null, rejectionReason: "no_similar_roster_gain" };
  };
}

function accepts(account: TransferAccount, clanTag: string): boolean {
  return account.destinationClanTags.length === 0 || account.destinationClanTags.includes(clanTag);
}

/** Purpose: the best swaps between the requester's accounts and other members' accounts, one per counterpart. */
export async function findReciprocalOffers(input: {
  requesterDiscordUserId: string;
  accounts: readonly TransferAccount[];
  clans: readonly TransferClan[];
  population: CompoReferencePopulation;
  limit: number;
}): Promise<TransferOffer[]> {
  const evaluate = createTransferEvaluator(input.clans, input.population);
  const mine = input.accounts.filter((account) => account.discordUserId === input.requesterDiscordUserId);
  const others = input.accounts.filter((account) => account.discordUserId !== input.requesterDiscordUserId);
  const found: TransferOffer[] = [];
  let compared = 0;
  for (const own of mine) {
    for (const other of others) {
      if (own.clanTag === other.clanTag) continue;
      if (!accepts(own, other.clanTag) || !accepts(other, own.clanTag)) continue;
      // Scoring is CPU work; let gateway and command traffic run in between.
      if (++compared % PAIRS_PER_TICK === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const offer = evaluate([
        { playerTag: own.playerTag, fromClanTag: own.clanTag, toClanTag: other.clanTag },
        { playerTag: other.playerTag, fromClanTag: other.clanTag, toClanTag: own.clanTag },
      ]);
      if (offer) found.push(offer);
    }
  }
  const key = (offer: TransferOffer) => offer.moves.map((move) => move.playerTag).join("|");
  found.sort((left, right) => right.gain - left.gain || key(left).localeCompare(key(right)));
  const counterparts = new Set<string>();
  return found
    .filter((offer) => {
      const counterpart = offer.moves[1]!.playerTag;
      if (counterparts.has(counterpart)) return false;
      counterparts.add(counterpart);
      return true;
    })
    .slice(0, input.limit);
}
