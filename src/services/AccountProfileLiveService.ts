import { normalizeClashTagWithHash } from "../helper/clashTag";
import { toWarStandings } from "../helper/warStandings";
import type { CoCService } from "./CoCService";
import { evictOldest, liveReadAdmission, startLiveRead, type LiveReadScope } from "./LiveReadAdmission";
import type { LivePlayer } from "./AccountProfileDataService";
import type { TodoAccountStatus } from "./TodoService";
import { resolveClanGamesWindow, resolveRaidWeekendWindow } from "./TodoSnapshotService";
import { parseCocTime } from "./war-events/core";

/**
 * The live check behind "Left to do": asks the game about the one account being viewed and lays the answers over the
 * stored status. Read-only, so the snapshot keeps its single owner. An answer that does not arrive leaves the stored
 * value, and the status stays marked stale.
 */

export const LIVE_CHECK_TTL_MS = 60_000;
const LIVE_CHECK_WAIT_MS = 6_000;
const CACHE_LIMIT = 500;
/** CWL starts on the 1st and its last round ends around the 11th. */
const CWL_LAST_DAY = 11;

export function isCwlPeriod(nowMs: number): boolean {
  return new Date(nowMs).getUTCDate() <= CWL_LAST_DAY;
}

type Member = {
  tag?: string;
  mapPosition?: number;
  attacks?: Array<{ order?: number; defenderTag?: string; stars?: number; destructionPercentage?: number }>;
};
type Side = { tag?: string; name?: string; stars?: number; members?: Member[] };
type War = { state?: string; endTime?: string; startTime?: string; attacksPerMember?: number; clan?: Side; opponent?: Side };
type Group = { rounds?: Array<{ warTags?: string[] }> };

const cache = new Map<string, { at: number; value: Promise<unknown> }>();

export function resetAccountProfileLiveCacheForTest(): void {
  cache.clear();
  liveReadAdmission.resetForTest();
}

/** One read per key per minute, shared by everyone who asks. A failed read is not kept. */
function shared<T>(key: string, scope: LiveReadScope | undefined, read: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < LIVE_CHECK_TTL_MS) {
    scope?.onRead?.(cached.at);
    return cached.value as Promise<T>;
  }
  cache.delete(key);
  evictOldest(cache, CACHE_LIMIT);
  const entry = { at: Date.now(), value: startLiveRead(scope, "check", read) };
  entry.value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  cache.set(key, entry);
  scope?.onRead?.(entry.at);
  return entry.value;
}

/** `undefined` means no answer: the read failed or took too long. */
export async function answered<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    read.catch(() => undefined),
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LIVE_CHECK_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  return result;
}

const isOn = (war: War): boolean => war.state === "inWar" || war.state === "preparation";
const tagOf = (value: string | undefined): string => normalizeClashTagWithHash(value ?? "") || "";

/** The account's place in a war, from whichever side lists the clan. */
function findMember(war: War, clanTag: string, tag: string) {
  const [own, other] = tagOf(war.opponent?.tag) === clanTag ? [war.opponent, war.clan] : [war.clan, war.opponent];
  const member = own?.members?.find((entry) => tagOf(entry.tag) === tag);
  return member ? { member, own, other } : null;
}

function progress(war: War, clanTag: string, found: NonNullable<ReturnType<typeof findMember>>, max: number) {
  const preparation = war.state === "preparation";
  const attacks = [...(found.member.attacks ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return {
    preparation,
    used: Math.min(attacks.length, max),
    max,
    // The shown time is the end of the current phase.
    endsAt: parseCocTime((preparation ? war.startTime : war.endTime) ?? null) ?? null,
    clanTag,
    clanName: found.own?.name ?? null,
    stale: false,
    // Clan-wide stars, ours first, as the game reports them for this war.
    standings: toWarStandings(found.own?.stars, found.other?.stars),
    mapPosition: found.member.mapPosition ?? null,
    attacks: attacks.map((attack) => ({
      position: found.other?.members?.find((entry) => tagOf(entry.tag) === tagOf(attack.defenderTag))?.mapPosition ?? null,
      stars: attack.stars ?? null,
      destruction: attack.destructionPercentage ?? null,
    })),
  };
}

type LiveWar = (NonNullable<TodoAccountStatus["war"]> & { mapPosition?: number | null }) | null;
type LiveCwl = TodoAccountStatus["cwl"];
/** `value` is meaningful only when `known`. */
export type Checked<T> = { known: boolean; value: T };

export async function checkWar(tag: string, clans: string[], cocService: CoCService, scope?: LiveReadScope): Promise<Checked<LiveWar> & { hidden: boolean }> {
  let known = true;
  let hidden = false;
  for (const clanTag of clans) {
    // An empty answer is not evidence that there is no war.
    const war = await answered(shared(`war|${clanTag}`, scope, async (): Promise<War | "private"> => {
      const result = (await cocService.getCurrentWar(clanTag).catch((error: { status?: number }) => {
        if (error?.status === 403) return "private" as const;
        throw error;
      })) as War | "private" | null;
      if (!result) throw new Error("no war payload");
      return result;
    }));
    // A private war log will not answer on a retry either, so it is named rather than called out of date.
    if (war === "private") {
      hidden = true;
      continue;
    }
    if (!war) {
      known = false;
      continue;
    }
    const found = isOn(war) ? findMember(war, clanTag, tag) : null;
    if (found) return { known: true, hidden: false, value: progress(war, clanTag, found, war.attacksPerMember ?? 2) };
  }
  return { known, hidden, value: null };
}

/** Rounds newest first: a battle day in progress wins over the next day's preparation. */
export async function checkCwl(tag: string, clans: string[], storedClan: string | null, cocService: CoCService, scope?: LiveReadScope): Promise<Checked<LiveCwl>> {
  let known = true;
  for (const clanTag of clans) {
    const group = await answered(shared(`group|${clanTag}`, scope, async () => (await cocService.getClanWarLeagueGroup(clanTag)) as Group | null));
    if (group === undefined || (group === null && clanTag === storedClan)) {
      known = false;
      continue;
    }
    let preparing: LiveCwl = null;
    for (const round of [...(group?.rounds ?? [])].reverse()) {
      const warTags = (round.warTags ?? []).filter((warTag) => warTag && warTag !== "#0");
      const wars = await Promise.all(warTags.map((warTag) => answered(shared(`cwl|${warTag}`, scope, async () => {
        const result = (await cocService.getClanWarLeagueWar(warTag)) as War | null;
        if (!result) throw new Error("no war payload");
        return result;
      }))));
      const war = wars.find((entry) => entry && [tagOf(entry.clan?.tag), tagOf(entry.opponent?.tag)].includes(clanTag));
      if (!war) {
        // This clan's war may be one of the reads that did not answer.
        if (wars.includes(undefined)) return { known: false, value: null };
        continue;
      }
      const found = isOn(war) ? findMember(war, clanTag, tag) : null;
      if (war.state === "preparation") {
        if (found) preparing = progress(war, clanTag, found, 1);
        continue;
      }
      if (found) return { known: true, value: progress(war, clanTag, found, 1) };
      break;
    }
    if (preparing) return { known: true, value: preparing };
  }
  return { known, value: null };
}

/** Purpose: war, CWL and clan games for one account as the game reports them now. Raids are checked by the caller. */
export async function applyLiveStatus(input: {
  tag: string;
  status: TodoAccountStatus;
  player: LivePlayer;
  cocService: CoCService;
  nowMs: number;
  /** Already running, so raids are checked alongside war and CWL. */
  raids: Promise<{ value: TodoAccountStatus["raids"]; known: boolean }>;
  scope?: LiveReadScope;
}): Promise<TodoAccountStatus> {
  const { tag, status, player, cocService, nowMs } = input;
  const current = tagOf(player.clan?.tag) || null;
  const clansFor = (stored: string | null | undefined) =>
    [...new Set([stored, current].filter((clan): clan is string => Boolean(clan)))];
  const cwlDue = Boolean(status.cwl) || isCwlPeriod(nowMs);

  const [war, cwl, raid] = await Promise.all([
    checkWar(tag, clansFor(status.war?.clanTag), cocService, input.scope),
    cwlDue
      ? checkCwl(tag, clansFor(status.cwl?.clanTag), status.cwl?.clanTag ?? null, cocService, input.scope)
      : Promise.resolve<Checked<LiveCwl>>({ known: true, value: null }),
    input.raids,
  ]);

  let games = status.games;
  let gamesKnown = true;
  let gamesUnknown = false;
  if (games && !games.ended) {
    const total = player.achievements?.find((entry) => entry.name === "Games Champion")?.value;
    const baseline = games.championBaseline ?? null;
    if (typeof total === "number" && baseline !== null) {
      games = { ...games, points: Math.max(games.points, Math.min(games.target, total - baseline)) };
    } else gamesKnown = games.points >= games.target;
  } else if (!games && (status.stale || !status.checked) && resolveClanGamesWindow(nowMs).active) {
    gamesKnown = false;
    gamesUnknown = true;
  }

  // An account Dusk has never stored still gets the weekend's raid line.
  const raidWindow = resolveRaidWeekendWindow(nowMs);
  const raidsKnown = !raidWindow.active || raid.known;

  // Clan games that cannot be worked out at all has its own line, so it does not cast doubt on the rest.
  const allKnown = war.known && cwl.known && raidsKnown && (gamesKnown || gamesUnknown);
  const warValue = war.known && !(war.hidden && !war.value) ? war.value : status.war;
  const seen = new Date();
  return {
    ...status,
    checked: true,
    war: warValue,
    warHidden: war.hidden && !warValue,
    cwl: cwl.known ? cwl.value : status.cwl,
    raids: raid.value,
    games,
    gamesUnknown,
    stale: !allKnown,
    freshness: {
      war: war.known && war.value ? seen : status.freshness.war,
      cwl: cwl.known && cwl.value ? seen : status.freshness.cwl,
    },
  };
}
