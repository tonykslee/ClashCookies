import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";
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

const db = vi.hoisted(() => {
  const transferPreference = { findMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() };
  return {
    transferPreference,
    playerLink: { findMany: vi.fn() },
    trackedClanRep: { findMany: vi.fn() },
    syncClanMemberSnapshot: { groupBy: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work({ transferPreference })),
  };
});
const evidence = vi.hoisted(() => ({
  context: vi.fn(),
  ownLinks: vi.fn(),
  fillers: vi.fn(),
  homes: vi.fn(),
  pending: vi.fn(),
}));

vi.mock("../src/prisma", () => ({ prisma: db }));
vi.mock("../src/services/CompoActualStateService", () => ({ loadCompoActualStateContext: evidence.context }));
vi.mock("../src/services/FillerAccountService", () => ({ listFillerAccountTagsForGuild: evidence.fillers }));
vi.mock("../src/services/ClanHomeMembershipService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/ClanHomeMembershipService")>()),
  clanHomeMembershipService: {
    getActiveHomeMembershipsForPlayers: evidence.homes,
    getPendingTransferCandidates: evidence.pending,
  },
}));
vi.mock("../src/services/PlayerLinkService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/PlayerLinkService")>()),
  getPlayerLinksForDiscordUserWithTrust: evidence.ownLinks,
}));

import { readTransferScope, TransferHubService } from "../src/services/TransferHubService";

const GUILD = "test-guild";
const ME = "111111111111111111";
const THEM = "222222222222222222";
const MINE = transferTag("P", SWAP_INDEX_A);
const THEIRS = transferTag("Y", SWAP_INDEX_B);
const NOW = new Date("2026-12-22T12:00:00.000Z");

function clanContext(clanTag: string, name: string, prefix: "P" | "Y", weights: readonly number[]) {
  const members = transferMembers(prefix, weights).map((member) => ({
    clanTag,
    playerTag: member.playerTag,
    playerName: `name-${member.playerTag}`,
    role: "member",
    resolvedWeight: member.weight,
    resolvedBucket: getCompoWarWeightBucket(member.weight),
    resolvedWeightSource: "member",
  }));
  const bucketCounts: Record<string, number> = {};
  for (const member of members) bucketCounts[member.resolvedBucket!] = (bucketCounts[member.resolvedBucket!] ?? 0) + 1;
  return {
    clanTag,
    clanName: name,
    shortName: null,
    base: { memberCount: members.length, rosterCoverage: "complete", bucketCounts },
    members,
  };
}

function link(playerTag: string, discordUserId: string, verified = true) {
  return {
    playerTag,
    playerName: null,
    discordUserId,
    verificationStatus: verified ? "VERIFIED" : "UNVERIFIED",
    verificationMethod: verified ? "PLAYER_API_TOKEN" : null,
    verifiedByDiscordUserId: verified ? discordUserId : null,
    verifiedAt: verified ? NOW : null,
  };
}

const preference = (playerTag: string, discordUserId: string) => ({ playerTag, discordUserId, destinationClanTags: [] });

const references = { load: vi.fn() };
const service = () => new TransferHubService(references, () => NOW);

beforeEach(() => {
  vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", `other=#2LLL,#2GGG;${GUILD}=${CLAN_A},${CLAN_B}`);
  references.load.mockReset().mockResolvedValue({ status: "ELIGIBLE", population: transferPopulation(), ageDays: 1 });
  evidence.context.mockReset().mockResolvedValue({
    clans: [clanContext(CLAN_A, "Alpha", "P", WEIGHTS_A), clanContext(CLAN_B, "Bravo", "Y", WEIGHTS_B)],
  });
  evidence.ownLinks.mockReset().mockResolvedValue([{ playerTag: MINE }]);
  evidence.fillers.mockReset().mockResolvedValue([]);
  evidence.homes.mockReset().mockResolvedValue([]);
  evidence.pending.mockReset().mockResolvedValue([]);
  db.transferPreference.findMany.mockReset().mockResolvedValue([preference(MINE, ME), preference(THEIRS, THEM)]);
  db.transferPreference.deleteMany.mockReset();
  db.transferPreference.upsert.mockReset();
  db.transferPreference.updateMany.mockReset();
  db.playerLink.findMany.mockReset().mockResolvedValue([link(MINE, ME), link(THEIRS, THEM)]);
  db.trackedClanRep.findMany.mockReset().mockResolvedValue([]);
  db.syncClanMemberSnapshot.groupBy.mockReset().mockResolvedValue([]);
  db.syncClanMemberSnapshot.findMany.mockReset().mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("transfer scope", () => {
  it("is off unless the server lists at least two clans of its own", () => {
    expect(readTransferScope("g", undefined)).toBeNull();
    expect(readTransferScope("g", "")).toBeNull();
    expect(readTransferScope("g", "h=#2PPP,#2QQQ")).toBeNull();
    expect(readTransferScope("g", "g=#2PPP")).toBeNull();
    expect(readTransferScope("g", "g")).toBeNull();
    expect(readTransferScope("g", "h=#2LLL,#2GGG; g = 2ppp, #2QQQ")).toEqual(["#2PPP", "#2QQQ"]);
  });
});

describe("transfer preview", () => {
  it("offers the swap and reads only the asking server's clans and evidence", async () => {
    const preview = await service().getPreview(GUILD, ME);

    expect(preview.status).toBe("ok");
    expect(preview.offers.map((offer) => offer.moves.map((move) => move.playerTag))).toEqual([[MINE, THEIRS]]);
    expect(preview.accounts).toEqual([expect.objectContaining({ playerTag: MINE, blockers: [], residenceProven: false })]);
    expect(evidence.context).toHaveBeenCalledWith(GUILD, [CLAN_A, CLAN_B]);
    expect(db.transferPreference.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { guildId: GUILD } }));
    expect(db.syncClanMemberSnapshot.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ guildId: GUILD }) }),
    );
    expect(evidence.fillers).toHaveBeenCalledWith({ guildId: GUILD });
    expect(evidence.homes).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD }));
    expect(evidence.pending).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD }));
  });

  it.each([
    ["ownership_unverified", () => db.playerLink.findMany.mockResolvedValue([link(MINE, ME, false), link(THEIRS, THEM)])],
    ["filler", () => evidence.fillers.mockResolvedValue([MINE])],
    ["leadership_account", () => db.trackedClanRep.findMany.mockResolvedValue([{ playerTag: MINE }])],
    ["home_transfer_pending", () => evidence.pending.mockResolvedValue([{ playerTag: MINE }])],
  ])("withholds offers from an account that is %s", async (blocker, arrange) => {
    arrange();

    const preview = await service().getPreview(GUILD, ME);

    expect(preview.accounts[0]!.blockers).toEqual([blocker]);
    expect(preview.offers).toEqual([]);
  });

  it("requires two recent sync boundaries in the current clan once the server has them", async () => {
    const boundaries = [{ syncTime: new Date("2026-12-22T00:00:00Z") }, { syncTime: new Date("2026-12-20T00:00:00Z") }];
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue(boundaries);
    const stays = (playerTag: string, clanTag: string, times: number) => Array(times).fill({ playerTag, clanTag });
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...stays(MINE, CLAN_A, 1), ...stays(THEIRS, CLAN_B, 2)]);

    const moved = await service().getPreview(GUILD, ME);
    expect(moved.accounts[0]!.blockers).toEqual(["recently_moved"]);
    expect(moved.offers).toEqual([]);

    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...stays(MINE, CLAN_A, 2), ...stays(THEIRS, CLAN_B, 2)]);
    const stayed = await service().getPreview(GUILD, ME);
    expect(stayed.accounts[0]).toMatchObject({ blockers: [], residenceProven: true });
    expect(stayed.offers).toHaveLength(1);
  });

  it("ignores a preference left by an account's previous owner", async () => {
    db.transferPreference.findMany.mockResolvedValue([preference(MINE, ME), preference(THEIRS, "333333333333333333")]);

    expect((await service().getPreview(GUILD, ME)).offers).toEqual([]);
  });

  it("says scoring is unavailable rather than judging without a reference", async () => {
    references.load.mockResolvedValue({ status: "UNAVAILABLE", reason: "not_activated", ageDays: null });

    expect(await service().getPreview(GUILD, ME)).toMatchObject({ status: "reference_unavailable", offers: [] });
  });

  it("refuses a server outside the scope before reading anything", async () => {
    await expect(service().getPanel("unlisted", ME)).rejects.toThrow("transfer_hub_disabled");
    await expect(service().setOptedInAccounts("unlisted", ME, [MINE])).rejects.toThrow("transfer_hub_disabled");
    expect(evidence.context).not.toHaveBeenCalled();
    expect(db.transferPreference.upsert).not.toHaveBeenCalled();
  });
});

describe("transfer preferences", () => {
  it("opts in only the member's own linked accounts and removes the unselected ones", async () => {
    db.transferPreference.findMany.mockResolvedValue([{ destinationClanTags: [CLAN_B] }]);

    await service().setOptedInAccounts(GUILD, ME, [MINE, THEIRS]);

    expect(db.transferPreference.deleteMany).toHaveBeenCalledWith({
      where: { guildId: GUILD, discordUserId: ME, playerTag: { notIn: [MINE] } },
    });
    expect(db.transferPreference.upsert).toHaveBeenCalledTimes(1);
    expect(db.transferPreference.upsert).toHaveBeenCalledWith({
      where: { guildId_playerTag: { guildId: GUILD, playerTag: MINE } },
      create: { guildId: GUILD, playerTag: MINE, discordUserId: ME, destinationClanTags: [CLAN_B] },
      update: { discordUserId: ME, destinationClanTags: [CLAN_B] },
    });
  });

  it("keeps destinations inside the server's scope", async () => {
    await service().setDestinations(GUILD, ME, [CLAN_B, "#2LLL"]);

    expect(db.transferPreference.updateMany).toHaveBeenCalledWith({
      where: { guildId: GUILD, discordUserId: ME },
      data: { destinationClanTags: [CLAN_B] },
    });
  });
});
