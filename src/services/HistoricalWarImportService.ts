import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  parseChocolateClashWarPage,
  type WarPage,
  type WarPageSide,
} from "./ChocolateClashWarPage";
import {
  canonicalJson,
  decideOutcome,
  parseRecoveryInput,
  parseWarLogTime,
  type RecoveryResult,
  type RecoveryWar,
} from "./UnarchivedWarRecoveryService";
import { buildParticipationRows } from "./war-events/participationRowBuilder";
import { nextWarId } from "./war-events/warIdAllocator";

// One-time, operator-run import of ended wars that survive only as saved ChocolateClash
// pages (#2279). Insert-only: ClanWarHistory, WarLookup, ClanWarParticipation and, for FWA
// wars, a SKIPPED compliance evaluation. It posts nothing and evaluates nothing.
//
// The pages have no attack times or war-wide attack order, so those stay null. trueStars is
// only the credit provable without an order. compliance.canonical.attacks is empty on
// purpose: compliance then reports insufficient data instead of inventing an order.

const SOURCE_KIND = "chocolateclash_war_page";
const START_TOLERANCE_MS = 120_000;
// A clan cannot start two wars this close together, so any war history here is this war.
const SAME_WAR_WINDOW_MS = 3_600_000;
const END_TIME_TOLERANCE_MS = 120_000;
const MAX_SYNC_TO_WAR_START_MS = 48 * 3_600_000;
// Clan-goal reconciliation considers histories that ended within the last 24 hours.
const MIN_AGE_MS = 25 * 3_600_000;
const TRANSACTION_OPTIONS = {
  isolationLevel: "Serializable" as const,
  maxWait: 10_000,
  timeout: 30_000,
};

export type ImportWar = RecoveryWar & {
  page: WarPage;
  /** Owner-accepted: the page still says "Battle Day" although it was updated after the war. */
  acceptBattleDaySnapshot: boolean;
};
export type ImportInput = { guildId: string; wars: ImportWar[] };
export type ImportResult = Omit<RecoveryResult, "status"> & {
  chocolateClashWarId: number;
  status: "ready" | "imported" | "already_imported" | "blocked" | "failed" | "not_attempted";
};

export type ImportDb = Pick<
  PrismaClient,
  | "$transaction"
  | "clanWarHistory"
  | "clanWarParticipation"
  | "warLookup"
  | "warAttacks"
  | "currentWar"
  | "syncCycle"
  | "clanPointsSync"
  | "warMailLifecycle"
  | "warPlanComplianceEvaluation"
>;

type Preflight =
  | { state: "ready"; war: ImportWar; planFingerprint: string }
  | { state: "blocked" | "already_imported"; reasons: string[] };

function normalizeTag(value: unknown): string {
  const bare = String(value ?? "").trim().toUpperCase().replace(/^#/, "");
  return bare ? `#${bare}` : "";
}

/**
 * Purpose: validate the private input and read each war's saved page.
 * The war metadata rules are the same as for unarchived war recovery. The start time comes
 * from the page here and is replaced by the guild's own record during preflight.
 */
export function parseImportInput(raw: unknown, readPage: (file: string) => string): ImportInput {
  const root = raw as { guildId?: unknown; wars?: unknown } | null;
  const listed = Array.isArray(root?.wars) ? (root.wars as any[]) : [];
  const pages = listed.map((value, index) => {
    const file = String(value?.pageFile ?? "");
    if (!file || /[\\/]/.test(file)) {
      throw new Error(`Invalid war at index ${index}: pageFile must be a file name`);
    }
    const page = parseChocolateClashWarPage(readPage(file));
    if (value?.chocolateClashWarId !== page.warPageId) {
      throw new Error(`Invalid war at index ${index}: page is for another chocolateClashWarId`);
    }
    if (![undefined, true, false].includes(value?.acceptBattleDaySnapshot)) {
      throw new Error(`Invalid war at index ${index}: acceptBattleDaySnapshot must be true or false`);
    }
    return page;
  });
  const base = parseRecoveryInput({
    guildId: root?.guildId,
    wars: listed.map((value, index) => ({
      ...value,
      warStartTime: pages[index].battleStartTime.toISOString(),
    })),
  });
  return {
    guildId: base.guildId,
    wars: base.wars.map((war, index) => ({
      ...war,
      page: pages[index],
      acceptBattleDaySnapshot: listed[index].acceptBattleDaySnapshot === true,
    })),
  };
}

function sidesFor(war: ImportWar): { ours?: WarPageSide; theirs?: WarPageSide } {
  return {
    ours: war.page.sides.find((side) => side.tag === war.clanTag),
    theirs: war.page.sides.find((side) => side.tag === war.opponentTag),
  };
}

/**
 * Purpose: the game's totals. Each base counts its best attack: most stars, then most
 * destruction. A higher percentage with fewer stars does not count.
 */
function totalsFor(side: WarPageSide) {
  const best = new Map<number, { stars: number; destruction: number }>();
  const attacks = side.members.flatMap((member) => member.attacks);
  for (const attack of attacks) {
    const current = best.get(attack.defenderPosition);
    if (
      !current ||
      attack.stars > current.stars ||
      (attack.stars === current.stars && attack.destruction > current.destruction)
    ) {
      best.set(attack.defenderPosition, attack);
    }
  }
  const bases = [...best.values()];
  return {
    attacks: attacks.length,
    stars: bases.reduce((sum, base) => sum + base.stars, 0),
    destruction: bases.reduce((sum, base) => sum + base.destruction, 0) / side.members.length,
  };
}

const near = (left: number, right: number) => Math.abs(left - right) < 0.01;

/** Purpose: fail closed unless the page agrees with itself and with the official war log. */
function pageDifferences(war: ImportWar): string[] {
  const { ours, theirs } = sidesFor(war);
  if (!ours || !theirs || ours === theirs) return ["page_clans_differ"];
  const log = war.warLog;
  const reasons: string[] = [];
  const logEnd = parseWarLogTime(log.endTime) as Date;
  // An approved snapshot must be newer than the end and complete: every total below still
  // has to match the war log, with no missing attack.
  const approvedSnapshot =
    war.acceptBattleDaySnapshot &&
    war.page.status === "Battle Day" &&
    war.acceptedMissingAttacks === 0 &&
    war.page.lastUpdatedTime.getTime() >
      Math.max(logEnd.getTime(), war.page.endTime.getTime());
  if (war.page.status !== "War Ended" && !approvedSnapshot) reasons.push("page_war_not_ended");
  if (ours.members.length !== log.teamSize || theirs.members.length !== log.teamSize) {
    reasons.push("team_size_differs_from_war_log");
  }
  const computed = totalsFor(ours);
  const opponent = totalsFor(theirs);
  for (const [side, totals] of [
    [ours, computed],
    [theirs, opponent],
  ] as const) {
    if (
      side.attacks !== totals.attacks ||
      side.stars !== totals.stars ||
      !near(side.destruction, totals.destruction)
    ) {
      reasons.push("page_totals_inconsistent");
    }
  }
  // Only the explicitly approved missing attack may differ.
  if (computed.attacks !== log.clan.attacks - war.acceptedMissingAttacks) {
    reasons.push("attack_history_differs_from_war_log");
  }
  if (computed.stars !== log.clan.stars) reasons.push("stars_differ_from_war_log");
  if (!near(computed.destruction, log.clan.destructionPercentage)) {
    reasons.push("destruction_differs_from_war_log");
  }
  if (
    opponent.stars !== log.opponent.stars ||
    !near(opponent.destruction, log.opponent.destructionPercentage)
  ) {
    reasons.push("opponent_totals_differ_from_war_log");
  }
  if (Math.abs(logEnd.getTime() - war.page.endTime.getTime()) > END_TIME_TOLERANCE_MS) {
    reasons.push("end_time_differs_from_war_log");
  }
  return [...new Set(reasons)];
}

/**
 * Purpose: one side's attacks with provable true stars. Without a war-wide order, an attack
 * is only certainly credited above the best other attack on the same base.
 * With an accepted missing attack this considers only the observed attacks.
 */
function attacksFor(attackers: WarPageSide, defenders: WarPageSide) {
  const all = attackers.members.flatMap((member) =>
    member.attacks.map((attack) => ({ member, attack })),
  );
  return all.map(({ member, attack }, index) => {
    const defender = defenders.members[attack.defenderPosition - 1];
    const bestOther = all.reduce(
      (best, other, otherIndex) =>
        otherIndex !== index && other.attack.defenderPosition === attack.defenderPosition
          ? Math.max(best, other.attack.stars)
          : best,
      0,
    );
    return {
      attackerTag: member.tag,
      attackerName: member.name,
      attackerPosition: member.position,
      attackerAttackNumber: attack.attackNumber,
      defenderTag: defender.tag,
      defenderName: defender.name,
      defenderPosition: defender.position,
      stars: attack.stars,
      trueStars: Math.max(0, attack.stars - bestOther),
      destruction: attack.destruction,
      order: null,
      attackSeenAt: null,
    };
  });
}

const roster = (side: WarPageSide) =>
  side.members.map((member) => ({
    tag: member.tag,
    name: member.name,
    mapPosition: member.position,
    townHall: null,
  }));

/** Purpose: derive every stored row from the approved war, so writes and checks share it. */
export function buildImportedArchive(guildId: string, war: ImportWar, warId: number) {
  const { ours, theirs } = sidesFor(war) as { ours: WarPageSide; theirs: WarPageSide };
  const log = war.warLog;
  const outcome = decideOutcome(log);
  const warEndTime = parseWarLogTime(log.endTime) as Date;
  const attacks = attacksFor(ours, theirs);
  const mirrorHits = attacks.filter((a) => a.attackerPosition === a.defenderPosition).length;

  const history = {
    syncNumber: war.syncNumber,
    matchType: war.matchType,
    clanStars: log.clan.stars,
    clanDestruction: log.clan.destructionPercentage,
    opponentStars: log.opponent.stars,
    opponentDestruction: log.opponent.destructionPercentage,
    pointsAfterWar: null,
    expectedOutcome: war.expectedOutcome,
    actualOutcome: outcome,
    prepStartTime: war.page.prepStartTime,
    warStartTime: war.warStartTime,
    warEndTime,
    clanName: ours.name,
    clanTag: war.clanTag,
    opponentName: theirs.name,
    opponentTag: war.opponentTag,
  };

  const payload = {
    source: {
      kind: SOURCE_KIND,
      warPageId: war.page.warPageId,
      attackOrderKnown: false,
      attackTimesKnown: false,
      trueStars: "provable_lower_bound",
      unobservedAttacks: war.acceptedMissingAttacks,
    },
    warMeta: {
      warId: String(warId),
      clanTag: war.clanTag,
      opponentTag: war.opponentTag,
      state: "warEnded",
      teamSize: log.teamSize,
      teamSizeSource: "war_log",
      participantCount: ours.members.length,
      startTime: war.warStartTime.toISOString(),
      endTime: warEndTime.toISOString(),
      result: outcome.toLowerCase(),
      synced: true,
    },
    score: {
      clanStars: log.clan.stars,
      opponentStars: log.opponent.stars,
      clanDestruction: log.clan.destructionPercentage,
      opponentDestruction: log.opponent.destructionPercentage,
    },
    fwa: {
      syncNumber: war.syncNumber,
      pointsAwarded: null,
      inferred: false,
      mismatch: war.matchType === "MM",
      blacklist: war.matchType === "BL",
    },
    clan: { tag: war.clanTag, name: ours.name, members: roster(ours) },
    opponent: { tag: war.opponentTag, name: theirs.name, members: roster(theirs) },
    attacks,
    opponentAttacks: attacksFor(theirs, ours),
    compliance: {
      mirrorHits,
      nonMirrorHits: attacks.length - mirrorHits,
      lateHits: null,
      violations: [] as string[],
      canonical: {
        warEndTime: warEndTime.toISOString(),
        participants: ours.members.map((member) => ({
          playerTag: member.tag,
          playerName: member.name,
          playerPosition: member.position,
          attacksUsed: member.attacks.length,
        })),
        attacks: [] as never[],
      },
    },
  };

  const participation = buildParticipationRows({
    guildId,
    warId: String(warId),
    clanTag: war.clanTag,
    opponentTag: war.opponentTag,
    warStartTime: war.warStartTime,
    warEndTime,
    matchType: war.matchType,
    participantRows: ours.members.map((member) => ({
      playerTag: member.tag,
      playerName: member.name,
      playerPosition: member.position,
    })),
    attackRows: attacks.map((attack) => ({
      playerTag: attack.attackerTag,
      playerName: attack.attackerName,
      stars: attack.stars,
      trueStars: attack.trueStars,
      // The builder needs a value; every time-derived field is cleared below.
      attackSeenAt: war.warStartTime,
    })),
  }).map((row) => ({
    ...row,
    firstAttackAt: null,
    attackDelayMinutes: null,
    attackWindowMissed: null,
  }));

  const lookup = {
    warId: String(warId),
    clanTag: war.clanTag,
    opponentTag: war.opponentTag,
    startTime: war.warStartTime,
    endTime: warEndTime,
    result: outcome.toLowerCase(),
    payload,
  };

  return { history, lookup, participation };
}

/** Purpose: bind the guild, supplied metadata, resolved identity and page content. */
export function fingerprintImportPlan(guildId: string, war: ImportWar): string {
  const { planFingerprint: _ignored, ...evidence } = war;
  return createHash("sha256").update(canonicalJson({ guildId, evidence })).digest("hex");
}

export class HistoricalWarImportService {
  constructor(
    private readonly db: ImportDb,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Purpose: report (or with apply, import) each listed war, one transaction per war.
   * Blocked wars are left untouched. The first failed apply stops further writes.
   */
  async run(input: ImportInput, options: { apply: boolean }): Promise<ImportResult[]> {
    const results: ImportResult[] = [];
    const planned = new Set<string>();
    let stopped = false;
    for (const listed of input.wars) {
      let war = listed;
      const result = (
        status: ImportResult["status"],
        reasons: string[] = [],
        plan?: Pick<ImportResult, "planFingerprint" | "review">,
      ) => {
        results.push({
          chocolateClashWarId: war.page.warPageId,
          clanTag: war.clanTag,
          warStartTime: war.warStartTime.toISOString(),
          syncNumber: war.syncNumber,
          status,
          reasons,
          ...plan,
        });
      };
      if (stopped) {
        result("not_attempted", ["an_earlier_war_failed"]);
        continue;
      }
      const check = await this.preflight(this.db, input.guildId, listed);
      if (check.state !== "ready") {
        result(check.state, check.reasons);
        continue;
      }
      war = check.war;
      const archive = buildImportedArchive(input.guildId, war, 0);
      const plan = {
        planFingerprint: check.planFingerprint,
        review: {
          guildId: input.guildId,
          opponentTag: war.opponentTag,
          matchType: war.matchType,
          expectedOutcome: war.expectedOutcome,
          actualOutcome: decideOutcome(war.warLog),
          warLog: war.warLog,
          acceptedMissingAttacks: war.acceptedMissingAttacks,
          pageStatus: war.page.status,
          pageLastUpdatedTime: war.page.lastUpdatedTime.toISOString(),
          pageBattleStartTime: war.page.battleStartTime.toISOString(),
          participants: archive.participation.length,
          attacks: archive.lookup.payload.attacks.length,
          creditedTrueStars: archive.participation.reduce((sum, row) => sum + row.trueStars, 0),
        },
      };
      const identity = `${war.clanTag}|${war.syncNumber}`;
      if (planned.has(identity)) {
        result("blocked", ["sync_listed_twice"], plan);
        continue;
      }
      planned.add(identity);
      if (war.planFingerprint && war.planFingerprint !== check.planFingerprint) {
        result("blocked", ["plan_fingerprint_differs"], plan);
        continue;
      }
      if (!options.apply) {
        result("ready", [], plan);
        continue;
      }
      if (!war.planFingerprint) {
        result("blocked", ["approved_plan_fingerprint_required"], plan);
        continue;
      }
      try {
        await this.insert(input.guildId, listed, check.planFingerprint);
        result("imported");
      } catch (error) {
        stopped = true;
        const written = await this.db.clanWarHistory.findMany({
          where: { clanTag: war.clanTag, warStartTime: war.warStartTime },
          select: { warId: true },
        });
        result("failed", [
          error instanceof Error ? error.message : String(error),
          written.length > 0 ? "history_row_present_inspect" : "no_history_row_written",
        ]);
      }
    }
    return results;
  }

  /** Purpose: re-check, insert and verify one war atomically. */
  private async insert(guildId: string, listed: ImportWar, approved: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const db = tx as unknown as ImportDb;
      const check = await this.preflight(db, guildId, listed);
      if (check.state !== "ready") {
        throw new Error(`write_boundary:${check.reasons.join(",") || check.state}`);
      }
      if (check.planFingerprint !== approved) throw new Error("write_boundary:identity_changed");
      const war = check.war;
      const { history } = buildImportedArchive(guildId, war, 0);
      const { warId } = await tx.clanWarHistory.create({
        data: { ...history, warId: await nextWarId(tx) },
        select: { warId: true },
      });
      const archive = buildImportedArchive(guildId, war, warId);
      await tx.warLookup.create({
        data: {
          ...archive.lookup,
          payload: archive.lookup.payload as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.clanWarParticipation.createMany({ data: archive.participation });
      if (war.matchType === "FWA") {
        // Terminal state, so the violation scheduler never evaluates or posts this war.
        await tx.warPlanComplianceEvaluation.create({
          data: {
            guildId,
            warId,
            status: "SKIPPED",
            failureCode: "HISTORICAL_IMPORT",
            failureMessage: "Imported war without attack order; not evaluated.",
          },
        });
      }
      const differences = await this.findStoredDifferences(db, guildId, war, warId);
      if (differences.length > 0) throw new Error(`precommit_differs:${differences.join(",")}`);
    }, TRANSACTION_OPTIONS);
  }

  /** Purpose: compare what is stored for one war with what the approved evidence yields. */
  private async findStoredDifferences(
    db: ImportDb,
    guildId: string,
    war: ImportWar,
    warId: number,
  ): Promise<string[]> {
    const wanted = buildImportedArchive(guildId, war, warId);
    const matches = (want: object, got: object | null | undefined) =>
      Boolean(got) &&
      Object.entries(want).every(
        ([key, value]) =>
          canonicalJson((got as Record<string, unknown>)[key]) === canonicalJson(value),
      );
    const differences: string[] = [];

    const history = await db.clanWarHistory.findUnique({ where: { warId } });
    if (!matches(wanted.history, history)) differences.push("history");
    const lookup = await db.warLookup.findUnique({ where: { warId: String(warId) } });
    if (!matches(wanted.lookup, lookup)) differences.push("lookup");

    const participation = await db.clanWarParticipation.findMany({
      where: { guildId, warId: String(warId) },
    });
    const stored = new Map(participation.map((row) => [row.playerTag, row]));
    if (
      participation.length !== wanted.participation.length ||
      !wanted.participation.every((row) => matches(row, stored.get(row.playerTag)))
    ) {
      differences.push("participation");
    }
    if (war.matchType === "FWA") {
      const evaluation = await db.warPlanComplianceEvaluation.findUnique({
        where: { guildId_warId: { guildId, warId } },
      });
      if (evaluation?.status !== "SKIPPED") differences.push("skipped_evaluation");
    }
    return differences;
  }

  /**
   * Purpose: fail closed unless guild ownership, the page and the supplied metadata agree and
   * nothing already holds this war. Existing records are never changed.
   */
  private async preflight(db: ImportDb, guildId: string, listed: ImportWar): Promise<Preflight> {
    const blocked = (...reasons: string[]): Preflight => ({ state: "blocked", reasons });
    const pageReasons = pageDifferences(listed);
    if (pageReasons.length > 0) return blocked(...pageReasons);

    const { clanTag } = listed;
    const around = (time: Date, ms: number) => ({
      gte: new Date(time.getTime() - ms),
      lte: new Date(time.getTime() + ms),
    });
    const nearPageStart = around(listed.page.battleStartTime, START_TOLERANCE_MS);

    // The page carries no guild, so ownership comes from guild-scoped records.
    const currentWars = await db.currentWar.findMany({
      where: { clanTag },
      select: { guildId: true, startTime: true },
    });
    const pointsRows = await db.clanPointsSync.findMany({
      where: { clanTag, warStartTime: nearPageStart },
      select: {
        guildId: true,
        warStartTime: true,
        opponentTag: true,
        syncNum: true,
        confirmedByClanMail: true,
        lastKnownMatchType: true,
        lastKnownOutcome: true,
      },
    });
    const mailRows = await db.warMailLifecycle.findMany({
      where: { clanTag, warStartTime: nearPageStart },
      select: { guildId: true, warStartTime: true, opponentTag: true },
    });
    const records = [...pointsRows, ...mailRows];
    const ownership: string[] = [];
    if (currentWars.length === 0 || currentWars.some((row) => row.guildId !== guildId)) {
      ownership.push("guild_does_not_solely_track_clan");
    }
    if (records.some((row) => row.guildId !== guildId)) {
      ownership.push("war_record_owned_by_another_guild");
    }
    if (!records.some((row) => row.guildId === guildId)) {
      ownership.push("no_guild_owned_war_record");
    }
    if (ownership.length > 0) return blocked(...ownership);

    // The guild's own records name the war's identity; the page can be a second off.
    const starts = [...new Set(records.map((row) => (row.warStartTime as Date).getTime()))];
    if (starts.length !== 1) return blocked("war_records_disagree_on_start");
    const war: ImportWar = { ...listed, warStartTime: new Date(starts[0]) };
    const { warStartTime, opponentTag, syncNumber } = war;
    const sameWar = around(warStartTime, SAME_WAR_WINDOW_MS);

    const histories = await db.clanWarHistory.findMany({
      where: { clanTag, warStartTime: sameWar },
      select: { warId: true, warStartTime: true, opponentTag: true, matchType: true },
    });
    // An earlier SKIP row only matters when it holds this exact start time.
    const occupying = histories.filter(
      (row) => row.matchType !== "SKIP" || row.warStartTime.getTime() === warStartTime.getTime(),
    );
    if (occupying.length > 0) {
      const [row] = occupying;
      if (
        occupying.length === 1 &&
        row.warStartTime.getTime() === warStartTime.getTime() &&
        normalizeTag(row.opponentTag) === opponentTag
      ) {
        const differences = await this.findStoredDifferences(db, guildId, war, row.warId);
        return differences.length === 0
          ? { state: "already_imported", reasons: [] }
          : blocked("existing_history_differs", ...differences);
      }
      return blocked("another_history_row_holds_this_war");
    }

    const reasons: string[] = [];
    const lookups = await db.warLookup.count({ where: { clanTag, startTime: sameWar } });
    const participation = await db.clanWarParticipation.count({
      where: { clanTag, warStartTime: sameWar },
    });
    if (lookups > 0 || participation > 0) reasons.push("archive_rows_without_history");
    // Staged attacks have real order and times: recover them instead of importing the page.
    const staged = await db.warAttacks.count({ where: { clanTag, warStartTime: sameWar } });
    if (staged > 0) reasons.push("staged_rows_present_use_recovery");
    if (
      currentWars.some(
        (row) =>
          row.startTime &&
          Math.abs(row.startTime.getTime() - warStartTime.getTime()) <= SAME_WAR_WINDOW_MS,
      )
    ) {
      reasons.push("current_war_still_on_this_war");
    }
    const warEnd = parseWarLogTime(war.warLog.endTime) as Date;
    if (this.now().getTime() - warEnd.getTime() < MIN_AGE_MS) reasons.push("ended_under_25h_ago");

    if (records.some((row) => row.opponentTag && normalizeTag(row.opponentTag) !== opponentTag)) {
      reasons.push("war_record_opponent_differs");
    }
    if (pointsRows.some((row) => row.syncNum !== syncNumber)) {
      reasons.push("points_sync_number_differs");
    }
    const confirmed = pointsRows.filter((row) => row.confirmedByClanMail);
    if (confirmed.some((row) => row.lastKnownMatchType && row.lastKnownMatchType !== war.matchType)) {
      reasons.push("confirmed_match_type_differs");
    }
    if (
      war.matchType === "FWA" &&
      confirmed.some((row) => row.lastKnownOutcome && row.lastKnownOutcome !== war.expectedOutcome)
    ) {
      reasons.push("confirmed_expected_outcome_differs");
    }

    const cycle = await db.syncCycle.findUnique({
      where: { guildId_syncNumber: { guildId, syncNumber } },
      select: { syncTime: true },
    });
    const sinceSync = cycle ? warStartTime.getTime() - cycle.syncTime.getTime() : null;
    if (sinceSync === null) reasons.push("sync_cycle_missing");
    else if (sinceSync < 0 || sinceSync > MAX_SYNC_TO_WAR_START_MS) {
      reasons.push("war_start_outside_sync_cycle");
    }

    const otherInSync = await db.clanWarHistory.findFirst({
      where: { clanTag, syncNumber, matchType: { not: "SKIP" } },
      select: { warId: true },
    });
    if (otherInSync) reasons.push("other_history_in_same_sync");

    if (reasons.length > 0) return blocked(...reasons);
    return { state: "ready", war, planFingerprint: fingerprintImportPlan(guildId, war) };
  }
}
