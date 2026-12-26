import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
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
 * The live-pilot path of #2605 with nothing between the persisted clan feed and the wallet replaced: the scheduled
 * sync capture writes the evidence that swap verification and retention read. Only the composition reference is
 * synthetic. Skipped unless TRANSFER_PILOT_PG_TEST_URL names a disposable loopback database.
 */
import { prisma } from "../src/prisma";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import {
  computeClanMembersSnapshotHash,
  toPersistedClanMembersSnapshotRow,
} from "../src/services/fwa-feeds/clanMembersSnapshot";
import { SyncClanGoalService } from "../src/services/SyncClanGoalService";
import { TransferHubService } from "../src/services/TransferHubService";
import { TransferSwapService } from "../src/services/TransferSwapService";

const databaseUrl = process.env.TRANSFER_PILOT_PG_TEST_URL;
const BASE = "transfer_pilot_test" as const;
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
  "FwaClanMemberCurrent",
  "FwaFeedSyncState",
  "TrackedClan",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskGuildEnrollment",
  "DuskIdentity",
  "DuskRewardPolicyVersion",
];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GUILD = "pilot-guild";
const ME = "111111111111111111";
const THEM = "222222222222222222";
const MINE = transferTag("P", SWAP_INDEX_A);
const THEIRS = transferTag("Y", SWAP_INDEX_B);

const START = new Date(Math.floor(Date.now() / HOUR) * HOUR - 20 * DAY);
const at = (hours: number) => new Date(START.getTime() + hours * HOUR);
let now = START;
const clock = () => now;

const ENV = {
  DUSK_TRANSFER_ACCEPT_GUILDS: GUILD,
  DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD}=${at(-24).toISOString()}`,
  POLLING_MODE: "active",
  DEPLOY_ENV: "production",
} as NodeJS.ProcessEnv;

const references = { load: vi.fn() };
const service = new TransferSwapService(new TransferHubService(references, clock), clock);
const member = async () => true;

/**
 * Replaces both persisted rosters and their feed state, as a feed refresh five minutes before `syncTime` would.
 * Roster coverage is judged against the wall clock, so the fake date follows the sync.
 */
async function refreshFeed(syncTime: Date, where: { mine: string; theirs: string }) {
  const sourceSyncedAt = new Date(syncTime.getTime() - 5 * 60 * 1000);
  const base = [
    { clanTag: CLAN_A, members: transferMembers("P", WEIGHTS_A) },
    { clanTag: CLAN_B, members: transferMembers("Y", WEIGHTS_B) },
  ];
  const all = base.flatMap((clan) =>
    clan.members.map((row) => ({
      ...row,
      clanTag: row.playerTag === MINE ? where.mine : row.playerTag === THEIRS ? where.theirs : clan.clanTag,
    })),
  );
  await admin.fwaClanMemberCurrent.deleteMany();
  await admin.fwaClanMemberCurrent.createMany({
    data: all.map((row) => ({
      clanTag: row.clanTag,
      playerTag: row.playerTag,
      playerName: row.playerTag,
      role: "member",
      weight: row.weight,
      townHall: 17,
      sourceSyncedAt,
    })),
  });
  await admin.fwaFeedSyncState.deleteMany();
  for (const { clanTag } of base) {
    const rows = await admin.fwaClanMemberCurrent.findMany({ where: { clanTag } });
    await admin.fwaFeedSyncState.create({
      data: {
        feedType: "CLAN_MEMBERS",
        scopeType: "CLAN_TAG",
        scopeKey: clanTag,
        lastAttemptAt: sourceSyncedAt,
        lastSuccessAt: sourceSyncedAt,
        lastStatus: "SUCCESS",
        lastRowCount: rows.length,
        lastContentHash: computeClanMembersSnapshotHash(rows.map((row) => toPersistedClanMembersSnapshotRow(row))),
      },
    });
  }
  vi.setSystemTime(new Date(syncTime.getTime() + 10_000));
}

/** Schedules one sync and lets the production capture record it ten seconds after it happens. */
async function syncHappens(hours: number, where: { mine: string; theirs: string }) {
  const syncTime = at(hours);
  await refreshFeed(syncTime, where);
  await admin.scheduledSyncPost.create({
    data: { guildId: GUILD, channelId: "c", createdByUserId: ME, roleId: "r", syncTime, publishAt: syncTime },
  });
  const captureNow = new Date(syncTime.getTime() + 10_000);
  const capture = new SyncClanGoalService({} as never, { getChannelId: async () => null } as never, () => captureNow);
  const summary = await capture.runCycle(captureNow);
  expect(summary.membershipRowsCaptured).toBe(100);
}

const STAYED = { mine: CLAN_A, theirs: CLAN_B };
const SWAPPED = { mine: CLAN_B, theirs: CLAN_A };

async function own(playerTag: string, discordUserId: string) {
  const recordedAt = at(-30 * 24);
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
  await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId: identity.id, enrolledAt: recordedAt } });
  await admin.playerLinkOwnershipEvent.create({
    data: { playerTag, kind: "SET", ownerIdentityId: identity.id, ownerProven: true, recordedAt },
  });
}

describe.skipIf(!databaseUrl)("transfer pilot path against real PostgreSQL", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    now = START;
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value!);
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", `${GUILD}=${CLAN_A},${CLAN_B}`);
    references.load.mockReset().mockResolvedValue({ status: "ELIGIBLE", population: transferPopulation(), ageDays: 1 });
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
    await admin.$executeRawUnsafe(
      `INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom")
       SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint,
         (SELECT oid::bigint FROM pg_database WHERE datname = current_database()),
         '${at(-60 * 24).toISOString()}'::timestamp`,
    );
    await admin.trackedClan.createMany({ data: [{ tag: CLAN_A, name: "Alpha" }, { tag: CLAN_B, name: "Bravo" }] });
    await own(MINE, ME);
    await own(THEIRS, THEM);
    await admin.transferPreference.createMany({
      data: [
        { guildId: GUILD, playerTag: MINE, discordUserId: ME },
        { guildId: GUILD, playerTag: THEIRS, discordUserId: THEM },
      ],
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  it("takes a swap from real sync captures through verification and the 14-day bonus", async () => {
    await syncHappens(-48, STAYED);
    await syncHappens(-24, STAYED);
    await refreshFeed(START, STAYED);

    const proposed = await service.propose({
      guildId: GUILD,
      discordUserId: ME,
      playerTag: MINE,
      counterpartPlayerTag: THEIRS,
      isServerMember: member,
    });
    if (!proposed.ok) throw new Error(proposed.reason);
    const accepted = await service.accept({
      guildId: GUILD,
      discordUserId: THEM,
      swapId: proposed.swapId,
      isServerMember: member,
    });
    expect(accepted.ok).toBe(true);

    await syncHappens(24, SWAPPED);
    now = at(25);
    expect(await service.reconcile(ENV)).toMatchObject({ verified: 1, moveCredits: 2, retentionCredits: 0 });

    // The +10 needs every captured sync up to the first one 14 days after verification.
    await syncHappens(192, SWAPPED);
    await syncHappens(360, SWAPPED);
    now = at(361);
    expect(await service.reconcile(ENV)).toMatchObject({ retentionCredits: 2 });

    for (const discordUserId of [ME, THEM]) {
      expect(await duskLedgerService.getBalance(GUILD, discordUserId)).toBe(30);
    }
  });
});
