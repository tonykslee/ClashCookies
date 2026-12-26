import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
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
 * Real PostgreSQL scenarios for transfer swaps (#2605). Rosters are synthetic and stand in for the persisted feed;
 * ownership, swaps, sync captures, Home and the ledger are real rows. Skipped unless TRANSFER_SWAP_PG_TEST_URL names
 * a disposable loopback database.
 */
const context = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/services/CompoActualStateService", () => ({ loadCompoActualStateContext: context.load }));
/** Syncs whose CWL timing is unresolved; every other sync is classified by the real rule. */
const cwlUnknown = vi.hoisted(() => new Set<number>());
vi.mock("../src/services/ClanHomeMembershipService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/ClanHomeMembershipService")>();
  return {
    ...actual,
    classifyCwlBoundary: (...args: Parameters<typeof actual.classifyCwlBoundary>) =>
      cwlUnknown.has(args[0].getTime()) ? "UNKNOWN" : actual.classifyCwlBoundary(...args),
  };
});

import { dozzleLog } from "../src/helper/dozzleLogger";
import { prisma } from "../src/prisma";
import { cwlAllianceActivityService } from "../src/services/CwlAllianceActivityService";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import { readTransferHold, releaseTransferHold, setTransferHold } from "../src/services/TransferHold";
import { TransferHubService } from "../src/services/TransferHubService";
import { listTransferControls, setTransferControl } from "../src/services/TransferControls";
import { TransferSwapService } from "../src/services/TransferSwapService";
import { listSwapPausedPlayerTags } from "../src/services/TransferSwapState";
import { enableDuskGuildEconomyDatabaseAuthority, updateDuskGuildEconomySettings } from "../src/services/DuskGuildEconomySettings";

const databaseUrl = process.env.TRANSFER_SWAP_PG_TEST_URL;
const BASE = "transfer_swap_test" as const;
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
  "BotSetting",
];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GUILD = "720000000000000001";
const OTHER_GUILD = "720000000000000002";
const ME = "111111111111111111";
const THEM = "222222222222222222";
const STRANGER = "333333333333333333";
const MINE = transferTag("P", SWAP_INDEX_A);
const THEIRS = transferTag("Y", SWAP_INDEX_B);

// Twenty days ago, so the 14-day retention window lies entirely in the past.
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
const NO_PAYOUT = { ...ENV, DUSK_TRANSFER_PAYOUT_GUILDS: "" } as NodeJS.ProcessEnv;

const references = { load: vi.fn() };
const service = new TransferSwapService(new TransferHubService(references, clock), clock);
const member = async () => true;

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
    clanName: clanTag,
    shortName: null,
    base: { memberCount: members.length, rosterCoverage: "complete", bucketCounts },
    members,
  };
}

/** A token-verified link and its ownership history, as the production triggers would record them. */
async function own(playerTag: string, discordUserId: string, recordedAt = at(-30 * 24)) {
  const proof = {
    discordUserId,
    verificationStatus: "VERIFIED" as const,
    verificationMethod: "PLAYER_API_TOKEN" as const,
    verifiedAt: recordedAt,
    verifiedByDiscordUserId: discordUserId,
  };
  await admin.playerLink.upsert({ where: { playerTag }, create: { playerTag, ...proof }, update: proof });
  const binding =
    (await admin.duskIdentityBinding.findUnique({ where: { discordUserId } })) ??
    (await admin.duskIdentityBinding.create({
      data: { discordUserId, identityId: (await admin.duskIdentity.create({ data: {} })).id },
    }));
  await admin.playerLinkOwnershipEvent.create({
    data: { playerTag, kind: "SET", ownerIdentityId: binding.identityId, ownerProven: true, recordedAt },
  });
}

/** One captured sync. `where` says which clan each swapped account was in; both clans always list 50 members. */
async function capture(
  syncTime: Date,
  where: { mine: string; theirs: string },
  options: { guildId?: string; feedAgeMs?: number; staleClanTag?: string } = {},
) {
  const guildId = options.guildId ?? GUILD;
  const rosters: Array<[string, string[]]> = [CLAN_A, CLAN_B].map((clanTag, index) => {
    const prefix = index ? "Y" : "P";
    const tags = Array.from({ length: 50 }, (_, i) => transferTag(prefix, i)).filter((tag) => tag !== MINE && tag !== THEIRS);
    if (where.mine === clanTag) tags.push(MINE);
    if (where.theirs === clanTag) tags.push(THEIRS);
    return [clanTag, tags];
  });
  await admin.syncClanReadinessSnapshot.createMany({
    data: rosters.map(([clanTag, tags]) => ({
      guildId,
      syncTime,
      clanTag,
      memberCount: tags.length,
      unresolvedWeightCount: 0,
      projectionComplete: true,
      sourceSyncedAt: new Date(
        syncTime.getTime() - (options.staleClanTag === clanTag ? 3 * HOUR : (options.feedAgeMs ?? 5 * 60 * 1000)),
      ),
      algorithmVersion: "test",
    })),
  });
  await admin.syncClanMemberSnapshot.createMany({
    data: rosters.flatMap(([clanTag, tags]) => tags.map((playerTag) => ({ guildId, syncTime, clanTag, playerTag }))),
  });
}

const STAYED = { mine: CLAN_A, theirs: CLAN_B };
const SWAPPED = { mine: CLAN_B, theirs: CLAN_A };

const propose = (discordUserId = ME, playerTag = MINE, counterpartPlayerTag = THEIRS) =>
  service.propose({ guildId: GUILD, discordUserId, playerTag, counterpartPlayerTag, isServerMember: member });
const accept = (swapId: string, discordUserId = THEM) =>
  service.accept({ guildId: GUILD, discordUserId, swapId, isServerMember: member });

async function acceptedSwap(): Promise<string> {
  const proposed = await propose();
  if (!proposed.ok) throw new Error(proposed.reason);
  const accepted = await accept(proposed.swapId);
  if (!accepted.ok) throw new Error(accepted.reason);
  return proposed.swapId;
}

const swapStatus = async (id: string) => (await admin.transferSwap.findUniqueOrThrow({ where: { id } })).status;
const balance = (discordUserId: string, guildId = GUILD) => duskLedgerService.getBalance(guildId, discordUserId);
const activeHome = async (playerTag: string) =>
  (await admin.clanHomeMembershipPeriod.findFirst({ where: { guildId: GUILD, playerTag, endedAtSyncTime: null } }))?.clanTag;
const paused = () => listSwapPausedPlayerTags(GUILD, now, ENV);
const retentionOf = async (playerTag: string) =>
  (await admin.transferSwapLeg.findFirstOrThrow({ where: { playerTag } })).retention;
const reconcileAt = async (hours: number) => {
  now = at(hours);
  return service.reconcile(ENV);
};
/** A sync that was scheduled, whether or not anything was captured at it. */
const scheduled = (syncTime: Date) =>
  admin.scheduledSyncPost.create({
    data: { guildId: GUILD, channelId: "c", createdByUserId: ME, roleId: "r", syncTime, publishAt: syncTime },
  });
const numbered = (syncNumber: number, syncTime: Date) =>
  admin.syncCycle.create({
    data: { guildId: GUILD, syncNumber, syncTime, resolvedAt: syncTime, resolutionSource: "ENDED_WAR_CANONICAL" },
  });

/** A verified swap: the first sync after acceptance is at hour 24, so the bonus is due at hour 360. */
async function verifiedSwap(): Promise<string> {
  const id = await acceptedSwap();
  await capture(at(24), SWAPPED);
  await reconcileAt(25);
  expect(await swapStatus(id)).toBe("VERIFIED");
  return id;
}

/** A leader's confirmed transfer: the source Home ends and a successor starts, both before the swap's sync. */
async function leaderMovesHome(db: Pick<PrismaClient, "clanHomeMembershipPeriod">, playerTag: string, clanTag: string) {
  await db.clanHomeMembershipPeriod.updateMany({
    where: { guildId: GUILD, playerTag, endedAtSyncTime: null },
    data: { endedAtSyncTime: at(-1), endReason: "TRANSFERRED" },
  });
  await db.clanHomeMembershipPeriod.create({
    data: {
      guildId: GUILD,
      playerTag,
      clanTag,
      startedAtSyncTime: at(-1),
      qualifiedAtSyncTime: at(-1),
      establishmentSource: "TRANSFER",
    },
  });
}

async function expectRefusedForHome(id: string) {
  expect(await swapStatus(id)).toBe("FAILED");
  expect((await admin.transferSwap.findUniqueOrThrow({ where: { id } })).closedReason).toBe("home_changed");
  expect(await admin.duskLedgerEntry.count()).toBe(0);
}

describe.skipIf(!databaseUrl)("transfer swaps against real PostgreSQL", () => {
  beforeEach(async () => {
    now = START;
    cwlUnknown.clear();
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value!);
    vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", `${GUILD}=${CLAN_A},${CLAN_B};${OTHER_GUILD}=${CLAN_A},${CLAN_B}`);
    references.load.mockReset().mockResolvedValue({ status: "ELIGIBLE", population: transferPopulation(), ageDays: 1 });
    context.load.mockReset().mockResolvedValue({
      clans: [clanContext(CLAN_A, "P", WEIGHTS_A), clanContext(CLAN_B, "Y", WEIGHTS_B)],
    });
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
    await admin.$executeRawUnsafe(
      `INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom")
       SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint,
         (SELECT oid::bigint FROM pg_database WHERE datname = current_database()),
         '${at(-60 * 24).toISOString()}'::timestamp`,
    );
    await own(MINE, ME);
    await own(THEIRS, THEM);
    const bindings = await admin.duskIdentityBinding.findMany({ where: { discordUserId: { in: [ME, THEM] } } });
    await admin.duskGuildEnrollment.createMany({
      data: bindings.map((binding) => ({ guildId: GUILD, identityId: binding.identityId })),
    });
    await admin.transferPreference.createMany({
      data: [
        { guildId: GUILD, playerTag: MINE, discordUserId: ME },
        { guildId: GUILD, playerTag: THEIRS, discordUserId: THEM },
      ],
    });
    // Two syncs in the current clan before proposing.
    await capture(at(-48), STAYED);
    await capture(at(-24), STAYED);
    await admin.clanHomeMembershipPeriod.createMany({
      data: [MINE, THEIRS].map((playerTag, index) => ({
        guildId: GUILD,
        playerTag,
        clanTag: index ? CLAN_B : CLAN_A,
        startedAtSyncTime: at(-48),
        qualifiedAtSyncTime: at(-24),
        establishmentSource: "AUTO_3_SYNC" as const,
      })),
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  it("needs both members, then verifies, moves Home and credits each member once", async () => {
    const proposed = await propose();
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    expect(await paused()).toEqual(new Set());
    expect((await accept(proposed.swapId, STRANGER)).ok).toBe(false);
    expect((await accept(proposed.swapId)).ok).toBe(true);
    expect(await paused()).toEqual(new Set([MINE, THEIRS]));

    now = at(25);
    await capture(at(24), SWAPPED);
    const first = await service.reconcile(ENV);
    const replay = await service.reconcile(ENV);

    expect(first).toMatchObject({ verified: 1, moveCredits: 2 });
    expect(replay).toMatchObject({ verified: 0, moveCredits: 0 });
    expect(await swapStatus(proposed.swapId)).toBe("VERIFIED");
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    expect([await activeHome(MINE), await activeHome(THEIRS)]).toEqual([CLAN_B, CLAN_A]);
    expect(await admin.clanHomeMembershipPeriod.count({ where: { endReason: "TRANSFERRED" } })).toBe(2);
    expect(await paused()).toEqual(new Set());
  });

  it("accepts ordinary linked accounts and preserves that accepted ownership mode when policy changes", async () => {
    await admin.playerLink.updateMany({
      where: { playerTag: { in: [MINE, THEIRS] } },
      data: { verificationStatus: "UNVERIFIED", verificationMethod: null, verifiedByDiscordUserId: null, verifiedAt: null },
    });
    await admin.playerLinkOwnershipEvent.updateMany({
      where: { playerTag: { in: [MINE, THEIRS] } },
      data: { ownerProven: false },
    });
    const id = await acceptedSwap();
    expect((await admin.transferSwap.findUniqueOrThrow({ where: { id } })).requireVerifiedOwnership).toBe(false);

    await enableDuskGuildEconomyDatabaseAuthority({ actor: ME, reason: "strict policy after accepted obligation", expectedImportedGuilds: [] });
    await updateDuskGuildEconomySettings({
      guildId: GUILD,
      expectedRevision: 0,
      actor: ME,
      reason: "strict policy applies to new account admissions",
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    });
    await capture(at(24), SWAPPED);
    await reconcileAt(25);

    expect(await swapStatus(id)).toBe("VERIFIED");
    expect(await balance(ME)).toBe(20);
    expect(await balance(THEM)).toBe(20);
  });

  it("logs each swap outcome without naming members or accounts", async () => {
    const info = vi.spyOn(dozzleLog, "info").mockImplementation(() => undefined);
    const id = await verifiedSwap();

    const lines = info.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[transfer-swap]"));
    expect(lines).toEqual([
      `[transfer-swap] event=proposed guild=${GUILD} swap=${id}`,
      `[transfer-swap] event=accepted guild=${GUILD} swap=${id}`,
      `[transfer-swap] event=verified guild=${GUILD} swap=${id} sync=${at(24).toISOString()}`,
      `[transfer-swap] event=move_reward guild=${GUILD} swap=${id} result=PAID`,
      `[transfer-swap] event=move_reward guild=${GUILD} swap=${id} result=PAID`,
    ]);
    info.mockRestore();
  });

  it("logs why a swap ended without a move", async () => {
    const info = vi.spyOn(dozzleLog, "info").mockImplementation(() => undefined);
    const id = await acceptedSwap();
    await capture(at(24), STAYED);
    await capture(at(48), STAYED);
    await reconcileAt(49);

    expect(info).toHaveBeenCalledWith(
      `[transfer-swap] event=closed guild=${GUILD} swap=${id} status=EXPIRED reason=not_moved_by_second_sync`,
    );
    info.mockRestore();
  });

  it("keeps a member's ended and verified swaps visible for 30 days", async () => {
    const id = await verifiedSwap();
    const listed = async (userId: string) => (await service.listForMember(GUILD, userId)).map((swap) => [swap.id, swap.status]);

    expect(await listed(ME)).toEqual([[id, "VERIFIED"]]);
    expect(await listed(THEM)).toEqual([[id, "VERIFIED"]]);
    expect(await listed(STRANGER)).toEqual([]);
    now = at(31 * 24);
    expect(await listed(ME)).toEqual([]);
  });

  it("finishes a payout interrupted after the first of the two credits", async () => {
    const id = await acceptedSwap();
    now = at(25);
    await capture(at(24), SWAPPED);
    const real = duskLedgerService.recordCappedEarning.bind(duskLedgerService);
    let calls = 0;
    const spy = vi.spyOn(duskLedgerService, "recordCappedEarning").mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error("injected");
      return real(...args);
    });
    await service.reconcile(ENV);
    spy.mockRestore();
    expect((await balance(ME)) + (await balance(THEM))).toBe(20);

    await service.reconcile(ENV);
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    expect(await swapStatus(id)).toBe("VERIFIED");
  });

  it("keeps the swap unverified and Home unchanged when the Home update fails", async () => {
    const id = await acceptedSwap();
    now = at(25);
    await capture(at(24), SWAPPED);
    // A second Home write that cannot succeed forces the transaction to roll back after the first account.
    await admin.$executeRawUnsafe(
      `CREATE FUNCTION fail_swap_home() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         IF NEW."playerTag" = '${THEIRS}' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`,
    );
    await admin.$executeRawUnsafe(
      `CREATE TRIGGER fail_swap_home BEFORE INSERT ON "ClanHomeMembershipPeriod" FOR EACH ROW EXECUTE FUNCTION fail_swap_home()`,
    );
    try {
      await service.reconcile(ENV);
      expect(await swapStatus(id)).toBe("ACCEPTED");
      expect([await activeHome(MINE), await activeHome(THEIRS)]).toEqual([CLAN_A, CLAN_B]);
      expect(await balance(ME)).toBe(0);
    } finally {
      await admin.$executeRawUnsafe(`DROP TRIGGER fail_swap_home ON "ClanHomeMembershipPeriod"`);
      await admin.$executeRawUnsafe(`DROP FUNCTION fail_swap_home()`);
    }
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("VERIFIED");
  });

  it.each([
    ["only one account moves", { mine: CLAN_B, theirs: CLAN_B }],
    ["neither moves", STAYED],
  ])("expires after the second sync when %s", async (_label, where) => {
    const id = await acceptedSwap();
    await capture(at(24), where);
    now = at(25);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("ACCEPTED");
    await capture(at(48), where);
    now = at(49);
    await service.reconcile(ENV);
    // A later sync cannot revive it.
    await capture(at(72), SWAPPED);
    now = at(73);
    await service.reconcile(ENV);

    expect(await swapStatus(id)).toBe("EXPIRED");
    expect([await activeHome(MINE), await activeHome(THEIRS)]).toEqual([CLAN_A, CLAN_B]);
    expect([await balance(ME), await balance(THEM)]).toEqual([0, 0]);
    expect(await paused()).toEqual(new Set());
  });

  it("verifies at the second sync when the first capture is stale", async () => {
    const id = await acceptedSwap();
    await capture(at(24), SWAPPED, { feedAgeMs: 3 * HOUR });
    now = at(25);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("ACCEPTED");
    await capture(at(48), SWAPPED);
    now = at(49);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("VERIFIED");
  });

  it("does not count syncs while CWL timing is unresolved, and ends the swap after 14 days", async () => {
    const id = await acceptedSwap();
    const season = at(24).toISOString().slice(0, 7);
    for (const month of new Set([season, at(15 * 24).toISOString().slice(0, 7)])) {
      await admin.cwlTrackedClan.create({ data: { season: month, tag: CLAN_A } });
    }
    await capture(at(24), SWAPPED);
    now = at(25);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("ACCEPTED");
    now = at(14 * 24 + 1);
    expect(await paused()).toEqual(new Set());
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("EXPIRED");
  });

  it("fails the swap without paying when an account is relinked after acceptance", async () => {
    const id = await acceptedSwap();
    await own(THEIRS, STRANGER, at(2));
    await capture(at(24), SWAPPED);
    now = at(25);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("FAILED");
    expect(await balance(ME)).toBe(0);
    expect(await activeHome(MINE)).toBe(CLAN_A);
    expect(await paused()).toEqual(new Set());
  });

  it("refuses a second acceptance after ownership went away and came back", async () => {
    const proposed = await propose();
    if (!proposed.ok) throw new Error(proposed.reason);
    await own(MINE, STRANGER, at(1));
    await own(MINE, ME, at(2));
    now = at(3);
    expect(await accept(proposed.swapId)).toEqual({ ok: false, reason: "ownership_unverified" });
  });

  it("rechecks membership, eligibility, scoring and expiry at the second acceptance", async () => {
    const proposed = await propose();
    if (!proposed.ok) throw new Error(proposed.reason);
    const gone = await service.accept({
      guildId: GUILD,
      discordUserId: THEM,
      swapId: proposed.swapId,
      isServerMember: async () => false,
    });
    expect(gone).toEqual({ ok: false, reason: "not_server_member" });

    context.load.mockResolvedValueOnce({
      clans: [clanContext(CLAN_A, "P", WEIGHTS_A), clanContext(CLAN_B, "Y", WEIGHTS_B.slice(0, 49))],
    });
    expect(await accept(proposed.swapId)).toEqual({ ok: false, reason: "not_eligible" });
    references.load.mockResolvedValueOnce({ status: "UNAVAILABLE" });
    expect(await accept(proposed.swapId)).toEqual({ ok: false, reason: "not_eligible" });

    now = at(48);
    expect(await accept(proposed.swapId)).toEqual({ ok: false, reason: "not_available" });
    expect(await swapStatus(proposed.swapId)).toBe("PROPOSED");
  });

  it("lets only one of several concurrent acceptances claim the clans", async () => {
    const otherMine = transferTag("P", SWAP_INDEX_A - 1);
    await own(otherMine, STRANGER);
    const strangerBinding = await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId: STRANGER } });
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId: strangerBinding.identityId } });
    await admin.transferPreference.create({ data: { guildId: GUILD, playerTag: otherMine, discordUserId: STRANGER } });
    await admin.syncClanMemberSnapshot.createMany({ data: [], skipDuplicates: true });
    const first = await propose();
    const second = await propose(STRANGER, otherMine, THEIRS);
    if (!first.ok || !second.ok) throw new Error("both proposals should be open");

    const results = await Promise.all([accept(first.swapId), accept(second.swapId), accept(first.swapId)]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await admin.transferSwap.count({ where: { status: "ACCEPTED" } })).toBe(1);
  });

  it("allows one open proposal per member", async () => {
    const results = await Promise.all([propose(), propose()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("neither offers nor pays a member rewarded in the last 30 days", async () => {
    const id = await acceptedSwap();
    await duskLedgerService.recordEarning({
      guildId: GUILD,
      discordUserId: ME,
      amount: 20,
      sourceEventType: "transfer-swap",
      sourceEventId: "an-earlier-swap",
      idempotencyKey: "dusk-transfer:move:an-earlier-swap",
      reason: "Earlier swap",
    });
    now = at(25);
    await capture(at(24), SWAPPED);
    await service.reconcile(ENV);

    expect(await swapStatus(id)).toBe("VERIFIED");
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    const skipped = await admin.transferSwapLeg.findFirstOrThrow({ where: { swapId: id, playerTag: MINE } });
    expect(skipped.moveReward).toBe("SKIPPED");
    expect((await propose()).ok).toBe(false);
  });

  it("moves Home but pays nothing while payout is off, and never back-pays an earlier swap", async () => {
    vi.stubEnv("DUSK_TRANSFER_PAYOUT_GUILDS", "");
    const id = await acceptedSwap();
    now = at(25);
    await capture(at(24), SWAPPED);
    await service.reconcile(NO_PAYOUT);
    expect(await swapStatus(id)).toBe("VERIFIED");
    expect(await activeHome(MINE)).toBe(CLAN_B);
    expect(await balance(ME)).toBe(0);
    await service.reconcile({ ...ENV, DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD}=${at(1).toISOString()}` });
    expect(await balance(ME)).toBe(0);
  });

  describe("operator hold", () => {
    const by = { actor: "operator", reason: "incident" };

    it("stops offers and new proposals until released", async () => {
      await setTransferHold("offers", by);

      expect(await propose()).toEqual({ ok: false, reason: "paused" });
      const hub = new TransferHubService(references, clock);
      expect(await hub.getPreview(GUILD, ME)).toMatchObject({ status: "paused", offers: [] });

      await releaseTransferHold("offers", by);
      expect((await propose()).ok).toBe(true);
    });

    it("stops acceptance and keeps the proposal open", async () => {
      const proposed = await propose();
      if (!proposed.ok) throw new Error(proposed.reason);
      await setTransferHold("acceptance", by);

      expect(await accept(proposed.swapId)).toEqual({ ok: false, reason: "paused" });
      expect(await swapStatus(proposed.swapId)).toBe("PROPOSED");

      await releaseTransferHold("acceptance", by);
      expect((await accept(proposed.swapId)).ok).toBe(true);
    });

    it("holds payout while verification continues, then pays each reward exactly once", async () => {
      await setTransferHold("payout", by);
      const id = await verifiedSwap();

      expect(await activeHome(MINE)).toBe(CLAN_B);
      expect([await balance(ME), await balance(THEM)]).toEqual([0, 0]);

      await releaseTransferHold("payout", by);
      await reconcileAt(26);
      await reconcileAt(27);
      expect(await swapStatus(id)).toBe("VERIFIED");
      expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    });

    it("does not lose a reward to the 30-day limit when swaps 30 days apart are released together", async () => {
      await setTransferHold("payout", by);
      const id = await verifiedSwap();
      const earlier = new Date(at(24).getTime() - 31 * DAY);
      await admin.transferSwap.create({
        data: {
          id: "earlier-swap",
          guildId: GUILD,
          status: "VERIFIED",
          proposerDiscordUserId: ME,
          counterpartDiscordUserId: STRANGER,
          referenceGenerationId: "g",
          proposalExpiresAt: earlier,
          acceptedAt: earlier,
          verifiedAt: earlier,
          verifiedSyncTime: earlier,
              paidRewardAtAcceptance: true,
              paidRewardStartsAt: at(-90 * 24),
              rewardPolicyVersion: "transfer-swap-reward-v1",
          legs: {
            create: {
              playerTag: MINE,
              discordUserId: ME,
              identityId: (await admin.transferSwapLeg.findFirstOrThrow({ where: { swapId: id, playerTag: MINE } })).identityId,
              fromClanTag: CLAN_B,
              toClanTag: CLAN_A,
              acceptedAt: earlier,
              retention: "FAILED",
            },
          },
        },
      });

      await releaseTransferHold("payout", by);
      now = at(26);
      await service.reconcile({ ...ENV, DUSK_TRANSFER_PAYOUT_GUILDS: `${GUILD}=${at(-90 * 24).toISOString()}` });

      expect(await balance(ME)).toBe(40);
    });

    it("holds every step when the stored state cannot be read", async () => {
      await admin.botSetting.create({ data: { key: "dusk_transfer_hold", value: "{not json" } });

      expect(await readTransferHold()).toEqual({ offers: true, acceptance: true, payout: true });
      expect(await propose()).toEqual({ ok: false, reason: "paused" });
    });

    it("does not report a hold as set while an acceptance that read the old state is still writing", async () => {
      let finishWriter!: () => void;
      const writing = new Promise<void>((resolve) => (finishWriter = resolve));
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const writer = admin.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('dusk-transfer-hold'))`;
        held();
        await writing;
      });
      await holding;
      let set = false;
      const setting = setTransferHold("acceptance", by).then(() => (set = true));
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(set).toBe(false);
      finishWriter();
      await Promise.all([writer, setting]);
      expect(set).toBe(true);
    });
  });

  describe("clan pause and account lock", () => {
    const by = { actorDiscordUserId: STRANGER, reason: "war week" };
    const pause = (kind: "clan" | "account", tag: string, on = true) =>
      setTransferControl({ guildId: GUILD, kind, tag, on, ...by });

    it.each([
      ["a clan pause", "clan" as const, CLAN_B],
      ["an account lock", "account" as const, THEIRS],
    ])("blocks new proposals under %s until it is lifted", async (_name, kind, tag) => {
      await pause(kind, tag);

      expect((await propose()).ok).toBe(false);
      const hub = new TransferHubService(references, clock);
      expect(await hub.getPreview(GUILD, ME)).toMatchObject({ offers: [] });

      await pause(kind, tag, false);
      expect((await propose()).ok).toBe(true);
    });

    it("blocks the acceptance of a proposal made before the pause", async () => {
      const proposed = await propose();
      if (!proposed.ok) throw new Error(proposed.reason);
      await pause("clan", CLAN_A);

      expect((await accept(proposed.swapId)).ok).toBe(false);
      expect(await swapStatus(proposed.swapId)).toBe("PROPOSED");
    });

    it("lets an already accepted swap verify and pay", async () => {
      const id = await acceptedSwap();
      await pause("clan", CLAN_A);
      await pause("account", MINE);
      await capture(at(24), SWAPPED);
      await reconcileAt(25);

      expect(await swapStatus(id)).toBe("VERIFIED");
      expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    });

    it("records who paused and why, per server", async () => {
      await pause("clan", CLAN_A);

      expect((await listTransferControls(GUILD)).clans[CLAN_A]).toMatchObject({ actor: STRANGER, reason: "war week" });
      expect((await listTransferControls(OTHER_GUILD)).clans).toEqual({});
    });
  });

  describe("qualifying-pair check before activation", () => {
    const survey = () => new TransferHubService(references, clock).surveyQualifyingPairs(GUILD, [CLAN_A, CLAN_B]);
    const written = async () => [
      await admin.transferPreference.count(),
      await admin.transferSwap.count(),
      await admin.duskIdentity.count(),
      await admin.duskWallet.count(),
      await admin.botSetting.count(),
    ];

    it("finds the real pair with nobody opted in and every setting unset, and writes nothing", async () => {
      await admin.transferPreference.deleteMany();
      vi.stubEnv("DUSK_TRANSFER_GUILD_CLANS", "");
      vi.stubEnv("DUSK_TRANSFER_ACCEPT_GUILDS", "");
      const before = await written();

      const result = await survey();

      expect(result.status).toBe("ok");
      expect(result.pairs.map((pair) => pair.moves.map((move) => move.playerTag).sort())).toEqual([[MINE, THEIRS].sort()]);
      expect(await written()).toEqual(before);
    });

    it("reports why no pair qualifies", async () => {
      await admin.playerLink.update({ where: { playerTag: THEIRS }, data: { verificationStatus: "REVOKED" } });

      // A revoked default-mode link is unavailable; token proof is only named when strict policy requires it.
      expect(await survey()).toMatchObject({ pairs: [], excluded: { account_link_unavailable: 1 } });
    });
  });

  it("is off by default", async () => {
    vi.stubEnv("DUSK_TRANSFER_ACCEPT_GUILDS", "");
    expect(await propose()).toEqual({ ok: false, reason: "disabled" });
    expect(await service.reconcile({ ...ENV, DUSK_TRANSFER_ACCEPT_GUILDS: "" })).toMatchObject({ verified: 0 });
  });

  it("pays the retention bonus once, at the first sync 14 days after verification", async () => {
    const id = await verifiedSwap();
    await capture(at(10 * 24), SWAPPED);
    await reconcileAt(10 * 24 + 1);
    expect(await balance(ME)).toBe(20);

    await capture(at(15 * 24 + 1), SWAPPED);
    await reconcileAt(15 * 24 + 2);
    await service.reconcile(ENV);
    expect([await balance(ME), await balance(THEM)]).toEqual([30, 30]);
    expect(await swapStatus(id)).toBe("VERIFIED");
  });

  it("never pays from a later sync when the closing sync is stale", async () => {
    await verifiedSwap();
    await capture(at(15 * 24 + 1), SWAPPED, { feedAgeMs: 3 * HOUR });
    await capture(at(16 * 24), SWAPPED);
    await reconcileAt(16 * 24 + 1);
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
    expect(await retentionOf(MINE)).toBe("PENDING");
  });

  it.each([
    ["pays", SWAPPED, "PAID", 30],
    ["fails", STAYED, "FAILED", 20],
  ] as const)("holds the bonus for a missing middle sync and %s when it appears", async (_label, where, status, total) => {
    await verifiedSwap();
    await scheduled(at(10 * 24));
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([20, "PENDING"]);

    await capture(at(10 * 24), where);
    await reconcileAt(15 * 24 + 2);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([total, status]);
  });

  it("waits until numbered syncs run without a gap up to the closing sync", async () => {
    await verifiedSwap();
    await numbered(100, at(24));
    await capture(at(15 * 24), SWAPPED);
    await numbered(101, at(10 * 24));
    await capture(at(10 * 24), SWAPPED);
    // The closing sync has no number yet.
    await reconcileAt(15 * 24 + 1);
    expect(await retentionOf(MINE)).toBe("PENDING");

    // 102 was never observed.
    await numbered(103, at(15 * 24));
    await reconcileAt(15 * 24 + 2);
    expect(await retentionOf(MINE)).toBe("PENDING");

    await numbered(102, at(12 * 24));
    await reconcileAt(15 * 24 + 3);
    // Numbered but not captured is still missing.
    expect(await retentionOf(MINE)).toBe("PENDING");
    await capture(at(12 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 4);
    expect([await balance(ME), await balance(THEM)]).toEqual([30, 30]);
  });

  it("does not require or judge a CWL sync", async () => {
    await verifiedSwap();
    vi.spyOn(cwlAllianceActivityService, "getCwlWindow").mockResolvedValue({
      hasTrackedCwlClans: true,
      resolvedEventCount: 1,
      unresolvedCwlClans: [],
      startTimingResolved: true,
      startsAt: at(10 * 24 - 1),
      endsAt: at(10 * 24 + 1),
    } as never);
    await capture(at(10 * 24), STAYED);
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    vi.mocked(cwlAllianceActivityService.getCwlWindow).mockRestore();
    expect([await balance(ME), await balance(THEM)]).toEqual([30, 30]);
  });

  it.each([
    ["pays", SWAPPED, "PAID", 30],
    ["fails", STAYED, "FAILED", 20],
  ] as const)("holds the bonus while a middle sync has unknown CWL timing and %s once resolved", async (_label, where, status, total) => {
    await verifiedSwap();
    cwlUnknown.add(at(10 * 24).getTime());
    await capture(at(10 * 24), where);
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([20, "PENDING"]);

    cwlUnknown.clear();
    await reconcileAt(15 * 24 + 2);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([total, status]);
  });

  it("does not let a later sync close retention while the closing sync has unknown CWL timing", async () => {
    await verifiedSwap();
    cwlUnknown.add(at(15 * 24).getTime());
    await capture(at(15 * 24), SWAPPED);
    await capture(at(16 * 24), SWAPPED);
    await reconcileAt(16 * 24 + 1);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([20, "PENDING"]);
  });

  it("requires numbering through the closing sync when it existed at verification and then stopped", async () => {
    await numbered(100, at(24));
    await verifiedSwap();
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    expect([await balance(ME), await retentionOf(MINE)]).toEqual([20, "PENDING"]);

    await numbered(101, at(15 * 24));
    await reconcileAt(15 * 24 + 2);
    expect([await balance(ME), await balance(THEM)]).toEqual([30, 30]);
  });

  it("treats a sighting elsewhere from a stale roster as unknown, not as leaving", async () => {
    await verifiedSwap();
    await capture(at(10 * 24), STAYED, { staleClanTag: CLAN_A });
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    // Mine was listed in the stale clan; theirs in the fresh one, which is a confirmed departure.
    expect([await retentionOf(MINE), await retentionOf(THEIRS)]).toEqual(["PENDING", "FAILED"]);
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 20]);
  });

  it("fails the bonus of an account relinked during retention", async () => {
    await verifiedSwap();
    await own(MINE, STRANGER, at(5 * 24));
    await capture(at(15 * 24), SWAPPED);
    await reconcileAt(15 * 24 + 1);
    expect([await retentionOf(MINE), await retentionOf(THEIRS)]).toEqual(["FAILED", "PAID"]);
    expect([await balance(ME), await balance(STRANGER), await balance(THEM)]).toEqual([20, 0, 30]);
  });

  it("does not overwrite a Home a leader is confirming while the swap verifies", async () => {
    const id = await acceptedSwap();
    await capture(at(24), SWAPPED);
    now = at(25);
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => (commit = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    // The second account's Home, so the first one's change has to be rolled back.
    const leader = admin.$transaction(
      async (tx) => {
        await leaderMovesHome(tx, THEIRS, "#2LLL");
        held();
        await gate;
      },
      { timeout: 20_000 },
    );
    await holding;
    let settled = false;
    const run = service.reconcile(ENV).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
    commit();
    await Promise.all([leader, run]);

    await expectRefusedForHome(id);
    expect([await activeHome(MINE), await activeHome(THEIRS)]).toEqual([CLAN_A, "#2LLL"]);
  });

  it("does not end a Home period that began after the sync a late run verifies", async () => {
    const id = await acceptedSwap();
    await capture(at(24), SWAPPED);
    await admin.clanHomeMembershipPeriod.updateMany({
      where: { guildId: GUILD, playerTag: MINE },
      data: { startedAtSyncTime: at(48) },
    });
    await reconcileAt(72);
    await expectRefusedForHome(id);
    expect([await activeHome(MINE), await activeHome(THEIRS)]).toEqual([CLAN_A, CLAN_B]);
  });

  it("respects a Keep Home decision made after both accepted", async () => {
    const id = await acceptedSwap();
    const home = await admin.clanHomeMembershipPeriod.findFirstOrThrow({ where: { playerTag: MINE } });
    await admin.clanHomeTransferCandidate.create({
      data: {
        guildId: GUILD,
        playerTag: MINE,
        homeMembershipPeriodId: home.id,
        fromClanTag: CLAN_A,
        toClanTag: CLAN_B,
        startedAtSyncTime: at(-48),
        qualifiedAtSyncTime: at(-24),
        status: "KEPT_HOME",
        decidedAt: at(1),
      },
    });
    await capture(at(24), SWAPPED);
    await reconcileAt(25);
    await expectRefusedForHome(id);
    expect(await activeHome(MINE)).toBe(CLAN_A);
  });

  it.each([
    ["replaces the automatic Home of the clan being left", "AUTO_3_SYNC", "VERIFIED"],
    ["keeps any other Home that appeared", "TRANSFER", "FAILED"],
  ] as const)("with no Home at acceptance, %s", async (_label, establishmentSource, status) => {
    await admin.clanHomeMembershipPeriod.deleteMany({ where: { playerTag: MINE } });
    const id = await acceptedSwap();
    await admin.clanHomeMembershipPeriod.create({
      data: {
        guildId: GUILD,
        playerTag: MINE,
        clanTag: CLAN_A,
        startedAtSyncTime: at(-48),
        qualifiedAtSyncTime: at(-24),
        establishmentSource,
      },
    });
    await capture(at(24), SWAPPED);
    await reconcileAt(25);
    expect(await swapStatus(id)).toBe(status);
    expect(await activeHome(MINE)).toBe(status === "VERIFIED" ? CLAN_B : CLAN_A);
  });

  it("forfeits the bonus of the one member who was seen elsewhere", async () => {
    await acceptedSwap();
    await capture(at(24), SWAPPED);
    await capture(at(5 * 24), { mine: CLAN_A, theirs: CLAN_A });
    await capture(at(16 * 24), SWAPPED);
    now = at(16 * 24 + 1);
    await service.reconcile(ENV);
    expect([await balance(ME), await balance(THEM)]).toEqual([20, 30]);
  });

  it("uses only its own server's syncs and wallets", async () => {
    const id = await acceptedSwap();
    await capture(at(24), SWAPPED, { guildId: OTHER_GUILD });
    now = at(25);
    await service.reconcile(ENV);
    expect(await swapStatus(id)).toBe("ACCEPTED");
    expect(
      await service.accept({ guildId: OTHER_GUILD, discordUserId: THEM, swapId: id, isServerMember: member }),
    ).toMatchObject({ ok: false });

    await capture(at(48), SWAPPED);
    now = at(49);
    await service.reconcile(ENV);
    expect(await balance(ME)).toBe(20);
    expect(await balance(ME, OTHER_GUILD)).toBe(0);
  });
});
