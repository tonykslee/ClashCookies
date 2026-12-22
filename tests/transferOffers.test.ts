import { describe, expect, it } from "vitest";
import {
  createTransferEvaluator,
  findReciprocalOffers,
  type TransferAccount,
  type TransferClan,
} from "../src/helper/transferOffers";
import {
  CLAN_A,
  CLAN_B,
  SWAP_INDEX_A,
  SWAP_INDEX_B,
  transferMembers,
  transferPopulation,
  transferTag,
  WEIGHTS_A,
  WEIGHTS_B,
} from "./helpers/transferFixture";

const clans = (): TransferClan[] => [
  { clanTag: CLAN_A, clanName: "Alpha", confirmed: true, members: transferMembers("P", WEIGHTS_A) },
  { clanTag: CLAN_B, clanName: "Bravo", confirmed: true, members: transferMembers("Y", WEIGHTS_B) },
];

const own: TransferAccount = {
  playerTag: transferTag("P", SWAP_INDEX_A),
  discordUserId: "me",
  clanTag: CLAN_A,
  destinationClanTags: [],
};
const other: TransferAccount = {
  playerTag: transferTag("Y", SWAP_INDEX_B),
  discordUserId: "them",
  clanTag: CLAN_B,
  destinationClanTags: [],
};

const search = (accounts: TransferAccount[], roster = clans()) =>
  findReciprocalOffers({
    requesterDiscordUserId: "me",
    accounts,
    clans: roster,
    population: transferPopulation(),
    limit: 5,
  });

describe("transfer offers", () => {
  it("offers a swap that improves both clans and reports each clan before and after", async () => {
    const offers = await search([own, other]);

    expect(offers).toHaveLength(1);
    expect(offers[0]!.moves).toEqual([
      { playerTag: own.playerTag, fromClanTag: CLAN_A, toClanTag: CLAN_B },
      { playerTag: other.playerTag, fromClanTag: CLAN_B, toClanTag: CLAN_A },
    ]);
    expect(offers[0]!.effects.map((effect) => [effect.clanName, effect.similarCountBefore, effect.similarCountAfter])).toEqual([
      ["Alpha", 0, 6],
      ["Bravo", 0, 6],
    ]);
  });

  it("rejects a swap that moves the problem into the other clan", async () => {
    const roster = clans();
    // Bravo already matches the references, so giving Alpha what it needs costs Bravo.
    roster[1] = {
      ...roster[1]!,
      members: transferMembers("Y", [...Array(10).fill(178_000), ...Array(30).fill(164_000), ...Array(10).fill(135_000)]),
    };
    const partner = { ...other, playerTag: transferTag("Y", 40) };

    expect(await search([own, partner], roster)).toEqual([]);
  });

  it("offers nothing when a clan is not confirmed, not full or has an unknown weight", async () => {
    const [alpha, bravo] = clans();
    const variants: TransferClan[] = [
      { ...bravo!, confirmed: false },
      { ...bravo!, members: bravo!.members.slice(0, 49) },
      { ...bravo!, members: bravo!.members.map((member, index) => (index === 0 ? { ...member, weight: null } : member)) },
    ];
    for (const variant of variants) {
      expect(await search([own, other], [alpha!, variant])).toEqual([]);
    }
  });

  it("honours destinations on both sides and never pairs one member's own accounts", async () => {
    expect(await search([{ ...own, destinationClanTags: ["#2LLL"] }, other])).toEqual([]);
    expect(await search([own, { ...other, destinationClanTags: ["#2LLL"] }])).toEqual([]);
    expect(await search([own, { ...other, discordUserId: "me" }])).toEqual([]);
    expect(await search([{ ...own, destinationClanTags: [CLAN_B] }, other])).toHaveLength(1);
  });

  it("evaluates any set of moves, leaving one-way moves unjudged until vacancies are supported", () => {
    const evaluate = createTransferEvaluator(clans(), transferPopulation());

    expect(evaluate([{ playerTag: own.playerTag, fromClanTag: CLAN_A, toClanTag: CLAN_B }])).toBeNull();
  });
});
