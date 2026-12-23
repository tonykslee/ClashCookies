import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { nativeRegenReviewId } from "../src/helper/nativeHeatMapRefLifecycle";
import { prisma } from "../src/prisma";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { computeNativeReferenceCandidateContentFingerprint } from "../src/helper/nativeHeatMapRefCandidate";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { NativeHeatMapRefRegenerationService } from "../src/services/NativeHeatMapRefRegenerationService";
import {
  buildNativeHeatMapReferencePreview,
  NativeHeatMapReferencePublicationService,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { NATIVE_REGEN_GATE_POLICY } from "../src/helper/nativeHeatMapRefLifecycle";
import { seedHistoricalSeedLayoutHead } from "./helpers/historicalNativeGeneration";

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
const DAY = 24 * HOUR;

const RESET_TABLES = [
  "NativeHeatMapReferenceHead", "NativeHeatMapReferencePublicationEvent", "NativeHeatMapReferenceGeneration",
  "FwaWarMembersObservation", "FwaClanCatalog", "FwaFeedSyncState", "TrackedMessage", "BotSetting",
];

/** Verifies the connected database on every call, including the cleanup after a failed run. */
const reset = () => resetDisposableDatabase(prisma, databaseUrl!, RESET_TABLES);

/**
 * One clan whose only observation and quality revision are dated `at`. `listedAt` is its catalog sync time,
 * which every active clan shares.
 */
async function seedClan(clan: number, at: Date, listedAt: Date) {
    const clanTag = `#PG${clan}`;
    const th19 = clan % 12 < 6 ? 2 : 10;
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
    await prisma.fwaClanCatalog.create({ data: { clanTag, name: clanTag, lastSeenAt: listedAt, lastSyncedAt: listedAt } });
    await prisma.fwaFeedSyncState.create({ data: { feedType: "WAR_MEMBERS", scopeType: "CLAN_TAG", scopeKey: clanTag, lastSuccessAt: listedAt } });
}

/** A matchup-capture run for the clan's seeded observation. */
const seedRun = (clan: number, firstSeenAt: Date, lastSeenAt: Date) =>
  prisma.fwaMatchupSighting.create({
    data: {
      clanTag: `#PG${clan}`, opponentTag: "#OPPONENT", observationId: `obs-${clan}`, firstSeenAt, lastSeenAt,
      captureSchemaVersion: "matchup-sighting-v1", sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
      exactWarBindingStatus: "UNAVAILABLE", clanInCatalog: true, opponentInCatalog: false, opponentRegistryStatus: "NONE",
    },
  });

async function seed() {
  const at = new Date(Date.now() - 2 * HOUR);
  for (let clan = 0; clan < 12; clan += 1) await seedClan(clan, at, at);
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

  const generateAt = (evaluationAt: Date) =>
    new NativeHeatMapRefObservationCandidateService(prisma).generate({
      evaluationAt,
      eraPolicy: {
        policyId: "fwa-native-current-era",
        policyVersion: "explicit-window-v1",
        eraStartIso: new Date(evaluationAt.getTime() - 30 * DAY).toISOString(),
        eraEndIso: evaluationAt.toISOString(),
      },
    });
  const selectedByClan = (candidate: Awaited<ReturnType<typeof generateAt>>) =>
    new Map(candidate.observationAggregation!.selectedObservations.map((row) => [row.clanTag, row]));
  const publish = (candidate: Awaited<ReturnType<typeof generateAt>>, requestKey: string) =>
    new NativeHeatMapReferencePublicationService(prisma).publish({
      candidate,
      preview: buildNativeHeatMapReferencePreview(candidate, { requestKey }),
      requestKey,
      actorDiscordUserId: null,
      expectedGenerationId: null,
      expectedFenceToken: 0n,
    });

  it("reads old rosters through the matchup-capture relation and cannot rebuild an advanced confirmation", async () => {
    const now = Date.now();
    const longAgo = new Date(now - 40 * DAY);
    const startedInWindow = new Date(now - 5 * DAY);
    const lastSeen = new Date(now - HOUR);
    const { lastSeenAt: listedAt } = await prisma.fwaClanCatalog.findFirstOrThrow();
    for (const clan of [12, 13, 14, 15]) await seedClan(clan, longAgo, listedAt);
    await seedRun(12, longAgo, lastSeen); // one unbroken run
    await seedRun(13, startedInWindow, lastSeen);
    await seedRun(14, longAgo, new Date(now - 31 * DAY)); // ended before the window; clan 15 has no run

    const cutoff = new Date();
    const candidate = await generateAt(cutoff);
    const selected = selectedByClan(candidate);
    expect(selected.get("#PG12")).toMatchObject({ status: "QUALIFYING", lastConfirmedAtIso: lastSeen.toISOString() });
    expect(selected.get("#PG13")).toMatchObject({ status: "QUALIFYING", lastConfirmedAtIso: startedInWindow.toISOString() });
    expect(selected.has("#PG14")).toBe(false);
    expect(selected.has("#PG15")).toBe(false);

    // A fabricated time inside the stored run, with a matching checksum.
    const claimed = new Date(now - 2 * DAY).toISOString();
    const aggregation = candidate.observationAggregation!;
    const claim = <T extends { clanTag: string; lastConfirmedAtIso: string }>(row: T) =>
      row.clanTag === "#PG12" ? { ...row, lastConfirmedAtIso: claimed } : row;
    const { contentFingerprint: _fingerprint, ...payload } = {
      ...candidate,
      observationAggregation: {
        ...aggregation,
        selectedObservations: aggregation.selectedObservations.map(claim),
        lineage: aggregation.lineage.map(claim),
      },
    };
    const fabricated = { ...payload, contentFingerprint: computeNativeReferenceCandidateContentFingerprint(payload) };
    await expect(publish(fabricated, "fabricated")).resolves.toMatchObject({
      published: false,
      reason: "retained_observation_revalidation_mismatch",
    });

    await prisma.fwaMatchupSighting.updateMany({ where: { clanTag: "#PG12" }, data: { lastSeenAt: new Date(cutoff.getTime() + 60_000) } });
    await expect(publish(candidate, "advanced")).resolves.toMatchObject({
      published: false,
      reason: "retained_observation_revalidation_mismatch",
    });
    const regenerated = await generateAt(cutoff);
    expect(selectedByClan(regenerated).has("#PG12")).toBe(false);
    expect(selectedByClan(regenerated).has("#PG13")).toBe(true);
    await expect(publish(regenerated, "regenerated")).resolves.toMatchObject({ published: true });
    expect(await generationCount()).toBe(1);
  });

  it("replaces the historical open-ended layout after one approval and does not hold for it again", async () => {
    const historical = await seedHistoricalSeedLayoutHead(prisma, new NativeHeatMapRefObservationCandidateService(prisma), new Date());
    await service().setMode("publish");
    await expect(tick()).resolves.toMatchObject({ status: "held", reason: "uncomparable_band_layout" });
    const { state } = await service().readStatus();
    await expect(service().approveHold({ cycleId: state!.cycleId, reviewId: nativeRegenReviewId(state!.review!) })).resolves.toMatchObject({ approved: true });
    await expect(tick()).resolves.toMatchObject({ status: "published" });
    const publication = new NativeHeatMapReferencePublicationService(prisma);
    const published = await publication.readCurrent();
    expect(published).toMatchObject({ status: "CURRENT", profileVersion: "native-reference-v3" });
    expect(published.generationId).not.toBe(historical);

    // The next sync cycle, three days on, with fresh fetches over the same retained rosters.
    const later = new Date(Date.now() + 3 * DAY);
    const syncAt = later.getTime() - 48 * HOUR;
    await prisma.trackedMessage.create({
      data: {
        guildId: GUILD, channelId: "channel", messageId: "post-next", featureType: "SYNC_TIME_POST", status: "EXPIRED",
        metadata: { syncTimeIso: new Date(syncAt).toISOString(), syncEpochSeconds: Math.floor(syncAt / 1000), roleId: "role", clans: [{ clanTag: "#2QG2C08UP", clanName: "Alpha", emojiInline: ":a:" }] },
      },
    });
    await prisma.fwaFeedSyncState.updateMany({ data: { lastSuccessAt: later } });
    const next = new NativeHeatMapRefRegenerationService({ clock: () => later, gatePolicy: { ...NATIVE_REGEN_GATE_POLICY, minimumQualifiedClans: 5 } });
    await expect(tick(next)).resolves.toMatchObject({ status: "published", reason: null });
  });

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
