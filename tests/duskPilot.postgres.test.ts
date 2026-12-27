import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCompoWarWeightBucket } from "../src/helper/compoWarWeightBuckets";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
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

/**
 * The member-facing Duskit pilot (#2605, #2606) driven through `/duskit` with synthetic Discord interactions against real
 * PostgreSQL. Only the persisted roster feed and reference population are stand-ins. Skipped unless
 * DUSK_PILOT_PG_TEST_URL names a disposable loopback database.
 */
const context = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/services/CompoActualStateService", () => ({ loadCompoActualStateContext: context.load }));
const references = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/services/CompoOperationalReferenceService", () => ({
  CompoOperationalReferenceService: class {
    load = references.load;
  },
}));

import { Duskit } from "../src/commands/Dusk";
import { prisma } from "../src/prisma";
import { duskEarningWeekStart } from "../src/services/DuskEarningPolicy";
import { runDuskEarnings } from "../src/services/DuskEarningService";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import { transferSwapService } from "../src/services/TransferSwapService";

const databaseUrl = process.env.DUSK_PILOT_PG_TEST_URL;
const BASE = "dusk_pilot_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}
const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);

const TABLES = [
  "TransferSwapLeg",
  "TransferSwap",
  "TransferPreference",
  "PlayerLinkOwnershipEvent",
  "PlayerLinkOwnershipEpoch",
  "PlayerLink",
  "ClanHomeTransferCandidate",
  "ClanHomeMembershipPeriod",
  "SyncClanMemberSnapshot",
  "SyncClanReadinessSnapshot",
  "ScheduledSyncPost",
  "SyncCycle",
  "CwlTrackedClan",
  "ClanWarParticipation",
  "ClanWarHistory",
  "WarPlanViolation",
  "WarPlanComplianceEvaluation",
  "RepWorkActivityEvent",
  "DuskQuestAssignment",
  "RaidMemberWeekendRecord",
  "DuskLedgerReversalResolution",
  "DuskLedgerReversalRequest",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskGuildEnrollment",
  "DuskIdentityErasure",
  "DuskIdentity",
  "DuskRewardPolicyVersion",
];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GUILD = "700000000000000001";
const OTHER_GUILD = "700000000000000002";
const ME = "111111111111111111";
const THEM = "222222222222222222";
const MINE = transferTag("P", SWAP_INDEX_A);
const THEIRS = transferTag("Y", SWAP_INDEX_B);

// A Monday three weeks back: the whole journey, retention included, lies in the past of the database clock.
const T0 = new Date(duskEarningWeekStart(new Date()).getTime() - 21 * DAY);
const day = (days: number) => new Date(T0.getTime() + days * DAY);
/** Moves the application clock; the database keeps real time, as ownership proof requires. */
const setDay = (days: number) => vi.setSystemTime(day(days));

const ON = {
  GUILD_ID: GUILD,
  POLLING_MODE: "active",
  POLLING_ENV: "prod",
  DUSK_EARNING_GUILDS: `${GUILD}=${day(-1).toISOString()}`,
  DUSK_TRANSFER_GUILD_CLANS: `${GUILD}=${CLAN_A},${CLAN_B}`,
  DUSK_TRANSFER_ACCEPT_GUILDS: GUILD,
  DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD}=${day(-1).toISOString()}`,
};
const FLAGS = [
  "DUSK_EARNING_GUILDS",
  "DUSK_PROACTIVE_SWAP_GUILDS",
  "DUSK_TRANSFER_GUILD_CLANS",
  "DUSK_TRANSFER_ACCEPT_GUILDS",
  "DUSK_TRANSFER_PAYOUT_GUILDS",
  "DUSK_MARKET_TEST_GUILD_IDS",
  "DUSK_MARKET_PURCHASE_GUILD_IDS",
  "DUSK_WALLET_MUTATIONS_ENABLED",
  "DUSK_QUEST_THRESHOLDS",
];

function clanContext(clanTag: string, prefix: "P" | "Y", weights: readonly number[]) {
  const members = transferMembers(prefix, weights).map((row) => ({
    clanTag,
    playerTag: row.playerTag,
    playerName: row.playerTag,
    role: "member",
    resolvedWeight: row.weight,
    resolvedBucket: getCompoWarWeightBucket(row.weight),
    resolvedWeightSource: "member",
  }));
  const bucketCounts: Record<string, number> = {};
  for (const row of members) bucketCounts[row.resolvedBucket!] = (bucketCounts[row.resolvedBucket!] ?? 0) + 1;
  return {
    clanTag,
    clanName: clanTag === CLAN_A ? "Alpha" : "Bravo",
    shortName: null,
    base: { memberCount: members.length, rosterCoverage: "complete", bucketCounts },
    members,
  };
}

async function own(playerTag: string, discordUserId: string) {
  const recordedAt = day(-30);
  await admin.playerLink.create({
    data: {
      playerTag,
      discordUserId,
      verificationStatus: "VERIFIED",
      verificationMethod: "PLAYER_API_TOKEN",
      verifiedAt: recordedAt,
      verifiedByDiscordUserId: discordUserId,
    },
  });
  const identity = await admin.duskIdentity.create({ data: {} });
  await admin.duskIdentityBinding.create({ data: { discordUserId, identityId: identity.id } });
  await admin.playerLinkOwnershipEvent.create({
    data: { playerTag, kind: "SET", ownerIdentityId: identity.id, ownerProven: true, recordedAt },
  });
}

async function compliantWar(syncNumber: number, endDay: number, playerTag: string, clanTag: string) {
  const warEndTime = day(endDay);
  const warStartTime = new Date(warEndTime.getTime() - DAY);
  const history =
    (await admin.clanWarHistory.findFirst({ where: { warStartTime, clanTag } })) ??
    (await admin.clanWarHistory.create({
      data: { clanTag, opponentTag: "#9LLYY", warStartTime, warEndTime, matchType: "FWA", syncNumber },
    }));
  await admin.clanWarParticipation.create({
    data: {
      guildId: GUILD,
      warId: String(history.warId),
      clanTag,
      playerTag,
      attacksUsed: 2,
      attacksMissed: 0,
      starsEarned: 4,
      trueStars: 4,
      missedBoth: false,
      matchType: "FWA",
      warStartTime,
      warEndTime,
    },
  });
  await admin.warPlanComplianceEvaluation.upsert({
    where: { guildId_warId: { guildId: GUILD, warId: history.warId } },
    create: { guildId: GUILD, warId: history.warId, status: "COMPLETED", matchType: "FWA" },
    update: {},
  });
}

/** One captured sync of both 50-member clans; `swapped` puts the two swap accounts in each other's clan. */
async function capture(onDay: number, swapped: boolean, guildId = GUILD) {
  const syncTime = day(onDay);
  const rosters = [CLAN_A, CLAN_B].map((clanTag, index) => {
    const prefix = index ? ("Y" as const) : ("P" as const);
    const tags = Array.from({ length: 50 }, (_, i) => transferTag(prefix, i)).filter((t) => t !== MINE && t !== THEIRS);
    tags.push((index === 0) === swapped ? THEIRS : MINE);
    return { clanTag, tags };
  });
  await admin.syncClanReadinessSnapshot.createMany({
    data: rosters.map(({ clanTag, tags }) => ({
      guildId,
      syncTime,
      clanTag,
      memberCount: tags.length,
      unresolvedWeightCount: 0,
      projectionComplete: true,
      sourceSyncedAt: new Date(syncTime.getTime() - 5 * 60 * 1000),
      algorithmVersion: "test",
    })),
  });
  await admin.syncClanMemberSnapshot.createMany({
    data: rosters.flatMap(({ clanTag, tags }) => tags.map((playerTag) => ({ guildId, syncTime, clanTag, playerTag }))),
  });
}

const directMessages = vi.fn();
let interactions = 0;

/** One `/duskit` run by a member, and a way to use the controls of its private reply. */
async function openDusk(userId: string, guildId = GUILD) {
  const id = `pilot-${(interactions += 1)}`;
  const collector = { on: vi.fn() };
  const interaction = {
    id,
    commandName: "duskit",
    guildId,
    user: { id: userId },
    reply: vi.fn(),
    deferReply: vi.fn(),
    editReply: vi.fn().mockResolvedValue(undefined),
    fetchReply: vi.fn().mockResolvedValue({ createMessageComponentCollector: () => collector }),
  };
  await Duskit.run({} as never, interaction as never, {} as never);
  const first = interaction.editReply.mock.calls[0]?.[0];
  if (!first) throw new Error("/duskit did not return a private portal response");
  const collect = collector.on.mock.calls.find(([event]) => event === "collect")?.[1] as ((c: unknown) => Promise<void>) | undefined;
  async function use(action: string, values?: string[]) {
    if (!collect) throw new Error("/duskit portal controls are unavailable in this guild");
    const component = {
      customId: `dusk:${id}:${action}`,
      guildId,
      user: { id: userId },
      values: values ?? [],
      isButton: () => values === undefined,
      isStringSelectMenu: () => values !== undefined,
      guild: { name: "Test server", members: { fetch: vi.fn().mockResolvedValue({}) } },
      client: { users: { send: directMessages } },
      replied: false,
      deferred: false,
      reply: vi.fn(),
      update: vi.fn(),
      deferUpdate: vi.fn(),
      editReply: vi.fn(),
      followUp: vi.fn().mockResolvedValue(undefined),
    };
    await collect(component);
    return (component.update.mock.calls[0] ?? component.editReply.mock.calls[0])?.[0];
  }
  return { first, use };
}

const embed = (payload: any) => payload.embeds[0].toJSON();
const field = (payload: any, name: string): string | undefined =>
  embed(payload).fields?.find((entry: any) => entry.name === name)?.value;
const controls = (payload: any): any[] => payload.components.flatMap((row: any) => row.toJSON().components);
const actions = (payload: any) => controls(payload).map((entry) => entry.custom_id.split(":")[2]);
const options = (payload: any, action: string): string[] =>
  controls(payload)
    .find((entry) => entry.custom_id.endsWith(`:${action}`))
    .options.map((option: any) => option.value);
const balances = async (guildId = GUILD) => [
  await duskLedgerService.getBalance(guildId, ME),
  await duskLedgerService.getBalance(guildId, THEM),
];
const earn = () => runDuskEarnings({ guildId: GUILD });

describe.skipIf(!databaseUrl)("Duskit member pilot against real PostgreSQL", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setDay(5);
    for (const flag of FLAGS) vi.stubEnv(flag, "");
    for (const [key, value] of Object.entries(ON)) vi.stubEnv(key, value);
    directMessages.mockReset().mockResolvedValue(undefined);
    references.load.mockReset().mockResolvedValue({ status: "ELIGIBLE", population: transferPopulation(), ageDays: 1 });
    context.load.mockReset().mockResolvedValue({
      clans: [clanContext(CLAN_A, "P", WEIGHTS_A), clanContext(CLAN_B, "Y", WEIGHTS_B)],
    });
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
    await admin.$executeRawUnsafe(
      `INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom")
       SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint,
         (SELECT oid::bigint FROM pg_database WHERE datname = current_database()),
         '${day(-60).toISOString()}'::timestamp`,
    );
    await own(MINE, ME);
    await own(THEIRS, THEM);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  it("does nothing while every flag is unset", async () => {
    for (const flag of FLAGS) vi.stubEnv(flag, "");
    await compliantWar(1, 1, MINE, CLAN_A);

    const wallet = await openDusk(ME);
    expect(wallet.first).toMatchObject({ content: "Duskits are not enabled in this server yet.", components: [] });
    expect((await earn()).status).toBe("DISABLED");
    expect(await transferSwapService.reconcile()).toMatchObject({ verified: 0, moveCredits: 0 });
    expect(
      await transferSwapService.propose({
        guildId: GUILD,
        discordUserId: ME,
        playerTag: MINE,
        counterpartPlayerTag: THEIRS,
        isServerMember: async () => true,
      }),
    ).toEqual({ ok: false, reason: "disabled" });
    expect([
      await admin.duskWallet.count(),
      await admin.duskLedgerEntry.count(),
      await admin.duskQuestAssignment.count(),
      await admin.transferSwap.count(),
    ]).toEqual([0, 0, 0, 0]);
    expect(await admin.duskGuildEnrollment.count({ where: { guildId: GUILD } })).toBe(0);
  });

  it("takes a member from an empty wallet through earning, a swap and the retention bonus", async () => {
    setDay(0);
    const early = await openDusk(ME);
    await openDusk(THEM);
    expect(field(early.first, "Lifetime earned")).toBe("0 Duskits");
    expect(field(early.first, "Weekly quest")).toContain("**0/3** · +8 Duskits");
    for (const [sync, endDay] of [[1, 1], [2, 2], [3, 3]]) await compliantWar(sync!, endDay!, MINE, CLAN_A);
    await compliantWar(1, 1, THEIRS, CLAN_B);
    setDay(5);

    // Earning, the weekly quest and replays. Enrolled before these activities, then refreshed after settlement.
    expect((await earn()).counts.CREDITED).toBe(5);
    expect((await earn()).counts.CREDITED).toBe(0);
    expect(await balances()).toEqual([20, 4]);
    const refreshed = await early.use("wallet");
    expect(field(refreshed, "Available balance")).toBe("20 Duskits");
    expect(field(refreshed, "Lifetime earned")).toBe("20 Duskits");
    expect(field(refreshed, "Recent transactions")).toContain("Weekly quest completed");
    expect(embed(await early.use("history")).description).toContain("Compliant FWA war (sync 3)");

    // Routine cap of 30: two more wars fit, the third does not.
    for (const sync of [4, 5, 6]) await compliantWar(sync, sync - 2.5, MINE, CLAN_A);
    expect((await earn()).counts).toMatchObject({ CREDITED: 2, CAP_REACHED: 1 });
    expect(await balances()).toEqual([28, 4]);

    // Both stayed put for two syncs, then opt in from their own private panels.
    await capture(3, false);
    await capture(4, false);
    const mine = await openDusk(ME);
    const theirs = await openDusk(THEM);
    expect(actions(mine.first)).toEqual(["history", "transfers"]);
    await mine.use("transfers");
    await mine.use("xfer-accounts", [MINE]);
    // One volunteer is not a swap: nothing to propose until the other member opts in too.
    expect(actions(await mine.use("xfer-offers"))).not.toContain("xfer-propose");
    await theirs.use("transfers");
    await theirs.use("xfer-accounts", [THEIRS]);
    const offers = await mine.use("xfer-offers");
    expect(options(offers, "xfer-propose")).toEqual([`${MINE}|${THEIRS}`]);

    // First acceptance reserves nothing; the second member answers from their own panel.
    const proposed = await mine.use("xfer-propose", [`${MINE}|${THEIRS}`]);
    expect(field(proposed, "Result")).toContain("Proposed");
    const swapId = (await admin.transferSwap.findFirstOrThrow()).id;
    expect((await admin.transferSwap.findFirstOrThrow()).status).toBe("PROPOSED");
    const incoming = await theirs.use("transfers");
    expect(options(incoming, "xfer-swap")).toEqual([`accept:${swapId}`, `decline:${swapId}`]);
    const accepted = await theirs.use("xfer-swap", [`accept:${swapId}`]);
    expect(field(accepted, "Result")).toContain("Accepted");
    expect(directMessages.mock.calls.map(([userId]) => userId)).toEqual([THEM, ME]);

    // Replayed controls change nothing: one swap, one acceptance, no second message.
    const replayedAccept = await theirs.use("xfer-swap", [`accept:${swapId}`]);
    expect(field(replayedAccept, "Result")).toBe("That proposal is no longer open.");
    const replayedProposal = await mine.use("xfer-propose", [`${MINE}|${THEIRS}`]);
    expect(field(replayedProposal, "Result")).not.toContain("Proposed. It stays open");
    expect(await admin.transferSwap.findMany({ select: { id: true, status: true } })).toEqual([
      { id: swapId, status: "ACCEPTED" },
    ]);
    expect(directMessages).toHaveBeenCalledTimes(2);

    // Another server's capture of the same move, and a sync where only the rosters stayed put, pay nothing.
    await capture(5.5, true, OTHER_GUILD);
    setDay(5.6);
    expect(await transferSwapService.reconcile()).toMatchObject({ verified: 0, moveCredits: 0 });
    expect(await balances()).toEqual([28, 4]);

    // Both accounts are in their new clans at the same sync: +20 each, once, outside the routine cap.
    await capture(6, true);
    setDay(6.1);
    expect(await transferSwapService.reconcile()).toMatchObject({ verified: 1, moveCredits: 2, retentionCredits: 0 });
    expect(await transferSwapService.reconcile()).toMatchObject({ verified: 0, moveCredits: 0 });
    expect(await balances()).toEqual([48, 24]);
    expect(await balances(OTHER_GUILD)).toEqual([0, 0]);

    // Held until the first sync 14 days later, then +10 each, once.
    await capture(13, true);
    setDay(19);
    expect(await transferSwapService.reconcile()).toMatchObject({ retentionCredits: 0 });
    await capture(20, true);
    setDay(20.1);
    expect(await transferSwapService.reconcile()).toMatchObject({ retentionCredits: 2 });
    expect(await transferSwapService.reconcile()).toMatchObject({ moveCredits: 0, retentionCredits: 0 });
    expect(await balances()).toEqual([58, 34]);

    const wallet = await openDusk(ME);
    expect(field(wallet.first, "Available balance")).toBe("58 Duskits");
    expect(field(wallet.first, "Lifetime earned")).toBe("58 Duskits");
    expect(field(wallet.first, "Recent transactions")).toContain("retained for 14 days");
  });

  it("keeps another server's wallet, quest and transfers separate and off", async () => {
    setDay(0);
    await openDusk(ME);
    await compliantWar(1, 1, MINE, CLAN_A);
    setDay(5);
    await earn();

    const elsewhere = await openDusk(ME, OTHER_GUILD);
    expect(elsewhere.first).toMatchObject({ content: "Duskits are not enabled in this server yet.", components: [] });
    expect(await admin.duskGuildEnrollment.count({ where: { guildId: OTHER_GUILD } })).toBe(0);
    expect(await admin.duskWallet.count({ where: { guildId: OTHER_GUILD } })).toBe(0);
    expect((await runDuskEarnings({ guildId: OTHER_GUILD })).status).toBe("DISABLED");
    expect(await balances()).toEqual([4, 0]);
    expect(await balances(OTHER_GUILD)).toEqual([0, 0]);
  });
});
