import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { nativeRegenReviewId } from "../src/helper/nativeHeatMapRefLifecycle";
import { prisma } from "../src/prisma";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { NativeHeatMapRefRegenerationService } from "../src/services/NativeHeatMapRefRegenerationService";
import { NativeHeatMapReferencePublicationService } from "../src/services/NativeHeatMapReferencePublicationService";
import { NATIVE_REGEN_GATE_POLICY } from "../src/helper/nativeHeatMapRefLifecycle";

/**
 * Real PostgreSQL lock and transaction checks for native regeneration. Skipped unless
 * HEATMAPREF_REGEN_PG_TEST_URL is set. Its tables are emptied, so the target must be a local database
 * made for this purpose (see helpers/disposableDatabase.ts); anything else fails the file:
 *   createdb -h 127.0.0.1 -U <user> heatmapref_regen_test
 *   psql -h 127.0.0.1 -U <user> -d heatmapref_regen_test \
 *     -c "COMMENT ON DATABASE heatmapref_regen_test IS 'clashcookies:disposable-test-database'"
 *   DATABASE_URL=<that database> npx prisma db push --skip-generate
 *   HEATMAPREF_REGEN_PG_TEST_URL=<that database> npx vitest run tests/nativeHeatMapRefRegeneration.postgres.test.ts
 */
const databaseUrl = process.env.HEATMAPREF_REGEN_PG_TEST_URL;
if (databaseUrl) {
  // Checked before the shared Prisma client can be pointed at it.
  assertDisposableDatabaseUrl(databaseUrl);
  process.env.DATABASE_URL = databaseUrl;
}

const GUILD = "guild-pg";
const HOUR = 60 * 60 * 1000;

const RESET_TABLES = [
  "NativeHeatMapReferenceHead", "NativeHeatMapReferencePublicationEvent", "NativeHeatMapReferenceGeneration",
  "FwaWarMembersObservation", "FwaClanCatalog", "FwaFeedSyncState", "TrackedMessage", "BotSetting",
];

/** Verifies the connected database on every call, including the cleanup after a failed run. */
const reset = () => resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES);

async function seed() {
  const at = new Date(Date.now() - 2 * HOUR);
  for (let clan = 0; clan < 12; clan += 1) {
    const clanTag = `#PG${clan}`;
    const th19 = clan < 6 ? 2 : 10;
    const id = `obs-${clan}`;
    await prisma.fwaWarMembersObservation.create({
      data: {
        id, clanTag, rosterFingerprint: `${id}-roster`, sourceWarNo: 1,
        sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
        observationSchemaVersion: FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
        firstObservedAt: at, observedAt: at, ingestedAt: at,
        sourceUrl: "https://example.test",
        rawRowCount: 50, acceptedRowCount: 50, discardedRowCount: 0, parserAcceptedRowCount: 50, parserRejectedRowCount: 0,
        evidenceEligibleRowCount: 50, evidenceIneligibleRowCount: 0,
        rawWeightPresentCount: 50, rawWeightMissingCount: 0, rawWeightInvalidCount: 0,
        canonicalSourceFingerprint: `${id}-source`,
        structuralStatus: "VERIFIED", rosterCompletenessStatus: "VERIFIED", weightStatus: "VERIFIED",
        sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY, sourceQualityReasonCodes: [],
        members: { create: Array.from({ length: 50 }, (_, index) => ({ playerTag: `#P${clan}_${index}`, playerName: `p${index}`, memberFingerprint: `${id}-${index}`, position: index + 1, townHall: 18, rawWeight: index < th19 ? 181_000 : 171_000 })) },
        qualityEvidence: { create: [{
          evidenceSchemaVersion: FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
          sourceUrl: "https://example.test", rawRowCount: 50, acceptedRowCount: 50, discardedRowCount: 0, parserAcceptedRowCount: 50,
          parserRejectedRowCount: 0, evidenceEligibleRowCount: 50, evidenceIneligibleRowCount: 0, rawWeightPresentCount: 50,
          rawWeightMissingCount: 0, rawWeightInvalidCount: 0, canonicalSourceFingerprint: `${id}-source`,
          sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION, sourceWarNo: 1,
          firstObservedAt: at, observedAt: at, ingestedAt: at, sourceQualityFingerprint: `${id}-quality`,
          structuralStatus: "VERIFIED", rosterCompletenessStatus: "VERIFIED", weightStatus: "VERIFIED",
          sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY, sourceQualityReasonCodes: [],
        }] },
      },
    });
    await prisma.fwaClanCatalog.create({ data: { clanTag, name: clanTag, lastSeenAt: at, lastSyncedAt: at } });
    await prisma.fwaFeedSyncState.create({ data: { feedType: "WAR_MEMBERS", scopeType: "CLAN_TAG", scopeKey: clanTag, lastSuccessAt: at } });
  }
  const syncAt = Date.now() - 48 * HOUR;
  await prisma.trackedMessage.create({
    data: {
      guildId: GUILD, channelId: "channel", messageId: "post", featureType: "SYNC_TIME_POST", status: "EXPIRED",
      metadata: { syncTimeIso: new Date(syncAt).toISOString(), syncEpochSeconds: Math.floor(syncAt / 1000), roleId: "role", clans: [{ clanTag: "#2QG2C08UP", clanName: "Alpha", emojiInline: ":a:" }] },
    },
  });
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
const service = (publication = new NativeHeatMapReferencePublicationService(prisma)) =>
  new NativeHeatMapRefRegenerationService({ publication, gatePolicy: { ...NATIVE_REGEN_GATE_POLICY, minimumQualifiedClans: 5 } });
const tick = (instance = service()) => instance.runTick({ guildId: GUILD, pollingMode: "active" });

/** Publication whose commit guard can be observed or paused. */
function gatedPublication(gate: { before?: () => Promise<void>; after?: () => Promise<void> }) {
  const publication = new NativeHeatMapReferencePublicationService(prisma);
  const publish = publication.publish.bind(publication);
  publication.publish = (input) => publish({
    ...input,
    guard: async (tx) => {
      await gate.before?.();
      const reason = await input.guard!(tx);
      await gate.after?.();
      return reason;
    },
  });
  return publication;
}

async function approvedCycle() {
  await service().setMode("publish");
  await expect(tick()).resolves.toMatchObject({ status: "held" });
  const { state } = await service().readStatus();
  await expect(service().approveHold({ cycleId: state!.cycleId, reviewId: nativeRegenReviewId(state!.review!) })).resolves.toMatchObject({ approved: true });
}

const generationCount = () => prisma.nativeHeatMapReferenceGeneration.count();

describe.skipIf(!databaseUrl)("native regeneration against real PostgreSQL", () => {
  beforeEach(async () => { await reset(); await seed(); });
  afterAll(async () => { await reset(); await prisma.$disconnect(); });

  it("publishes one generation when ticks overlap", async () => {
    await approvedCycle();
    const results = await Promise.all([tick(), tick(), tick()]);
    expect(results.filter((result) => result.status === "published")).toHaveLength(1);
    expect(await generationCount()).toBe(1);
  });

  it("makes a mode change wait for an in-flight publication", async () => {
    await approvedCycle();
    const held = latch();
    const release = latch();
    const running = tick(service(gatedPublication({ after: async () => { held.release(); await release.promise; } })));
    await held.promise;
    let changed = false;
    const change = service().setMode("disabled").then(() => { changed = true; });
    await settle();
    expect(changed).toBe(false);
    release.release();
    await expect(running).resolves.toMatchObject({ status: "published" });
    await change;
    expect(changed).toBe(true);
  });

  it("does not publish after a mode change that committed first", async () => {
    await approvedCycle();
    const publication = gatedPublication({ before: () => service().setMode("disabled") });
    await expect(tick(service(publication))).resolves.toMatchObject({ status: "evaluated" });
    expect(await generationCount()).toBe(0);
  });

  it("waits for a concurrent sync-post replacement and rejects the superseded cycle", async () => {
    await approvedCycle();
    const locked = latch();
    const release = latch();
    const replacement = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GUILD})::bigint)`;
      await tx.trackedMessage.updateMany({ where: { guildId: GUILD }, data: { status: "DELETED" } });
      locked.release();
      await release.promise;
    });
    await locked.promise;
    let done = false;
    const running = tick(service(gatedPublication({}))).then((result) => { done = true; return result; });
    await settle();
    expect(done).toBe(false);
    release.release();
    await replacement;
    await expect(running).resolves.not.toMatchObject({ status: "published" });
    expect(await generationCount()).toBe(0);
  });
});
