/**
 * Purpose: what the setup panel shows about a clan from the game, telling a tag that names no clan apart from a
 * game that is not answering. Nothing here is saved.
 */
import { formatError } from "../helper/formatError";
import type { CoCService } from "./CoCService";

export type ClanProfile = {
  tag: string;
  name: string;
  badgeUrl: string | null;
  members: number | null;
  level: number | null;
  league: string | null;
  /** Null when the game did not say. */
  warLogPublic: boolean | null;
};

export type ClanLookup =
  | { status: "found"; tag: string; clan: ClanProfile }
  | { status: "not_found" | "unavailable"; tag: string };

type Coc = Pick<CoCService, "getClan" | "getCurrentWar">;

const CACHE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 500;
const cache = new Map<string, { expires: number; clan: ClanProfile }>();

const httpStatus = (error: unknown): number => Number((error as any)?.status ?? (error as any)?.response?.status) || 0;
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Always asks the game; the answer is kept briefly for screens that only decorate with it. */
export async function lookupClan(coc: Coc, tag: string): Promise<ClanLookup> {
  try {
    const data = await coc.getClan(tag);
    const clan: ClanProfile = {
      tag,
      name: String(data?.name ?? "").trim() || tag,
      badgeUrl: String(data?.badgeUrls?.medium ?? data?.badgeUrls?.small ?? "") || null,
      members: count(data?.declaredMemberCount) ?? (Array.isArray(data?.members) ? data.members.length : null),
      level: count(data?.clanLevel),
      league: String(data?.warLeague?.name ?? "").trim() || null,
      warLogPublic: typeof data?.isWarLogPublic === "boolean" ? data.isWarLogPublic : null,
    };
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    cache.set(tag, { expires: Date.now() + CACHE_TTL_MS, clan });
    return { status: "found", tag, clan };
  } catch (error) {
    if (httpStatus(error) === 404) return { status: "not_found", tag };
    console.warn(`[guild-setup] event=clan_lookup_failed tag=${tag} error=${formatError(error)}`);
    return { status: "unavailable", tag };
  }
}

/** A recent answer when there is one, otherwise a new lookup. */
export async function readClan(coc: Coc, tag: string): Promise<ClanLookup> {
  const hit = cache.get(tag);
  return hit && hit.expires > Date.now() ? { status: "found", tag, clan: hit.clan } : lookupClan(coc, tag);
}

/** A recent answer only; never asks the game. */
export function cachedClan(tag: string): ClanProfile | null {
  const hit = cache.get(tag);
  return hit && hit.expires > Date.now() ? hit.clan : null;
}

/** Clash times look like `20261229T190000.000Z`. */
function hoursUntil(value: unknown): number | null {
  const match = String(value ?? "").match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[];
  return Math.max(0, Math.round((Date.UTC(y!, mo! - 1, d!, h!, mi!, s!) - Date.now()) / 3_600_000));
}

const inHours = (hours: number | null) => (hours === null ? "" : hours < 1 ? "under an hour" : `${hours} hours`);

/** One line about the clan's war at this moment. */
export async function liveWarLine(coc: Coc, tag: string, warLogPublic: boolean | null): Promise<string> {
  if (warLogPublic === false) return "War log is private";
  try {
    const war: any = await coc.getCurrentWar(tag);
    if (war?.state === "preparation") {
      const hours = hoursUntil(war.startTime);
      return hours === null ? "Preparing for war" : `War starts in ${inHours(hours)}`;
    }
    if (war?.state !== "inWar") return "Not in war right now";
    const used = (war.clan?.members ?? []).reduce((sum: number, member: any) => sum + (member?.attacks?.length ?? 0), 0);
    const total = (Number(war.teamSize) || 0) * (Number(war.attacksPerMember) || 2);
    const left = hoursUntil(war.endTime);
    return `In war: ${used} of ${total} attacks used${left === null ? "" : `, ${inHours(left)} left`}`;
  } catch (error) {
    if (httpStatus(error) === 403) return "War log is private";
    console.warn(`[guild-setup] event=war_lookup_failed tag=${tag} error=${formatError(error)}`);
    return "War status is unavailable just now";
  }
}
