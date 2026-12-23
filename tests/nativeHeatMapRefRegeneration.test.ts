import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
  FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY,
} from "../src/services/fwa-feeds/FwaWarMembersObservationService";
import { FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION } from "../src/services/fwa-feeds/FwaWarMembersSourceEvidence";
import { NativeHeatMapRefObservationCandidateService } from "../src/services/NativeHeatMapRefObservationCandidateService";
import {
  buildCanonicalRevalidationInput,
  NativeHeatMapReferencePublicationService,
  validatePersistedNativeGenerationTargets,
} from "../src/services/NativeHeatMapReferencePublicationService";
import { NativeHeatMapRefRegenerationService } from "../src/services/NativeHeatMapRefRegenerationService";
import { OperatorAlertNotSentError } from "../src/services/OperatorAlertDelivery";
import { buildNativeReferenceNoticeForTest } from "../src/services/HeatMapRefDisplayService";
import {
  evaluateNativeRegenPopulationGates,
  nativeRegenReviewId,
  NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY,
  NATIVE_HEATMAPREF_REGEN_MODE_KEY,
  NATIVE_HEATMAPREF_REGEN_STATE_KEY,
  NATIVE_REGEN_GATE_POLICY,
  parseNativeRegenMode,
  selectDueNativeRegenCycle,
} from "../src/helper/nativeHeatMapRefLifecycle";
import { evaluateCompoGenerationEligibility } from "../src/helper/compoWeightScheme";
import { isNativeReferenceExpired, nativeReferenceAgeDays } from "../src/helper/nativeHeatMapRefExpiry";
import { seedHistoricalSeedLayoutHead } from "./helpers/historicalNativeGeneration";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-01T12:00:00.000Z");
const GUILD = "guild-primary";

type Row = Record<string, any>;

/** In-memory stand-in for the tables the lifecycle touches, with serialized, all-or-nothing transactions. */
function createWorld() {
  const tables = {
    observations: [] as Row[],
    catalog: new Map<string, Row>(),
    posts: [] as Row[],
    feed: [] as Row[],
    settings: new Map<string, string>(),
    heads: [] as Row[],
    generations: [] as Row[],
    events: [] as Row[],
  };
  let now = START;
  let sequence = 0;
  const clock = () => new Date(now);

  const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([key, expected]) =>
    expected && typeof expected === "object" && "in" in expected ? (expected.in as unknown[]).includes(row[key]) : row[key] === expected);
  const children = (field: string) => ({
    createMany: async ({ data }: { data: Row[] }) => {
      for (const entry of data) tables.generations.find((row) => row.generationId === entry.generationId)![field].push(structuredClone(entry));
    },
  });
  const db: any = {
    fwaWarMembersObservation: {
      findMany: async ({ where }: { where: Row }) => {
        if (where.id?.in) return tables.observations.filter((row) => where.id.in.includes(row.id));
        return tables.observations.filter((row) => !where.id?.gt || row.id > where.id.gt).sort((left, right) => left.id.localeCompare(right.id));
      },
    },
    fwaClanCatalog: { findMany: async () => [...tables.catalog.values()] },
    trackedMessage: { findMany: async ({ where }: { where: Row }) => tables.posts.filter((row) => row.guildId === where.guildId && where.status.in.includes(row.status)) },
    fwaFeedSyncState: { findMany: async ({ where }: { where: Row }) => tables.feed.filter((row) => row.lastSuccessAt >= where.lastSuccessAt.gte) },
    nativeHeatMapReferenceHead: {
      findUnique: async () => (tables.heads[0] ? { ...tables.heads[0] } : null),
      upsert: async ({ create, update }: { create: Row; update: Row }) => {
        if (tables.heads[0]) Object.assign(tables.heads[0], update);
        else tables.heads.push({ ...create });
      },
      update: async ({ data }: { data: Row }) => Object.assign(tables.heads[0]!, data),
    },
    nativeHeatMapReferenceGeneration: {
      findUnique: async ({ where }: { where: Row }) => {
        const key = where.profileId_policyVersion_requestKey;
        const found = tables.generations.find((row) => key ? row.requestKey === key.requestKey : row.generationId === where.generationId);
        return found ? structuredClone(found) : null;
      },
      create: async ({ data }: { data: Row }) => {
        const row = { ...data, generationId: `generation-${++sequence}`, createdAt: clock(), bands: [], buckets: [], targets: [], lineage: [] };
        tables.generations.push(row);
        return row;
      },
    },
    nativeHeatMapReferenceGenerationBand: children("bands"),
    nativeHeatMapReferenceGenerationBucket: children("buckets"),
    nativeHeatMapReferenceTarget: children("targets"),
    nativeHeatMapReferenceLineage: children("lineage"),
    nativeHeatMapReferencePublicationEvent: {
      create: async ({ data }: { data: Row }) => {
        const row = { ...data, eventId: `event-${String(++sequence).padStart(6, "0")}` };
        tables.events.push(row);
        return row;
      },
      findFirst: async ({ where, orderBy }: { where: Row; orderBy: Row[] }) => {
        const found = tables.events.filter((row) => matches(row, where));
        return (orderBy[0]!.createdAt === "desc" ? found.at(-1) : found[0]) ?? null;
      },
    },
    $executeRaw: async () => 0,
  };
  let queue: Promise<unknown> = Promise.resolve();
  db.$transaction = (work: (tx: unknown) => Promise<unknown>) => {
    const run = queue.then(async () => {
      const snapshot = structuredClone({ settings: tables.settings, heads: tables.heads, generations: tables.generations, events: tables.events });
      try {
        return await work(db);
      } catch (error) {
        Object.assign(tables, snapshot);
        throw error;
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const settings = {
    get: vi.fn(async (key: string) => tables.settings.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { tables.settings.set(key, value); }),
  };
  const realCandidates = new NativeHeatMapRefObservationCandidateService(db, undefined, { now: clock });
  const generate = vi.fn((input: Parameters<typeof realCandidates.generate>[0]) => realCandidates.generate(input));
  const publication = new NativeHeatMapReferencePublicationService(db, (candidate) => realCandidates.generate(buildCanonicalRevalidationInput(candidate)));
  const notify = vi.fn(async (_message: string) => undefined);
  const service = () => new NativeHeatMapRefRegenerationService({
    db, settings, candidates: { generate }, publication, notify, clock,
    gatePolicy: { ...NATIVE_REGEN_GATE_POLICY, minimumQualifiedClans: 5 },
  });

  /** One 50-account roster; total weight is 8,550,000 + 10,000 * th19 (+ 50 * extra). */
  function observe(clan: string, th19: number, options: { extra?: number; size?: number; id?: string; at?: number } = {}) {
    const clanTag = `#CLAN${clan}`;
    const at = new Date(options.at ?? now - HOUR);
    const id = options.id ?? `obs-${String(++sequence).padStart(6, "0")}`;
    const members = Array.from({ length: options.size ?? 50 }, (_, index) => ({
      observationId: id, playerTag: `#P${clan}${index}`, position: index + 1, townHall: 18,
      rawWeight: (index < th19 ? 181_000 : 171_000) + (options.extra ?? 0),
    }));
    tables.observations.push({
      id, clanTag, members, rosterFingerprint: `${id}-roster`, sourceWarNo: 1,
      sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION,
      observationSchemaVersion: FWA_WAR_MEMBERS_OBSERVATION_SCHEMA_VERSION,
      firstObservedAt: at, observedAt: at, ingestedAt: at,
      qualityEvidence: [{
        id: `${id}-evidence`, observationId: id, evidenceSchemaVersion: FWA_WAR_MEMBERS_EVIDENCE_SCHEMA_VERSION,
        sourceContractVersion: FWA_WAR_MEMBERS_SOURCE_CONTRACT_VERSION, sourceWarNo: 1,
        firstObservedAt: at, observedAt: at, ingestedAt: at, sourceQualityFingerprint: `${id}-quality`,
        structuralStatus: "VERIFIED", rosterCompletenessStatus: "VERIFIED", weightStatus: "VERIFIED",
        sourceAuthorityStatus: FWA_WAR_MEMBERS_UNKNOWN_SOURCE_AUTHORITY, sourceQualityReasonCodes: [],
      }],
    });
    tables.catalog.set(clanTag, { clanTag, weightSubmitDate: null, lastSeenAt: new Date(START) });
  }

  function syncPost(syncAt: number, status = "ACTIVE") {
    tables.posts.push({
      guildId: GUILD, messageId: `post-${++sequence}`, status, createdAt: new Date(syncAt - DAY), updatedAt: new Date(syncAt + HOUR),
      metadata: { syncTimeIso: new Date(syncAt).toISOString(), syncEpochSeconds: Math.floor(syncAt / 1000), roleId: "role", clans: [{ clanTag: "#2QG2C08UP", clanName: "Alpha", emojiInline: ":a:" }] },
    });
  }

  /** Publish a sync that happened 48 hours ago, expired as production posts are, with a successful fetch since. */
  function nextCycle() {
    now += 3 * DAY;
    syncPost(now - 48 * HOUR, "EXPIRED");
    fetchFeeds(new Date(now - HOUR));
  }

  /** One successful WarMembers fetch per catalog clan, keeping the first `count` only when given. */
  function fetchFeeds(at: Date, count = tables.catalog.size) {
    tables.feed = [...tables.catalog.keys()].slice(0, count).map((scopeKey) => ({ scopeKey, lastSuccessAt: at }));
  }

  const mode = (value: string) => tables.settings.set(NATIVE_HEATMAPREF_REGEN_MODE_KEY, value);
  const state = () => JSON.parse(tables.settings.get(NATIVE_HEATMAPREF_REGEN_STATE_KEY) ?? "null");
  const tick = () => service().runTick({ guildId: GUILD, pollingMode: "active" });
  const head = () => tables.heads[0]?.generationId ?? null;

  return {
    tables, db, settings, candidates: realCandidates, generate, notify, publication, service, observe, syncPost, nextCycle, fetchFeeds, mode, state, tick, head, clock,
    advance: (ms: number) => { now += ms; },
  };
}

type World = ReturnType<typeof createWorld>;

/** Approve exactly what is currently held. */
function approve(world: World, actorDiscordUserId = "owner") {
  const state = world.state();
  return world.service().approveHold({ cycleId: state.cycleId, reviewId: nativeRegenReviewId(state.review), actorDiscordUserId });
}

/** Alerts are held back to the next UTC half-day; a tick a day later has certainly passed it. */
async function deliverAlerts(world: World) {
  world.advance(DAY);
  await world.tick();
}

/** Two adjacent aligned bands with six clans each. */
function observeCohort(world: World) {
  for (let index = 0; index < 6; index += 1) world.observe(`LOW${index}`, 2);
  for (let index = 0; index < 6; index += 1) world.observe(`HIGH${index}`, 10);
}

/** The first automatic publication always needs the owner: there is no baseline to compare with. */
async function publishBaseline(world: World) {
  world.mode("publish");
  observeCohort(world);
  world.nextCycle();
  await world.tick();
  await approve(world);
  await world.tick();
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("native regeneration modes and cycle source", () => {
  it("is disabled by default and for unknown values, evaluating and writing nothing", async () => {
    const world = createWorld();
    observeCohort(world);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "skipped", reason: "disabled" });
    world.mode("enabled");
    await expect(world.tick()).resolves.toMatchObject({ reason: "disabled" });
    expect(parseNativeRegenMode(undefined)).toBe("disabled");
    expect(world.settings.set).not.toHaveBeenCalled();
    expect(world.generate).not.toHaveBeenCalled();
  });

  it("never runs in a mirror runtime", async () => {
    const world = createWorld();
    world.mode("publish");
    world.nextCycle();
    await expect(world.service().runTick({ guildId: GUILD, pollingMode: "mirror" })).resolves.toMatchObject({ reason: "mirror_mode" });
    expect(world.settings.get).not.toHaveBeenCalled();
  });

  it("evaluates once per cycle in evaluate-only mode and never publishes", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    world.generate.mockClear();
    world.mode("evaluate_only");
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "evaluated" });
    world.advance(60_000);
    await expect(world.tick()).resolves.toMatchObject({ reason: "already_evaluated" });
    expect(world.generate).toHaveBeenCalledTimes(1);
    expect(world.tables.generations).toHaveLength(1);
    expect(world.head()).toBe(published);
  });

  it("takes the cycle only from the authoritative guild and only when it is due", async () => {
    const world = createWorld();
    world.mode("evaluate_only");
    world.nextCycle();
    await expect(world.service().runTick({ guildId: "other-guild", pollingMode: "active" })).resolves.toMatchObject({ reason: "no_due_cycle" });
    expect(world.generate).not.toHaveBeenCalled();
  });

  it("handles rescheduling, supersession and missed cycles from persisted posts", () => {
    const sync = (hoursFromStart: number) => Math.floor((START + hoursFromStart * HOUR) / 1000);
    const post = (hours: number, createdHours: number, status = "EXPIRED", updatedHours = hours + 1) => ({
      status, syncEpochSeconds: sync(hours), createdAt: new Date(START + createdHours * HOUR), updatedAt: new Date(START + updatedHours * HOUR),
    });
    const pick = (rows: ReturnType<typeof post>[], nowHours: number) =>
      selectDueNativeRegenCycle(rows, { now: new Date(START + nowHours * HOUR), delayMs: 47 * HOUR })?.syncEpochSeconds ?? null;

    expect(pick([post(0, -20)], 46)).toBeNull();
    expect(pick([post(0, -20)], 47)).toBe(sync(0));
    // Replaced before it happened, even by a much later time: never evaluated.
    expect(pick([post(0, -20, "REPLACED", -10), post(96, -10, "ACTIVE")], 60)).toBeNull();
    // Moved by a newer post within one war length: only the new time counts.
    expect(pick([post(0, -20), post(3, -5)], 49)).toBeNull();
    expect(pick([post(0, -20), post(3, -5)], 50)).toBe(sync(3));
    // Replaced after it happened by the next war's post: still a real cycle while the next is not due.
    expect(pick([post(0, -20, "REPLACED", 0.5), post(72, 0.5, "ACTIVE")], 50)).toBe(sync(0));
    // Only the newest due cycle; older missed ones are not back-filled.
    expect(pick([post(0, -20), post(72, 40), post(144, 100)], 200)).toBe(sync(144));
  });

  it("waits for a fetch after the sync, then records a source outage once without evaluating", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    world.generate.mockClear();
    world.notify.mockClear();
    world.advance(3 * DAY);
    world.syncPost(world.clock().getTime() - 48 * HOUR, "EXPIRED");
    world.tables.feed = [];
    await expect(world.tick()).resolves.toMatchObject({ status: "waiting" });
    world.advance(13 * HOUR);
    await expect(world.tick()).resolves.toMatchObject({ status: "failed", reason: "source_evidence_unavailable" });
    await deliverAlerts(world);
    expect(world.generate).not.toHaveBeenCalled();
    expect(world.notify).toHaveBeenCalledTimes(1);
    expect(world.head()).toBe(published);
  });
});

describe("native regeneration publication lifecycle", () => {
  it("holds the first publication for approval, then publishes it once", async () => {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "no_baseline_generation" });
    world.advance(60_000);
    await expect(world.tick()).resolves.toMatchObject({ reason: "already_held" });
    expect(world.tables.generations).toHaveLength(0);

    await expect(world.service().approveHold({ cycleId: "unrelated", reviewId: "x" })).resolves.toMatchObject({ approved: false, reason: "cycle_not_current" });
    await expect(world.service().approveHold({ cycleId: world.state().cycleId, reviewId: "stale" })).resolves.toMatchObject({ approved: false, reason: "review_changed" });
    await expect(approve(world)).resolves.toMatchObject({ approved: true });
    const audit = JSON.parse(world.tables.settings.get(NATIVE_HEATMAPREF_REGEN_APPROVALS_KEY)!);
    expect(audit).toEqual([expect.objectContaining({ actorDiscordUserId: "owner", expectedFenceToken: "0", gatePolicyVersion: NATIVE_REGEN_GATE_POLICY.version })]);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    expect(world.head()).toBe(world.tables.generations[0]!.generationId);
    expect(world.tables.generations).toHaveLength(1);
    await expect(world.publication.readCurrent()).resolves.toMatchObject({ status: "CURRENT" });
  });

  it("evaluates a cycle once across overlapping ticks and service instances", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.generate.mockClear();
    world.nextCycle();
    const results = await Promise.all([world.tick(), world.tick(), world.tick()]);
    expect(results.filter((result) => result.status === "published")).toHaveLength(1);
    expect(results.filter((result) => result.reason === "claimed")).toHaveLength(2);
    // Candidate evaluation plus the publication's own revalidation use one evaluation call.
    expect(world.generate).toHaveBeenCalledTimes(1);
    expect(world.tables.generations).toHaveLength(2);
    expect(world.tables.heads[0]!.fenceToken).toBe(2n);
  });

  it("retries transient failures with backoff at one fixed cutoff, then gives up and keeps the reference", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    world.notify.mockClear();
    world.generate.mockClear();
    world.generate.mockRejectedValue(new Error("database unavailable"));
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "retry" });
    await expect(world.tick()).resolves.toMatchObject({ reason: "retry_backoff" });
    world.advance(5 * 60_000);
    await expect(world.tick()).resolves.toMatchObject({ status: "retry" });
    world.advance(30 * 60_000);
    await expect(world.tick()).resolves.toMatchObject({ status: "failed" });
    world.advance(HOUR);
    await expect(world.tick()).resolves.toMatchObject({ reason: "already_failed" });
    expect(world.generate).toHaveBeenCalledTimes(3);
    expect(new Set(world.generate.mock.calls.map(([input]) => input.evaluationAt)).size).toBe(1);
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(1);
    expect(world.head()).toBe(published);
  });

  it("retains the incumbent and does not republish when retained evidence becomes insufficient", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const incumbent = world.head();
    world.generate.mockClear();
    world.tables.observations = [];
    world.nextCycle();

    const first = await world.tick();
    expect(first.status).toBe("rejected");
    const candidate = world.generate.mock.results.at(-1)!.value;
    expect(candidate.diagnostics.flatMap((diagnostic: { normalizedTargets: { status: string }[] }) => diagnostic.normalizedTargets)
      .some((target: { status: string }) => target.status === "UNKNOWN")).toBe(true);
    expect(world.head()).toBe(incumbent);
    expect(world.tables.generations).toHaveLength(1);

    await expect(world.tick()).resolves.toMatchObject({ reason: "already_rejected" });
    expect(world.generate).toHaveBeenCalledTimes(1);
    expect(world.head()).toBe(incumbent);
    expect(world.tables.generations).toHaveLength(1);
  });

  it("recovers an abandoned claim after its lease with the original cutoff", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.generate.mockClear();
    world.generate.mockImplementationOnce(() => new Promise(() => undefined));
    world.nextCycle();
    void world.tick();
    await vi.waitFor(() => expect(world.generate).toHaveBeenCalledTimes(1));
    const cutoff = world.state().cutoffIso;
    world.advance(10 * 60_000);
    await expect(world.tick()).resolves.toMatchObject({ reason: "claimed" });
    world.advance(10 * 60_000);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    expect(world.state()).toMatchObject({ cutoffIso: cutoff, attempts: 2 });
  });

  it("does not evaluate again after a crash that followed the publication commit", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.generate.mockClear();
    world.tables.settings.set(NATIVE_HEATMAPREF_REGEN_STATE_KEY, JSON.stringify({
      ...world.state(), status: "running", claimToken: "lost", leaseExpiresAtIso: new Date(0).toISOString(),
    }));
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    expect(world.generate).not.toHaveBeenCalled();
    expect(world.tables.generations).toHaveLength(1);
  });

  it.each([
    ["the claim lease expires", (world: World) => world.advance(16 * 60_000), "abandoned"],
    ["a newer sync post supersedes the cycle", (world: World) => world.syncPost(world.clock().getTime() - 47.5 * HOUR), "abandoned"],
    ["a superseding claimant", (world: World) => world.tables.settings.set(NATIVE_HEATMAPREF_REGEN_STATE_KEY, JSON.stringify({ ...world.state(), claimToken: "other" })), "abandoned"],
    ["the kill switch", (world: World) => world.mode("disabled"), "evaluated"],
  ])("does not publish when %s intervenes during evaluation", async (_label, intervene, status) => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    const original = world.generate.getMockImplementation()!;
    world.generate.mockImplementationOnce(async (input) => {
      const candidate = await original(input);
      intervene(world);
      return candidate;
    });
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status });
    expect(world.head()).toBe(published);
    expect(world.tables.generations).toHaveLength(1);
  });

  it("rejects an integrity failure without any owner override and keeps the reference", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    // Two different rosters first seen at the same instant make coverage ambiguous.
    const at = world.clock().getTime() + HOUR;
    world.observe("LOW0", 3, { at });
    world.observe("LOW0", 4, { at });
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "rejected" });
    await expect(world.service().approveHold({ cycleId: world.state().cycleId, reviewId: "x" })).resolves.toMatchObject({ approved: false, reason: "cycle_is_rejected" });
    expect(world.head()).toBe(published);
  });

  it("holds a population shift, escalates a recurring one and publishes only after approval", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const published = world.head();
    for (let index = 0; index < 6; index += 1) world.tables.catalog.delete(`#CLANHIGH${index}`);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "qualified_clan_drop" });
    world.notify.mockClear();
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    await deliverAlerts(world);
    expect(world.notify.mock.calls.at(-1)![0]).toContain("happened repeatedly");
    expect(world.head()).toBe(published);
    world.nextCycle();
    await world.tick();
    await approve(world);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    expect(world.head()).not.toBe(published);
  });

  it("does not automatically undo an operator rollback", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const first = world.head()!;
    world.nextCycle();
    await world.tick();
    await expect(world.publication.rollback({ expectedGenerationId: world.head()!, expectedFenceToken: 2n })).resolves.toMatchObject({ rolledBack: true, generationId: first });
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "rolled_back_pending_review" });
    expect(world.head()).toBe(first);
  });

  it("steps back over CWL empty rosters and keeps coverage", async () => {
    const world = createWorld();
    await publishBaseline(world);
    for (let index = 0; index < 6; index += 1) world.observe(`LOW${index}`, 0, { size: 0, at: world.clock().getTime() + HOUR });
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    const current = await world.publication.readCurrent();
    expect(current.targets.filter((target) => target.bucketId === "TH19").map((target) => target.qualifyingClanCount)).toEqual([6, 6]);
  });

  it("extends the layout for population growth without treating new bands as movement", async () => {
    const world = createWorld();
    await publishBaseline(world);
    // A heavier group appears two bands above the existing ones; the gap stays UNKNOWN.
    for (let index = 0; index < 6; index += 1) world.observe(`NEW${index}`, 30, { extra: 1_000 });
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    const current = await world.publication.readCurrent();
    expect(current.bands.map((band) => band.weightMaxInclusive)).toEqual([8_600_000, 8_700_000, 8_800_000, 8_900_000]);
  });
});

describe("first rebuild over the historical open-ended layout", () => {
  it("holds once, publishes the exact approved review, then rebuilds without that hold", async () => {
    const world = createWorld();
    // Six clans in the interior 8.3M band, which stays comparable, and twelve above 8.4M in the catch-all.
    for (let index = 0; index < 6; index += 1) world.observe(`MID${index}`, 2, { extra: -4_000 });
    observeCohort(world);
    const historical = await seedHistoricalSeedLayoutHead(world.db, world.candidates, world.clock());
    const before = await world.publication.readCurrent();
    expect(before).toMatchObject({ status: "CURRENT", profileVersion: "native-reference-v2" });
    expect(before.bands.at(-1)).toEqual({ weightMinInclusive: 8_400_001, weightMaxInclusive: 9_999_999 });

    world.mode("publish");
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "uncomparable_band_layout" });
    expect(world.head()).toBe(historical);
    const reviewed = world.state().review;

    await approve(world);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    const after = await world.publication.readCurrent();
    expect(after).toMatchObject({ status: "CURRENT", profileVersion: "native-reference-v3", evaluationAt: new Date(reviewed.cutoffIso) });
    expect(after.bands.map((band) => band.weightMaxInclusive)).toEqual([8_400_000, 8_500_000, 8_600_000, 8_700_000]);

    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "published", reason: null });
  });
});

describe("hold alert timing", () => {
  const HALF_DAY = 12 * HOUR;

  /** Hold a cycle whose cutoff is `hour`:30 UTC, then tick every half hour until its alert arrives. */
  async function heldAt(hour: number) {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.advance(((hour - 12 + 24) % 24) * HOUR + HOUR / 2);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    const cutoff = Date.parse(world.state().review.cutoffIso);
    for (let step = 0; step < 48 && world.notify.mock.calls.length === 0; step += 1) {
      world.advance(HOUR / 2);
      await world.tick();
    }
    return { world, cutoff, delivered: world.clock().getTime() };
  }

  it.each([0, 6, 11, 12, 18, 23])("leaves at least eleven hours to approve a hold cut off at %i:30 UTC", async (hour) => {
    const { world, cutoff, delivered } = await heldAt(hour);
    expect(world.notify).toHaveBeenCalledTimes(1);
    expect(cutoff + 23 * HOUR - delivered).toBeGreaterThanOrEqual(11 * HOUR);
    await expect(approve(world)).resolves.toMatchObject({ approved: true });
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
  });

  it("delivers on fixed UTC half-days, so times within one half-day look the same", async () => {
    const [early, late] = [await heldAt(1), await heldAt(10)];
    expect(early.delivered % HALF_DAY).toBe(0);
    expect(late.delivered).toBe(early.delivered);
  });

  it("does not notify again when the same cycle is held again", async () => {
    const { world } = await heldAt(6);
    const reviewed = world.state().review;
    await approve(world);
    world.observe("LATE0", 2, { at: Date.parse(reviewed.cutoffIso) - HOUR });
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    await deliverAlerts(world);
    // The expired-review path re-evaluates the same cycle too.
    await expect(approve(world)).resolves.toMatchObject({ approved: false, reason: "review_expired_reevaluation_scheduled" });
    world.fetchFeeds(world.clock());
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(1);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(2);
  });
});

describe("upgrade-wave population shift", () => {
  /** Every account that upgrades adds 10k, so the two cohorts move up whole aligned bands. */
  function wave(world: World, upgrades: number) {
    for (let index = 0; index < 6; index += 1) world.observe(`LOW${index}`, 2 + upgrades);
    for (let index = 0; index < 6; index += 1) world.observe(`HIGH${index}`, 10 + upgrades);
  }
  const bandUpperBounds = async (world: World) => (await world.publication.readCurrent()).bands.map((band) => band.weightMaxInclusive);

  it("publishes a gradual wave without review, measuring each step from the last publication", async () => {
    const world = createWorld();
    await publishBaseline(world);
    for (const upgrades of [5, 10, 15]) {
      world.nextCycle();
      wave(world, upgrades);
      await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    }
    expect((await bandUpperBounds(world)).at(-1)).toBe(8_800_000);
  });

  it("accumulates movement against the unchanged head in evaluate-only mode", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.mode("evaluate_only");
    const published = world.head();
    world.nextCycle();
    wave(world, 10);
    await expect(world.tick()).resolves.toMatchObject({ status: "evaluated" });
    world.nextCycle();
    wave(world, 20);
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "supported_band_loss" });
    expect(world.head()).toBe(published);
  });

  it("holds a sudden wave and publishes it after one approval", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.nextCycle();
    wave(world, 20);
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: "supported_band_loss" });
    await approve(world);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    expect((await bandUpperBounds(world)).at(-1)).toBe(8_900_000);
  });
});

describe("owner approval is bound to the reviewed evidence", () => {
  async function heldWorld() {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    return world;
  }

  it("holds again when the candidate changes after approval", async () => {
    const world = await heldWorld();
    const reviewed = world.state().review;
    await approve(world);
    // Evidence dated before the reviewed cutoff arrives late and changes the candidate.
    world.observe("LATE0", 2, { at: Date.parse(reviewed.cutoffIso) - HOUR });
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: expect.stringContaining("approved_evidence_changed") });
    expect(world.state().review.cutoffIso).toBe(reviewed.cutoffIso);
    expect(world.state().review.candidateFingerprint).not.toBe(reviewed.candidateFingerprint);
    expect(world.tables.generations).toHaveLength(0);
    await expect(world.service().approveHold({ cycleId: world.state().cycleId, reviewId: nativeRegenReviewId(reviewed) })).resolves.toMatchObject({ reason: "review_changed" });
    await approve(world);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
  });

  it("holds again when the head or gate policy changes between approval and publication", async () => {
    const world = await heldWorld();
    await approve(world);
    world.tables.heads.push({ profileId: "p", policyVersion: "v", generationId: null, fenceToken: 1n });
    await expect(world.tick()).resolves.toMatchObject({ status: "held", reason: expect.stringContaining("approved_evidence_changed") });
    expect(world.tables.generations).toHaveLength(0);
  });

  it.each([
    ["the head moved", (world: World) => { world.tables.heads.push({ generationId: null, fenceToken: 7n }); }, "reference_head_changed_reevaluation_scheduled"],
    ["the review is too old", (world: World) => { world.advance(24 * HOUR); world.fetchFeeds(world.clock()); }, "review_expired_reevaluation_scheduled"],
  ])("refuses approval and re-evaluates when %s", async (_label, change, reason) => {
    const world = await heldWorld();
    const cutoff = world.state().review.cutoffIso;
    world.advance(60_000);
    change(world);
    await expect(approve(world)).resolves.toMatchObject({ approved: false, reason });
    expect(world.state()).toMatchObject({ status: "refresh", review: null });
    await expect(world.tick()).resolves.toMatchObject({ status: "held" });
    expect(world.state().review.cutoffIso).not.toBe(cutoff);
  });
});

describe("readiness, alert privacy and expiry", () => {
  it("does not treat partial or stale feed success as ready", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.generate.mockClear();
    world.nextCycle();
    world.fetchFeeds(world.clock(), 1);
    await expect(world.tick()).resolves.toMatchObject({ status: "waiting" });
    world.fetchFeeds(world.clock(), 10);
    await expect(world.tick()).resolves.toMatchObject({ status: "waiting" });
    // Successful, but before this sync.
    world.fetchFeeds(new Date(world.clock().getTime() - 3 * DAY));
    await expect(world.tick()).resolves.toMatchObject({ status: "waiting" });
    expect(world.generate).not.toHaveBeenCalled();
    world.fetchFeeds(world.clock(), 11);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
  });

  it("delays alerts to a fixed UTC half-day and omits cycle identity, reasons and times", async () => {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    await world.tick();
    const { cycleId } = world.state();
    world.advance(11 * HOUR);
    await world.tick();
    expect(world.notify).not.toHaveBeenCalled();
    world.advance(HOUR);
    await world.tick();
    await world.tick();
    expect(world.notify).toHaveBeenCalledTimes(1);
    const message = world.notify.mock.calls[0]![0];
    expect(message).not.toContain(cycleId);
    expect(message).not.toContain("no_baseline_generation");
    expect(message).not.toMatch(/\d{2}:\d{2}|<t:/);
  });

  it("keeps a refused alert for the next half-day instead of dropping or repeating it", async () => {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    world.notify.mockRejectedValueOnce(new OperatorAlertNotSentError("channel_not_configured"));
    await world.tick();
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith("[heatmapref-native] alert_not_sent reason=channel_not_configured");
    world.advance(11 * HOUR);
    await world.tick();
    expect(world.notify).toHaveBeenCalledTimes(1);
    world.advance(HOUR);
    await world.tick();
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(2);
    expect(world.notify.mock.calls[1]![0]).toBe(world.notify.mock.calls[0]![0]);
  });

  it("does not resend an alert whose send outcome is unknown", async () => {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    world.notify.mockRejectedValueOnce(new Error("socket hang up"));
    await world.tick();
    await deliverAlerts(world);
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(1);
  });

  it("drops a waiting alert once a later publication makes it untrue", async () => {
    const world = createWorld();
    world.mode("publish");
    observeCohort(world);
    world.nextCycle();
    world.notify.mockRejectedValueOnce(new OperatorAlertNotSentError("send_rejected"));
    await world.tick();
    world.advance(12 * HOUR);
    await world.tick();
    await approve(world);
    await expect(world.tick()).resolves.toMatchObject({ status: "published" });
    await deliverAlerts(world);
    expect(world.notify).toHaveBeenCalledTimes(1);
  });

  it("expires operational eligibility by calendar day while keeping the reference readable", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const now = world.clock().getTime();
    const fresh = await world.publication.readCurrent({ now: new Date(now + 14 * DAY) });
    const expired = await world.publication.readCurrent({ now: new Date(now + 15 * DAY) });
    expect(fresh).toMatchObject({ status: "CURRENT", expired: false });
    expect(expired).toMatchObject({ status: "CURRENT", expired: true, eligibility: { readable: true, operationallyEligible: false } });
    expect(expired.eligibility!.reasons).toContain("reference_expired");
    expect(expired.targets).toEqual(fresh.targets);
    expect(buildNativeReferenceNoticeForTest(expired, new Date(now + 15 * DAY))).toContain("EXPIRED");
    expect(isNativeReferenceExpired(null, new Date(now))).toBe(true);
    expect(nativeReferenceAgeDays(new Date("2026-11-01T23:59:00Z"), new Date("2026-11-02T00:01:00Z"))).toBe(1);
    expect(evaluateCompoGenerationEligibility({ status: "UNKNOWN", reason: "x" } as never, { expired: true }).readable).toBe(false);
  });
});

describe("population gates", () => {
  const reference = (bands: { min: number; counts: [number, number] | null; clans: number }[]) => ({
    bands: bands.map((band) => ({ weightMinInclusive: band.min + 1, weightMaxInclusive: band.min + 100_000 })),
    targets: bands.flatMap((band, bandOrdinal) => ["TH19", "TH18"].map((bucketId, index) => ({
      bandOrdinal, bucketId, status: band.counts ? "SUPPORTED" : "UNKNOWN", targetCount: band.counts?.[index] ?? null, qualifyingClanCount: band.clans,
    }))),
  });
  const gates = (previous: ReturnType<typeof reference>, next: ReturnType<typeof reference>) =>
    evaluateNativeRegenPopulationGates({ previous, next, policy: NATIVE_REGEN_GATE_POLICY });

  it("allows movement up to five accounts and holds beyond it", () => {
    const base = reference([{ min: 8_000_000, counts: [10, 40], clans: 100 }]);
    expect(gates(base, reference([{ min: 8_000_000, counts: [15, 35], clans: 100 }]))).toEqual([]);
    expect(gates(base, reference([{ min: 8_000_000, counts: [16, 34], clans: 100 }]))).toEqual(["band_movement"]);
  });

  it("holds losing two supported bands but not one", () => {
    const bands = [0, 1, 2].map((n) => ({ min: 8_000_000 + n * 100_000, counts: [10, 40] as [number, number], clans: 100 }));
    const dropped = (count: number) => reference(bands.map((band, index) => (index < count ? { ...band, counts: null } : band)));
    expect(gates(reference(bands), dropped(1))).toEqual([]);
    expect(gates(reference(bands), dropped(2))).toEqual(["supported_band_loss"]);
  });

  it("holds once when a supported catch-all band is replaced, since its movement cannot be measured", () => {
    const aligned = reference([{ min: 8_400_000, counts: [0, 50], clans: 100 }]);
    const catchAll = (counts: [number, number] | null) => {
      const previous = reference([{ min: 8_400_000, counts, clans: 100 }]);
      previous.bands[0]!.weightMaxInclusive = Number.MAX_SAFE_INTEGER;
      return previous;
    };
    expect(gates(catchAll([50, 0]), aligned)).toEqual(["uncomparable_band_layout"]);
    expect(gates(catchAll(null), aligned)).toEqual([]);
    expect(gates(aligned, aligned)).toEqual([]);
  });
});

describe("persisted validation and status", () => {
  it("rejects mixed bands, non-canonical v3 layouts and under-supported direct bands", () => {
    const valid = {
      profileVersion: "native-reference-v3", sampleThreshold: 5,
      bands: [{ ordinal: 0, weightMinInclusive: 8_500_001, weightMaxInclusive: 8_600_000 }],
      buckets: [{ bucketId: "TH19" }, { bucketId: "TH18" }],
      targets: ["TH19", "TH18"].map((bucketId) => ({ bandOrdinal: 0, bucketId, status: "SUPPORTED", targetCount: 25, qualifyingClanCount: 6, sampleCount: 6, reasonCode: null as string | null })),
    };
    expect(validatePersistedNativeGenerationTargets(valid)).toBeNull();
    const [first, second] = valid.targets;
    expect(validatePersistedNativeGenerationTargets({ ...valid, targets: [{ ...first!, targetCount: 50 }, { ...second!, status: "UNKNOWN", targetCount: null, reasonCode: "no_source" }] })).toBe("band_status_mixed");
    expect(validatePersistedNativeGenerationTargets({ ...valid, bands: [{ ordinal: 0, weightMinInclusive: 0, weightMaxInclusive: 9_999_999 }] })).toBe("band_layout_not_canonical");
    expect(validatePersistedNativeGenerationTargets({ ...valid, targets: valid.targets.map((target) => ({ ...target, qualifyingClanCount: 4 })) })).toBe("direct_band_support_invalid");
  });

  it("deactivates instead of restoring a rollback target whose weight scheme is not registered", async () => {
    const world = createWorld();
    await publishBaseline(world);
    world.nextCycle();
    await world.tick();
    world.tables.generations[0]!.bucketDefinitionFingerprint = "unregistered";
    await expect(world.publication.rollback({ expectedGenerationId: world.head()!, expectedFenceToken: 2n })).resolves.toMatchObject({ rolledBack: true, generationId: null });
  });

  it("shows age, coverage, support and lifecycle without any time of day or cycle identity", async () => {
    const world = createWorld();
    await publishBaseline(world);
    const current = await world.publication.readCurrent();
    const notice = buildNativeReferenceNoticeForTest(current, new Date(world.clock().getTime() + 2 * DAY + HOUR), { mode: "publish", lastStatus: "held" });
    expect(notice).toContain("age 2 days");
    expect(notice).toContain("clans in usable bands 12/12 qualified");
    expect(notice).toContain("supported bands 2/2");
    expect(notice).toContain("automatic rebuild on (last check held for review)");
    expect(notice).not.toMatch(/\d{2}:\d{2}|<t:/);
    expect(notice).not.toContain(world.state().cycleId);
  });
});
