import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { beginBaseSwapPublication, confirmBaseSwapPublication } from "../src/services/DuskBaseSwapEvidence";
import { recordBaseSwapAcknowledgments } from "../src/services/DuskBaseSwapFollowUp";
import { duskEarningWeekStart } from "../src/services/DuskEarningPolicy";
import { creditDuskReward, ensureDuskEarningPolicy, getDuskQuestProgress, runDuskEarnings } from "../src/services/DuskEarningService";
import { buildDuskAffordabilityReport } from "../src/services/DuskAffordabilityReport";
import { repWorkActivityService } from "../src/services/RepWorkActivityService";
import { duskLedgerService } from "../src/services/DuskLedgerService";
import { recordContributionObservations } from "../src/services/DuskContributionEvidence";
import { trackedMessageService } from "../src/services/TrackedMessageService";
import { assignDuskWeeklyQuests, loadDuskQuestAssignments } from "../src/services/DuskQuestAssignmentService";
import {
  readDuskEarningControlLocked,
  readDuskEarningControlState,
} from "../src/services/DuskEarningRuntimeControl";
import { runDuskEarningCommand } from "../src/scripts/duskEarning";
import { defaultDuskGuildEconomyConfig, enableDuskGuildEconomyDatabaseAuthority, updateDuskGuildEconomySettings } from "../src/services/DuskGuildEconomySettings";

/** Real PostgreSQL scenarios for the #2606 earning slice. All identities are synthetic. */
const databaseUrl = process.env.DUSK_EARNING_PG_TEST_URL;
const BASE = "dusk_earning_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "DuskGuildEnrollment",
  "PlayerLinkOwnershipEvent",
  "PlayerLinkOwnershipEpoch",
  "PlayerLink",
  "ClanWarParticipation",
  "ClanWarHistory",
  "WarPlanViolation",
  "WarPlanComplianceEvaluation",
  "RepWorkActivityEvent",
  "TrackedMessage",
  "FwaBaseSwapPublication",
  "FwaBaseSwapAcknowledgment",
  "DuskQuestAssignment",
  "DuskContributionWeek",
  "RaidMemberWeekendRecord",
  "RaidDistrictHitHistory",
  "DuskLedgerReversalResolution",
  "DuskLedgerReversalRequest",
  "DuskLedgerSourceEventClaim",
  "DuskLedgerSourceEvent",
  "DuskLedgerEntry",
  "DuskWallet",
  "DuskIdentityBinding",
  "DuskIdentityErasure",
  "DuskIdentity",
  "DuskRewardPolicyVersion",
  "BotSetting",
];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GUILD = "710000000000000011";
const OTHER_GUILD = "710000000000000012";
const MEMBER = "100000000000000001";
const SECOND = "100000000000000002";
const POSTER = "100000000000000007";
const CLAN_A = "#2QGRJ";
const CLAN_B = "#8CUVP";

// Every activity sits in the last completed week, so results do not depend on the day the suite runs.
const WEEK = new Date(duskEarningWeekStart(new Date()).getTime() - 7 * DAY);
const at = (hours: number) => new Date(WEEK.getTime() + hours * HOUR);
const PROGRAM_START = new Date(WEEK.getTime() - 7 * DAY);
const STARTED = `${GUILD}=${PROGRAM_START.toISOString()}`;
const DEPLOYED_AT = new Date(PROGRAM_START.getTime() - DAY);
const env = (guilds = STARTED, proactive = STARTED) =>
  ({
    POLLING_MODE: "active",
    NODE_ENV: "production",
    GUILD_ID: GUILD,
    DUSK_EARNING_GUILDS: guilds,
    DUSK_PROACTIVE_SWAP_GUILDS: proactive,
  }) as NodeJS.ProcessEnv;
const run = (overrides?: NodeJS.ProcessEnv) => runDuskEarnings({ guildId: GUILD, env: overrides ?? env() });
const balance = (userId = MEMBER, guildId = GUILD) => duskLedgerService.getBalance(guildId, userId);

async function link(playerTag: string, discordUserId: string, proven = true, enroll = true) {
  await admin.playerLink.create({
    data: {
      playerTag,
      discordUserId,
      verificationStatus: proven ? "VERIFIED" : "UNVERIFIED",
      verificationMethod: proven ? "PLAYER_API_TOKEN" : null,
      verifiedAt: proven ? PROGRAM_START : null,
      verifiedByDiscordUserId: proven ? discordUserId : null,
    },
  });
  const binding = await ensureMemberIdentity(discordUserId);
  await admin.playerLinkOwnershipEvent.create({
    data: {
      playerTag,
      kind: "BASELINE" as never,
      ownerIdentityId: binding.identityId,
      ownerProven: proven,
      recordedAt: new Date(PROGRAM_START.getTime() - DAY),
    },
  });
  if (enroll) await admin.duskGuildEnrollment.upsert({
    where: { guildId_identityId: { guildId: GUILD, identityId: binding.identityId } },
    create: { guildId: GUILD, identityId: binding.identityId, enrolledAt: new Date(PROGRAM_START.getTime() - 2 * DAY) },
    update: {},
  });
}

async function ensureMemberIdentity(discordUserId: string) {
  let binding = await admin.duskIdentityBinding.findUnique({ where: { discordUserId } });
  if (!binding) {
    const identity = await admin.duskIdentity.create({ data: {} });
    binding = await admin.duskIdentityBinding.create({ data: { discordUserId, identityId: identity.id } });
  }
  return binding;
}

type WarInput = {
  sync: number | null;
  endHours: number;
  tag?: string;
  clanTag?: string;
  matchType?: "FWA" | "BL";
  evaluation?: "COMPLETED" | "PENDING" | null;
  violation?: boolean;
  missed?: number;
};

async function war(input: WarInput): Promise<number> {
  const { tag = "#PYLQ2", clanTag = CLAN_A, matchType = "FWA", missed = 0 } = input;
  const warEndTime = at(input.endHours);
  const warStartTime = new Date(warEndTime.getTime() - DAY);
  const existing = await admin.clanWarHistory.findFirst({ where: { warStartTime, clanTag } });
  const history =
    existing ??
    (await admin.clanWarHistory.create({
      data: { clanTag, opponentTag: "#9LLYY", warStartTime, warEndTime, matchType, syncNumber: input.sync },
    }));
  await admin.clanWarParticipation.create({
    data: {
      guildId: GUILD,
      warId: String(history.warId),
      clanTag,
      playerTag: tag,
      attacksUsed: 2 - missed,
      attacksMissed: missed,
      starsEarned: 4,
      trueStars: 4,
      missedBoth: missed === 2,
      matchType,
      warStartTime,
      warEndTime,
    },
  });
  const status = input.evaluation === undefined ? "COMPLETED" : input.evaluation;
  if (status) {
    const evaluation = await admin.warPlanComplianceEvaluation.upsert({
      where: { guildId_warId: { guildId: GUILD, warId: history.warId } },
      create: { guildId: GUILD, warId: history.warId, status, matchType },
      update: {},
    });
    if (input.violation) {
      await admin.warPlanViolation.create({
        data: {
          evaluationId: evaluation.id,
          playerTag: tag,
          playerNameSnapshot: "synthetic",
          violationType: (await violationType()) as never,
          expectedBehavior: "x",
          actualBehavior: "y",
          attackDetails: [],
        },
      });
    }
  }
  return history.warId;
}

async function violationType(): Promise<string> {
  const rows = await admin.$queryRawUnsafe<Array<{ value: string }>>(
    `SELECT unnest(enum_range(NULL::"WarPlanViolationType"))::text AS value LIMIT 1`,
  );
  return rows[0].value;
}

let eventNumber = 0;
async function repEvent(input: {
  userId?: string;
  kind?: "mail" | "swap" | "checklist";
  warHours?: number;
  clanTag?: string;
  eventHours?: number;
}) {
  const { userId = MEMBER, kind = "mail", warHours = 10, clanTag = CLAN_A } = input;
  const memberIdentity = await ensureMemberIdentity(userId);
  await admin.duskGuildEnrollment.upsert({
    where: { guildId_identityId: { guildId: GUILD, identityId: memberIdentity.identityId } },
    create: { guildId: GUILD, identityId: memberIdentity.identityId, enrolledAt: new Date(PROGRAM_START.getTime() - 2 * DAY) },
    update: {},
  });
  eventNumber += 1;
  const sourceMessageId = `90000000000000${String(1000 + eventNumber)}`;
  const source = kind === "mail" ? "fwa_match_mail_send" : kind === "swap" ? "base_swap" : "mail_checklist";
  await admin.repWorkActivityEvent.create({
    data: {
      guildId: GUILD,
      activityType: kind === "mail" ? "MAIL_SENT" : kind === "swap" ? "BASES_CHECKED" : "MAIL_CHECKED",
      discordUserId: userId,
      clanTag,
      sourceMessageId,
      warStartTime: at(warHours),
      eventAt: at(input.eventHours ?? warHours + 1),
      metadata: { source, clanKind: "FWA", viewType: "Mail", mailMessageId: sourceMessageId },
      dedupeKey: `synthetic-${eventNumber}`,
    },
  });
}

let messageNumber = 0;
const nextMessageId = () => String(800000000000000000n + BigInt((messageNumber += 1)));

/** The durable rep-work event the command writes for every posted announcement. */
async function recordAnnouncement(
  history: { clanTag: string; warStartTime: Date },
  sourceMessageId: string,
  warStartTime: Date | null = history.warStartTime,
) {
  await repWorkActivityService.recordBasesChecked({
    guildId: GUILD,
    // A third member: their rep reward stays out of the balances the swap scenarios assert.
    discordUserId: POSTER,
    clanTag: history.clanTag,
    sourceMessageId,
    warStartTime,
    eventAt: new Date(history.warStartTime.getTime() + HOUR),
    metadata: { clanKind: "FWA" },
  });
}

/** A posted announcement the evidence table never saw, as after a failed capture write. */
async function unrecordedPost(warId: number, options: { repWork?: boolean; warIdentity?: boolean } = {}) {
  const history = await admin.clanWarHistory.findUniqueOrThrow({ where: { warId } });
  const messageId = nextMessageId();
  await admin.trackedMessage.create({
    data: {
      guildId: GUILD,
      channelId: "channel",
      messageId,
      featureType: "FWA_BASE_SWAP",
      clanTag: history.clanTag,
      createdAt: new Date(history.warStartTime.getTime() + HOUR),
      expiresAt: new Date(history.warStartTime.getTime() + 49 * HOUR),
      metadata: {},
    },
  });
  if (options.repWork !== false) {
    await recordAnnouncement(history, messageId, options.warIdentity === false ? null : history.warStartTime);
  }
  return messageId;
}

type Listed = { tag: string; userId?: string; section?: "war_bases" | "fwa_bases" | "base_errors" };
const ROSTER = ["#PYLQ2", "#PYLQ8", "#PYLQ9"];

/** Publishes through the same two calls the command makes, around a send that may never finish. */
async function announce(
  warId: number,
  listed: Listed[],
  options: { complete?: boolean; posted?: boolean; roster?: string[]; repWork?: boolean } = {},
) {
  const history = await admin.clanWarHistory.findUniqueOrThrow({ where: { warId } });
  const publication = beginBaseSwapPublication({
    guildId: GUILD,
    clanKind: "FWA",
    clanTag: history.clanTag,
    warStartTime: history.warStartTime,
    opponentTag: history.opponentTag,
    rosterEvidence: { complete: options.complete ?? true, playerTags: options.roster ?? ROSTER },
    entries: listed.map((entry) => ({
      playerTag: entry.tag,
      discordUserId: entry.userId ?? null,
      section: entry.section ?? "war_bases",
    })),
  });
  const id = await publication;
  expect(id).not.toBeNull();
  if (options.posted === false) return;
  const messageId = nextMessageId();
  await confirmBaseSwapPublication(publication, messageId);
  if (options.repWork !== false) await recordAnnouncement(history, messageId);
  // The command cannot post after the war; place the synthetic send inside it.
  await admin.fwaBaseSwapPublication.update({
    where: { id: id! },
    data: { postedAt: new Date(history.warStartTime.getTime() + HOUR) },
  });
}

/** A war whose evaluation is unfinished, so only the swap path can pay. */
const swapWar = (input: Partial<WarInput> & { sync: number; endHours: number }) =>
  war({ evaluation: null, ...input });
const swapEntries = () => admin.duskLedgerEntry.findMany({ where: { sourceEventType: "dusk-base-swap" } });

describe.skipIf(!databaseUrl)("Dusk earning (PostgreSQL)", () => {
  beforeEach(async () => {
    process.env.DUSK_PROACTIVE_SWAP_GUILDS = STARTED;
    delete process.env.DUSK_EARNING_RUNTIME_CONTROL_GUILDS;
    // `db push` suites have no Prisma history; production gets this row from `migrate deploy`.
    await admin.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "_prisma_migrations" ("migration_name" text, "finished_at" timestamptz, "rolled_back_at" timestamptz)`,
    );
    await admin.$executeRawUnsafe(`DELETE FROM "_prisma_migrations"`);
    await admin.$executeRawUnsafe(
      `INSERT INTO "_prisma_migrations" VALUES ('20261222000000_add_fwa_base_swap_publication', '${DEPLOYED_AT.toISOString()}', NULL)`,
    );
    await resetDisposableDatabase(admin, databaseUrl!, TABLES, BASE);
    await admin.$executeRawUnsafe(
      `INSERT INTO "PlayerLinkOwnershipEpoch" ("historyRelationOid", "databaseOid", "validFrom")
       SELECT to_regclass('public."PlayerLinkOwnershipEvent"')::oid::bigint,
         (SELECT oid::bigint FROM pg_database WHERE datname = current_database()),
         $1::timestamp`.replace("$1", `'${new Date(PROGRAM_START.getTime() - 2 * DAY).toISOString()}'`),
    );
  });

  afterAll(async () => {
    await admin.$disconnect();
    await prisma.$disconnect();
  });

  it("is off unless the guild is configured with a start, on active production", async () => {
    await link("#PYLQ2", MEMBER);
    await war({ sync: 1, endHours: 30 });
    await repEvent({});

    for (const disabled of ["", GUILD, `${GUILD}=2026-01-01`, `${OTHER_GUILD}=${PROGRAM_START.toISOString()}`]) {
      expect((await run(env(disabled))).status).toBe("DISABLED");
    }
    expect((await run({ ...env(), POLLING_MODE: "mirror" })).status).toBe("NOT_ACTIVE_PRODUCTION_RUNTIME");
    // Enabled from after the activity: no back-pay.
    await run(env(`${GUILD}=${at(100).toISOString()}`));

    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("uses the operator CLI to activate the controlled guild no earlier than its configured boundary", async () => {
    const configuredStart = new Date(Date.now() + 60_000);
    const controlledEnv = {
      ...env(`${GUILD}=${configuredStart.toISOString()}`),
      DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD,
    };
    const activationAt = new Date();

    expect((await runDuskEarningCommand(["status", "--guild", GUILD], controlledEnv, activationAt)).enabled).toBe(false);
    expect((await runDuskEarnings({ guildId: GUILD, env: controlledEnv, now: activationAt })).status).toBe("HELD");
    await expect(runDuskEarningCommand(
      ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved launch", "--confirm"],
      controlledEnv,
      activationAt,
    )).resolves.toMatchObject({ enabled: false, reason: "before_effective_start" });
    const stored = await readDuskEarningControlState(GUILD);
    expect(stored?.enabled).toBe(true);
    expect(Date.parse(stored!.effectiveStartsAt)).toBe(configuredStart.getTime());
    expect(stored?.audit.map((entry) => entry.action)).toEqual(["activated"]);
    expect((await runDuskEarningCommand(["status", "--guild", GUILD], controlledEnv, activationAt)).effectiveStartsAt)
      .toBe(configuredStart.toISOString());
  });

  it("holds new capture and credit, persists across reads, and resumes with a fresh no-backpay boundary", async () => {
    await link("#PYLQ2", MEMBER);
    await war({ sync: 1, endHours: 30 });
    const controlledEnv = {
      ...env(),
      DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD,
    };
    const old = new Date(WEEK.getTime() + 15 * HOUR);
    const activate = ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved", "--confirm"];
    const hold = ["hold", "--guild", GUILD, "--actor", "operator", "--reason", "pause", "--confirm"];
    const resume = ["resume", "--guild", GUILD, "--actor", "operator", "--reason", "resume", "--confirm"];

    await runDuskEarningCommand(activate, controlledEnv, old);
    expect((await runDuskEarnings({ guildId: GUILD, env: controlledEnv })).counts.CREDITED).toBe(1);
    await runDuskEarningCommand(hold, controlledEnv, new Date());
    expect((await readDuskEarningControlState(GUILD))?.enabled).toBe(false);

    const before = await admin.duskContributionWeek.count();
    await recordContributionObservations({
      guildId: GUILD,
      observations: [{ playerTag: "#PYLQ8", clanTag: CLAN_A, donations: 20, donationsReceived: 0, observedAt: new Date() }],
    });
    expect(await admin.duskContributionWeek.count()).toBe(before);

    const heldRun = await runDuskEarnings({ guildId: GUILD, env: controlledEnv });
    expect(heldRun.status).toBe("HELD");
    expect(await balance()).toBe(4);
    await runDuskEarningCommand(resume, controlledEnv, new Date());
    const resumed = await readDuskEarningControlState(GUILD);
    expect(resumed?.enabled).toBe(true);
    expect(Date.parse(resumed!.effectiveStartsAt)).toBeGreaterThan(old.getTime());
    expect(resumed?.audit.map((entry) => entry.action)).toEqual(["activated", "held", "resumed"]);
    expect((await runDuskEarnings({ guildId: GUILD, env: controlledEnv })).counts.CREDITED).toBe(0);
    expect(await balance()).toBe(4);
  });

  it("fences every earning capture path after a hold", async () => {
    const controlledEnv = { ...env(), DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD };
    Object.assign(process.env, controlledEnv);
    const activate = ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved", "--confirm"];
    const hold = ["hold", "--guild", GUILD, "--actor", "operator", "--reason", "pause", "--confirm"];
    await runDuskEarningCommand(activate, controlledEnv, new Date(Date.now() - 1000));
    const pendingPublication = beginBaseSwapPublication({
      guildId: GUILD,
      clanKind: "FWA",
      clanTag: CLAN_A,
      warStartTime: new Date(),
      opponentTag: "#8CUVQ",
      rosterEvidence: { complete: true, playerTags: ["#PYLQ8"] },
      entries: [{ playerTag: "#PYLQ8", discordUserId: MEMBER, section: "war_bases" }],
    });
    const pendingPublicationId = await pendingPublication;
    expect(pendingPublicationId).not.toBeNull();
    await recordContributionObservations({
      guildId: GUILD,
      observations: [{ playerTag: "#PYLQ8", clanTag: CLAN_A, donations: 20, donationsReceived: 0, capitalContributionsTotal: 100, observedAt: new Date() }],
    });
    await runDuskEarningCommand(hold, controlledEnv, new Date());
    await confirmBaseSwapPublication(pendingPublication, "910000000000000002");
    expect(await admin.fwaBaseSwapPublication.findUniqueOrThrow({ where: { id: pendingPublicationId! } }))
      .toMatchObject({ messageId: null, postedAt: null });

    await recordContributionObservations({
      guildId: GUILD,
      observations: [{ playerTag: "#PYLQ8", clanTag: CLAN_A, donations: 20, donationsReceived: 0, observedAt: new Date() }],
    });
    await recordBaseSwapAcknowledgments({
      tracked: { guildId: GUILD, clanTag: CLAN_A, messageId: "910000000000000001", referenceId: null },
      clanKind: "FWA",
      warStartTimeIso: new Date().toISOString(),
      discordUserId: MEMBER,
      entries: [{ playerTag: "#PYLQ8", section: "war_bases" }],
    });
    const publicationId = await beginBaseSwapPublication({
      guildId: GUILD,
      clanKind: "FWA",
      clanTag: CLAN_A,
      warStartTime: new Date(),
      opponentTag: "#8CUVQ",
      rosterEvidence: { complete: true, playerTags: ["#PYLQ8"] },
      entries: [{ playerTag: "#PYLQ8", discordUserId: MEMBER, section: "war_bases" }],
    });

    expect(publicationId).toBeNull();
    expect(await admin.duskContributionWeek.count()).toBe(1);
    expect(await admin.fwaBaseSwapAcknowledgment.count()).toBe(0);
    expect(await admin.fwaBaseSwapPublication.count()).toBe(1);

    const resumedAt = new Date();
    await runDuskEarningCommand(
      ["resume", "--guild", GUILD, "--actor", "operator", "--reason", "resume", "--confirm"],
      controlledEnv,
      resumedAt,
    );
    await recordContributionObservations({
      guildId: GUILD,
      observations: [{
        playerTag: "#PYLQ8",
        clanTag: CLAN_A,
        donations: 50,
        donationsReceived: 0,
        observedAt: new Date(resumedAt.getTime() - 1),
      }],
    });
    expect(await admin.duskContributionWeek.count()).toBe(1);
    await recordContributionObservations({
      guildId: GUILD,
      observations: [{
        playerTag: "#PYLQ8",
        clanTag: CLAN_A,
        donations: 50,
        donationsReceived: 0,
        capitalContributionsTotal: 500,
        observedAt: new Date(resumedAt.getTime() + 1),
      }],
    });
    const resumedContribution = await admin.duskContributionWeek.findFirstOrThrow({ where: { guildId: GUILD } });
    expect(resumedContribution.donated).toBe(0);
    expect(resumedContribution.capitalContributed).toBe(0);
  });

  it("checks a controlled reward's activity time at the ledger boundary after resume", async () => {
    await link("#PYLQ2", MEMBER);
    expect(await ensureDuskEarningPolicy()).toBe(true);
    const controlledEnv = { ...env(), DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD };
    const now = Date.now();
    const activateAt = new Date(now - 15 * 60_000);
    const holdAt = new Date(now - 10 * 60_000);
    const resumeAt = new Date(now - 5 * 60_000);
    const activate = ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved", "--confirm"];
    const hold = ["hold", "--guild", GUILD, "--actor", "operator", "--reason", "pause", "--confirm"];
    const resume = ["resume", "--guild", GUILD, "--actor", "operator", "--reason", "resume", "--confirm"];
    const reward = (sourceEventId: string, eventAt: Date) => ({
      guildId: GUILD,
      discordUserId: MEMBER,
      bucket: "routine",
      amount: 4,
      at: eventAt,
      sourceEventType: "runtime-control-regression",
      sourceEventId,
      keySuffix: sourceEventId,
      reason: "Synthetic runtime-control regression",
    });
    // These represent evidence collected before the hold but still waiting for ledger admission.
    const pendingPreHoldReward = reward("pre-hold-pending", new Date(now - 12 * 60_000));
    const pausedPeriodReward = reward("paused-activity", new Date(now - 7 * 60_000));

    await runDuskEarningCommand(activate, controlledEnv, activateAt);
    await runDuskEarningCommand(hold, controlledEnv, holdAt);
    await runDuskEarningCommand(resume, controlledEnv, resumeAt);

    expect(await creditDuskReward(pendingPreHoldReward, controlledEnv)).toBe("REFUSED");
    expect(await creditDuskReward(pausedPeriodReward, controlledEnv)).toBe("REFUSED");
    expect(await creditDuskReward(reward("post-resume", new Date(now - 2 * 60_000)), controlledEnv)).toBe("CREDITED");

    const legacyReward = await creditDuskReward({
      guildId: GUILD,
      discordUserId: MEMBER,
      bucket: "routine",
      amount: 4,
      at: new Date(now - 3 * 60_000),
      sourceEventType: "runtime-control-regression",
      sourceEventId: "legacy-env",
      keySuffix: "legacy-env",
      reason: "Synthetic legacy compatibility regression",
    }, env());
    expect(legacyReward).toBe("CREDITED");
    expect(await balance()).toBe(8);
    expect(await admin.duskLedgerEntry.count({ where: { sourceEventType: "runtime-control-regression" } })).toBe(2);
  });

  it("lets a transaction admitted before hold finish and blocks later admissions", async () => {
    const controlledEnv = { ...env(), DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD };
    const activate = ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved", "--confirm"];
    const hold = ["hold", "--guild", GUILD, "--actor", "operator", "--reason", "pause", "--confirm"];
    await runDuskEarningCommand(activate, controlledEnv, new Date(Date.now() - 1000));
    let markAdmitted!: () => void;
    let finishWrite!: () => void;
    const admitted = new Promise<void>((resolve) => { markAdmitted = resolve; });
    const finish = new Promise<void>((resolve) => { finishWrite = resolve; });
    const writer = admin.$transaction(async (tx) => {
      const state = await readDuskEarningControlLocked(tx, GUILD, controlledEnv);
      expect(state.enabled).toBe(true);
      markAdmitted();
      await finish;
      await tx.botSetting.upsert({
        where: { key: "test_dusk_earning_admitted_write" },
        create: { key: "test_dusk_earning_admitted_write", value: "finished" },
        update: { value: "finished" },
      });
    });
    await admitted;
    let holdFinished = false;
    const holding = runDuskEarningCommand(hold, controlledEnv, new Date()).then((result) => {
      holdFinished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(holdFinished).toBe(false);
    finishWrite();
    await writer;
    expect((await holding).reason).toBe("held");
    expect(await admin.botSetting.findUnique({ where: { key: "test_dusk_earning_admitted_write" } })).not.toBeNull();
  });

  it("keeps legacy env-only behavior and fails closed for wrong guilds and mirror runtime", async () => {
    const legacy = env();
    expect((await runDuskEarnings({ guildId: GUILD, env: legacy })).status).toBe("COMPLETED");

    const controlledEnv = { ...legacy, DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD };
    await expect(runDuskEarningCommand(
      ["activate", "--guild", OTHER_GUILD, "--actor", "operator", "--reason", "wrong target", "--confirm"],
      controlledEnv,
      new Date(),
    )).rejects.toThrow();
    await expect(runDuskEarningCommand(
      ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "wrong runtime", "--confirm"],
      { ...controlledEnv, NODE_ENV: "development" },
      new Date(),
    )).rejects.toThrow();
    expect((await runDuskEarnings({ guildId: GUILD, env: { ...controlledEnv, POLLING_MODE: "mirror" } })).status)
      .toBe("NOT_ACTIVE_PRODUCTION_RUNTIME");
    expect(await readDuskEarningControlState(GUILD)).toBeNull();
  });

  it("makes repeated operator actions idempotent and keeps one audit event per transition", async () => {
    const controlledEnv = { ...env(), DUSK_EARNING_RUNTIME_CONTROL_GUILDS: GUILD };
    const activate = ["activate", "--guild", GUILD, "--actor", "operator", "--reason", "approved", "--confirm"];
    const atNow = new Date(Date.now() - 1000);
    await runDuskEarningCommand(activate, controlledEnv, atNow);
    await runDuskEarningCommand(activate, controlledEnv, new Date());
    const state = await readDuskEarningControlState(GUILD);
    expect(state?.audit).toHaveLength(1);
  });

  it("credits a compliant war once across replays and concurrent runs", async () => {
    await link("#PYLQ2", MEMBER);
    await war({ sync: 1, endHours: 30 });

    await Promise.all([run(), run()]);
    const replay = await run();

    expect(replay.counts.ALREADY_CREDITED).toBe(1);
    expect(await balance()).toBe(4);
    expect(await balance(MEMBER, OTHER_GUILD)).toBe(0);
  });

  it("withholds war value for every missing or bad piece of evidence", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ8", SECOND, false);
    await war({ sync: null, endHours: 30 });
    await war({ sync: 2, endHours: 40, evaluation: null });
    await war({ sync: 3, endHours: 50, evaluation: "PENDING" });
    await war({ sync: 4, endHours: 60, violation: true });
    await war({ sync: 5, endHours: 70, missed: 1 });
    await war({ sync: 6, endHours: 80, matchType: "BL" });
    await run();

    expect(await admin.duskLedgerEntry.count()).toBe(0);
  });

  it("pays ordinary current linked accounts without requiring token verification", async () => {
    await link("#PYLQ8", SECOND, false);
    await war({ sync: 8, endHours: 90, tag: "#PYLQ8" });
    await run();
    expect(await balance(SECOND)).toBe(4);
  });

  it("does not credit evidence that predates deliberate guild enrollment", async () => {
    await link("#PYLQ2", MEMBER, true, false);
    await war({ sync: 9, endHours: 30 });
    const binding = await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId: MEMBER } });
    await admin.duskGuildEnrollment.create({ data: { guildId: GUILD, identityId: binding.identityId, enrolledAt: at(100) } });
    await run();
    expect(await balance()).toBe(0);
  });

  it("requires token ownership only when strict guild account policy is enabled", async () => {
    await link("#PYLQ8", SECOND, false);
    await war({ sync: 10, endHours: 90, tag: "#PYLQ8" });
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "strict account policy test", expectedImportedGuilds: [] });
    await updateDuskGuildEconomySettings({
      guildId: GUILD,
      expectedRevision: 0,
      actor: MEMBER,
      reason: "test strict mode",
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    });
    await run();
    expect(await balance(SECOND)).toBe(0);
  });

  it("rechecks strict policy at ledger admission but preserves an already admitted reward", async () => {
    await link("#PYLQ8", SECOND, false);
    expect(await ensureDuskEarningPolicy()).toBe(true);
    const makeReward = (sourceEventId: string) => ({
      guildId: GUILD,
      discordUserId: SECOND,
      bucket: "routine" as const,
      amount: 4,
      at: at(150),
      sourceEventType: "policy-admission-regression",
      sourceEventId,
      keySuffix: sourceEventId,
      reason: "Synthetic policy admission regression",
      playerTags: ["#PYLQ8"],
    });
    expect(await creditDuskReward(makeReward("admitted-before-flip"), env())).toBe("CREDITED");
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "strict admission test", expectedImportedGuilds: [] });
    await updateDuskGuildEconomySettings({
      guildId: GUILD,
      expectedRevision: 0,
      actor: MEMBER,
      reason: "strict admission policy",
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    });

    expect(await creditDuskReward(makeReward("admitted-before-flip"), env())).toBe("ALREADY_CREDITED");
    expect(await creditDuskReward(makeReward("after-flip"), env())).toBe("REFUSED");
  });

  it("rejects ordinary-mode evidence after a strict-policy flip even when the current link is verified", async () => {
    await link("#PYLQ8", SECOND, false);
    expect(await ensureDuskEarningPolicy()).toBe(true);
    const staleReward = {
      guildId: GUILD,
      discordUserId: SECOND,
      bucket: "routine" as const,
      amount: 4,
      at: at(150),
      sourceEventType: "policy-mode-snapshot-regression",
      sourceEventId: "collected-in-linked-mode",
      keySuffix: "collected-in-linked-mode",
      reason: "Synthetic stale account-policy evidence",
      playerTags: ["#PYLQ8"],
      accountPolicy: { source: "legacy" as const, revision: null, requireVerifiedAccounts: false },
    };
    await admin.playerLink.update({
      where: { playerTag: "#PYLQ8" },
      data: {
        verificationStatus: "VERIFIED",
        verificationMethod: "PLAYER_API_TOKEN",
        verifiedAt: PROGRAM_START,
        verifiedByDiscordUserId: SECOND,
      },
    });
    await admin.playerLinkOwnershipEvent.updateMany({ where: { playerTag: "#PYLQ8" }, data: { ownerProven: true } });
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "policy mode snapshot test", expectedImportedGuilds: [] });
    await updateDuskGuildEconomySettings({
      guildId: GUILD,
      expectedRevision: 0,
      actor: MEMBER,
      reason: "strict policy mode snapshot",
      patch: { accountEligibility: { requireVerifiedAccounts: true } },
    });

    expect(await creditDuskReward(staleReward, env())).toBe("REFUSED");
  });

  it("pays one war reward per member per sync and lets no extra account hide a violation", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ9", MEMBER);
    await war({ sync: 1, endHours: 30 });
    await war({ sync: 1, endHours: 31, tag: "#PYLQ9", clanTag: CLAN_B });
    await war({ sync: 2, endHours: 60 });
    await war({ sync: 2, endHours: 61, tag: "#PYLQ9", clanTag: CLAN_B, violation: true });

    await run();

    expect(await balance()).toBe(4);
  });

  it("reprices and switches off rules only for activity after the change", async () => {
    await link("#PYLQ2", MEMBER);
    await war({ sync: 1, endHours: 30 });
    await war({ sync: 2, endHours: 60 });
    await war({ sync: 3, endHours: 90 });
    await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "rate history", expectedImportedGuilds: [] });
    const { audit: _audit, ...start } = defaultDuskGuildEconomyConfig(GUILD);
    const enabled = { ...start, revision: 1, earning: { enabled: true, effectiveStartsAt: PROGRAM_START.toISOString() } };
    const raised = { ...enabled, revision: 2, earning: { ...enabled.earning, rules: { fwaWar: { enabled: true, amount: 6 } } } };
    const stopped = { ...raised, revision: 3, earning: { ...raised.earning, rules: { fwaWar: { enabled: false, amount: 6 }, weeklyQuest: { enabled: false, amount: 8 } } } };
    const entry = (revision: number, when: Date, oldValue: object, newValue: object) =>
      ({ revision, actor: MEMBER, reason: "test", at: when.toISOString(), oldValue, newValue });
    const value = JSON.stringify({ ...stopped, audit: [entry(1, PROGRAM_START, start, enabled), entry(2, at(45), enabled, raised), entry(3, at(75), raised, stopped)] });
    await admin.botSetting.upsert({
      where: { key: `dusk_guild_economy:${GUILD}` },
      create: { key: `dusk_guild_economy:${GUILD}`, value },
      update: { value },
    });

    await run();
    await run();

    expect(await balance()).toBe(4 + 6);
    const entries = await admin.duskLedgerEntry.findMany({ orderBy: { amount: "asc" } });
    expect(entries.map((row) => row.amount)).toEqual([4, 6]);
    expect(entries[0]!.policyVersion).toBe("earning-v1");
    expect(entries[1]!.policyVersion).toMatch(/^earning-g-/);
  });

  it("pays the three-war quest once and shows its progress", async () => {
    await link("#PYLQ2", MEMBER);
    await war({ sync: 1, endHours: 30 });
    await war({ sync: 2, endHours: 60 });
    const progress = () => getDuskQuestProgress({ guildId: GUILD, discordUserId: MEMBER, env: env(), now: at(150) });
    expect(await progress()).toMatchObject({ completed: 2, reward: 8 });
    await run();
    expect(await balance()).toBe(8);

    await war({ sync: 3, endHours: 90 });
    await war({ sync: 4, endHours: 120 });
    await run();
    await run();

    expect(await progress()).toMatchObject({ completed: 3 });
    expect(await balance()).toBe(4 * 4 + 8);
  });

  it("pays bot-posted rep actions once per clan war, never checklist reactions", async () => {
    await repEvent({ kind: "mail" });
    await repEvent({ kind: "mail", eventHours: 12 });
    await repEvent({ kind: "mail", userId: SECOND, eventHours: 13 });
    await repEvent({ kind: "swap" });
    await repEvent({ kind: "checklist" });

    await run();

    expect(await balance()).toBe(4);
    expect(await balance(SECOND)).toBe(0);
  });

  it("projects the same rep earnings the ledger pays from the same stored events", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ8", SECOND);
    await repEvent({ kind: "mail", warHours: 10 });
    await repEvent({ kind: "swap", warHours: 10 });
    // A repeat by the same member, and another member repeating the same action for the same war.
    await repEvent({ kind: "mail", warHours: 10, eventHours: 12 });
    await repEvent({ kind: "swap", warHours: 10, eventHours: 13, userId: SECOND });
    await repEvent({ kind: "checklist", warHours: 30 });
    await repEvent({ kind: "checklist", warHours: 50, userId: SECOND });

    await run();
    const report = buildDuskAffordabilityReport({
      scope: { guildId: GUILD, from: WEEK, to: new Date(WEEK.getTime() + 7 * DAY), snapshotAt: new Date() },
      events: await admin.repWorkActivityEvent.findMany({ where: { guildId: GUILD } }),
      members: [{ discordUserId: MEMBER }, { discordUserId: SECOND }],
      policy: { rateDuskits: 2, weeklyCapDuskits: 20, targetDuskits: 100 },
    });

    expect([await balance(), await balance(SECOND)]).toEqual([4, 0]);
    expect(report.members.map((member) => member.weeks[0].cappedDuskits)).toEqual([4, 0]);
  });

  it("holds the rep and routine caps separately, including under concurrency", async () => {
    await link("#PYLQ2", MEMBER);
    for (let i = 0; i < 15; i += 1) await repEvent({ warHours: 2 + i });
    for (let i = 1; i <= 8; i += 1) await war({ sync: i, endHours: 25 + i * 10 });

    await Promise.allSettled([run(), run()]);
    const settled = await run();

    expect(settled.counts.CAP_REACHED).toBeGreaterThan(0);
    const entries = await admin.duskLedgerEntry.findMany();
    const sum = (bucket: string) =>
      entries.filter((entry) => entry.idempotencyKey.includes(`:${bucket}:`)).reduce((total, e) => total + e.amount, 0);
    expect(sum("repWork")).toBe(20);
    // 4+4+4 + quest 8 + 4+4 = 28; another +4 would pass 30.
    expect(sum("routine")).toBe(28);
    expect(await balance()).toBe(48);
  });

  it("pays +8 once to roster accounts the first complete announcement does not list", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ8", SECOND);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    await swapWar({ sync: 1, endHours: 30, tag: "#PYLQ8" });
    await announce(warId, [{ tag: "#PYLQ8", userId: SECOND }]);
    // A repeat drops the named member: it neither earns for them nor pays anyone twice.
    await announce(warId, [{ tag: "#PYLQ9" }]);

    await Promise.all([run(), run()]);
    await run();

    expect(await balance()).toBe(8);
    expect(await balance(SECOND)).toBe(0);
    expect(await swapEntries()).toHaveLength(1);
  });

  it("uses the FWA-base list in a blacklist war", async () => {
    await link("#PYLQ2", MEMBER);
    const warId = await swapWar({ sync: 1, endHours: 30, matchType: "BL" });
    await announce(warId, [{ tag: "#PYLQ8", section: "fwa_bases" }]);

    await run();

    expect(await balance()).toBe(8);
  });

  it("pays nothing from incomplete, ambiguous or failed evidence", async () => {
    await link("#PYLQ2", MEMBER);
    const other: Listed[] = [{ tag: "#PYLQ8" }];
    await announce(await swapWar({ sync: 1, endHours: 30 }), other, { complete: false });
    await announce(await swapWar({ sync: 2, endHours: 40 }), other, { posted: false });
    await announce(await swapWar({ sync: 3, endHours: 50 }), [{ tag: "#PYLQ8", section: "base_errors" }]);
    await announce(await swapWar({ sync: 4, endHours: 60 }), [{ tag: "#PYLQ8", section: "fwa_bases" }]);
    await announce(await swapWar({ sync: 5, endHours: 70 }), [...other, { tag: "#PYLQ9", section: "fwa_bases" }]);
    await announce(await swapWar({ sync: 6, endHours: 80 }), other, { roster: ["#PYLQ8"] });
    await announce(await swapWar({ sync: null as never, endHours: 90 }), other);
    await swapWar({ sync: 8, endHours: 100 });

    await run();

    expect(await swapEntries()).toHaveLength(0);
  });

  it("keeps everyone named by an earlier failed or incomplete attempt unrewarded", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ8", SECOND);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    await swapWar({ sync: 1, endHours: 30, tag: "#PYLQ8" });
    await announce(warId, [{ tag: "#PYLQ2", userId: MEMBER }], { posted: false });
    await announce(warId, [{ tag: "#PYLQ9" }]);

    await run();

    expect(await balance()).toBe(0);
    expect(await balance(SECOND)).toBe(8);
  });

  it.each([
    ["is still tracked", async (_messageId: string) => undefined],
    ["expired before settlement", async (messageId: string) => {
      await admin.trackedMessage.update({ where: { messageId }, data: { status: "EXPIRED" } });
    }],
    ["has no tracking row left", async (messageId: string) => {
      await admin.trackedMessage.delete({ where: { messageId } });
    }],
  ])("withholds a war whose earlier unrecorded post %s", async (_label, age) => {
    await link("#PYLQ2", MEMBER);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    const messageId = await unrecordedPost(warId);
    await announce(warId, [{ tag: "#PYLQ8" }]);
    await age(messageId);

    await run();

    expect(await swapEntries()).toHaveLength(0);
  });

  it("withholds when the durable trail is incomplete", async () => {
    await link("#PYLQ2", MEMBER);
    const other: Listed[] = [{ tag: "#PYLQ8" }];
    // The evidence post has no rep-work event.
    await announce(await swapWar({ sync: 1, endHours: 30 }), other, { repWork: false });
    // An earlier post whose war could not be identified, with its tracking row gone.
    const unidentified = await swapWar({ sync: 2, endHours: 60 });
    const messageId = await unrecordedPost(unidentified, { warIdentity: false });
    await admin.trackedMessage.delete({ where: { messageId } });
    await announce(unidentified, other);

    await run();

    expect(await swapEntries()).toHaveLength(0);
  });

  it("withholds wars that began before capture could have been on", async () => {
    await link("#PYLQ2", MEMBER);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    await announce(warId, [{ tag: "#PYLQ8" }]);

    // The war ends after the start, but its prep day does not.
    await run(env(`${GUILD}=${at(0).toISOString()}`));

    expect(await swapEntries()).toHaveLength(0);
  });

  it("is not affected by a later unrecorded repost", async () => {
    await link("#PYLQ2", MEMBER);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    await announce(warId, [{ tag: "#PYLQ8" }]);
    await unrecordedPost(warId);

    await run();

    expect(await balance()).toBe(8);
  });

  it("lets no second account of a listed member earn, and stays inside the guild", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ9", MEMBER);
    const warId = await swapWar({ sync: 1, endHours: 30 });
    await swapWar({ sync: 1, endHours: 30, tag: "#PYLQ9" });
    await announce(warId, [{ tag: "#PYLQ9", userId: MEMBER }]);

    await run();

    expect(await swapEntries()).toHaveLength(0);
    expect(await balance(MEMBER, OTHER_GUILD)).toBe(0);
  });

  it("applies routine caps to ordinary linked accounts without token proof", async () => {
    await link("#PYLQ2", MEMBER);
    await link("#PYLQ8", SECOND, false);
    for (let i = 1; i <= 4; i += 1) {
      const warId = await swapWar({ sync: i, endHours: 25 + i * 10 });
      await swapWar({ sync: i, endHours: 25 + i * 10, tag: "#PYLQ8" });
      await announce(warId, [{ tag: "#PYLQ9" }]);
    }

    const result = await run();

    expect(result.counts.CAP_REACHED).toBe(2);
    expect(await balance()).toBe(24);
    expect(await balance(SECOND)).toBe(24);
  });

  it("records no evidence where earning is not configured", async () => {
    const input = {
      guildId: OTHER_GUILD,
      clanKind: "FWA" as const,
      clanTag: CLAN_A,
      warStartTime: at(1),
      opponentTag: "#9LLYY",
      rosterEvidence: { complete: true, playerTags: ROSTER },
      entries: [],
    };
    expect(await beginBaseSwapPublication(input)).toBeNull();
    expect(await admin.fwaBaseSwapPublication.count()).toBe(0);
  });

  /** Three compliant wars (so the quest), one rep action, and a swap announcement not listing the member. */
  async function everyKindOfEarning() {
    await link("#PYLQ2", MEMBER);
    const first = await war({ sync: 1, endHours: 30 });
    await war({ sync: 2, endHours: 60 });
    await war({ sync: 3, endHours: 90 });
    await repEvent({ kind: "mail", warHours: 100 });
    await announce(first, [{ tag: "#PYLQ8" }]);
  }
  const OTHER_EARNINGS = 3 * 4 + 8 + 2;

  it.each([
    ["is unset", env(STARTED, "")],
    ["names only another guild", env(STARTED, `${OTHER_GUILD}=${PROGRAM_START.toISOString()}`)],
    ["has no start time", env(STARTED, GUILD)],
    ["starts before deployment", env(STARTED, `${GUILD}=${new Date(DEPLOYED_AT.getTime() - 1).toISOString()}`)],
    ["starts after the war", env(STARTED, `${GUILD}=${at(100).toISOString()}`)],
  ])("keeps war, rep and quest earning when the proactive gate %s", async (_label, gated) => {
    await everyKindOfEarning();

    expect((await run(gated)).status).toBe("COMPLETED");

    expect(await swapEntries()).toHaveLength(0);
    expect(await balance()).toBe(OTHER_EARNINGS);
  });

  it("adds +8 only once the gate is valid", async () => {
    await everyKindOfEarning();
    await run(env(STARTED, ""));
    await run(env(STARTED, `${GUILD}=${DEPLOYED_AT.toISOString()}`));

    expect(await balance()).toBe(OTHER_EARNINGS + 8);
  });

  it.each([
    ["the deployment time is unrecorded", async () => {
      await admin.$executeRawUnsafe(`DELETE FROM "_prisma_migrations"`);
    }],
    ["the evidence cannot be read", async () => {
      vi.spyOn(prisma.fwaBaseSwapPublication, "findMany").mockRejectedValueOnce(new Error("synthetic"));
    }],
  ])("keeps other earning when %s", async (_label, breakProactive) => {
    await everyKindOfEarning();
    await breakProactive();

    expect((await run()).status).toBe("COMPLETED");

    expect(await swapEntries()).toHaveLength(0);
    expect(await balance()).toBe(OTHER_EARNINGS);
  });

  it("captures no evidence while the gate is off", async () => {
    process.env.DUSK_EARNING_GUILDS = STARTED;
    delete process.env.DUSK_PROACTIVE_SWAP_GUILDS;
    const publication = beginBaseSwapPublication({
      guildId: GUILD,
      clanKind: "FWA",
      clanTag: CLAN_A,
      warStartTime: at(1),
      opponentTag: "#9LLYY",
      entries: [],
    });

    expect(await publication).toBeNull();
    delete process.env.DUSK_EARNING_GUILDS;
  });

  describe("base-swap acknowledgment follow-up", () => {
    const warStart = at(6);
    const enable = (guilds = STARTED) => {
      vi.stubEnv("POLLING_MODE", "active");
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DUSK_EARNING_GUILDS", guilds);
    };
    const entry = (playerTag: string, userId: string, section: "war_bases" | "base_errors") => ({
      position: 1,
      playerTag,
      playerName: "synthetic",
      discordUserId: userId,
      townhallLevel: 16,
      section,
      acknowledged: false,
    });
    const post = async (messageId: string, clanKind = "FWA") =>
      admin.trackedMessage.create({
        data: {
          guildId: GUILD,
          channelId: "channel",
          messageId,
          featureType: "FWA_BASE_SWAP",
          clanTag: CLAN_A,
          expiresAt: new Date(Date.now() + DAY),
          metadata: {
            clanName: "synthetic",
            clanKind,
            createdByUserId: POSTER,
            createdAtIso: at(7).toISOString(),
            warStartTimeIso: warStart.toISOString(),
            swapReminder: true,
            entries: [
              entry("#PYLQ2", MEMBER, "war_bases"),
              entry("#PYLQ9", MEMBER, "base_errors"),
              entry("#PYLQ8", SECOND, "war_bases"),
            ],
          },
        },
      });
    const react = (messageId: string, reactorUserId: string, edit: () => Promise<unknown> = async () => undefined) =>
      trackedMessageService.handleFwaBaseSwapReaction({
        messageId,
        reactorUserId,
        message: { id: messageId, channelId: "channel", edit },
        render: () => "",
      });
    const stored = () =>
      admin.fwaBaseSwapAcknowledgment.findMany({ orderBy: [{ playerTag: "asc" }] });

    it("keeps who acknowledged each listed account, and when, without paying anything", async () => {
      enable();
      await post("800000000000009001");
      const before = Date.now();

      await react("800000000000009001", MEMBER);
      await react("800000000000009001", MEMBER);

      const rows = await stored();
      expect(rows).toMatchObject([
        { guildId: GUILD, clanTag: CLAN_A, playerTag: "#PYLQ2", discordUserId: MEMBER, section: "war_bases", warStartTime: warStart },
        { playerTag: "#PYLQ9", discordUserId: MEMBER, section: "base_errors" },
      ]);
      expect(rows[0].acknowledgedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(await admin.duskLedgerEntry.count()).toBe(0);
    });

    it("keeps the first acknowledgment time when the post edit fails and the member reacts again", async () => {
      enable();
      await post("800000000000009002");

      await expect(
        react("800000000000009002", SECOND, async () => {
          throw new Error("discord unavailable");
        }),
      ).rejects.toThrow("discord unavailable");
      const [first] = await stored();
      await react("800000000000009002", SECOND);

      expect(await stored()).toEqual([first]);
    });

    it.each([
      ["earning is not enabled for the server", "", "FWA"],
      ["the post is for CWL", STARTED, "CWL"],
    ])("records nothing when %s", async (_label, guilds, clanKind) => {
      enable(guilds);
      await post("800000000000009003", clanKind);

      expect(await react("800000000000009003", MEMBER)).toBe(true);

      expect(await stored()).toEqual([]);
    });
  });

  describe("donation and Capital Gold contribution quests", () => {
    const ALT = "#PYLQ9";
    beforeEach(async () => {
      vi.stubEnv("POLLING_MODE", "active");
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("DUSK_EARNING_GUILDS", STARTED);
    });

    type Seen = { donated?: number | null; received?: number | null; gold?: number | null; tag?: string; clanTag?: string };
    const observe = (hours: number, { tag = "#PYLQ2", clanTag = CLAN_A, ...seen }: Seen) =>
      recordContributionObservations({
        guildId: GUILD,
        observations: [
          {
            playerTag: tag,
            clanTag,
            donations: seen.donated === undefined ? 0 : seen.donated,
            donationsReceived: seen.received === undefined ? 0 : seen.received,
            capitalContributionsTotal: seen.gold === undefined ? 0 : seen.gold,
            observedAt: at(hours),
          },
        ],
      });
    const member = async () => {
      await link("#PYLQ2", MEMBER);
      return (await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId: MEMBER } })).identityId;
    };
    const assign = (identityId: string, questId: string, threshold: number) =>
      admin.duskQuestAssignment.create({ data: { guildId: GUILD, identityId, weekStart: WEEK, questId, threshold } });
    const questEntries = () => admin.duskLedgerEntry.findMany({ where: { sourceEventType: "dusk-weekly-quest" } });
    const weeks = () => admin.duskContributionWeek.findMany({ orderBy: [{ playerTag: "asc" }, { clanTag: "asc" }] });

    it("keeps only what grew between two observations in one clan and week", async () => {
      await observe(1, { donated: 100, received: 40, gold: 5_000 });
      await observe(2, { donated: 300, received: 90, gold: 9_000 });
      // A counter that went back (season reset, rejoin) starts a new baseline for donations.
      await observe(3, { donated: 20, received: 0, gold: 9_000 });
      await observe(4, { donated: 70, received: 0, gold: 10_000 });
      // Replays and late arrivals change nothing.
      await observe(4, { donated: 70, received: 0, gold: 10_000 });
      await observe(2, { donated: 900, received: 0, gold: 99_000 });
      // Another clan starts its own baseline.
      await observe(5, { donated: 500, received: 0, gold: 10_000, clanTag: CLAN_B });

      expect(await weeks()).toMatchObject([
        { clanTag: CLAN_A, donated: 250, received: 50, capitalContributed: 5_000, weekStart: WEEK },
        { clanTag: CLAN_B, donated: 0, received: 0, capitalContributed: 0 },
      ]);
    });

    it("never treats a missing counter as zero", async () => {
      await observe(1, { donated: null, received: null, gold: null });
      await observe(2, { donated: 800, received: 10, gold: 2_000_000 });

      expect(await weeks()).toMatchObject([{ donated: 0, received: 0, capitalContributed: 0 }]);
    });

    it.each([
      ["earning is not enabled for the server", { DUSK_EARNING_GUILDS: "" }],
      ["the runtime is a mirror", { POLLING_MODE: "mirror" }],
    ])("records nothing when %s", async (_label, overrides) => {
      for (const [name, value] of Object.entries(overrides)) vi.stubEnv(name, value);

      await observe(1, { donated: 100 });

      expect(await weeks()).toEqual([]);
    });

    it("pays the contribution quest once from one account's own growth", async () => {
      await assign(await member(), "capital-gold-contributed", 20_000);
      await observe(1, { gold: 100_000 });
      await observe(30, { gold: 121_000 });

      await run();
      await run();

      expect(await questEntries()).toMatchObject([{ amount: 8 }]);
    });

    it("does not add two accounts together for the contribution quest", async () => {
      await assign(await member(), "capital-gold-contributed", 20_000);
      await link(ALT, MEMBER);
      for (const tag of ["#PYLQ2", ALT]) {
        await observe(1, { tag, gold: 0 });
        await observe(30, { tag, gold: 12_000 });
      }

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("pays the donation quest for troops given beyond those received, once the week is over", async () => {
      await assign(await member(), "net-donations", 500);
      await observe(1, {});
      await observe(30, { donated: 700, received: 100 });
      const progress = (hours: number) =>
        getDuskQuestProgress({ guildId: GUILD, discordUserId: MEMBER, env: env(), now: at(hours) });

      expect(await progress(31)).toMatchObject({ quest: { source: "contribution", target: 500 }, completed: 500 });
      await runDuskEarnings({ guildId: GUILD, env: env(), now: at(100) });
      expect(await questEntries()).toEqual([]);

      await run();
      await run();
      expect(await questEntries()).toMatchObject([{ amount: 8 }]);
    });

    it.each([
      ["a verified second account", true],
      ["a linked but unverified second account", false],
    ])("cancels donations passed to %s", async (_label, proven) => {
      await assign(await member(), "net-donations", 500);
      await link(ALT, MEMBER, proven);
      await observe(1, {});
      await observe(1, { tag: ALT });
      await observe(30, { donated: 900 });
      await observe(30, { tag: ALT, received: 900 });

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("still subtracts troops received on a record that started before the program", async () => {
      await assign(await member(), "net-donations", 500);
      await link(ALT, MEMBER);
      await observe(1, { tag: ALT });
      await observe(30, { tag: ALT, received: 900 });
      await observe(21, {});
      await observe(30, { donated: 900 });

      await run(env(`${GUILD}=${at(20).toISOString()}`));

      expect(await questEntries()).toEqual([]);
    });

    it("still subtracts linked-alt receipts when its aggregate interval overlaps enrollment", async () => {
      const identityId = await member();
      await assign(identityId, "net-donations", 500);
      await link(ALT, MEMBER);
      await observe(1, { tag: ALT });
      await observe(81, {});
      await observe(90, { donated: 900 });
      await observe(90, { tag: ALT, received: 900 });
      await admin.duskGuildEnrollment.update({
        where: { guildId_identityId: { guildId: GUILD, identityId } },
        data: { enrolledAt: at(80) },
      });

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("pays contribution quests from ordinary linked accounts", async () => {
      const identityId = await member();
      await assign(identityId, "capital-gold-contributed", 1_000);
      await link("#PYLQ8", MEMBER, false);
      await observe(1, { tag: "#PYLQ8", gold: 0 });
      await observe(30, { tag: "#PYLQ8", gold: 50_000 });

      await run();

      expect(await questEntries()).toHaveLength(1);
    });

    it("withholds contribution quest evidence when this guild requires verification", async () => {
      const identityId = await member();
      await assign(identityId, "capital-gold-contributed", 1_000);
      await link("#PYLQ8", MEMBER, false);
      await observe(1, { tag: "#PYLQ8", gold: 0 });
      await observe(30, { tag: "#PYLQ8", gold: 50_000 });
      await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "strict contribution evidence test", expectedImportedGuilds: [] });
      await updateDuskGuildEconomySettings({
        guildId: GUILD,
        expectedRevision: 0,
        actor: MEMBER,
        reason: "test strict contribution evidence",
        patch: { accountEligibility: { requireVerifiedAccounts: true } },
      });

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("does not count aggregate contribution intervals that overlap enrollment", async () => {
      const identityId = await member();
      await assign(identityId, "capital-gold-contributed", 1_000);
      await link("#PYLQ8", MEMBER, true, false);
      await observe(1, { tag: "#PYLQ8", gold: 0 });
      await observe(90, { tag: "#PYLQ8", gold: 50_000 });
      await admin.duskGuildEnrollment.update({
        where: { guildId_identityId: { guildId: GUILD, identityId } },
        data: { enrolledAt: at(80) },
      });

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("offers contribution quests only to members observed before the week began", async () => {
      const identityId = await member();
      const nextWeek = new Date(WEEK.getTime() + 7 * DAY);
      const picks = async (weekStart: Date) => {
        const found = new Set<string>();
        for (let i = 0; i < 40; i += 1) {
          const assigned = await loadDuskQuestAssignments({
            guildId: `${GUILD}-${i}`,
            weekStart,
            identityIds: [identityId],
            persist: false,
          });
          found.add(assigned.get(identityId)!.quest.id);
        }
        return found;
      };
      await admin.duskContributionWeek.createMany({
        data: Array.from({ length: 40 }, (_, i) => ({
          guildId: `${GUILD}-${i}`,
          playerTag: "#PYLQ2",
          clanTag: CLAN_A,
          weekStart: WEEK,
          firstObservedAt: at(1),
          lastObservedAt: at(2),
        })),
      });

      expect(await picks(WEEK)).toEqual(new Set(["three-compliant-wars"]));
      expect(await picks(nextWeek)).toEqual(
        new Set(["three-compliant-wars", "net-donations", "capital-gold-contributed"]),
      );
    });
  });

  describe("stored weekly quests", () => {
    // End Sunday morning so the database's real clock has settled the fixture even when CI starts early Monday.
    const RAID_START = 3 * 24 + 7;
    const RAID_END = RAID_START + 72;
    const AFTER_SETTLEMENT = at(RAID_END + 26);
    const runAt = (now: Date, overrides?: NodeJS.ProcessEnv) =>
      runDuskEarnings({ guildId: GUILD, env: overrides ?? env(), now });
    const run = (overrides?: NodeJS.ProcessEnv) => runAt(AFTER_SETTLEMENT, overrides);
    /** A settled weekend before the quest week, which is what makes a member eligible for raid quests. */
    const HISTORY = RAID_START - 14 * 24;

    /**
     * A final record exists only for a weekend that has ended, and ownership cannot be proven into the future.
     * The quest week's weekend ends Monday 07:00 UTC, so before then it is treated as just ended.
     */
    const ended = (hours: number) => new Date(Math.min(at(hours).getTime(), Date.now() - 60_000));

    beforeEach(async () => {
      vi.stubEnv("GUILD_ID", GUILD);
      vi.stubEnv("RAID_CLAN_GUILDS", "");
      await admin.$executeRawUnsafe(
        `UPDATE "PlayerLinkOwnershipEpoch" SET "validFrom" = '${new Date(at(-40 * 24).getTime()).toISOString()}'`,
      );
    });

    async function raider(playerTag: string, discordUserId: string) {
      await link(playerTag, discordUserId);
      await admin.playerLinkOwnershipEvent.updateMany({ where: { playerTag }, data: { recordedAt: at(-30 * 24) } });
      const binding = await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId } });
      return binding.identityId;
    }

    type Weekend = { tag?: string; guildId?: string; startHours?: number; looted?: number; final?: boolean; clan?: string };
    const weekend = ({ tag = "#PYLQ2", guildId = GUILD, startHours = RAID_START, ...input }: Weekend = {}) =>
      admin.raidMemberWeekendRecord.create({
        data: {
          guildId,
          sourceClanTag: input.clan ?? "2QGRJ",
          raidSeasonStartTime: at(startHours),
          raidSeasonEndTime: ended(startHours + 72),
          playerTag: tag.slice(1),
          attacksUsed: 6,
          capitalResourcesLooted: input.looted ?? 100,
          observedAt: ended(startHours + 73),
          evidenceFinal: input.final ?? true,
        },
      });

    type Clear = {
      attackers?: string[];
      district?: string;
      guildId?: string;
      final?: boolean;
      reported?: number;
      destroyed?: number;
    };
    async function clear(input: Clear = {}) {
      const attackers = input.attackers ?? ["#PYLQ2", "#PYLQ2"];
      await admin.raidDistrictHitHistory.createMany({
        data: attackers.map((attacker, index) => ({
          guildId: input.guildId ?? GUILD,
          sourceClanTag: "2QGRJ",
          raidSeasonStartTime: at(RAID_START),
          defenderTag: "9LLYY",
          districtName: input.district ?? "Wizard Valley",
          attackOrder: index + 1,
          attackerTag: attacker.slice(1),
          districtFinalAttackCount: input.reported ?? attackers.length,
          districtFinalDestructionPercent: input.destroyed ?? 100,
          observedAt: ended(RAID_END + 1),
          evidenceFinal: input.final ?? true,
        })),
      });
    }

    const assign = (identityId: string, questId: string, threshold: number, guildId = GUILD) =>
      admin.duskQuestAssignment.create({ data: { guildId, identityId, weekStart: WEEK, questId, threshold } });
    const questEntries = () => admin.duskLedgerEntry.findMany({ where: { sourceEventType: "dusk-weekly-quest" } });

    it("keeps one random pick per member across retries, restarts and config changes", async () => {
      const members: string[] = [];
      for (let index = 0; index < 40; index += 1) {
        const tag = `#PYL${"0289PYLQGRJCUV"[index % 14]}${"0289PYLQGRJCUV"[Math.floor(index / 14)]}`;
        members.push(await raider(tag, String(200000000000000000n + BigInt(index))));
        await weekend({ tag, startHours: HISTORY });
      }
      const pick = (overrides: Partial<Parameters<typeof loadDuskQuestAssignments>[0]> = {}) =>
        loadDuskQuestAssignments({ guildId: GUILD, weekStart: WEEK, identityIds: members, persist: true, ...overrides });
      const view = async (map: ReturnType<typeof pick>) =>
        [...(await map)].map(([id, value]) => `${id}|${value.quest.id}|${value.threshold}`).sort();

      // A mirror computes the same pick without storing it.
      const computed = await view(pick({ persist: false }));
      expect(await admin.duskQuestAssignment.count()).toBe(0);

      const [first, second] = await Promise.all([view(pick()), view(pick())]);
      expect(first).toEqual(computed);
      expect(second).toEqual(computed);
      expect(await admin.duskQuestAssignment.count()).toBe(40);
      expect(new Set(first.map((row) => row.split("|")[1])).size).toBe(4);

      const changed = { DUSK_QUEST_THRESHOLDS: "compliantWars=1,capitalGold=1,districtHits=9,peakHits=9" };
      expect(await view(pick({ env: changed as NodeJS.ProcessEnv }))).toEqual(first);
      expect(first.map((row) => row.split("|")[2]).sort()).not.toContain("9");

      // Another guild has no raid history here, so only the war quest is open to the same members.
      const other = await pick({ guildId: OTHER_GUILD });
      expect(new Set([...other.values()].map((value) => value.quest.id))).toEqual(new Set(["three-compliant-wars"]));
    });

    it("offers raid quests only from settled, final, attended weekends", async () => {
      const identity = await raider("#PYLQ2", MEMBER);
      await weekend({ startHours: RAID_START - 7 * 24 });
      await weekend({ startHours: HISTORY, final: false });
      await assignDuskWeeklyQuests({ guildId: GUILD, weekStart: WEEK });

      const stored = await admin.duskQuestAssignment.findMany({ where: { identityId: identity } });
      expect(stored).toMatchObject([{ questId: "three-compliant-wars", threshold: 3 }]);
    });

    it("pays a finalized raid quest from an ordinary linked account", async () => {
      await link("#PYLQ8", MEMBER, false);
      const identityId = (await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId: MEMBER } })).identityId;
      await assign(identityId, "capital-gold-looted", 100);
      await weekend({ tag: "#PYLQ8", looted: 150 });

      await run();

      expect(await questEntries()).toHaveLength(1);
    });

    it("keeps raid quest evidence behind strict guild verification", async () => {
      await link("#PYLQ8", MEMBER, false);
      const identityId = (await admin.duskIdentityBinding.findUniqueOrThrow({ where: { discordUserId: MEMBER } })).identityId;
      await assign(identityId, "capital-gold-looted", 100);
      await weekend({ tag: "#PYLQ8", looted: 150 });
      await enableDuskGuildEconomyDatabaseAuthority({ actor: "test-operator", reason: "strict raid evidence test", expectedImportedGuilds: [] });
      await updateDuskGuildEconomySettings({
        guildId: GUILD,
        expectedRevision: 0,
        actor: MEMBER,
        reason: "test strict raid evidence",
        patch: { accountEligibility: { requireVerifiedAccounts: true } },
      });

      await run();

      expect(await questEntries()).toEqual([]);
    });

    it("does not use pre-enrollment quest progress after later activity reaches the threshold", async () => {
      const identityId = await raider("#PYLQ2", MEMBER);
      await assign(identityId, "three-compliant-wars", 3);
      await war({ sync: 71, endHours: 30 });
      await war({ sync: 72, endHours: 90 });
      await war({ sync: 73, endHours: 120 });
      await admin.duskGuildEnrollment.update({ where: { guildId_identityId: { guildId: GUILD, identityId } }, data: { enrolledAt: at(80) } });

      await run();

      expect(await questEntries()).toEqual([]);
      // The war ending at 90 started at 66, before enrollment at 80, so only the war at 120 counts.
      expect(await getDuskQuestProgress({ guildId: GUILD, discordUserId: MEMBER, env: env(), now: at(150) })).toMatchObject({ completed: 1 });
    });

    it.each([
      ["capital-gold-looted", 20000, async () => weekend({ looted: 20000 })],
      ["solo-district", 2, async () => { await weekend(); await clear(); }],
      ["solo-capital-peak", 3, async () => {
        await weekend();
        await clear({ district: "Capital Peak", attackers: ["#PYLQ2", "#PYLQ2", "#PYLQ2"] });
      }],
    ])("pays the %s quest once from final records", async (questId, threshold, complete) => {
      await assign(await raider("#PYLQ2", MEMBER), questId, threshold);
      await complete();

      await Promise.all([run(), run()]);
      await run();

      expect(await balance()).toBe(8);
      expect(await questEntries()).toHaveLength(1);
      expect(await balance(MEMBER, OTHER_GUILD)).toBe(0);
    });

    it.each([
      ["the member record is partial", "solo-district", async () => { await weekend({ final: false }); await clear(); }],
      ["the hits are partial", "solo-district", async () => { await weekend(); await clear({ final: false }); }],
      ["a second player helped", "solo-district", async () => {
        await weekend();
        await clear({ attackers: ["#PYLQ2", "#PYLQ8"] });
      }],
      ["it took too many hits", "solo-district", async () => {
        await weekend();
        await clear({ attackers: ["#PYLQ2", "#PYLQ2", "#PYLQ2"] });
      }],
      ["a hit is missing", "solo-district", async () => {
        await weekend();
        await clear({ attackers: ["#PYLQ2"], reported: 2 });
      }],
      ["the district survived", "solo-district", async () => { await weekend(); await clear({ destroyed: 90 }); }],
      ["only the Peak was cleared", "solo-district", async () => {
        await weekend();
        await clear({ district: "Capital Peak" });
      }],
      ["the hits are another guild's", "solo-district", async () => {
        await weekend();
        await clear({ guildId: OTHER_GUILD });
      }],
      ["the gold is another guild's", "capital-gold-looted", async () => weekend({ guildId: OTHER_GUILD, looted: 30000 })],
      ["the gold is just short", "capital-gold-looted", async () => weekend({ looted: 19999 })],
      ["the account changed hands mid-weekend", "capital-gold-looted", async () => {
        await weekend({ looted: 30000 });
        const other = await admin.duskIdentity.create({ data: {} });
        await admin.playerLinkOwnershipEvent.create({
          data: {
            playerTag: "#PYLQ2",
            kind: "BASELINE" as never,
            ownerIdentityId: other.id,
            ownerProven: true,
            recordedAt: at(RAID_START + 24),
          },
        });
      }],
    ])("withholds a raid quest when %s", async (_label, questId, evidence) => {
      await assign(await raider("#PYLQ2", MEMBER), questId, questId === "solo-district" ? 2 : 20000);
      await evidence();

      expect((await run()).status).toBe("COMPLETED");

      expect(await questEntries()).toHaveLength(0);
    });

    it("gives extra accounts neither a second reward nor a summed total", async () => {
      const identity = await raider("#PYLQ2", MEMBER);
      await raider("#PYLQ9", MEMBER);
      await assign(identity, "capital-gold-looted", 20000);
      await weekend({ looted: 12000 });
      await weekend({ tag: "#PYLQ9", clan: "8CUVP", looted: 12000 });
      await run();
      expect(await balance()).toBe(0);

      await admin.raidMemberWeekendRecord.updateMany({ data: { capitalResourcesLooted: 25000 } });
      await run();
      await run();
      expect(await balance()).toBe(8);
    });

    it("keeps the quest inside the routine cap", async () => {
      await assign(await raider("#PYLQ2", MEMBER), "capital-gold-looted", 20000);
      // Seven wars end before the weekend's cap position is reached: 28 of the 30.
      for (let sync = 1; sync <= 7; sync += 1) await war({ sync, endHours: 10 + sync * 10 });
      await weekend({ looted: 30000 });

      const result = await run();

      expect(result.counts.CAP_REACHED).toBe(1);
      expect(await balance()).toBe(28);
    });

    const shared = `${GUILD},${OTHER_GUILD}`.split(",").map((id) => `${id}=2QGRJ`).join(";");
    const otherEnv = (clanGuilds = "") =>
      ({
        ...env(`${STARTED},${OTHER_GUILD}=${PROGRAM_START.toISOString()}`),
        RAID_CLAN_GUILDS: clanGuilds,
      }) as NodeJS.ProcessEnv;
    const runBoth = async (overrides: NodeJS.ProcessEnv) => {
      await Promise.all([
        runDuskEarnings({ guildId: GUILD, env: overrides, now: AFTER_SETTLEMENT }),
        runDuskEarnings({ guildId: OTHER_GUILD, env: overrides, now: AFTER_SETTLEMENT }),
      ]);
    };
    async function sameRaidInBothGuilds() {
      const identityId = await raider("#PYLQ2", MEMBER);
      for (const guildId of [GUILD, OTHER_GUILD]) {
        await assign(identityId, "capital-gold-looted", 20000, guildId);
        await weekend({ guildId, looted: 30000 });
      }
    }

    it.each([
      ["a clan both guilds are authorized for", shared],
      ["copies left by an earlier reassignment", ""],
      ["a clan since reassigned to the other guild", `${OTHER_GUILD}=2QGRJ`],
    ])("pays neither guild for the same raid activity: %s", async (_label, clanGuilds) => {
      await sameRaidInBothGuilds();
      await runBoth(otherEnv(clanGuilds));
      expect(await questEntries()).toHaveLength(0);
    });

    it("withholds a shared clan even while only one guild holds the record", async () => {
      await assign(await raider("#PYLQ2", MEMBER), "capital-gold-looted", 20000);
      await weekend({ looted: 30000 });
      await run(otherEnv(shared));
      expect(await questEntries()).toHaveLength(0);
    });

    it("pays a clan's activity only in the one guild authorized for it", async () => {
      const identityId = await raider("#PYLQ2", MEMBER);
      await admin.duskGuildEnrollment.create({ data: { guildId: OTHER_GUILD, identityId, enrolledAt: new Date(PROGRAM_START.getTime() - 30 * DAY) } });
      await assign(identityId, "capital-gold-looted", 20000, OTHER_GUILD);
      await weekend({ guildId: OTHER_GUILD, looted: 30000 });

      await runBoth(otherEnv());
      expect(await questEntries()).toHaveLength(0);

      await runBoth(otherEnv(`${OTHER_GUILD}=2QGRJ`));
      await runBoth(otherEnv(`${OTHER_GUILD}=2QGRJ`));
      expect((await questEntries()).map((entry) => entry.guildId)).toEqual([OTHER_GUILD]);
    });

    it("keeps war earning when quests cannot be evaluated, and pays the quest on the next run", async () => {
      await assign(await raider("#PYLQ2", MEMBER), "capital-gold-looted", 20000);
      await war({ sync: 1, endHours: 30 });
      await weekend({ looted: 30000 });
      vi.spyOn(prisma.raidMemberWeekendRecord, "findMany").mockRejectedValue(new Error("synthetic"));

      expect((await run()).status).toBe("COMPLETED");
      expect(await balance()).toBe(4);

      vi.restoreAllMocks();
      await run();
      expect(await balance()).toBe(4 + 8);
    });

    it("pays only the assigned quest and does not show a running count for raid quests", async () => {
      await assign(await raider("#PYLQ2", MEMBER), "three-compliant-wars", 3);
      await weekend({ looted: 90000 });
      await clear();

      await run();

      expect(await questEntries()).toHaveLength(0);
      const progress = await getDuskQuestProgress({ guildId: GUILD, discordUserId: MEMBER, env: env(), now: at(150) });
      expect(progress).toMatchObject({ quest: { source: "war", target: 3 }, completed: 0 });
    });
  });
});
