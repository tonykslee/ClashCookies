import { PrismaClient } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl, resetDisposableDatabase } from "./helpers/disposableDatabase";
import { prisma } from "../src/prisma";
import { duskEarningWeekStart } from "../src/services/DuskEarningPolicy";
import { getDuskQuestProgress, runDuskEarnings } from "../src/services/DuskEarningService";
import { verifyDuskBaseSwap } from "../src/services/DuskSwapVerificationService";
import { duskLedgerService } from "../src/services/DuskLedgerService";

/** Real PostgreSQL scenarios for the #2606 earning slice. All identities are synthetic. */
const databaseUrl = process.env.DUSK_EARNING_PG_TEST_URL;
const BASE = "dusk_earning_test" as const;
if (databaseUrl) {
  assertDisposableDatabaseUrl(databaseUrl, BASE);
  process.env.DATABASE_URL = databaseUrl;
}

const admin = new PrismaClient(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : undefined);
const TABLES = [
  "PlayerLinkOwnershipEvent",
  "PlayerLinkOwnershipEpoch",
  "PlayerLink",
  "ClanWarParticipation",
  "ClanWarHistory",
  "WarPlanViolation",
  "WarPlanComplianceEvaluation",
  "RepWorkActivityEvent",
  "TrackedMessage",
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
];

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GUILD = "earning-guild-a";
const OTHER_GUILD = "earning-guild-b";
const MEMBER = "100000000000000001";
const SECOND = "100000000000000002";
const ADMIN = "100000000000000009";
const CLAN_A = "#2QGRJ";
const CLAN_B = "#8CUVP";

// Every activity sits in the last completed week, so results do not depend on the day the suite runs.
const WEEK = new Date(duskEarningWeekStart(new Date()).getTime() - 7 * DAY);
const at = (hours: number) => new Date(WEEK.getTime() + hours * HOUR);
const PROGRAM_START = new Date(WEEK.getTime() - 7 * DAY);
const env = (guilds = `${GUILD}=${PROGRAM_START.toISOString()}`) =>
  ({ POLLING_MODE: "active", NODE_ENV: "production", DUSK_EARNING_GUILDS: guilds }) as NodeJS.ProcessEnv;
const run = (overrides?: NodeJS.ProcessEnv) => runDuskEarnings({ guildId: GUILD, env: overrides ?? env() });
const balance = (userId = MEMBER, guildId = GUILD) => duskLedgerService.getBalance(guildId, userId);

async function link(playerTag: string, discordUserId: string, proven = true) {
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
  let binding = await admin.duskIdentityBinding.findUnique({ where: { discordUserId } });
  if (!binding) {
    const identity = await admin.duskIdentity.create({ data: {} });
    binding = await admin.duskIdentityBinding.create({ data: { discordUserId, identityId: identity.id } });
  }
  await admin.playerLinkOwnershipEvent.create({
    data: {
      playerTag,
      kind: "BASELINE" as never,
      ownerIdentityId: binding.identityId,
      ownerProven: proven,
      recordedAt: new Date(PROGRAM_START.getTime() - DAY),
    },
  });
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

async function swapPost(warId: number, input: { tag: string; userId: string; acknowledged: boolean }) {
  const history = await admin.clanWarHistory.findUniqueOrThrow({ where: { warId } });
  await admin.trackedMessage.create({
    data: {
      guildId: GUILD,
      channelId: "channel",
      messageId: `post-${warId}-${input.tag}`,
      featureType: "FWA_BASE_SWAP",
      clanTag: history.clanTag,
      createdAt: new Date(history.warStartTime.getTime() + HOUR),
      metadata: {
        clanName: "Synthetic",
        createdByUserId: ADMIN,
        createdAtIso: history.warStartTime.toISOString(),
        warStartTimeIso: history.warStartTime.toISOString(),
        entries: [
          {
            position: 1,
            playerTag: input.tag,
            playerName: "synthetic",
            discordUserId: input.userId,
            section: "war_bases",
            acknowledged: input.acknowledged,
          },
        ],
      },
    },
  });
}

const swap = (warId: number, kind: "proactive" | "reactive", actorDiscordUserId = ADMIN) =>
  verifyDuskBaseSwap({ guildId: GUILD, discordUserId: MEMBER, actorDiscordUserId, warId, kind, env: env() });

describe.skipIf(!databaseUrl)("Dusk earning (PostgreSQL)", () => {
  beforeEach(async () => {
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
    await war({ sync: 7, endHours: 90, tag: "#PYLQ8" });

    await run();

    expect(await admin.duskLedgerEntry.count()).toBe(0);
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

  it("credits swaps only when an administrator verifies what stored data allows", async () => {
    await link("#PYLQ2", MEMBER);
    const clean = await war({ sync: 1, endHours: 30 });
    const ignored = await war({ sync: 2, endHours: 60 });
    const answered = await war({ sync: 3, endHours: 90 });
    await swapPost(ignored, { tag: "#PYLQ2", userId: MEMBER, acknowledged: false });
    await swapPost(answered, { tag: "#PYLQ2", userId: MEMBER, acknowledged: true });

    // Acknowledgements alone earn nothing: the run pays wars and the quest only.
    await run();
    expect(await balance()).toBe(3 * 4 + 8);

    expect(await swap(clean, "proactive", MEMBER)).toEqual({ outcome: "SELF_VERIFICATION" });
    expect(await swap(clean, "reactive")).toEqual({ outcome: "NOT_ACKNOWLEDGED" });
    expect(await swap(ignored, "reactive")).toEqual({ outcome: "NOT_ACKNOWLEDGED" });
    expect(await swap(ignored, "proactive")).toEqual({ outcome: "MEMBER_WAS_PROMPTED" });
    expect(await swap(answered, "proactive")).toEqual({ outcome: "MEMBER_WAS_PROMPTED" });
    expect(await swap(clean, "proactive")).toEqual({ outcome: "CREDITED", amount: 8 });
    expect(await swap(clean, "proactive")).toMatchObject({ outcome: "ALREADY_CREDITED" });
    expect(await swap(answered, "reactive")).toEqual({ outcome: "CREDITED", amount: 2 });

    expect(await balance()).toBe(3 * 4 + 8 + 8 + 2);
    const verified = await admin.duskLedgerEntry.findMany({ where: { sourceEventType: "dusk-base-swap" } });
    expect(verified.every((entry) => entry.actorIdentityId !== null)).toBe(true);
  });

  it("refuses swap verification without proven ownership", async () => {
    await link("#PYLQ2", MEMBER, false);
    const warId = await war({ sync: 1, endHours: 30 });
    expect(await swap(warId, "proactive")).toEqual({ outcome: "OWNERSHIP_UNPROVEN" });
  });
});
