import { formatError } from "../helper/formatError";
import { prisma } from "../prisma";
import type { CoCService } from "./CoCService";
import { loadLivePlayer, readRaidProgress, type LivePlayer } from "./AccountProfileDataService";
import { answered, checkCwl, checkWar, isCwlPeriod } from "./AccountProfileLiveService";
import { liveReadAdmission, type LiveReadScope } from "./LiveReadAdmission";
import { listPlayerLinksForDiscordUser, normalizeClanTag, normalizePlayerTag } from "./PlayerLinkService";
import {
  loadTrackedWarMatchIndicators,
  personalWarId,
  renderPersonalTodoPage,
  type PersonalWarKey,
  type PersonalTodoEntry,
  type TodoAccountAttack,
  type TodoSidebarState,
  type TodoType,
} from "./TodoService";
import {
  resolveClanGamesWindow,
  resolveRaidWeekendWindow,
  todoSnapshotService,
  type TodoSnapshotRecord,
} from "./TodoSnapshotService";
import { markCommandAnsweredWithError } from "./telemetry/context";

/**
 * `/todo` for a member's own installed app. It reads the member's links, their stored snapshots and attacks, and the
 * game. The only clan data it reads is the win/lose/mismatch marker of a tracked FWA clan one of their accounts is in
 * war with. It writes nothing: opening it never activates background refresh for the member's accounts.
 */

/** Accounts of one member checked side by side, so a long list does not take every shared read slot at once. */
const ACCOUNTS_AT_ONCE = 2;
const GAMES_TARGET = 4000;
/** How recently Dusk must have seen an account in its clan to check that clan's war without looking the player up. */
const KNOWN_CLAN_MAX_AGE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long after a stored phase ended its clan is still asked: the battle day or the next round may be on. A CWL runs
 * at most 11 days, which never reaches from one month's league into the next.
 */
const STORED_WAR_MAX_AGE_MS = 3 * DAY_MS;
const STORED_CWL_MAX_AGE_MS = 11 * DAY_MS;

type Link = { playerTag: string; linkedName?: string | null };
type Result = Pick<PersonalTodoEntry, "snapshot" | "live" | "warStandings" | "cwlStandings"> & { attacks?: TodoAccountAttack[]; problem?: PersonalTodoEntry["problem"] };

export async function loadPersonalTodoPage(input: {
  discordUserId: string;
  type: TodoType;
  cocService: CoCService;
  nowMs?: number;
}): Promise<{ linkedPlayerCount: number; page: string; sidebarState: TodoSidebarState }> {
  const nowMs = input.nowMs ?? Date.now();
  const rows: Link[] = await listPlayerLinksForDiscordUser({ discordUserId: input.discordUserId });
  const links = [...new Map(rows.map((row) => [normalizePlayerTag(row.playerTag), row])).entries()].filter(([tag]) => tag);
  if (links.length === 0) return { linkedPlayerCount: 0, page: "", sidebarState: "default" };

  const stored = new Map(
    (await todoSnapshotService.listSnapshotsByPlayerTags({ playerTags: links.map(([tag]) => tag) }))
      .map((row) => [row.playerTag, row]),
  );
  const entries = await mapInOrder(links, ACCOUNTS_AT_ONCE, async ([tag, link]): Promise<PersonalTodoEntry> => {
    const readTimes: number[] = [];
    const scope: LiveReadScope = {
      admit: (kind) => liveReadAdmission.admit(input.discordUserId, kind),
      onRead: (atMs) => readTimes.push(atMs),
    };
    const result = await checkAccount({
      tag, type: input.type, stored: stored.get(tag) ?? null, cocService: input.cocService, nowMs, scope,
    });
    return {
      playerTag: tag,
      linkedName: link.linkedName ?? null,
      snapshot: result.snapshot,
      live: result.live,
      attacks: result.attacks ?? [],
      warStandings: result.warStandings ?? null,
      cwlStandings: result.cwlStandings ?? null,
      problem: result.problem ?? null,
      observedAtMs: result.live
        ? (readTimes.length ? Math.min(...readTimes) : nowMs)
        : storedAt(result.snapshot, input.type),
    };
  });
  if (entries.every((entry) => !entry.snapshot && entry.problem === "unchecked")) markCommandAnsweredWithError();
  if (input.type === "WAR") await addStoredWarDetails(entries);
  return { linkedPlayerCount: links.length, ...renderPersonalTodoPage({ entries, type: input.type, nowMs }) };
}

/**
 * Purpose: what the game does not say or was not asked: the FWA marker, and the attacks of an account shown from its
 * stored answer. Neither is needed to show the page, so a failed read leaves them out.
 */
async function addStoredWarDetails(entries: PersonalTodoEntry[]): Promise<void> {
  const inWar = entries.flatMap((entry) => {
    const clanTag = normalizeClanTag(entry.snapshot?.warClanTag ?? entry.snapshot?.clanTag ?? "");
    const endsAt = entry.snapshot?.warEndsAt;
    if (!entry.snapshot?.warActive || !clanTag || !endsAt) return [];
    const preparation = (entry.snapshot.warPhase ?? "").toLowerCase().includes("preparation");
    return [{ entry, war: { clanTag, preparation, endsAt } satisfies PersonalWarKey }];
  });
  const saved = inWar.flatMap(({ entry, war }) => {
    const warId = entry.snapshot?.warOwnerWarId;
    return !entry.live && !war.preparation && warId ? [{ entry, warId }] : [];
  });
  try {
    const [indicators, attacks] = await Promise.all([
      loadTrackedWarMatchIndicators(inWar.map(({ war }) => war)),
      saved.length > 0
        ? prisma.warAttacks.findMany({
            where: { attackNumber: { gt: 0 }, OR: saved.map(({ entry, warId }) => ({ warId, playerTag: entry.playerTag })) },
            orderBy: { attackNumber: "asc" },
            select: { warId: true, playerTag: true, defenderPosition: true, stars: true, destruction: true },
          })
        : [],
    ]);
    for (const { entry, war } of inWar) {
      const stored = indicators.get(personalWarId(war));
      entry.matchIndicator = stored?.indicator ?? "";
      // A live answer carries its own score, which is newer than the stored one.
      if (!entry.live) entry.warStandings = stored?.standings ?? null;
    }
    for (const { entry, warId } of saved) {
      const own = attacks.filter((row) => row.warId === warId && normalizePlayerTag(row.playerTag) === entry.playerTag);
      entry.attacks = own.map((row) => ({ position: row.defenderPosition, stars: row.stars, destruction: row.destruction }));
      // The attack rows can be newer than the stored count.
      if (entry.snapshot && own.length > entry.snapshot.warAttacksUsed) {
        entry.snapshot = { ...entry.snapshot, warAttacksUsed: own.length };
      }
    }
  } catch (err) {
    console.error(`[todo] event=personal_war_details_failed error=${formatError(err)}`);
  }
}

async function checkAccount(input: {
  tag: string;
  type: TodoType;
  stored: TodoSnapshotRecord | null;
  cocService: CoCService;
  nowMs: number;
  scope: LiveReadScope;
}): Promise<Result> {
  const { tag, type, stored, cocService, nowMs, scope } = input;
  const raidWindow = resolveRaidWeekendWindow(nowMs);
  // The calendar alone answers these, so the game is not asked.
  if (type === "RAIDS" && !raidWindow.active) return { snapshot: baseSnapshot(tag, stored, null), live: true };
  if (type === "CWL" && !isCwlPeriod(nowMs) && !stillRunning(stored?.cwlActive, stored?.cwlEndsAt, nowMs)) {
    return { snapshot: { ...baseSnapshot(tag, stored, null), cwlActive: false }, live: true };
  }

  // One answer about a clan's war covers all of the member's accounts in it, so the clan is asked first and the player
  // is looked up only when that does not settle it.
  if (stored && type === "WAR") {
    const seenAt = stored.clanMembershipObservedAt?.getTime() ?? 0;
    const running = stillRunning(stored.warActive, stored.warEndsAt, nowMs);
    const known = (warClanUsable(stored, nowMs) ? stored.warClanTag : null) ?? (nowMs - seenAt < KNOWN_CLAN_MAX_AGE_MS ? stored.clanTag : null);
    const clan = normalizeClanTag(known ?? "");
    const war = clan ? await checkWar(tag, [clan], cocService, scope) : null;
    if (war?.value) return inWar(baseSnapshot(tag, stored, null), war.value);
    // The war is still on, so a player lookup would not make it readable, only make the page slower.
    if (war && !war.known && running) return storedOnly(type, stored, nowMs);
  }
  if (stored && type === "CWL" && cwlClanUsable(stored, nowMs)) {
    const clan = normalizeClanTag(stored.cwlClanTag ?? "");
    const cwl = clan ? await checkCwl(tag, [clan], clan, cocService, scope) : null;
    if (cwl?.value) return inCwl(baseSnapshot(tag, stored, null), cwl.value);
    if (cwl && !cwl.known && stillRunning(stored.cwlActive, stored.cwlEndsAt, nowMs)) return storedOnly(type, stored, nowMs);
  }

  const player = (await answered(loadLivePlayer(cocService, tag, scope))) ?? null;
  if (!player) return storedOnly(type, stored, nowMs);
  const base = baseSnapshot(tag, stored, player);
  const currentClan = normalizeClanTag(player.clan?.tag ?? "") || null;
  const clansWith = (own: string | null | undefined) =>
    [...new Set([normalizeClanTag(own ?? ""), currentClan].filter((clan): clan is string => Boolean(clan)))];

  if (type === "WAR") {
    const own = stored && warClanUsable(stored, nowMs) ? stored.warClanTag ?? stored.clanTag : null;
    const war = await checkWar(tag, clansWith(own), cocService, scope);
    if (war.known && war.value) return inWar(base, war.value);
    if (war.hidden) return storedOnly(type, stored, nowMs, "private");
    if (!war.known) return storedOnly(type, stored, nowMs);
    return { live: true, snapshot: { ...base, warActive: false } };
  }

  if (type === "CWL") {
    const own = stored && cwlClanUsable(stored, nowMs) ? stored.cwlClanTag : null;
    const cwl = await checkCwl(tag, clansWith(own), normalizeClanTag(own ?? "") || null, cocService, scope);
    if (!cwl.known) return storedOnly(type, stored, nowMs);
    if (!cwl.value) return { live: true, snapshot: { ...base, cwlActive: false } };
    return inCwl(base, cwl.value);
  }

  if (type === "RAIDS") {
    const running = stored?.raidActive && stored.raidEndsAt?.getTime() === raidWindow.endMs;
    const before = {
      used: running ? stored.raidAttacksUsed : null,
      max: 6,
      endsAt: new Date(raidWindow.endMs),
      clanTag: running ? normalizeClanTag(stored.raidClanTag ?? "") || null : null,
      clanName: running ? stored.raidClanName : null,
    };
    const raids = await answered(readRaidProgress(tag, before, cocService, nowMs, scope));
    // The stored answer is handed straight back when the raid log could not settle it.
    if (!raids || raids === before || raids.used === null) return storedOnly(type, stored, nowMs);
    return {
      live: true,
      snapshot: {
        ...base,
        raidActive: true,
        raidClanTag: raids.clanTag,
        raidClanName: raids.clanName,
        raidAttacksUsed: raids.used,
        raidAttacksMax: raids.max,
        raidEndsAt: raids.endsAt,
      },
    };
  }

  return checkGames(base, stored, player, nowMs);
}

/** Purpose: one account's live war answer laid over its stored identity. */
function inWar(base: TodoSnapshotRecord, war: NonNullable<Awaited<ReturnType<typeof checkWar>>["value"]>): Result {
  return {
    live: true,
    attacks: war.attacks,
    warStandings: war.standings,
    snapshot: {
      ...base,
      warActive: true,
      warPhase: war.preparation ? "preparation" : "battle day",
      warClanTag: war.clanTag,
      warClanName: war.clanName,
      warPosition: war.mapPosition ?? null,
      warEndsAt: war.endsAt,
      warAttacksUsed: war.used,
      warAttacksMax: war.max,
    },
  };
}

/** Purpose: one account's live CWL answer laid over its stored identity. */
function inCwl(base: TodoSnapshotRecord, cwl: NonNullable<Awaited<ReturnType<typeof checkCwl>>["value"]>): Result {
  return {
    live: true,
    cwlStandings: cwl.standings,
    snapshot: {
      ...base,
      cwlActive: true,
      cwlPhase: cwl.preparation ? "preparation" : "battle day",
      cwlClanTag: cwl.clanTag,
      cwlClanName: cwl.clanName,
      cwlEndsAt: cwl.endsAt,
      cwlAttacksUsed: cwl.used,
      cwlAttacksMax: cwl.max,
    },
  };
}

/** The game reports only a lifetime total, so points need a total stored when this same event began. */
function checkGames(base: TodoSnapshotRecord, stored: TodoSnapshotRecord | null, player: LivePlayer, nowMs: number): Result {
  const total = player.achievements?.find((entry) => entry.name === "Games Champion")?.value;
  if (typeof total !== "number") return storedOnly("GAMES", stored, nowMs);
  const window = resolveClanGamesWindow(nowMs);
  const sameEvent = stored?.gamesCycleKey === String(Math.trunc(window.startMs));
  const baseline = sameEvent ? stored?.gamesSeasonBaseline ?? null : null;
  const target = stored?.gamesTarget ?? GAMES_TARGET;
  if (window.active && baseline === null) return { live: true, snapshot: null, problem: "games" };
  return {
    live: true,
    snapshot: {
      ...base,
      gamesActive: window.active,
      gamesEndsAt: new Date(window.endMs),
      gamesChampionTotal: total,
      gamesTarget: target,
      // Without this event's starting total there is no result to show, which is not the same as zero points.
      gamesCycleKey: baseline === null ? null : base.gamesCycleKey,
      gamesPoints: baseline === null
        ? null
        : Math.max(stored?.gamesPoints ?? 0, Math.min(target, Math.max(0, total - baseline))),
    },
  };
}

/** Purpose: the last stored answer, only while the event it describes is still on; the page marks it as old. */
function storedOnly(
  type: TodoType,
  stored: TodoSnapshotRecord | null,
  nowMs: number,
  problem: NonNullable<PersonalTodoEntry["problem"]> = "unchecked",
): Result {
  const usable = stored && (
    type === "WAR" ? stillRunning(stored.warActive, stored.warEndsAt, nowMs)
      : type === "CWL" ? stillRunning(stored.cwlActive, stored.cwlEndsAt, nowMs)
        : type === "RAIDS" ? stillRunning(stored.raidActive, stored.raidEndsAt, nowMs)
          : stillRunning(stored.gamesActive, stored.gamesEndsAt, nowMs));
  return { live: false, snapshot: usable ? stored : null, problem };
}

function stillRunning(active: boolean | undefined, endsAt: Date | null | undefined, nowMs: number): boolean {
  return Boolean(active && endsAt && endsAt.getTime() > nowMs);
}

/** Purpose: whether the stored war is recent enough to tell which clan to ask, even after its phase ended. */
function warClanUsable(stored: TodoSnapshotRecord, nowMs: number): boolean {
  return stillRunning(stored.warActive, stored.warEndsAt ?? stored.lastUpdatedAt, nowMs - STORED_WAR_MAX_AGE_MS);
}

/** Purpose: whether the stored league is recent enough to tell which clan to ask, even after its round ended. */
function cwlClanUsable(stored: TodoSnapshotRecord, nowMs: number): boolean {
  return stillRunning(stored.cwlActive, stored.cwlEndsAt ?? stored.lastUpdatedAt, nowMs - STORED_CWL_MAX_AGE_MS);
}

function storedAt(snapshot: TodoSnapshotRecord | null, type: TodoType): number | null {
  if (!snapshot) return null;
  // An active war is dated only by its own evidence; the record's newest write can be about anything else.
  const at = type === "WAR" && snapshot.warActive
    ? snapshot.warSourceUpdatedAt
    : (type === "RAIDS" ? snapshot.raidSourceUpdatedAt : null) ?? snapshot.lastUpdatedAt ?? snapshot.updatedAt;
  return at && at.getTime() > 0 ? at.getTime() : null;
}

/** Purpose: a render-only record with the player's current identity; never stored. */
function baseSnapshot(tag: string, stored: TodoSnapshotRecord | null, player: LivePlayer | null): TodoSnapshotRecord {
  const base: TodoSnapshotRecord = stored ?? {
    playerTag: tag,
    playerName: "",
    townHall: null,
    clanTag: null,
    clanName: null,
    warClanTag: null,
    warClanName: null,
    warPosition: null,
    warSourceUpdatedAt: null,
    warOwnerSource: "NONE",
    warOwnerWarId: null,
    warOwnerVerifiedAt: null,
    clanMembershipObservedAt: null,
    raidClanTag: null,
    raidClanName: null,
    cwlClanTag: null,
    cwlClanName: null,
    warActive: false,
    warAttacksUsed: 0,
    warAttacksMax: 2,
    warPhase: null,
    warEndsAt: null,
    cwlActive: false,
    cwlAttacksUsed: 0,
    cwlAttacksMax: 1,
    cwlPhase: null,
    cwlEndsAt: null,
    raidActive: false,
    raidAttacksUsed: 0,
    raidAttacksMax: 6,
    raidEndsAt: null,
    raidSourceUpdatedAt: null,
    gamesActive: false,
    gamesPoints: null,
    gamesTarget: null,
    gamesChampionTotal: null,
    gamesSeasonBaseline: null,
    gamesCycleKey: null,
    gamesEndsAt: null,
    lastUpdatedAt: new Date(0),
    updatedAt: new Date(0),
  };
  if (!player) return base;
  return {
    ...base,
    playerName: player.name || base.playerName,
    townHall: player.townHallLevel ?? base.townHall,
    clanTag: normalizeClanTag(player.clan?.tag ?? "") || null,
    clanName: player.clan?.name ?? null,
  };
}

/** Purpose: run a few at a time and keep the input order. */
async function mapInOrder<T, R>(items: T[], atOnce: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}
