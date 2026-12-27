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
    queryRaw: vi.fn(),
    playerLink: { findMany: vi.fn() },
    duskIdentityBinding: { findMany: vi.fn(), findUnique: vi.fn() },
    duskGuildEnrollment: { findMany: vi.fn(), findUnique: vi.fn() },
    trackedClanRep: { findMany: vi.fn() },
    botSetting: { findMany: vi.fn(), findUnique: vi.fn() },
    syncClanMemberSnapshot: { groupBy: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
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
  db.queryRaw.mockReset().mockResolvedValue([{ playerTag: MINE }]);
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) =>
    work({ transferPreference: db.transferPreference, $queryRaw: db.queryRaw }),
  );
  db.transferPreference.updateMany.mockReset();
  db.playerLink.findMany.mockReset().mockResolvedValue([link(MINE, ME), link(THEIRS, THEM)]);
  db.botSetting.findMany.mockReset().mockResolvedValue([]);
  db.botSetting.findUnique.mockReset().mockResolvedValue(null);
  db.duskIdentityBinding.findMany.mockReset().mockResolvedValue([
    { identityId: "identity-me", discordUserId: ME }, { identityId: "identity-them", discordUserId: THEM },
  ]);
  db.duskIdentityBinding.findUnique.mockReset().mockResolvedValue({ identityId: "identity-me" });
  db.duskGuildEnrollment.findMany.mockReset().mockResolvedValue([{ identityId: "identity-me" }, { identityId: "identity-them" }]);
  db.duskGuildEnrollment.findUnique.mockReset().mockResolvedValue({ identityId: "identity-me", enrolledAt: NOW });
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
  it("allows an ordinary current linked account without making token verification a default blocker", async () => {
    db.playerLink.findMany.mockResolvedValue([link(MINE, ME, false), link(THEIRS, THEM)]);

    const panel = await service().getPanel(GUILD, ME);

    expect(panel.accounts).toEqual([expect.objectContaining({ playerTag: MINE, blockers: [] })]);
  });

  it("offers the swap and reads only the asking server's clans and evidence", async () => {
    const latest = new Date("2026-12-22T00:00:00Z");
    const earlier = new Date("2026-12-20T00:00:00Z");
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: latest }, { syncTime: earlier }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([
      { playerTag: MINE, clanTag: CLAN_A, syncTime: latest },
      { playerTag: MINE, clanTag: CLAN_A, syncTime: earlier },
      { playerTag: THEIRS, clanTag: CLAN_B, syncTime: latest },
      { playerTag: THEIRS, clanTag: CLAN_B, syncTime: earlier },
    ]);

    const preview = await service().getPreview(GUILD, ME);

    expect(preview.status).toBe("ok");
    expect(preview.offers.map((offer) => offer.moves.map((move) => move.playerTag))).toEqual([[MINE, THEIRS]]);
    expect(preview.accounts).toEqual([expect.objectContaining({ playerTag: MINE, blockers: [], residenceProven: true })]);
    expect(evidence.context).toHaveBeenCalledWith(GUILD, [CLAN_A, CLAN_B]);
    expect(db.transferPreference.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { guildId: GUILD } }));
    expect(db.syncClanMemberSnapshot.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ guildId: GUILD }) }),
    );
    expect(evidence.fillers).toHaveBeenCalledWith({ guildId: GUILD });
    expect(evidence.homes).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD }));
    expect(evidence.pending).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD }));
  });

  it("does not advertise an offer that proposal evaluation will refuse for unproven residence", async () => {
    const preview = await service().getPreview(GUILD, ME);

    expect(preview).toMatchObject({ status: "no_eligible_pair", offers: [] });
    expect(preview.accounts[0]).toMatchObject({ blockers: [], residenceProven: false });
    expect(await service().evaluateSwap(GUILD, ME, MINE, THEIRS)).toBeNull();
  });

  it.each([
    ["filler", () => evidence.fillers.mockResolvedValue([MINE])],
    ["leadership_account", () => db.trackedClanRep.findMany.mockResolvedValue([{ playerTag: MINE }])],
    ["home_transfer_pending", () => evidence.pending.mockResolvedValue([{ playerTag: MINE }])],
  ])("withholds offers from an account that is %s", async (blocker, arrange) => {
    arrange();

    const preview = await service().getPreview(GUILD, ME);

    expect(preview.accounts[0]!.blockers).toEqual([blocker]);
    expect(preview.offers).toEqual([]);
  });

  const LATEST = new Date("2026-12-22T00:00:00Z");
  const EARLIER = new Date("2026-12-20T00:00:00Z");
  const seen = (playerTag: string, clanTag: string, ...times: Date[]) =>
    times.map((syncTime) => ({ playerTag, clanTag, syncTime }));
  const theirStays = seen(THEIRS, CLAN_B, LATEST, EARLIER);

  it("requires two recent sync boundaries in the current clan once the server has them", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...seen(MINE, CLAN_A, LATEST), ...theirStays]);

    const moved = await service().getPreview(GUILD, ME);
    expect(moved.accounts[0]!.blockers).toEqual(["recently_moved"]);
    expect(moved.offers).toEqual([]);

    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...seen(MINE, CLAN_A, LATEST, EARLIER), ...theirStays]);
    const stayed = await service().getPreview(GUILD, ME);
    expect(stayed.accounts[0]).toMatchObject({ blockers: [], residenceProven: true });
    expect(stayed.offers).toHaveLength(1);
  });

  it("counts one boundary once, however many rows it has", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...seen(MINE, CLAN_A, LATEST, LATEST), ...theirStays]);

    expect((await service().getPreview(GUILD, ME)).accounts[0]!.blockers).toEqual(["recently_moved"]);
  });

  it("leaves residence unproven when a sync lists the account in two clans", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([
      ...seen(MINE, CLAN_A, LATEST, EARLIER),
      ...seen(MINE, CLAN_B, EARLIER),
      ...theirStays,
    ]);

    expect((await service().getPreview(GUILD, ME)).accounts[0]).toMatchObject({ blockers: [], residenceProven: false });
  });

  it("still blocks a move shown by the unambiguous boundary beside a conflicting one", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([
      ...seen(MINE, CLAN_A, LATEST),
      ...seen(MINE, CLAN_B, LATEST, EARLIER),
      ...theirStays,
    ]);

    expect((await service().getPreview(GUILD, ME)).accounts[0]).toMatchObject({
      blockers: ["recently_moved"],
      residenceProven: false,
    });
  });

  it("ignores a preference left by an account's previous owner", async () => {
    db.transferPreference.findMany.mockResolvedValue([preference(MINE, ME), preference(THEIRS, "333333333333333333")]);

    expect((await service().getPreview(GUILD, ME)).offers).toEqual([]);
  });

  it("says scoring is unavailable rather than judging without a reference", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...seen(MINE, CLAN_A, LATEST, EARLIER), ...theirStays]);
    references.load.mockResolvedValue({ status: "UNAVAILABLE", reason: "not_activated", ageDays: null });

    expect(await service().getPreview(GUILD, ME)).toMatchObject({ status: "reference_unavailable", offers: [] });
  });

  it("distinguishes no eligible opted-in pair from a scored search with no beneficial swap", async () => {
    db.playerLink.findMany.mockResolvedValue([link(MINE, ME, false), link(THEIRS, THEM)]);

    expect(await service().getPreview(GUILD, ME)).toMatchObject({ status: "no_eligible_pair", offers: [] });
    expect(references.load).not.toHaveBeenCalled();
  });

  it("marks an empty offer result as scored when an eligible pair and reference were checked", async () => {
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: LATEST }, { syncTime: EARLIER }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([...seen(MINE, CLAN_A, LATEST, EARLIER), ...theirStays]);
    db.transferPreference.findMany.mockResolvedValue([
      { ...preference(MINE, ME), destinationClanTags: [CLAN_A] },
      { ...preference(THEIRS, THEM), destinationClanTags: [CLAN_B] },
    ]);

    expect(await service().getPreview(GUILD, ME)).toMatchObject({ status: "ok", offers: [] });
    expect(references.load).toHaveBeenCalledOnce();
  });

  it("refuses a server outside the scope before reading anything", async () => {
    await expect(service().getPanel("unlisted", ME)).rejects.toThrow("transfer_hub_disabled");
    await expect(service().setOptedInAccounts("unlisted", ME, [MINE])).rejects.toThrow("transfer_hub_disabled");
    expect(evidence.context).not.toHaveBeenCalled();
    expect(db.transferPreference.upsert).not.toHaveBeenCalled();
  });
});

describe("transfer setup survey diagnostics", () => {
  const surveyBoundaries = () => {
    const latest = new Date("2026-12-25T14:00:00.000Z");
    const earlier = new Date("2026-12-23T14:00:00.000Z");
    db.syncClanMemberSnapshot.groupBy.mockResolvedValue([{ syncTime: latest }, { syncTime: earlier }]);
    db.syncClanMemberSnapshot.findMany.mockResolvedValue([
      { playerTag: MINE, clanTag: CLAN_A, syncTime: latest },
      { playerTag: MINE, clanTag: CLAN_A, syncTime: earlier },
      { playerTag: THEIRS, clanTag: CLAN_B, syncTime: latest },
      { playerTag: THEIRS, clanTag: CLAN_B, syncTime: earlier },
    ]);
  };

  it("reports aggregate readiness and a known improving pair in an eight-clan selection", async () => {
    surveyBoundaries();
    const selectedClans = [CLAN_A, CLAN_B, "#2RRR", "#2JJJ", "#2CCC", "#2UUU", "#2VVV", "#2YYG"];
    evidence.context.mockResolvedValue({
      latestSourceSyncedAt: NOW,
      referenceAvailability: { lastSuccessAtIso: NOW.toISOString() },
      clans: [
        clanContext(CLAN_A, "Alpha", "P", WEIGHTS_A),
        clanContext(CLAN_B, "Bravo", "Y", WEIGHTS_B),
        ...selectedClans.slice(2).map((tag) => ({ ...clanContext(tag, tag, "P", []), base: { memberCount: 0, rosterCoverage: "unavailable", bucketCounts: {} } })),
      ],
    });

    const result = await service().surveyQualifyingPairs(GUILD, selectedClans);

    expect(result.pairs).toHaveLength(1);
    expect(result.diagnostics).toMatchObject({ selectedClanCount: 8, linkedAccountCount: 2, eligibleAccountCount: 2, candidatePairCount: 1, qualifyingPairCount: 1 });
    expect(result.diagnostics.clanReadiness).toMatchObject({ confirmed: 2, completeRoster: 2, fullyWeighted: 2 });
  });

  it("counts a potential pair for members who have not joined, but nothing that can be offered", async () => {
    surveyBoundaries();
    db.duskGuildEnrollment.findMany.mockResolvedValue([{ identityId: "identity-me" }]);
    db.transferPreference.findMany.mockResolvedValue([]);
    evidence.context.mockResolvedValue({
      latestSourceSyncedAt: NOW,
      clans: [clanContext(CLAN_A, "Alpha", "P", WEIGHTS_A), clanContext(CLAN_B, "Bravo", "Y", WEIGHTS_B)],
    });

    const result = await service().surveyQualifyingPairs(GUILD, [CLAN_A, CLAN_B]);

    expect(result.pairs).toHaveLength(1);
    expect(result.excluded).toEqual({});
    expect(result.participation).toEqual({ notEnrolled: 1, notOptedIn: 1 });
    expect(result.actionable).toEqual({ accounts: 0, pairs: 0 });
    expect(db.transferPreference.upsert).not.toHaveBeenCalled();
  });

  it("offers today only between enrolled members who opted in, and dates the reference that scored", async () => {
    surveyBoundaries();
    evidence.context.mockResolvedValue({
      latestSourceSyncedAt: NOW,
      referenceAvailability: { lastSuccessAtIso: null },
      clans: [clanContext(CLAN_A, "Alpha", "P", WEIGHTS_A), clanContext(CLAN_B, "Bravo", "Y", WEIGHTS_B)],
    });

    const result = await service().surveyQualifyingPairs(GUILD, [CLAN_A, CLAN_B]);

    expect(result.actionable).toEqual({ accounts: 2, pairs: 1 });
    expect(result.referenceLastSuccessAt).toBe(transferPopulation().provenance.evaluationAtIso);
  });

  it("explains an empty eight-clan result with privacy-safe account blocker counts", async () => {
    surveyBoundaries();
    const selectedClans = [CLAN_A, CLAN_B, "#2RRR", "#2JJJ", "#2CCC", "#2UUU", "#2VVV", "#2YYG"];
    db.trackedClanRep.findMany.mockResolvedValue([{ playerTag: THEIRS }]);
    evidence.context.mockResolvedValue({
      latestSourceSyncedAt: NOW,
      clans: [
        clanContext(CLAN_A, "Alpha", "P", WEIGHTS_A),
        clanContext(CLAN_B, "Bravo", "Y", WEIGHTS_B),
        ...selectedClans.slice(2).map((tag) => ({ ...clanContext(tag, tag, "P", []), base: { memberCount: 0, rosterCoverage: "unavailable", bucketCounts: {} } })),
      ],
    });

    const result = await service().surveyQualifyingPairs(GUILD, selectedClans);

    expect(result.pairs).toEqual([]);
    expect(result.diagnostics).toMatchObject({ selectedClanCount: 8, linkedAccountCount: 2, eligibleAccountCount: 1, candidatePairCount: 0, qualifyingPairCount: 0 });
    expect(result.excluded).toEqual({ leadership_account: 1 });
    expect(JSON.stringify(result.diagnostics)).not.toContain(MINE);
    expect(JSON.stringify(result.diagnostics)).not.toContain(ME);
  });

  it("counts eligible cross-clan pairs rejected because the shared scorer finds no composition gain", async () => {
    surveyBoundaries();
    const selectedClans = [CLAN_A, CLAN_B, "#2RRR", "#2JJJ", "#2CCC", "#2UUU", "#2VVV", "#2YYG"];
    const noGainWeights = WEIGHTS_A.map((weight, index) => index === SWAP_INDEX_B ? WEIGHTS_A[SWAP_INDEX_A]! : weight);
    evidence.context.mockResolvedValue({
      latestSourceSyncedAt: NOW,
      clans: [
        clanContext(CLAN_A, "Alpha", "P", noGainWeights),
        clanContext(CLAN_B, "Bravo", "Y", noGainWeights),
        ...selectedClans.slice(2).map((tag) => ({ ...clanContext(tag, tag, "P", []), base: { memberCount: 0, rosterCoverage: "unavailable", bucketCounts: {} } })),
      ],
    });

    const result = await service().surveyQualifyingPairs(GUILD, selectedClans);

    expect(result.pairs).toEqual([]);
    expect(result.diagnostics).toMatchObject({ candidatePairCount: 1, qualifyingPairCount: 0, pairRejections: { no_similar_roster_gain: 1 } });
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
